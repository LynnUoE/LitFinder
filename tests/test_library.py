"""
The library API (library.py): saved papers, collections, search history and saved agent answers,
and how /api/search adds to the history.

Every test runs with the `accounts` fixture (sign-in on, both providers faked, a test database)
unless it checks what happens with accounts off. POST /api/search is answered by FakeSearcher.
"""
import json
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import delete, func, insert, select, text
from sqlalchemy.exc import OperationalError

import api_server
import auth
import library
from conftest import CSRF, give_id_to_another_account, search_result, sign_in, start_session
from database import Database, iso
from models import AgentRun, Collection, CollectionPaper, SavedPaper, SearchHistory, User

ROUTES = [
    ("GET", "/api/saved"), ("GET", "/api/saved/ids"), ("GET", "/api/saved/1"), ("POST", "/api/saved"),
    ("DELETE", "/api/saved/1"), ("DELETE", "/api/saved"), ("POST", "/api/saved/import"),
    ("GET", "/api/collections"), ("POST", "/api/collections"), ("GET", "/api/collections/1"),
    ("PATCH", "/api/collections/1"), ("DELETE", "/api/collections/1"), ("PUT", "/api/collections/1/papers/1"),
    ("DELETE", "/api/collections/1/papers/1"), ("GET", "/api/history"), ("DELETE", "/api/history/1"),
    ("DELETE", "/api/history"), ("GET", "/api/agent-runs/1"),
]
WRITES = [(method, path) for method, path in ROUTES if method != "GET"]
SNAPSHOT_FIELDS = {"id", "title", "authors", "publication_date", "journal", "abstract", "doi", "url", "citations",
                   "open_access", "type"}


def paper(n: int = 1, **fields):
    """A paper as the search endpoints return it"""
    return {"id": f"https://openalex.org/W{n}", "title": f"Paper {n}", "authors": [f"Author {n}"],
            "publication_date": "2021-01-01", "journal": "Journal of Tests", "abstract": "An abstract.",
            "doi": f"https://doi.org/10.1000/{n}", "url": f"https://openalex.org/W{n}", "citations": 10 + n,
            "open_access": True, "type": "article", "topic_matches": {"gnn": 0.9}, "relevance_score": 0.8,
            "analysis": None, **fields}


def save(client, n: int = 1, **fields):
    return client.post("/api/saved", json={"paper": paper(n, **fields)}, headers=CSRF)


def saved_id(client, n: int = 1) -> int:
    return save(client, n).get_json()["saved"]["saved_id"]


def create(client, name: str):
    return client.post("/api/collections", json={"name": name}, headers=CSRF)


def collection_id(client, name: str) -> int:
    return create(client, name).get_json()["collection"]["id"]


def other_user(database):
    """A second signed-in user, Grace, with her own test client"""
    other = api_server.app.test_client()
    user_id = sign_in(other, database, name="Grace", subject="2")
    return other, user_id


def count_rows(database):
    with database.session() as session:
        return {model.__tablename__: session.scalar(select(func.count()).select_from(model))
                for model in (User, SavedPaper, Collection, CollectionPaper, SearchHistory, AgentRun)}


def seed_saved(database, user_id: int, count: int) -> None:
    """`count` saved papers, written straight to the database"""
    with database.session() as session:
        session.add_all([SavedPaper(user_id=user_id, paper_id=f"seed-{n}", snapshot={"id": f"seed-{n}"})
                         for n in range(count)])


def seed_history(database, user_id: int, count: int):
    """`count` history entries, oldest first; returns their ids"""
    with database.session() as session:
        entries = [SearchHistory(user_id=user_id, mode="search", query=f"query {n}", filters={}, result_count=n)
                   for n in range(count)]
        session.add_all(entries)
        session.flush()
        return [entry.id for entry in entries]


STORED_RESULT = {"status": "success", "original_query": "gnn", "summary": "Found papers.",
                 "results": [{"id": "W1", "title": "Paper 1"}], "authors": [], "response_time": 1.5,
                 "metadata": {"total_results": 1, "processing_time": 1.2}}


def seed_run(database, user_id: int, query: str = "gnn"):
    """A saved agent answer and its history entry; returns (entry id, run id)"""
    with database.session() as session:
        entry = SearchHistory(user_id=user_id, mode="agent", query=query, filters={}, result_count=1)
        session.add(entry)
        session.flush()
        run = AgentRun(search_id=entry.id, model="test-model", steps=2, llm_calls=2, prompt_tokens=200,
                       completion_tokens=40, tool_calls=1, processing_time=1.2, result=STORED_RESULT)
        session.add(run)
        session.flush()
        return entry.id, run.id


def entries(client):
    return client.get("/api/history").get_json()["entries"]


# -- who may call it ---------------------------------------------------------------------

@pytest.mark.parametrize("method, path", ROUTES)
def test_without_accounts_the_library_is_unavailable(client, method, path):
    response = client.open(path, method=method, json={}, headers=CSRF)
    assert response.status_code == 503
    assert response.get_json() == {"status": "error", "code": "accounts_disabled",
                                   "message": "Sign-in isn't set up on this server."}
    assert "Set-Cookie" not in response.headers


@pytest.mark.parametrize("method, path", ROUTES)
def test_the_library_needs_a_signed_in_user(client, accounts, method, path):
    response = client.open(path, method=method, json={}, headers=CSRF)
    assert response.status_code == 401
    assert response.get_json()["code"] == "unauthenticated"
    assert "Set-Cookie" not in response.headers


@pytest.mark.parametrize("method, path", WRITES)
def test_writes_need_the_csrf_token_and_this_origin(client, accounts, database, method, path):
    user_id = sign_in(client, database)
    seed_saved(database, user_id, 1)
    before = count_rows(database)
    for headers in ({}, {"X-CSRF-Token": "wrong"}, {"X-CSRF-Token": "café"},
                    {**CSRF, "Origin": "https://evil.example"}, {**CSRF, "Origin": "http://localhost:5173"}):
        response = client.open(path, method=method, json={"paper": paper(), "papers": [paper()], "name": "x"},
                               headers=headers)
        assert response.status_code == 403, headers
        assert response.get_json()["code"] == "csrf"
    assert count_rows(database) == before


def test_writes_from_this_origin_go_through(client, accounts, database):
    sign_in(client, database)
    response = client.post("/api/saved", json={"paper": paper()}, headers={**CSRF, "Origin": "http://localhost:5001"})
    assert response.status_code == 201


def test_library_requests_never_resend_the_session_cookie(client, accounts, database):
    # The cookie is written only when the session changes (see auth.cookie_settings)
    sign_in(client, database)
    responses = [save(client), client.get("/api/saved"), create(client, "Reading"), client.get("/api/collections")]
    paper_id = responses[0].get_json()["saved"]["saved_id"]
    collection = responses[2].get_json()["collection"]["id"]
    responses += [client.put(f"/api/collections/{collection}/papers/{paper_id}", headers=CSRF),
                  client.get("/api/history"), client.delete("/api/saved", headers=CSRF)]
    for response in responses:
        assert response.status_code in (200, 201), response.get_json()
        assert "Set-Cookie" not in response.headers


def test_the_library_answers_503_when_the_database_is_down(client, accounts, database, monkeypatch, caplog):
    sign_in(client, database)

    def session():
        raise OperationalError("SELECT", {}, Exception("connection refused"))

    monkeypatch.setattr(accounts.db, "session", session)
    for method, path in (("GET", "/api/saved"), ("POST", "/api/collections")):
        response = client.open(path, method=method, json={"name": "Reading"}, headers=CSRF)
        assert response.status_code == 503
        assert response.get_json() == {"status": "error", "code": "unavailable",
                                       "message": "Accounts are temporarily unavailable. Please try again later."}
    assert "connection refused" in caplog.text and "SELECT" not in caplog.text


# -- one write at a time per user -----------------------------------------------------------------

@pytest.mark.parametrize("method, path", WRITES)
def test_a_write_for_a_user_deleted_meanwhile_is_a_401(client, accounts, database, monkeypatch, method, path):
    user_id = sign_in(client, database)
    seed_saved(database, user_id, 1)

    def deleted_meanwhile():
        # After login_required has found the user: the account is deleted (from another browser)
        # just before the write takes the user's lock
        with database.session() as session:
            session.execute(delete(User).where(User.id == user_id))
        return user_id

    monkeypatch.setattr(library, "current_user_id", deleted_meanwhile)
    response = client.open(path, method=method, json={"paper": paper(), "papers": [paper()], "name": "x"},
                           headers=CSRF)
    assert response.status_code == 401, (method, path)
    assert response.get_json()["code"] == "unauthenticated"
    assert count_rows(database) == {"users": 0, "saved_papers": 0, "collections": 0, "collection_papers": 0,
                                    "search_history": 0, "agent_runs": 0}


@pytest.fixture
def postgres(database):
    """The test database, if it is PostgreSQL (SQLite has no row locks: one writer at a time anyway)"""
    if database.engine.dialect.name != "postgresql":
        pytest.skip("row locks need PostgreSQL (TEST_DATABASE_URL)")
    return database


def blocks(database, lock, statement) -> bool:
    """Whether `statement`, run on another connection, has to wait while `lock(session)`'s transaction is open"""
    with database.session() as session:
        assert lock(session)
        with database.engine.connect() as other:
            other.execute(text("SET LOCAL lock_timeout = '100ms'"))
            try:
                other.execute(statement)
            except OperationalError as e:
                assert getattr(e.orig, "sqlstate", None) == "55P03", e  # lock_not_available
                return True
            finally:
                other.rollback()
    return False


def test_the_users_lock_holds_off_their_other_writes_and_deleting_them(postgres):
    with postgres.session() as session:
        user = User(provider="github", provider_subject="1", display_name="Ada")
        session.add(user)
        session.flush()
        user_id = user.id

    def lock(session):
        return library.lock_user(session, user_id)

    assert blocks(postgres, lock, delete(User).where(User.id == user_id))
    assert blocks(postgres, lock, select(User.id).where(User.id == user_id).with_for_update(key_share=True))
    # Rows that only refer to the user can still be added (a saved agent answer, say)
    assert not blocks(postgres, lock, insert(SearchHistory).values(user_id=user_id, mode="agent", query="gnn",
                                                                    filters={}, result_count=0))
    # The agent stream's lock on the session's account keeps the account from being deleted
    assert blocks(postgres, lambda session: auth.account_row(session, account(user_id), lock=True),
                  delete(User).where(User.id == user_id))


def waits_for_the_users_lock(database, user_id, request):
    """
    Run `request()` on another thread while the user's row is locked; (whether it waited for the
    lock, its response once the lock is let go)
    """
    done = {}
    worker = threading.Thread(target=lambda: done.update(response=request()))
    waited = False
    with database.session() as session:
        assert library.lock_user(session, user_id)
        worker.start()
        deadline = time.monotonic() + 5
        while worker.is_alive() and not waited and time.monotonic() < deadline:
            with database.engine.connect() as probe:
                waited = bool(probe.scalar(text("SELECT count(*) FROM pg_locks WHERE NOT granted")))
            time.sleep(0.005)
    worker.join(timeout=10)
    return waited, done.get("response")


@pytest.mark.parametrize("method, path", WRITES + [("POST", "/api/search")])
def test_every_write_waits_for_the_users_other_writes(client, accounts, postgres, searcher, method, path):
    # A delete running alongside a save or rename would otherwise make that write fail with a 503,
    # and identical searches finishing together would each add a history entry
    user_id = sign_in(client, postgres, subject="1")
    saved = saved_id(client, 1)
    collection = collection_id(client, "Reading")
    client.put(f"/api/collections/{collection}/papers/{saved}", headers=CSRF)
    entry = seed_history(postgres, user_id, 1)[0]
    path = path.replace("/saved/1", f"/saved/{saved}").replace("/collections/1", f"/collections/{collection}")
    path = path.replace("/papers/1", f"/papers/{saved}").replace("/history/1", f"/history/{entry}")

    waited, response = waits_for_the_users_lock(postgres, user_id, lambda: client.open(
        path, method=method, json={"paper": paper(2), "papers": [paper(3)], "name": "Renamed", "query": "gnn"},
        headers=CSRF))
    assert waited, (method, path)
    assert response.status_code in (200, 201), (method, path, response.get_json())


# -- saved papers --------------------------------------------------------------------------

def test_saving_is_idempotent_and_refreshes_the_snapshot(client, accounts, database):
    sign_in(client, database)
    first = save(client)
    assert first.status_code == 201
    saved = first.get_json()["saved"]
    assert set(saved) == {"saved_id", "paper_id", "saved_at", "collection_ids", "paper"}
    assert saved["paper_id"] == "https://openalex.org/W1" and saved["collection_ids"] == []
    assert saved["paper"] == library.clean_snapshot(paper())
    assert datetime.fromisoformat(saved["saved_at"]).utcoffset() == timedelta(0)

    again = save(client, title="Paper 1, revised", citations=99)
    assert again.status_code == 200
    refreshed = again.get_json()["saved"]
    assert (refreshed["saved_id"], refreshed["saved_at"]) == (saved["saved_id"], saved["saved_at"])
    assert refreshed["paper"]["title"] == "Paper 1, revised" and refreshed["paper"]["citations"] == 99
    assert client.get("/api/saved").get_json() == {"status": "success", "papers": [refreshed]}
    assert count_rows(database)["saved_papers"] == 1


def test_saved_papers_are_listed_newest_first(client, accounts, database):
    sign_in(client, database)
    ids = [saved_id(client, n) for n in (1, 2, 3)]
    papers = client.get("/api/saved").get_json()["papers"]
    assert [p["saved_id"] for p in papers] == ids[::-1]
    assert [p["paper"]["title"] for p in papers] == ["Paper 3", "Paper 2", "Paper 1"]
    assert client.get("/api/saved/ids").get_json() == {"status": "success", "saved": [
        {"saved_id": ids[2], "paper_id": "https://openalex.org/W3"},
        {"saved_id": ids[1], "paper_id": "https://openalex.org/W2"},
        {"saved_id": ids[0], "paper_id": "https://openalex.org/W1"}]}


def test_one_saved_paper_and_only_the_users_own(client, accounts, database):
    other, _ = other_user(database)
    theirs = saved_id(other, 9)
    sign_in(client, database)
    mine = save(client).get_json()["saved"]
    assert client.get(f"/api/saved/{mine['saved_id']}").get_json() == {"status": "success", "saved": mine}
    for missing in (theirs, 999999, 2 ** 63, 10 ** 30):
        for method in ("GET", "DELETE"):
            response = client.open(f"/api/saved/{missing}", method=method, headers=CSRF)
            assert response.status_code == 404, (method, missing)
            assert response.get_json() == {"status": "error", "code": "not_found", "message": "Saved paper not found"}
    assert other.get(f"/api/saved/{theirs}").status_code == 200


def test_unsaving_a_paper(client, accounts, database):
    sign_in(client, database)
    first, second = saved_id(client, 1), saved_id(client, 2)
    response = client.delete(f"/api/saved/{first}", headers=CSRF)
    assert response.status_code == 200 and response.get_json() == {"status": "success"}
    assert [p["saved_id"] for p in client.get("/api/saved").get_json()["papers"]] == [second]
    assert client.delete(f"/api/saved/{first}", headers=CSRF).status_code == 404


def test_clearing_saved_papers_leaves_other_users_alone(client, accounts, database):
    other, _ = other_user(database)
    save(other, 9)
    sign_in(client, database)
    reading = collection_id(client, "Reading")
    for n in (1, 2, 3):
        save(client, n)
    client.put(f"/api/collections/{reading}/papers/{saved_id(client, 1)}", headers=CSRF)

    response = client.delete("/api/saved", headers=CSRF)
    assert response.get_json() == {"status": "success", "deleted": 3}
    assert client.get("/api/saved").get_json()["papers"] == []
    assert client.get(f"/api/collections/{reading}").get_json()["collection"]["paper_count"] == 0
    assert len(other.get("/api/saved").get_json()["papers"]) == 1
    assert client.delete("/api/saved", headers=CSRF).get_json()["deleted"] == 0


# -- the snapshot ---------------------------------------------------------------------------

def test_the_snapshot_keeps_only_what_the_pages_show():
    raw = paper(agent_reason="It is relevant", rank=1, saved_at="2026-01-01T00:00:00Z", extra={"x": 1})
    snapshot = library.clean_snapshot(raw)
    assert set(snapshot) == SNAPSHOT_FIELDS
    assert snapshot == {field: raw[field] for field in SNAPSHOT_FIELDS}


def test_the_snapshot_fills_in_missing_fields():
    assert library.clean_snapshot({"id": "W1"}) == {
        "id": "W1", "title": None, "authors": [], "publication_date": None, "journal": None, "abstract": None,
        "doi": None, "url": None, "citations": None, "open_access": None, "type": None}
    assert library.clean_snapshot({"id": "W1", "authors": None, "citations": 0, "open_access": False}) == {
        **library.clean_snapshot({"id": "W1"}), "citations": 0, "open_access": False}


def test_the_snapshot_cuts_long_text():
    snapshot = library.clean_snapshot(paper(
        title="t" * 2500, authors=["a" * 400] * 150, publication_date="d" * 40, journal="j" * 600,
        abstract="x" * 25000, type="y" * 60, doi="https://doi.org/" + "1" * 1200, url="https://example.org/" + "u" * 1200))
    lengths = {field: len(snapshot[field]) for field in ("title", "publication_date", "journal", "abstract", "type",
                                                         "doi", "url")}
    assert lengths == {"title": 2000, "publication_date": 32, "journal": 500, "abstract": 20000, "type": 50,
                       "doi": 1000, "url": 1000}
    assert len(snapshot["authors"]) == 100 and {len(a) for a in snapshot["authors"]} == {300}


@pytest.mark.parametrize("link, kept", [
    ("https://doi.org/10.1000/1", True), ("http://dx.doi.org/10.1000/1", True), ("HTTPS://doi.org/10.1/X", True),
    ("10.1000/1", False), ("javascript:alert(1)", False), ("doi.org/10.1000/1", False), ("", False),
    (None, False),
])
def test_links_are_kept_only_when_they_are_web_addresses(link, kept):
    snapshot = library.clean_snapshot(paper(doi=link, url=link))
    assert snapshot["doi"] == snapshot["url"] == (link if kept else None)


CITATIONS = "citations: must be a whole number from 0 to 1,000,000,000, or null"


@pytest.mark.parametrize("raw, message", [
    ("W1", "paper: must be an object"),
    (["W1"], "paper: must be an object"),
    ({}, "id: must be a non-empty string"),
    ({"id": ""}, "id: must be a non-empty string"),
    ({"id": "   "}, "id: must be a non-empty string"),
    ({"id": 1}, "id: must be a non-empty string"),
    ({"id": "W" * 256}, "id: must be at most 255 characters"),
    ({"id": "W1", "title": 1}, "title: must be a string or null"),
    ({"id": "W1", "abstract": ["An", "abstract"]}, "abstract: must be a string or null"),
    ({"id": "W1", "doi": 10}, "doi: must be a string or null"),
    ({"id": "W1", "authors": "Ada Lovelace"}, "authors: must be a list of strings"),
    ({"id": "W1", "authors": ["Ada", None]}, "authors: must be a list of strings"),
    ({"id": "\x00"}, "id: must be a non-empty string"),  # NUL characters aren't stored
    ({"id": "\x00 \x00"}, "id: must be a non-empty string"),
    ({"id": "W1", "citations": -1}, CITATIONS),
    ({"id": "W1", "citations": 10 ** 9 + 1}, CITATIONS),
    ({"id": "W1", "citations": 10 ** 4000}, CITATIONS),
    ({"id": "W1", "citations": 1.5}, CITATIONS),
    ({"id": "W1", "citations": True}, CITATIONS),
    ({"id": "W1", "citations": "12"}, CITATIONS),
    ({"id": "W1", "open_access": "yes"}, "open_access: must be true, false or null"),
    ({"id": "W1", "open_access": 1}, "open_access: must be true, false or null"),
])
def test_the_snapshot_refuses_fields_of_the_wrong_type(raw, message):
    with pytest.raises(ValueError) as error:
        library.clean_snapshot(raw)
    assert str(error.value) == message


def test_an_id_of_255_characters_is_accepted():
    assert library.clean_snapshot({"id": "W" * 255})["id"] == "W" * 255
    # Its length counts as stored, without NUL characters
    assert library.clean_snapshot({"id": "W" * 255 + "\x00"})["id"] == "W" * 255


def test_the_largest_citation_count_is_accepted():
    assert library.clean_snapshot({"id": "W1", "citations": 10 ** 9})["citations"] == 10 ** 9


@pytest.mark.parametrize("body, field", [
    ({"paper": {"id": "W1", "citations": "many"}}, "citations"),
    ({"paper": {"id": "W1", "authors": "Ada"}}, "authors"),
    ({"paper": {"title": "No id"}}, "id"),
    ({"paper": "W1"}, "paper"),
    ({"paper": None}, "paper"),
    ({}, "paper"),
    ([paper()], "paper"),
    ("not json", "paper"),
])
def test_saving_a_paper_of_the_wrong_shape_is_a_400_naming_the_field(client, accounts, database, body, field):
    sign_in(client, database)
    if body == "not json":
        response = client.post("/api/saved", data="{paper", content_type="application/json", headers=CSRF)
    else:
        response = client.post("/api/saved", json=body, headers=CSRF)
    assert response.status_code == 400
    assert response.get_json()["code"] == "validation"
    assert response.get_json()["message"].startswith(f"{field}:")
    assert count_rows(database)["saved_papers"] == 0


def test_text_the_database_cannot_store_is_cleaned_up(client, accounts, database):
    # Python's JSON decoder keeps an unpaired surrogate (OpenAlex sometimes sends one), and
    # PostgreSQL stores neither that nor a NUL character
    sign_in(client, database)
    lone = json.loads('"Broken \\ud835 title"')
    response = save(client, title=lone, abstract="nul\x00byte", authors=[lone])
    assert response.status_code == 201
    snapshot = client.get("/api/saved").get_json()["papers"][0]["paper"]
    assert snapshot["title"] == snapshot["authors"][0] == "Broken � title"
    assert snapshot["abstract"] == "nulbyte"


def test_storable_keeps_pairs_and_replaces_what_cannot_be_stored():
    pair = "\U0001d4d0"  # One character beyond the BMP: a valid surrogate pair in UTF-16
    assert library.storable(f"ok {pair}") == f"ok {pair}"
    assert library.storable({"a": ["x\x00y", float("nan"), float("inf"), 1.5, None, True]}) == {
        "a": ["xy", None, None, 1.5, None, True]}
    assert library.storable(json.loads('"\\udc00 and \\ud835"')) == "� and �"


# -- the saved-paper cap -------------------------------------------------------------------------

def test_saving_past_2000_papers_is_a_409(client, accounts, database):
    assert library.MAX_SAVED_PAPERS == 2000
    user_id = sign_in(client, database)
    seed_saved(database, user_id, 1999)
    assert save(client, 1).status_code == 201
    response = save(client, 2)
    assert response.status_code == 409
    assert response.get_json() == {"status": "error", "code": "limit",
                                   "message": "You can save up to 2,000 papers. Remove some to save more."}
    assert save(client, 1, title="Refreshed").status_code == 200  # Saved already: still refreshed
    client.delete(f"/api/saved/{saved_id(client, 1)}", headers=CSRF)
    assert save(client, 2).status_code == 201
    assert count_rows(database)["saved_papers"] == 2000


# -- import -------------------------------------------------------------------------------------

def test_import_counts_each_paper_once(client, accounts, database):
    sign_in(client, database)
    save(client, 1)
    papers = [paper(1, title="The browser's copy"), paper(2), paper(2), {"id": ""}, "not a paper",
              paper(3, citations=-5), paper(4)]
    response = client.post("/api/saved/import", json={"papers": papers}, headers=CSRF)
    assert response.status_code == 200
    counts = response.get_json()
    assert counts == {"status": "success", "imported": 2, "duplicates": 2, "invalid": 3, "over_limit": 0}
    assert counts["imported"] + counts["duplicates"] + counts["invalid"] + counts["over_limit"] == len(papers)
    saved = {p["paper_id"]: p["paper"] for p in client.get("/api/saved").get_json()["papers"]}
    assert sorted(saved) == [f"https://openalex.org/W{n}" for n in (1, 2, 4)]
    assert saved["https://openalex.org/W1"]["title"] == "Paper 1"  # The account's copy wins
    assert saved["https://openalex.org/W2"] == library.clean_snapshot(paper(2))


def test_import_stops_at_2000_papers(client, accounts, database):
    user_id = sign_in(client, database)
    seed_saved(database, user_id, 1998)
    papers = [paper(n) for n in range(1, 6)] + [{"id": "seed-0"}, {"id": None}]
    counts = client.post("/api/saved/import", json={"papers": papers}, headers=CSRF).get_json()
    assert counts == {"status": "success", "imported": 2, "duplicates": 1, "invalid": 1, "over_limit": 3}
    assert count_rows(database)["saved_papers"] == 2000
    ids = {p["paper_id"] for p in client.get("/api/saved").get_json()["papers"]}
    assert {"https://openalex.org/W1", "https://openalex.org/W2"} <= ids and "https://openalex.org/W3" not in ids


def test_import_keeps_when_each_paper_was_saved(client, accounts, database):
    sign_in(client, database)
    before = datetime.now(timezone.utc).replace(microsecond=0)
    papers = [paper(1, saved_at="2024-01-02T03:04:05.678Z"), paper(2, saved_at="2024-01-03T00:00:00+02:00"),
              paper(3, saved_at="2024-01-01T00:00:00"), paper(4, saved_at="2999-01-01T00:00:00Z"),
              paper(5, saved_at="yesterday"), paper(6, saved_at=1700000000), paper(7),
              paper(8, saved_at="0001-01-01T00:00:00Z"), paper(9, saved_at="1969-12-31T23:59:59Z"),
              paper(10, saved_at="1970-01-01T00:00:00Z")]
    assert client.post("/api/saved/import", json={"papers": papers}, headers=CSRF).get_json()["imported"] == 10
    after = datetime.now(timezone.utc)
    saved = client.get("/api/saved").get_json()["papers"]
    times = {p["paper"]["title"]: p["saved_at"] for p in saved}
    assert times["Paper 1"] == "2024-01-02T03:04:05+00:00"
    assert times["Paper 2"] == "2024-01-02T22:00:00+00:00"
    assert times["Paper 3"] == "2024-01-01T00:00:00+00:00"  # No zone: UTC
    assert times["Paper 10"] == "1970-01-01T00:00:00+00:00"
    # In the future, invalid, missing or before 1970: now
    for title in ("Paper 4", "Paper 5", "Paper 6", "Paper 7", "Paper 8", "Paper 9"):
        assert before <= datetime.fromisoformat(times[title]) <= after, title
    # Newest first, so the browser's order survives
    assert [p["paper"]["title"] for p in saved][-4:] == ["Paper 2", "Paper 1", "Paper 3", "Paper 10"]


def test_an_import_of_100_papers_is_accepted(client, accounts, database):
    sign_in(client, database)
    papers = [paper(n) for n in range(100)]
    assert client.post("/api/saved/import", json={"papers": papers}, headers=CSRF).get_json()["imported"] == 100


@pytest.mark.parametrize("body", [
    {}, {"papers": None}, {"papers": "W1"}, {"papers": []}, {"papers": {"0": paper()}},
    {"papers": [paper(n) for n in range(101)]}, [paper()],
])
def test_an_import_needs_1_to_100_papers(client, accounts, database, body):
    sign_in(client, database)
    response = client.post("/api/saved/import", json=body, headers=CSRF)
    assert response.status_code == 400
    assert response.get_json() == {"status": "error", "code": "validation",
                                   "message": "papers: must be a list of 1 to 100 papers"}
    assert count_rows(database)["saved_papers"] == 0


# -- collections -------------------------------------------------------------------------------

def test_collections_can_be_created_listed_renamed_and_deleted(client, accounts, database):
    sign_in(client, database)
    response = create(client, "  Reading list ")
    assert response.status_code == 201
    reading = response.get_json()["collection"]
    assert set(reading) == {"id", "name", "paper_count", "created_at"}
    assert (reading["name"], reading["paper_count"]) == ("Reading list", 0)
    create(client, "chapter 2")
    create(client, "Chapter 1")
    create(client, "x" * 100)
    names = [c["name"] for c in client.get("/api/collections").get_json()["collections"]]
    assert names == ["Chapter 1", "chapter 2", "Reading list", "x" * 100]  # By name, whatever the case

    response = client.patch(f"/api/collections/{reading['id']}", json={"name": "Thesis"}, headers=CSRF)
    assert response.status_code == 200
    assert response.get_json()["collection"] == {**reading, "name": "Thesis"}
    assert client.patch(f"/api/collections/{reading['id']}", json={"name": "Thesis"}, headers=CSRF).status_code == 200
    assert client.get(f"/api/collections/{reading['id']}").get_json() == {
        "status": "success", "collection": {**reading, "name": "Thesis"}, "papers": []}

    response = client.delete(f"/api/collections/{reading['id']}", headers=CSRF)
    assert response.status_code == 200 and response.get_json() == {"status": "success"}
    assert client.get(f"/api/collections/{reading['id']}").status_code == 404
    assert client.delete(f"/api/collections/{reading['id']}", headers=CSRF).status_code == 404


def test_collection_names_are_unique_per_user(client, accounts, database):
    other, _ = other_user(database)
    assert create(other, "Thesis").status_code == 201
    sign_in(client, database)
    thesis = collection_id(client, "Thesis")  # Another user's name is free
    reading = collection_id(client, "Reading")
    for response in (create(client, " Thesis "),
                     client.patch(f"/api/collections/{reading}", json={"name": "Thesis"}, headers=CSRF)):
        assert response.status_code == 409
        assert response.get_json() == {"status": "error", "code": "conflict",
                                       "message": 'You already have a collection called "Thesis".'}
    assert [c["id"] for c in client.get("/api/collections").get_json()["collections"]] == [reading, thesis]


@pytest.mark.parametrize("body, message", [
    ({}, "name: required, as text"),
    ({"name": None}, "name: required, as text"),
    ({"name": 5}, "name: required, as text"),
    (["Reading"], "name: required, as text"),
    ({"name": "   "}, "name: must be 1 to 100 characters"),
    ({"name": "x" * 101}, "name: must be 1 to 100 characters"),
    ({"name": "Chapter\t1"}, "name: must not contain control characters"),
    ({"name": "Chapter\n1"}, "name: must not contain control characters"),
    ({"name": "Chapter\x851"}, "name: must not contain control characters"),
    ({"name": "Chapter\x00"}, "name: must not contain control characters"),
    ({"name": "Reading \ud800"}, "name: must not contain unpaired surrogates"),
    ({"name": "\udfff"}, "name: must not contain unpaired surrogates"),
])
def test_collection_names_are_checked(client, accounts, database, body, message):
    sign_in(client, database)
    reading = collection_id(client, "Reading")
    # json= sends a lone surrogate as the escape "\ud800", as a browser's JSON.stringify does
    for response in (client.post("/api/collections", json=body, headers=CSRF),
                     client.patch(f"/api/collections/{reading}", json=body, headers=CSRF)):
        assert response.status_code == 400
        assert response.get_json() == {"status": "error", "code": "validation", "message": message}
    assert [c["name"] for c in client.get("/api/collections").get_json()["collections"]] == ["Reading"]


def test_a_user_can_have_100_collections(client, accounts, database):
    assert library.MAX_COLLECTIONS == 100
    user_id = sign_in(client, database)
    with database.session() as session:
        session.add_all([Collection(user_id=user_id, name=f"Collection {n}") for n in range(99)])
    assert create(client, "One more").status_code == 201
    response = create(client, "Too many")
    assert response.status_code == 409
    assert response.get_json() == {"status": "error", "code": "limit", "message": "You can have up to 100 collections."}
    assert create(client, "One more").get_json()["code"] == "conflict"
    assert count_rows(database)["collections"] == 100


def test_another_users_collections_and_papers_are_not_found(client, accounts, database):
    other, _ = other_user(database)
    their_collection, their_paper = collection_id(other, "Grace's"), saved_id(other, 9)
    other.put(f"/api/collections/{their_collection}/papers/{their_paper}", headers=CSRF)
    sign_in(client, database)
    my_collection, my_paper = collection_id(client, "Mine"), saved_id(client, 1)
    before = count_rows(database)

    requests = [
        ("GET", f"/api/collections/{their_collection}", "Collection"),
        ("PATCH", f"/api/collections/{their_collection}", "Collection"),
        ("DELETE", f"/api/collections/{their_collection}", "Collection"),
        ("PUT", f"/api/collections/{their_collection}/papers/{my_paper}", "Collection"),
        ("PUT", f"/api/collections/{my_collection}/papers/{their_paper}", "Saved paper"),
        ("DELETE", f"/api/collections/{their_collection}/papers/{their_paper}", "Collection"),
        ("DELETE", f"/api/collections/{my_collection}/papers/{their_paper}", "Saved paper"),
        ("GET", f"/api/collections/{10 ** 30}", "Collection"),
        ("PUT", f"/api/collections/{my_collection}/papers/{2 ** 63}", "Saved paper"),
    ]
    for method, path, what in requests:
        response = client.open(path, method=method, json={"name": "Renamed"}, headers=CSRF)
        assert response.status_code == 404, (method, path)
        assert response.get_json() == {"status": "error", "code": "not_found", "message": f"{what} not found"}
    assert count_rows(database) == before
    assert other.get(f"/api/collections/{their_collection}").get_json()["collection"]["name"] == "Grace's"
    # Each list of saved papers shows only its owner's collections
    client.put(f"/api/collections/{my_collection}/papers/{my_paper}", headers=CSRF)
    for who, paper_id, collection in ((client, my_paper, my_collection), (other, their_paper, their_collection)):
        listed = who.get("/api/saved").get_json()["papers"]
        assert [(p["saved_id"], p["collection_ids"]) for p in listed] == [(paper_id, [collection])]


def test_adding_and_removing_papers_is_idempotent(client, accounts, database):
    sign_in(client, database)
    first, second = saved_id(client, 1), saved_id(client, 2)
    reading, thesis = collection_id(client, "Reading"), collection_id(client, "Thesis")
    for path in (f"/api/collections/{reading}/papers/{first}", f"/api/collections/{reading}/papers/{first}",
                 f"/api/collections/{reading}/papers/{second}", f"/api/collections/{thesis}/papers/{first}"):
        response = client.put(path, headers=CSRF)
        assert response.status_code == 200 and response.get_json() == {"status": "success"}

    body = client.get(f"/api/collections/{reading}").get_json()
    assert body["collection"]["paper_count"] == 2
    assert [p["saved_id"] for p in body["papers"]] == [second, first]  # The most recently added first
    assert body["papers"][1]["collection_ids"] == sorted([reading, thesis])
    saved = {p["saved_id"]: p["collection_ids"] for p in client.get("/api/saved").get_json()["papers"]}
    assert saved == {first: sorted([reading, thesis]), second: [reading]}
    assert client.get(f"/api/saved/{first}").get_json()["saved"]["collection_ids"] == sorted([reading, thesis])
    counts = {c["name"]: c["paper_count"] for c in client.get("/api/collections").get_json()["collections"]}
    assert counts == {"Reading": 2, "Thesis": 1}

    for _ in range(2):
        response = client.delete(f"/api/collections/{reading}/papers/{second}", headers=CSRF)
        assert response.status_code == 200 and response.get_json() == {"status": "success"}
    assert [p["saved_id"] for p in client.get(f"/api/collections/{reading}").get_json()["papers"]] == [first]


def test_unsaving_a_paper_takes_it_out_of_its_collections(client, accounts, database):
    sign_in(client, database)
    first, second = saved_id(client, 1), saved_id(client, 2)
    reading, thesis = collection_id(client, "Reading"), collection_id(client, "Thesis")
    for collection in (reading, thesis):
        client.put(f"/api/collections/{collection}/papers/{first}", headers=CSRF)
    client.put(f"/api/collections/{reading}/papers/{second}", headers=CSRF)

    client.delete(f"/api/saved/{first}", headers=CSRF)
    assert [p["saved_id"] for p in client.get(f"/api/collections/{reading}").get_json()["papers"]] == [second]
    assert client.get(f"/api/collections/{thesis}").get_json()["collection"]["paper_count"] == 0
    # Deleting a collection unsaves nothing
    client.delete(f"/api/collections/{reading}", headers=CSRF)
    assert [p["saved_id"] for p in client.get("/api/saved").get_json()["papers"]] == [second]
    assert count_rows(database)["collection_papers"] == 0


# -- history -----------------------------------------------------------------------------------

def test_history_pages_newest_first(client, accounts, database):
    other, other_id = other_user(database)
    seed_history(database, other_id, 2)
    user_id = sign_in(client, database)
    ids = seed_history(database, user_id, 5)

    page = client.get("/api/history?limit=2").get_json()
    assert [e["id"] for e in page["entries"]] == [ids[4], ids[3]] and page["next_before"] == ids[3]
    page = client.get(f"/api/history?limit=2&before={page['next_before']}").get_json()
    assert [e["id"] for e in page["entries"]] == [ids[2], ids[1]] and page["next_before"] == ids[1]
    page = client.get(f"/api/history?limit=2&before={page['next_before']}").get_json()
    assert [e["id"] for e in page["entries"]] == [ids[0]] and page["next_before"] is None
    assert client.get("/api/history?limit=5").get_json()["next_before"] is None

    page = client.get("/api/history").get_json()  # 50 at a time
    assert [e["id"] for e in page["entries"]] == ids[::-1] and page["next_before"] is None
    entry = page["entries"][-1]
    assert entry == {"id": ids[0], "mode": "search", "query": "query 0", "filters": {}, "result_count": 0,
                     "agent_run_id": None, "created_at": entry["created_at"]}
    assert datetime.fromisoformat(entry["created_at"]).utcoffset() == timedelta(0)


def test_history_pages_hold_up_to_100_entries(client, accounts, database):
    user_id = sign_in(client, database)
    seed_history(database, user_id, 101)
    assert len(client.get("/api/history").get_json()["entries"]) == 50
    page = client.get("/api/history?limit=100").get_json()
    assert len(page["entries"]) == 100 and page["next_before"] is not None


@pytest.mark.parametrize("query", [
    "limit=0", "limit=101", "limit=-1", "limit=1.5", "limit=abc", "limit=", "limit=%C2%B2",
    "before=0", "before=x", "before=-3", f"before={2 ** 63}", "before=99999999999999999999",
])
def test_history_paging_parameters_are_checked(client, accounts, database, query):
    sign_in(client, database)
    response = client.get(f"/api/history?{query}")
    assert response.status_code == 400
    assert response.get_json()["code"] == "validation"
    assert response.get_json()["message"].startswith(query.split("=")[0] + ": must be a whole number")


def test_deleting_history_entries(client, accounts, database):
    other, other_id = other_user(database)
    theirs, = seed_history(database, other_id, 1)
    user_id = sign_in(client, database)
    first, second = seed_history(database, user_id, 2)
    agent_entry, run = seed_run(database, user_id)

    response = client.delete(f"/api/history/{theirs}", headers=CSRF)
    assert response.status_code == 404
    assert response.get_json() == {"status": "error", "code": "not_found", "message": "History entry not found"}
    response = client.delete(f"/api/history/{agent_entry}", headers=CSRF)
    assert response.status_code == 200 and response.get_json() == {"status": "success"}
    assert count_rows(database)["agent_runs"] == 0  # The answer goes with its entry
    assert client.get(f"/api/agent-runs/{run}").status_code == 404
    assert client.delete(f"/api/history/{agent_entry}", headers=CSRF).status_code == 404

    assert client.delete("/api/history", headers=CSRF).get_json() == {"status": "success", "deleted": 2}
    assert entries(client) == []
    assert [e["id"] for e in other.get("/api/history").get_json()["entries"]] == [theirs]


# -- recording searches -----------------------------------------------------------------------

def test_history_keeps_the_filters_that_took_effect():
    options = {"from_year": 2020, "to_year": 2024, "min_citations": 50, "publication_types": ["article", "review"],
               "open_access_only": True, "max_results": 10, "analyze_results": True, "sort": "citations"}
    assert library.filters_from(options) == {"from_year": 2020, "to_year": 2024, "min_citations": 50,
                                             "publication_types": ["article", "review"], "open_access_only": True}
    # Empty, zero and false filters change nothing in a search
    assert library.filters_from({"from_year": None, "to_year": 0, "min_citations": 0, "publication_types": [],
                                 "open_access_only": False}) == {}
    # Only values of the right type
    assert library.filters_from({"from_year": "2020", "to_year": 2024.0, "min_citations": True,
                                 "publication_types": "article", "open_access_only": "true"}) == {}
    assert library.filters_from({"publication_types": ["article", 5, "", "x" * 51, "a", "b", "c", "d", "e"]}) == {
        "publication_types": ["article", "a", "b", "c", "d"]}
    assert library.filters_from({"publication_types": ["x" * 50]}) == {"publication_types": ["x" * 50]}
    # Only years from 1 to 9999 and at most a billion citations
    assert library.filters_from({"from_year": -2020, "to_year": 10 ** 30, "min_citations": 10 ** 9 + 1}) == {}
    assert library.filters_from({"from_year": 1, "to_year": 9999, "min_citations": 10 ** 9}) == {
        "from_year": 1, "to_year": 9999, "min_citations": 10 ** 9}
    assert library.filters_from(None) == library.filters_from(["from_year"]) == {}


def test_a_signed_in_users_searches_go_into_their_history(client, accounts, database, searcher):
    sign_in(client, database)
    options = {"from_year": 2020, "publication_types": ["article"], "open_access_only": True, "max_results": 10}
    response = client.post("/api/search", json={"query": "gnn for drug discovery", "options": options})
    assert response.status_code == 200 and len(response.get_json()["results"]) == 3
    assert searcher.calls[0]["from_year"] == 2020 and searcher.calls[0]["max_results"] == 10
    assert "Set-Cookie" not in response.headers
    entry, = entries(client)
    assert entry == {"id": entry["id"], "mode": "search", "query": "gnn for drug discovery",
                     "filters": {"from_year": 2020, "publication_types": ["article"], "open_access_only": True},
                     "result_count": 3, "agent_run_id": None, "created_at": entry["created_at"]}


def test_repeating_the_newest_search_updates_its_entry(client, accounts, database, searcher, monkeypatch):
    user_id = sign_in(client, database)
    times = iter(datetime(2026, 12, 1, 9, minute, tzinfo=timezone.utc) for minute in range(10))
    monkeypatch.setattr(library, "utcnow", lambda: next(times))

    def search(query, options=None):
        assert client.post("/api/search", json={"query": query, "options": options or {}}).status_code == 200

    search("gnn")
    searcher.result = search_result(5)
    search("gnn", {"max_results": 5})  # Not a filter: the same search
    entry, = entries(client)
    assert (entry["result_count"], entry["created_at"]) == (5, "2026-12-01T09:01:00+00:00")

    search("gnn", {"open_access_only": True})  # Other filters
    search("transformers")
    search("gnn")  # Not the newest any more
    seed_run(database, user_id, query="gnn")  # An agent search of the same query
    search("gnn")
    assert [(e["mode"], e["query"], e["filters"]) for e in entries(client)] == [
        ("search", "gnn", {}), ("agent", "gnn", {}), ("search", "gnn", {}), ("search", "transformers", {}),
        ("search", "gnn", {"open_access_only": True}), ("search", "gnn", {})]


def test_long_queries_are_cut_to_1000_characters(client, accounts, database, searcher):
    sign_in(client, database)
    client.post("/api/search", json={"query": "q" * 1500})
    assert entries(client)[0]["query"] == "q" * 1000


def test_anonymous_searches_are_not_recorded(client, accounts, database, searcher, monkeypatch, caplog):
    def session():
        raise AssertionError("an anonymous search used the database")
    with monkeypatch.context() as patch:
        patch.setattr(accounts.db, "session", session)
        response = client.post("/api/search", json={"query": "gnn"})
    assert response.status_code == 200
    assert "Set-Cookie" not in response.headers
    assert "Could not add the search to the history" not in caplog.text  # It never asked the database
    assert count_rows(database)["search_history"] == 0


@pytest.mark.parametrize("change", ["deleted", "id given to another account"])
def test_a_search_is_recorded_only_into_the_sessions_account(client, accounts, database, searcher, caplog, change):
    user_id = sign_in(client, database)
    if change == "deleted":  # E.g. from another browser
        with database.session() as session:
            session.delete(session.get(User, user_id))
    else:  # E.g. by restoring a backup taken before the account was created
        give_id_to_another_account(database, user_id)

    response = client.post("/api/search", json={"query": "gnn"})
    assert response.status_code == 200
    assert without_response_time(response) == search_result()
    assert "Set-Cookie" not in response.headers  # Recording leaves the session alone
    assert count_rows(database)["search_history"] == 0
    assert "Could not add the search to the history" not in caplog.text  # Nothing failed

    if change != "deleted":
        newcomer = api_server.app.test_client()
        start_session(newcomer, user_id, "github", "2")
        assert newcomer.post("/api/search", json={"query": "transformers"}).status_code == 200
        assert [entry["query"] for entry in entries(newcomer)] == ["transformers"]


def test_without_accounts_searching_never_reads_the_session(client, searcher):
    response = client.post("/api/search", json={"query": "gnn"})
    assert response.status_code == 200
    assert "Cookie" not in response.headers.get("Vary", "") and "Set-Cookie" not in response.headers


@pytest.mark.parametrize("result, status", [
    ({"status": "error", "message": "OpenAlex request failed", "http_status": 502, "results": []}, 502),
    ({"status": "error", "message": "No search terms", "http_status": 422, "results": []}, 422),
    (RuntimeError("searcher bug"), 500),
])
def test_failed_searches_are_not_recorded(client, accounts, database, searcher, result, status):
    sign_in(client, database)
    searcher.result = result
    assert client.post("/api/search", json={"query": "gnn"}).status_code == status
    assert entries(client) == []


def without_response_time(response):
    body = response.get_json()
    body.pop("response_time")
    return body


@pytest.mark.parametrize("failure", ["database down", "bug"])
def test_a_search_answers_the_same_when_recording_fails(client, accounts, database, searcher, monkeypatch, caplog,
                                                        failure):
    sign_in(client, database)
    expected = without_response_time(api_server.app.test_client().post("/api/search", json={"query": "gnn"}))
    if failure == "database down":
        def session():
            raise OperationalError("SELECT", {}, Exception("connection refused"))
        monkeypatch.setattr(accounts.db, "session", session)
    else:
        def broken(options):
            raise RuntimeError("bug")
        monkeypatch.setattr(library, "filters_from", broken)

    response = client.post("/api/search", json={"query": "gnn"})
    assert response.status_code == 200
    assert without_response_time(response) == expected == search_result()
    assert "Could not add the search to the history" in caplog.text
    monkeypatch.undo()
    assert count_rows(database)["search_history"] == 0


# -- saved agent answers ---------------------------------------------------------------------------

def test_a_saved_agent_answer_reopens_for_its_owner_only(client, accounts, database):
    other, other_id = other_user(database)
    _, their_run = seed_run(database, other_id)
    user_id = sign_in(client, database)
    entry, run = seed_run(database, user_id, query="gnn for drug discovery")

    body = client.get(f"/api/agent-runs/{run}").get_json()
    assert body == {"status": "success", "run": {
        "id": run, "created_at": body["run"]["created_at"], "query": "gnn for drug discovery",
        "result": {**STORED_RESULT, "run_id": run}}}
    assert entries(client)[0]["agent_run_id"] == run and entries(client)[0]["id"] == entry
    for missing in (their_run, 999999, 2 ** 63, 10 ** 30):
        response = client.get(f"/api/agent-runs/{missing}")
        assert response.status_code == 404, missing
        assert response.get_json() == {"status": "error", "code": "not_found", "message": "Agent run not found"}
    assert other.get(f"/api/agent-runs/{their_run}").status_code == 200


def account(user_id: int, provider: str = "github", subject: str = "1") -> auth.SessionAccount:
    """The session's account after signing in as this identity, as the agent stream passes it on"""
    return auth.SessionAccount(user_id, auth.identity_hash("k" * 40, provider, subject), "k" * 40)


def test_recording_an_agent_run(database):
    with database.session() as session:
        user = User(provider="github", provider_subject="1", display_name="Ada")
        session.add(user)
        session.flush()
        user_id = user.id
    lone = json.loads('"Broken \\ud835 title"')
    result = {"status": "success", "original_query": "gnn", "results": [{"id": "W1", "title": lone}],
              "agent": {"model": "test-model", "steps": 3, "trace": [{}, {}],
                        "usage": {"prompt_tokens": 300, "completion_tokens": 60, "llm_calls": 3}},
              "metadata": {"total_results": 1, "processing_time": 2.5}, "response_time": 2.75,
              "score": float("nan"), "run_id": 123}
    # Nothing for a session made for another identity (even with this account's id) or another account
    for other in (account(user_id, subject="2"), account(user_id, provider="google"), account(user_id + 1)):
        assert library.record_agent_run(database, other, "gnn", result) is None
    assert count_rows(database)["search_history"] == 0

    run_id = library.record_agent_run(database, account(user_id), "gnn\x00 for drug discovery", result)
    assert isinstance(run_id, int)
    with database.session() as session:
        run = session.get(AgentRun, run_id)
        entry = session.get(SearchHistory, run.search_id)
        assert (entry.user_id, entry.mode, entry.query, entry.filters, entry.result_count) == (
            user_id, "agent", "gnn for drug discovery", {}, 1)
        assert (run.model, run.steps, run.llm_calls, run.prompt_tokens, run.completion_tokens, run.tool_calls,
                run.processing_time) == ("test-model", 3, 3, 300, 60, 2, 2.5)
        assert run.result["results"][0]["title"] == "Broken � title"
        assert run.result["score"] is None and "run_id" not in run.result
        assert iso(run.created_at) == iso(entry.created_at)


def test_a_run_that_cannot_be_saved_never_logs_the_database_password(monkeypatch, caplog):
    url = "postgresql+psycopg://litfinder:s3cret-pw@db.example:5432/litfinder_test"
    db = Database(url)

    def session():
        raise RuntimeError(f"could not connect to {url}")

    monkeypatch.setattr(db, "session", session)
    try:
        assert library.record_agent_run(db, account(1), "gnn", {"status": "success", "results": []}) is None
    finally:
        db.engine.dispose()
    assert "Could not save the agent run: RuntimeError" in caplog.text
    assert "s3cret-pw" not in caplog.text


# -- deleting the account --------------------------------------------------------------------------

def fill_library(client, database, user_id):
    """One of everything, through the API (POST /api/search needs the `searcher` fixture)"""
    paper_id = saved_id(client, 1)
    collection = collection_id(client, "Reading")
    client.put(f"/api/collections/{collection}/papers/{paper_id}", headers=CSRF)
    client.post("/api/search", json={"query": "gnn"})
    seed_run(database, user_id)


def test_deleting_the_account_deletes_its_library(client, accounts, database, searcher):
    other, other_id = other_user(database)
    fill_library(other, database, other_id)
    user_id = sign_in(client, database)
    fill_library(client, database, user_id)
    assert count_rows(database) == {"users": 2, "saved_papers": 2, "collections": 2, "collection_papers": 2,
                                    "search_history": 4, "agent_runs": 2}

    assert client.delete("/api/me", headers=CSRF).status_code == 200
    assert count_rows(database) == {"users": 1, "saved_papers": 1, "collections": 1, "collection_papers": 1,
                                    "search_history": 2, "agent_runs": 1}
    assert client.get("/api/saved").status_code == 401
    assert len(other.get("/api/saved").get_json()["papers"]) == 1
