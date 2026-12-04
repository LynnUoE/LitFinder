"""
Test doubles for the LLM, OpenAlex, the pipeline searcher and the OAuth providers, so tests run
offline and deterministically.
"""
import os
# Tests never use the keys and account settings in backend/.env and can never reach a paid API:
# an unfaked LLM call fails offline (connection refused after the SDK's retries, about 20 s), and
# a slow test is the signal. This runs before any app module is imported, and load_dotenv() never
# overrides a variable that is already set, even to "".
for name in ("DATABASE_URL", "SECRET_KEY", "PUBLIC_URL", "GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET",
             "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "USAGE_LIMITS", "LLM_API_KEY", "OPENALEX_API_KEY"):
    os.environ[name] = ""
os.environ.update(OPENAI_API_KEY="test-placeholder", LLM_BASE_URL="http://127.0.0.1:9/v1",
                  LLM_HEALTH_CHECK="false", RERANKER="none")
# The database tests use a new SQLite file each, or this database when it is set in the shell
# (CI sets a PostgreSQL one). Read now, so a value in backend/.env never counts.
TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL", "")

import copy
import json
import time
from types import SimpleNamespace
from typing import Dict, List, Optional

import pytest
from sqlalchemy import text
from sqlalchemy.engine import make_url

from database import Database, normalize_url
from models import Base, User
from oauth import OAuthError, build_providers
from openalex_client import OpenAlexResponse


def make_work(n: int, title: Optional[str] = None, abstract: str = "graph neural networks predict molecular properties") -> Dict:
    """A minimal raw OpenAlex work."""
    return {
        "id": f"https://openalex.org/W{n}",
        "doi": f"https://doi.org/10.1000/{n}",
        "title": title or f"Paper {n}",
        "publication_year": 2021,
        "publication_date": "2021-01-01",
        "type": "article",
        "cited_by_count": 100 + n,
        "authorships": [{"author": {"display_name": f"Author {n}"}}],
        "primary_location": {"source": {"display_name": "Journal of Tests", "type": "journal"}},
        "open_access": {"is_oa": True},
        "abstract_inverted_index": {w: [i] for i, w in enumerate(abstract.split())},
    }


class FakeOpenAlex:
    """Stands in for OpenAlexClient; records calls and returns canned works."""

    def __init__(self, works: Optional[List[Dict]] = None):
        self.works = works if works is not None else [make_work(1), make_work(2), make_work(3)]
        self.calls: List[Dict] = []

    def search_works(self, query="", **kwargs) -> OpenAlexResponse:
        self.calls.append({"method": "search_works", "query": query, **kwargs})
        return OpenAlexResponse(200, {"results": self.works}, meta={"count": len(self.works)})

    def get_work(self, work_id: str) -> OpenAlexResponse:
        self.calls.append({"method": "get_work", "work_id": work_id})
        for work in self.works:
            if work["id"].endswith(work_id):
                return OpenAlexResponse(200, work)
        return OpenAlexResponse(404, {}, error="HTTP 404")

    def search_authors(self, query: str, per_page: int = 10) -> OpenAlexResponse:
        self.calls.append({"method": "search_authors", "query": query, "per_page": per_page})
        author = {"id": "https://openalex.org/A1", "display_name": query, "works_count": 10,
                  "cited_by_count": 500, "summary_stats": {"h_index": 12},
                  "last_known_institutions": [{"display_name": "Test University"}], "topics": []}
        return OpenAlexResponse(200, {"results": [author]})


def make_issue(n: int, pull: bool = False, **fields) -> Dict:
    """A minimal raw GitHub issue; the issues API marks pull requests with a pull_request key."""
    issue = {
        "number": n, "title": f"Issue {n}", "state": "open", "user": {"login": "octocat"},
        "labels": [{"name": "bug"}], "comments": 0, "body": "Something is broken.",
        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-02T00:00:00Z", "closed_at": None,
        "html_url": f"https://github.com/acme/widgets/{'pull' if pull else 'issues'}/{n}",
    }
    if pull:
        issue["pull_request"] = {"merged_at": None}
    return {**issue, **fields}


class FakeGitHub:
    """Stands in for GitHubClient; records requests and serves canned responses by path.

    A tuple of responses is served in order, one per request; an exception response is raised.
    """

    def __init__(self, responses: Optional[Dict] = None):
        self.responses = responses or {}
        self.calls: List[Dict] = []

    def get(self, path: str, params: Optional[Dict] = None):
        from tools import ToolError
        self.calls.append({"path": path, "params": params})
        if path not in self.responses:
            raise ToolError("Not found on GitHub")
        response = self.responses[path]
        if isinstance(response, tuple):
            response, self.responses[path] = response[0], response[1:]
        if isinstance(response, Exception):
            raise response
        return response


# -- fake chat completions ---------------------------------------------------

def tool_call(call_id: str, name: str, arguments) -> SimpleNamespace:
    if not isinstance(arguments, str):
        arguments = json.dumps(arguments)
    return SimpleNamespace(id=call_id, type="function",
                           function=SimpleNamespace(name=name, arguments=arguments))


def completion(content: Optional[str] = None, tool_calls: Optional[List] = None) -> SimpleNamespace:
    message = SimpleNamespace(role="assistant", content=content, tool_calls=tool_calls, refusal=None)
    return SimpleNamespace(
        choices=[SimpleNamespace(message=message)],
        usage=SimpleNamespace(prompt_tokens=100, completion_tokens=20),
    )


def clock_free(result: Dict) -> Dict:
    """
    An agent result without what the clock decides, so two runs of the same script compare equal:
    response_time, metadata.processing_time and each trace entry's duration_ms (a fake tool call
    usually takes 0 ms, but a thread switch can make it a few)
    """
    result = dict(result, metadata=dict(result["metadata"]))
    result.pop("response_time", None)
    result["metadata"].pop("processing_time", None)
    if isinstance(result.get("agent"), dict):
        trace = result["agent"].get("trace") or []
        assert all(isinstance(entry.get("duration_ms"), int) and entry["duration_ms"] >= 0 for entry in trace)
        result["agent"] = dict(result["agent"], trace=[{k: v for k, v in entry.items() if k != "duration_ms"}
                                                      for entry in trace])
    return result


def answer(papers: List[str], summary: str = "Found papers.", authors: Optional[List[str]] = None) -> SimpleNamespace:
    """A final AgentAnswer reply."""
    return completion(content=json.dumps({
        "summary": summary,
        # Entries are IDs (titled like make_work's default) or (id, title) pairs
        "papers": [{"paper_id": p, "title": f"Paper {p[1:]}", "reason": f"{p} is relevant"} if isinstance(p, str)
                   else {"paper_id": p[0], "title": p[1], "reason": f"{p[1]} is relevant"} for p in papers],
        "authors": [{"author_id": a, "reason": "expert"} for a in (authors or [])],
    }))


class FakeLLM:
    """Stands in for an OpenAI client: replays scripted responses and records every request."""

    def __init__(self, responses: List):
        self.responses = list(responses)
        self.requests: List[Dict] = []
        self.base_url = "https://fake.test/v1"
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    def _create(self, **kwargs):
        # Snapshot messages: the agent keeps appending to the same list
        self.requests.append({**kwargs, "messages": json.loads(json.dumps(kwargs["messages"], default=str))})
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


@pytest.fixture
def fake_openalex():
    return FakeOpenAlex()


# -- fake pipeline searcher ----------------------------------------------------

def search_result(count: int = 3) -> Dict:
    """A successful LiteratureSearcher.search() result with `count` papers"""
    papers = [{"id": f"https://openalex.org/W{n}", "title": f"Paper {n}", "authors": [f"Author {n}"],
               "publication_date": "2021-01-01", "journal": "Journal of Tests", "abstract": "An abstract.",
               "doi": f"https://doi.org/10.1000/{n}", "url": f"https://openalex.org/W{n}", "citations": 100 + n,
               "open_access": True, "type": "article", "topic_matches": {"gnn": 0.9},
               "relevance_score": round(1 - n / 10, 2), "analysis": None} for n in range(1, count + 1)]
    return {"status": "success", "original_query": "gnn for drug discovery",
            "structured_query": {"primary_topic": "graph neural networks"}, "results": papers,
            "metadata": {"total_results": count, "returned_results": count, "from_year": None, "to_year": 2026,
                         "recall": None, "processing_time": 0.5}}


class FakeSearcher:
    """
    Stands in for LiteratureSearcher behind POST /api/search: search(**kwargs) records the call and
    returns a fresh copy of `result` (by default a success with three papers), or raises it if it
    is an exception.
    """

    def __init__(self, result=None):
        self.result = result if result is not None else search_result()
        self.calls: List[Dict] = []

    def search(self, **kwargs) -> Dict:
        self.calls.append(kwargs)
        if isinstance(self.result, Exception):
            raise self.result
        return copy.deepcopy(self.result)


@pytest.fixture
def searcher(monkeypatch):
    """POST /api/search answered by a FakeSearcher (never a real searcher, which would go online)"""
    import api_server
    fake = FakeSearcher()
    monkeypatch.setattr(api_server, "literature_searcher", fake)
    return fake


@pytest.fixture
def client():
    """A test client for the Flask app (importing api_server never contacts a service)"""
    import api_server
    return api_server.app.test_client()


# -- database ----------------------------------------------------------------

def assert_disposable(url: str) -> None:
    """
    Refuse to run the tests (which drop the app's tables) on a database that may hold real data.
    Allowed: SQLite files named test.db or *_test.db, and PostgreSQL databases whose name ends
    with _test. Not SQLite in memory: there each thread would get its own empty database.
    """
    parsed = make_url(normalize_url(url))
    name = parsed.database or ""
    if parsed.get_backend_name() == "sqlite":
        stem = os.path.splitext(os.path.basename(name))[0]
        disposable = stem == "test" or stem.endswith("_test")
    else:
        disposable = name.endswith("_test")
    if not disposable:
        raise RuntimeError(f"Refusing to use {parsed.render_as_string(hide_password=True)} for tests: "
                           "use a database whose name ends with _test")


def drop_tables(db: Database) -> None:
    """Drop the app's tables and Alembic's record of the schema's revision"""
    Base.metadata.drop_all(db.engine)
    with db.engine.begin() as connection:
        connection.execute(text("DROP TABLE IF EXISTS alembic_version"))


@pytest.fixture
def database(tmp_path):
    """An empty database with every table: a new SQLite file, or TEST_DATABASE_URL emptied"""
    url = TEST_DATABASE_URL or f"sqlite+pysqlite:///{tmp_path / 'test.db'}"
    assert_disposable(url)
    db = Database(url)
    drop_tables(db)
    Base.metadata.create_all(db.engine)
    yield db
    drop_tables(db)  # Leaves the database as empty as a new one, ready for a migration
    db.engine.dispose()


# -- accounts ----------------------------------------------------------------

GITHUB_USER_URL = "https://api.github.com/user"
GOOGLE_USER_URL = "https://openidconnect.googleapis.com/v1/userinfo"
# The CSRF token sign_in() puts in the session; send it with a signed-in write
CSRF = {"X-CSRF-Token": "csrf-test"}


class FakeOAuthHTTP:
    """
    Stands in for oauth.OAuthHTTP: post_form (the token endpoint) returns `token`, or raises it if
    it is an exception; get_json returns users[url]. Records every call as (method, url, data or token).
    """

    def __init__(self, token=None, users: Optional[Dict] = None):
        self.token = token if token is not None else {"access_token": "gho_fake-access-token", "token_type": "bearer"}
        self.users = users if users is not None else {
            GITHUB_USER_URL: {"id": 1, "login": "ada", "name": "Ada Lovelace",
                              "avatar_url": "https://avatars.githubusercontent.com/u/1?v=4"},
            GOOGLE_USER_URL: {"sub": "1", "name": "Ada Lovelace",
                              "picture": "https://lh3.googleusercontent.com/a/ada=s96-c"},
        }
        self.calls: List = []

    def post_form(self, url: str, data: Dict) -> Dict:
        self.calls.append(("POST", url, dict(data)))
        if isinstance(self.token, Exception):
            raise self.token
        return self.token

    def get_json(self, url: str, token: str) -> Dict:
        self.calls.append(("GET", url, token))
        user = self.users.get(url)
        if isinstance(user, Exception):
            raise user
        if user is None:
            raise OAuthError(f"no fake profile for {url}")
        return user


@pytest.fixture
def accounts(monkeypatch, database):
    """Sign-in turned on, with both providers faked, the test database and a secret key"""
    import api_server
    import auth
    state = auth.AccountsState(database, build_providers("gh-id", "gh-secret", "g-id", "g-secret"),
                               "http://localhost:5001", FakeOAuthHTTP())
    monkeypatch.setitem(api_server.app.extensions, "litfinder_accounts", state)
    monkeypatch.setitem(api_server.app.config, "SECRET_KEY", "t" * 40)
    return state


def sign_in(client, database: Database, name: str = "Ada", provider: str = "github", subject: str = "1") -> int:
    """
    Create a user and sign the test client in as them, with the CSRF token "csrf-test". This goes
    through the test client's session_transaction, so the app itself has no way in without OAuth.
    """
    with database.session() as session:
        user = User(provider=provider, provider_subject=subject, display_name=name,
                    login=name.lower() if provider == "github" else None)
        session.add(user)
        session.flush()
        user_id = user.id
    start_session(client, user_id, provider, subject)
    return user_id


def start_session(client, user_id: int, provider: str = "github", subject: str = "1") -> None:
    """Give the test client the session a sign-in as this identity would (needs the `accounts` fixture)"""
    import auth
    with client.session_transaction() as session:
        session["uid"] = user_id
        session["ident"] = auth.identity_hash(client.application.secret_key, provider, subject)
        session["since"] = int(time.time())
        session["csrf"] = "csrf-test"
        session.permanent = True


def give_id_to_another_account(database: Database, user_id: int, provider: str = "github",
                               subject: str = "2") -> None:
    """
    What restoring a backup can do to an account created after the backup: its row is gone, and
    the id counter, set back, gives its id to the next sign-up (here Grace, by default GitHub
    account 2), while the old account's session cookie is still valid
    """
    with database.session() as session:
        session.delete(session.get(User, user_id))
    with database.session() as session:
        session.add(User(id=user_id, provider=provider, provider_subject=subject, display_name="Grace",
                         login="grace" if provider == "github" else None))
