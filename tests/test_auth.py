"""
Sign-in with GitHub and Google (auth.py, oauth.py): the OAuth flow with state and PKCE, the
session cookie, CSRF, /api/me, logout and account deletion, and the account settings.

Both providers are faked (conftest.FakeOAuthHTTP), so nothing here goes online. Tests without the
`accounts` fixture see the app as the tests configure it: no database, no OAuth app and no
SECRET_KEY, so accounts are off.
"""
import logging
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
import requests
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError, OperationalError

import api_server
import auth
import oauth
from conftest import (CSRF, GITHUB_USER_URL, GOOGLE_USER_URL, FakeOAuthHTTP, give_id_to_another_account, sign_in,
                      start_session)
from models import AgentRun, Collection, CollectionPaper, SavedPaper, SearchHistory, User

PUBLIC_URL = "http://localhost:5001"
PROVIDERS = ["github", "google"]
AUTHORIZE = {"github": ("github.com", "/login/oauth/authorize"),
             "google": ("accounts.google.com", "/o/oauth2/v2/auth")}
CLIENT_IDS = {"github": ("gh-id", "gh-secret"), "google": ("g-id", "g-secret")}
USER_URLS = {"github": GITHUB_USER_URL, "google": GOOGLE_USER_URL}


def start_login(client, provider, next_path="/saved"):
    """GET the login endpoint; returns the provider URL it redirects to and that URL's parameters"""
    response = client.get(f"/api/auth/{provider}/login", query_string={"next": next_path})
    assert response.status_code == 302
    location = urlsplit(response.headers["Location"])
    return location, {name: values[0] for name, values in parse_qs(location.query).items()}


def finish_login(client, provider, params, **query):
    """The provider's redirect back to the callback, with a code and the login's state"""
    return client.get(f"/api/auth/{provider}/callback",
                      query_string={"code": "the-code", "state": params["state"], **query})


def users(database):
    with database.session() as session:
        return session.scalars(select(User).order_by(User.id)).all()


def signed_in_user_id(client):
    with client.session_transaction() as session:
        return session.get("uid")


# -- the flow ------------------------------------------------------------------------

@pytest.mark.parametrize("provider", PROVIDERS)
def test_login_sends_the_browser_to_the_provider_with_state_and_pkce(client, accounts, provider):
    location, params = start_login(client, provider)
    assert (location.scheme, location.hostname, location.path) == ("https", *AUTHORIZE[provider])
    assert params["client_id"] == CLIENT_IDS[provider][0]
    assert params["redirect_uri"] == f"{PUBLIC_URL}/api/auth/{provider}/callback"
    assert params["response_type"] == "code"
    assert len(params["state"]) >= 43
    assert params["code_challenge_method"] == "S256" and len(params["code_challenge"]) == 43
    if provider == "github":
        assert "scope" not in params and "prompt" not in params  # The public profile only
    else:
        assert params["scope"] == "openid profile" and params["prompt"] == "select_account"
    assert CLIENT_IDS[provider][1] not in location.geturl()
    with client.session_transaction() as session:
        flow = session["oauth"]
    assert flow["provider"] == provider and flow["state"] == params["state"] and flow["next"] == "/saved"
    assert oauth.pkce_challenge(flow["verifier"]) == params["code_challenge"]
    assert accounts.http.calls == []  # Nothing is sent to the provider until the callback


@pytest.mark.parametrize("provider", PROVIDERS)
def test_callback_signs_in_and_returns_to_next(client, accounts, database, provider):
    _, params = start_login(client, provider, "/results?q=gnn")
    response = finish_login(client, provider, params)
    assert response.status_code == 302
    assert response.headers["Location"] == f"{PUBLIC_URL}/results?q=gnn"

    (method, url, form), (method2, url2, token) = accounts.http.calls
    assert (method, url) == ("POST", accounts.providers[provider].token_url)
    assert form["grant_type"] == "authorization_code" and form["code"] == "the-code"
    assert form["redirect_uri"] == f"{PUBLIC_URL}/api/auth/{provider}/callback"
    assert (form["client_id"], form["client_secret"]) == CLIENT_IDS[provider]
    assert oauth.pkce_challenge(form["code_verifier"]) == params["code_challenge"]
    assert (method2, url2, token) == ("GET", USER_URLS[provider], "gho_fake-access-token")

    [user] = users(database)
    assert (user.provider, user.provider_subject, user.display_name) == (provider, "1", "Ada Lovelace")
    assert user.login == ("ada" if provider == "github" else None)
    assert user.avatar_url.startswith("https://")
    with client.session_transaction() as session:
        assert session["uid"] == user.id and "oauth" not in session and session.permanent
        # The identity is kept as a keyed hash, never as the provider's id itself
        assert session["ident"] == auth.identity_hash("t" * 40, provider, "1") != "1"
        csrf = session["csrf"]
    me = client.get("/api/me").get_json()
    assert me["user"]["id"] == user.id and me["user"]["provider"] == provider
    assert me["csrf_token"] == csrf and len(csrf) >= 43


def test_a_callback_cannot_be_replayed(client, accounts):
    _, params = start_login(client, "github")
    assert finish_login(client, "github", params).headers["Location"] == f"{PUBLIC_URL}/saved"
    response = finish_login(client, "github", params)
    assert response.headers["Location"] == f"{PUBLIC_URL}/?auth_error=expired"
    assert len(accounts.http.calls) == 2  # Only the first callback reached the provider


def test_signing_in_again_reuses_the_account_and_refreshes_the_profile(client, accounts, database):
    _, params = start_login(client, "github")
    finish_login(client, "github", params)
    [first] = users(database)
    long_ago = datetime(2020, 1, 1, tzinfo=timezone.utc)
    with database.session() as session:
        session.get(User, first.id).last_login_at = long_ago
    accounts.http.users[GITHUB_USER_URL] = {"id": 1, "login": "ada-l", "name": None, "avatar_url": None}

    _, params = start_login(client, "github")
    finish_login(client, "github", params)
    [user] = users(database)
    assert user.id == first.id and signed_in_user_id(client) == first.id
    assert (user.login, user.display_name, user.avatar_url) == ("ada-l", "ada-l", None)
    last_login = user.last_login_at.replace(tzinfo=user.last_login_at.tzinfo or timezone.utc)
    assert last_login > long_ago + timedelta(days=1)


def test_the_same_id_at_github_and_google_is_two_accounts(client, accounts, database):
    for provider in PROVIDERS:
        _, params = start_login(client, provider)
        finish_login(client, provider, params)
    github, google = users(database)
    assert (github.provider, github.provider_subject) == ("github", "1")
    assert (google.provider, google.provider_subject) == ("google", "1")
    assert signed_in_user_id(client) == google.id


def test_two_first_sign_ins_racing_end_in_one_account(client, accounts, database, monkeypatch):
    real_upsert = auth._upsert_user
    attempts = []

    def racing_upsert(db, identity):
        attempts.append(identity.subject)
        if len(attempts) == 1:
            real_upsert(db, identity)  # The other request inserts the row first...
            raise IntegrityError("INSERT INTO users", {}, Exception("duplicate key"))  # ...so this insert fails
        return real_upsert(db, identity)

    monkeypatch.setattr(auth, "_upsert_user", racing_upsert)
    _, params = start_login(client, "github")
    assert finish_login(client, "github", params).headers["Location"] == f"{PUBLIC_URL}/saved"
    [user] = users(database)
    assert attempts == ["1", "1"] and signed_in_user_id(client) == user.id


def test_a_second_login_replaces_the_first(client, accounts):
    _, first = start_login(client, "github")
    _, second = start_login(client, "github")  # Another tab
    assert finish_login(client, "github", first).headers["Location"] == f"{PUBLIC_URL}/?auth_error=state"
    assert accounts.http.calls == []


class NotJSON:
    """A token endpoint answering 200 with an HTML page"""
    status_code = 200

    def json(self):
        raise requests.JSONDecodeError("Expecting value", "<html>", 0)


class FakeRequests:
    """Stands in for the requests module in OAuthHTTP"""

    def __init__(self, response):
        self.response = response
        self.calls = []

    def post(self, url, **kwargs):
        self.calls.append(("POST", url, kwargs))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response

    def get(self, url, **kwargs):
        self.calls.append(("GET", url, kwargs))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


def wrong_state(client, accounts, params):
    return client.get("/api/auth/github/callback", query_string={"code": "the-code", "state": "not-the-state"})


def missing_state(client, accounts, params):
    return client.get("/api/auth/github/callback?code=the-code")


def non_ascii_state(client, accounts, params):
    return client.get("/api/auth/github/callback?code=the-code&state=%C3%A9")


def other_provider(client, accounts, params):
    return finish_login(client, "google", params)


def expired(client, accounts, params):
    with client.session_transaction() as session:
        flow = session["oauth"]
        flow["at"] -= auth.OAUTH_FLOW_TTL + 1
        session["oauth"] = flow
    return finish_login(client, "github", params)


def no_login_first(client, accounts, params):
    with client.session_transaction() as session:
        session.pop("oauth")
    return finish_login(client, "github", params)


def access_denied(client, accounts, params):
    return client.get("/api/auth/github/callback", query_string={"error": "access_denied", "state": params["state"]})


def no_code(client, accounts, params):
    return client.get("/api/auth/github/callback", query_string={"state": params["state"]})


def bad_verification_code(client, accounts, params):
    # GitHub answers a bad or expired code with HTTP 200 and an "error" key
    accounts.http.token = {"error": "bad_verification_code", "error_description": "The code is incorrect"}
    return finish_login(client, "github", params)


def token_not_json(client, accounts, params):
    accounts.http = oauth.OAuthHTTP(session=FakeRequests(NotJSON()))
    return finish_login(client, "github", params)


def provider_unreachable(client, accounts, params):
    accounts.http = oauth.OAuthHTTP(session=FakeRequests(requests.ConnectionError("connection refused")))
    return finish_login(client, "github", params)


def profile_without_id(client, accounts, params):
    accounts.http.users[GITHUB_USER_URL] = {"login": "ada"}
    return finish_login(client, "github", params)


def database_down(client, accounts, params):
    def session():
        raise OperationalError("SELECT", {}, Exception("connection refused"))
    accounts.db = SimpleNamespace(session=session, redact=lambda message: message)
    return finish_login(client, "github", params)


@pytest.mark.parametrize("callback, auth_error, reaches_provider", [
    (wrong_state, "state", False),
    (missing_state, "state", False),
    (non_ascii_state, "state", False),
    (other_provider, "expired", False),
    (expired, "expired", False),
    (no_login_first, "expired", False),
    (access_denied, "denied", False),
    (no_code, "denied", False),
    (bad_verification_code, "provider", True),
    (token_not_json, "provider", True),
    (provider_unreachable, "provider", True),
    (profile_without_id, "provider", True),
    (database_down, "unavailable", True),
])
def test_failed_callbacks_return_to_the_home_page_with_the_reason(client, accounts, database, callback,
                                                                  auth_error, reaches_provider):
    fake = accounts.http
    _, params = start_login(client, "github")
    response = callback(client, accounts, params)
    assert response.status_code == 302
    assert response.headers["Location"] == f"{PUBLIC_URL}/?auth_error={auth_error}"
    calls = fake.calls if accounts.http is fake else accounts.http.session.calls
    assert bool(calls) == reaches_provider
    assert signed_in_user_id(client) is None
    with client.session_transaction() as session:
        assert "oauth" not in session  # The flow is used up either way
    assert users(database) == []


def test_provider_failures_are_logged_without_secrets(client, accounts, caplog):
    caplog.set_level(logging.DEBUG)
    _, params = start_login(client, "github")
    accounts.http.token = {"error": "bad_verification_code"}
    finish_login(client, "github", params)
    _, params = start_login(client, "github")
    accounts.http.token = {"access_token": "gho_fake-access-token"}
    finish_login(client, "github", params)
    assert "Sign-in with github failed: OAuthError: github refused the code: bad_verification_code" in caplog.text
    with client.session_transaction() as session:
        csrf = session["csrf"]
    for secret in ("the-code", "gho_fake-access-token", "gh-secret", params["state"], csrf, "t" * 40):
        assert secret not in caplog.text


def test_database_failures_are_logged_without_the_sql_or_the_users_data(client, accounts, caplog):
    _, params = start_login(client, "github")
    accounts.http.users[GITHUB_USER_URL] = {"id": 4815162342, "login": "ada", "name": "Ada Lovelace"}

    def session():
        raise OperationalError("SELECT users.id FROM users WHERE users.provider_subject = ?",
                               ("github", "4815162342", "Ada Lovelace"), Exception("no such table: users"))
    accounts.db = SimpleNamespace(session=session, redact=lambda message: message)
    assert finish_login(client, "github", params).headers["Location"] == f"{PUBLIC_URL}/?auth_error=unavailable"
    assert "Sign-in with github failed: OperationalError: no such table: users" in caplog.text
    for detail in ("SELECT", "4815162342", "Ada Lovelace", "[parameters"):
        assert detail not in caplog.text


def test_the_dev_server_log_masks_the_callback_code_and_state():
    record = logging.LogRecord("werkzeug", logging.INFO, __file__, 1, '127.0.0.1 - - "%s" %s %s',
                               ("GET /api/auth/github/callback?code=abc123&state=xyz789 HTTP/1.1", "302", "-"),
                               None)
    assert auth.RedactOAuthParams().filter(record)
    line = record.getMessage()
    assert "abc123" not in line and "xyz789" not in line
    assert "/api/auth/github/callback?code=***&state=*** HTTP/1.1" in line


# -- accounts off, and unknown providers ---------------------------------------------

def test_without_accounts_the_auth_endpoints_never_touch_the_session(client):
    # The tests' app: no database, no OAuth app and no SECRET_KEY, so the session is read-only
    assert api_server.app.secret_key is None
    response = client.get("/api/auth/github/callback?code=x&state=y")
    assert response.status_code == 302 and response.headers["Location"] == f"{PUBLIC_URL}/?auth_error=unavailable"
    response = client.get("/api/auth/github/login?next=/saved")
    assert response.status_code == 302 and response.headers["Location"] == "/?auth_error=unavailable"
    response = client.post("/api/auth/logout")
    assert response.status_code == 200 and response.get_json() == {"status": "success"}
    response = client.get("/api/me")
    assert response.get_json() == {"status": "success", "accounts_enabled": False, "providers": [],
                                   "user": None, "csrf_token": None}
    response = client.delete("/api/me")
    assert response.status_code == 503 and response.get_json()["code"] == "accounts_disabled"


@pytest.mark.parametrize("missing", ["db", "providers", "secret_key"])
def test_accounts_need_a_database_a_provider_and_a_secret_key(client, accounts, monkeypatch, missing):
    if missing == "db":
        accounts.db = None
    elif missing == "providers":
        accounts.providers = {}
    else:
        monkeypatch.setitem(api_server.app.config, "SECRET_KEY", None)
    assert client.get("/api/me").get_json()["accounts_enabled"] is False
    assert client.get("/api/auth/github/login").headers["Location"] == "/?auth_error=unavailable"
    assert client.get("/api/auth/github/callback").headers["Location"] == f"{PUBLIC_URL}/?auth_error=unavailable"
    assert client.post("/api/auth/logout").status_code == 200


def test_a_provider_that_is_not_configured_is_unavailable(client, accounts):
    del accounts.providers["google"]
    assert client.get("/api/me").get_json()["providers"] == ["github"]
    assert client.get("/api/auth/google/login").headers["Location"] == "/?auth_error=unavailable"
    assert client.get("/api/auth/google/callback").headers["Location"] == f"{PUBLIC_URL}/?auth_error=unavailable"


@pytest.mark.parametrize("path", ["/api/auth/gitlab/login", "/api/auth/gitlab/callback", "/api/auth/github"])
def test_unknown_providers_are_json_404s(client, accounts, path):
    response = client.get(path)
    assert response.status_code == 404
    assert response.get_json() == {"status": "error", "message": "Resource not found"}


# -- /api/me, logout, deleting the account ---------------------------------------------

def test_me_signed_out_sets_no_cookie(client, accounts):
    response = client.get("/api/me")
    assert response.get_json() == {"status": "success", "accounts_enabled": True, "providers": ["github", "google"],
                                   "user": None, "csrf_token": None}
    assert "Set-Cookie" not in response.headers
    assert response.headers["Cache-Control"] == "no-store"


def test_me_signed_in(client, accounts, database):
    user_id = sign_in(client, database, name="Ada Lovelace")
    body = client.get("/api/me").get_json()
    assert body["csrf_token"] == "csrf-test"
    user = body["user"]
    assert {k: user[k] for k in ("id", "name", "login", "provider", "avatar_url")} == {
        "id": user_id, "name": "Ada Lovelace", "login": "ada lovelace", "provider": "github", "avatar_url": None}
    assert datetime.fromisoformat(user["created_at"]).utcoffset() == timedelta(0)


def test_a_session_whose_account_is_gone_is_cleared(client, accounts, database):
    user_id = sign_in(client, database)
    with database.session() as session:
        session.delete(session.get(User, user_id))  # Deleted from another browser
    response = client.get("/api/me")
    assert response.get_json()["user"] is None
    assert "litfinder_session=;" in response.headers["Set-Cookie"]  # The cookie is removed
    assert signed_in_user_id(client) is None


def test_me_answers_503_when_the_database_is_down(client, accounts, database, monkeypatch):
    sign_in(client, database)

    def session():
        raise OperationalError("SELECT", {}, Exception("connection refused"))
    monkeypatch.setattr(accounts.db, "session", session)
    response = client.get("/api/me")
    assert response.status_code == 503
    assert response.get_json() == {"status": "error", "code": "unavailable",
                                   "message": "Accounts are temporarily unavailable. Please try again later."}


def test_logout_needs_the_csrf_token_and_this_origin(client, accounts, database):
    sign_in(client, database)
    for headers in ({}, {"X-CSRF-Token": "wrong"}, {**CSRF, "Origin": "https://evil.example"},
                    {**CSRF, "Origin": "http://localhost:5173"}, {"X-CSRF-Token": "café"}):
        response = client.post("/api/auth/logout", headers=headers)
        assert response.status_code == 403, headers
        assert response.get_json()["code"] == "csrf"
    assert client.get("/api/me").get_json()["user"] is not None

    response = client.post("/api/auth/logout", headers={**CSRF, "Origin": PUBLIC_URL})
    assert response.status_code == 200 and response.get_json() == {"status": "success"}
    with client.session_transaction() as session:
        assert dict(session) == {}
    assert client.get("/api/me").get_json()["user"] is None


def test_logout_when_signed_out_is_a_no_op(client, accounts):
    response = client.post("/api/auth/logout")
    assert response.status_code == 200 and "Set-Cookie" not in response.headers


def test_a_request_still_running_at_logout_does_not_sign_in_again(client, accounts, database):
    sign_in(client, database)
    # A slow request (say a search in another tab) that was sent with the cookie from before logout
    in_flight = api_server.app.test_client()
    in_flight.set_cookie("litfinder_session", client.get_cookie("litfinder_session").value)
    assert client.post("/api/auth/logout", headers=CSRF).status_code == 200
    for path in ("/api/me", "/api/nope"):
        response = in_flight.get(path)
        # Signed-in answers don't resend the cookie, so a late one can't put the old session back
        assert "Set-Cookie" not in response.headers, path
    assert client.get("/api/me").get_json()["user"] is None


def seed_library(database, user_id):
    """One of everything for a user"""
    with database.session() as session:
        paper = SavedPaper(user_id=user_id, paper_id="W1", snapshot={"id": "W1"})
        collection = Collection(user_id=user_id, name="Reading")
        history = SearchHistory(user_id=user_id, mode="agent", query="gnn", filters={}, result_count=1)
        session.add_all([paper, collection, history])
        session.flush()
        session.add(CollectionPaper(collection_id=collection.id, saved_paper_id=paper.id, user_id=user_id))
        session.add(AgentRun(search_id=history.id, model="m", steps=1, llm_calls=1, prompt_tokens=1,
                             completion_tokens=1, tool_calls=0, processing_time=1.0, result={}))


def count_rows(database):
    with database.session() as session:
        return {model.__tablename__: session.scalar(select(func.count()).select_from(model))
                for model in (User, SavedPaper, Collection, CollectionPaper, SearchHistory, AgentRun)}


def test_deleting_the_account_deletes_everything_in_it(client, accounts, database):
    other = sign_in(api_server.app.test_client(), database, name="Grace", subject="2")
    seed_library(database, other)
    user_id = sign_in(client, database)
    seed_library(database, user_id)

    assert client.delete("/api/me").status_code == 403  # No CSRF token
    assert client.delete("/api/me", headers={**CSRF, "Origin": "https://evil.example"}).status_code == 403
    response = client.delete("/api/me", headers=CSRF)
    assert response.status_code == 200 and response.get_json() == {"status": "success"}
    assert count_rows(database) == {"users": 1, "saved_papers": 1, "collections": 1, "collection_papers": 1,
                                    "search_history": 1, "agent_runs": 1}
    assert [user.id for user in users(database)] == [other]
    assert signed_in_user_id(client) is None
    response = client.delete("/api/me", headers=CSRF)
    assert response.status_code == 401 and response.get_json()["code"] == "unauthenticated"


def test_a_deleted_accounts_id_is_never_given_to_a_new_user(client, accounts, database):
    user_id = sign_in(client, database)
    # Another browser that is still signed in to the same account
    elsewhere = api_server.app.test_client()
    start_session(elsewhere, user_id)
    assert client.delete("/api/me", headers=CSRF).status_code == 200

    newcomer = sign_in(api_server.app.test_client(), database, name="Grace", subject="2")
    assert newcomer != user_id
    # The old cookie names an account that is gone, not the newcomer's
    assert elsewhere.get("/api/me").get_json()["user"] is None
    assert elsewhere.get("/api/saved").status_code == 401


# -- a session signs in only the account it was made for -------------------------------------

def with_cookie(value):
    """A new browser holding this session cookie"""
    browser = api_server.app.test_client()
    browser.set_cookie("litfinder_session", value)
    return browser


def test_a_session_never_signs_in_another_account_given_its_id(client, accounts, database):
    user_id = sign_in(client, database)
    stale = client.get_cookie("litfinder_session").value
    # The database is restored from a backup taken before this account was created, and the next
    # sign-up, Grace, gets its id
    give_id_to_another_account(database, user_id)
    newcomer = api_server.app.test_client()
    start_session(newcomer, user_id, "github", "2")
    seed_library(database, user_id)  # Grace's
    with database.session() as session:
        run_id = session.scalar(select(AgentRun.id))
    before = count_rows(database)

    response = with_cookie(stale).get("/api/me")
    assert response.get_json()["user"] is None and response.get_json()["csrf_token"] is None
    assert "litfinder_session=;" in response.headers["Set-Cookie"]  # The cookie is removed
    for method, path in (("GET", "/api/saved"), ("GET", "/api/collections"), ("GET", "/api/history"),
                         ("GET", f"/api/agent-runs/{run_id}"), ("POST", "/api/saved"), ("POST", "/api/collections"),
                         ("DELETE", "/api/saved"), ("DELETE", "/api/history"), ("DELETE", "/api/me")):
        # The old cookie still carries its CSRF token, so a write gets past the CSRF check
        response = with_cookie(stale).open(path, method=method, headers=CSRF,
                                           json={"paper": {"id": "W9"}, "name": "Mine"})
        assert response.status_code == 401, (method, path)
        assert response.get_json()["code"] == "unauthenticated"
    response = with_cookie(stale).post("/api/auth/logout", headers=CSRF)
    assert response.status_code == 200 and "litfinder_session=;" in response.headers["Set-Cookie"]
    assert count_rows(database) == before

    # Grace's own session works
    me = newcomer.get("/api/me").get_json()
    assert (me["user"]["id"], me["user"]["name"]) == (user_id, "Grace")
    assert [paper["paper_id"] for paper in newcomer.get("/api/saved").get_json()["papers"]] == ["W1"]
    assert newcomer.post("/api/collections", json={"name": "Mine"}, headers=CSRF).status_code == 201


@pytest.mark.parametrize("ident", ["missing", "another account", "the other provider", "another key", "garbage",
                                   "empty", "not text"])
def test_a_session_without_its_accounts_identity_signs_in_nobody(client, accounts, database, ident):
    user_id = sign_in(client, database)  # GitHub account 1
    with client.session_transaction() as session:
        if ident == "missing":  # The user's id alone
            del session["ident"]
        else:
            session["ident"] = {"another account": auth.identity_hash("t" * 40, "github", "2"),
                                "the other provider": auth.identity_hash("t" * 40, "google", "1"),
                                "another key": auth.identity_hash("k" * 40, "github", "1"),
                                "garbage": "0" * 32, "empty": "", "not text": 1}[ident]
    stale = client.get_cookie("litfinder_session").value

    assert with_cookie(stale).get("/api/saved").status_code == 401
    assert with_cookie(stale).post("/api/saved", json={"paper": {"id": "W1"}}, headers=CSRF).status_code == 401
    response = client.get("/api/me")
    assert response.get_json()["user"] is None
    assert "litfinder_session=;" in response.headers["Set-Cookie"]
    assert signed_in_user_id(client) is None
    assert count_rows(database)["saved_papers"] == 0
    with database.session() as session:
        assert session.get(User, user_id) is not None


# -- the session cookie ------------------------------------------------------------------

def cookie_attributes(set_cookie):
    name_value, *attributes = [part.strip() for part in set_cookie.split(";")]
    return name_value.split("=", 1)[0], {a.split("=", 1)[0].lower(): (a.split("=", 1) + [""])[1] for a in attributes}


def test_session_cookie_on_http_is_httponly_and_lax(client, accounts):
    name, attributes = cookie_attributes(client.get("/api/auth/github/login").headers["Set-Cookie"])
    assert name == "litfinder_session"
    assert "httponly" in attributes and attributes["samesite"] == "Lax" and attributes["path"] == "/"
    assert "secure" not in attributes and "domain" not in attributes
    assert "expires" not in attributes  # Only for this browser session until signed in

    _, params = start_login(client, "github")
    name, attributes = cookie_attributes(finish_login(client, "github", params).headers["Set-Cookie"])
    assert name == "litfinder_session" and "httponly" in attributes
    expires = datetime.strptime(attributes["expires"], "%a, %d %b %Y %H:%M:%S GMT").replace(tzinfo=timezone.utc)
    assert timedelta(days=13) < expires - datetime.now(timezone.utc) <= auth.SESSION_LIFETIME


def test_session_cookie_on_https_is_secure_with_the_host_prefix(client, accounts, monkeypatch):
    for key, value in auth.cookie_settings("https://litfinder.example.com").items():
        monkeypatch.setitem(api_server.app.config, key, value)
    name, attributes = cookie_attributes(client.get("/api/auth/github/login").headers["Set-Cookie"])
    assert name == "__Host-litfinder_session"
    # What browsers require of a __Host- cookie: Secure, Path=/ and no Domain
    assert "secure" in attributes and attributes["path"] == "/" and "domain" not in attributes
    assert "httponly" in attributes and attributes["samesite"] == "Lax"


def test_cookie_settings_follow_public_url():
    for url in ("http://localhost:5001", "http://localhost:5173", "http://127.0.0.1:5001"):
        settings = auth.cookie_settings(url)
        assert settings["SESSION_COOKIE_NAME"] == "litfinder_session" and settings["SESSION_COOKIE_SECURE"] is False
    settings = auth.cookie_settings("https://litfinder.example.com")
    assert settings["SESSION_COOKIE_NAME"] == "__Host-litfinder_session" and settings["SESSION_COOKIE_SECURE"] is True
    assert settings["SESSION_COOKIE_PATH"] == "/" and settings["SESSION_COOKIE_DOMAIN"] is None
    # The tests' app runs with the default PUBLIC_URL
    for key, value in auth.cookie_settings(PUBLIC_URL).items():
        assert api_server.app.config[key] == value
    assert api_server.app.config["MAX_CONTENT_LENGTH"] == 2 * 1024 * 1024


DAY = 24 * 60 * 60


@pytest.fixture
def clock(monkeypatch):
    """A fake time.time(), for the app and for itsdangerous, which signs the cookie and checks its age"""
    now = [time.time()]
    monkeypatch.setattr(time, "time", lambda: now[0])
    return now


def sign_in_with_github(client):
    """Sign in through the whole OAuth flow; returns /api/me's user and CSRF token"""
    _, params = start_login(client, "github")
    finish_login(client, "github", params)
    me = client.get("/api/me").get_json()
    return me["user"], me["csrf_token"]


def test_a_session_ends_14_days_after_sign_in(client, accounts, clock):
    user, _ = sign_in_with_github(client)
    clock[0] += 14 * DAY - 60
    assert client.get("/api/me").get_json()["user"]["id"] == user["id"]
    clock[0] += 120
    assert client.get("/api/me").get_json()["user"] is None


@pytest.mark.parametrize("renewal", ["another sign-in started", "a sign-in that failed"])
def test_nothing_but_signing_in_makes_a_session_last_longer(client, accounts, clock, renewal):
    user, csrf = sign_in_with_github(client)
    clock[0] += 13 * DAY
    # Both write the session (the sign-in flow's state), so Flask signs the cookie again, with the
    # session still in it and a new expiry date
    response = client.get("/api/auth/github/login")
    if renewal == "a sign-in that failed":
        response = finish_login(client, "github", {"state": "not-the-state"})
        assert response.headers["Location"] == f"{PUBLIC_URL}/?auth_error=state"
    assert "Set-Cookie" in response.headers
    assert client.get("/api/me").get_json()["user"]["id"] == user["id"]
    copied = client.get_cookie("litfinder_session").value  # Say, a stolen copy of the cookie

    clock[0] += 2 * DAY  # 15 days after signing in
    response = with_cookie(copied).delete("/api/history", headers={"X-CSRF-Token": csrf})
    assert response.status_code == 401 and response.get_json()["code"] == "unauthenticated"
    response = client.get("/api/me")
    assert response.get_json()["user"] is None
    assert "litfinder_session=;" in response.headers["Set-Cookie"]  # The cookie is removed


def test_signing_in_again_starts_another_14_days(client, accounts, clock):
    sign_in_with_github(client)
    clock[0] += 13 * DAY
    user, _ = sign_in_with_github(client)
    clock[0] += 13 * DAY
    assert client.get("/api/me").get_json()["user"]["id"] == user["id"]


@pytest.mark.parametrize("since", ["missing", "not a number", "a boolean"])
def test_a_session_without_its_sign_in_time_signs_in_nobody(client, accounts, database, since):
    sign_in(client, database)
    with client.session_transaction() as session:
        if since == "missing":
            del session["since"]
        else:
            session["since"] = {"not a number": "2026-12-01", "a boolean": True}[since]
    stale = client.get_cookie("litfinder_session").value
    response = client.get("/api/me")
    assert response.get_json()["user"] is None
    assert "litfinder_session=;" in response.headers["Set-Cookie"]
    assert with_cookie(stale).get("/api/saved").status_code == 401


def test_public_origin_is_what_browsers_send():
    assert auth.public_origin("http://localhost:5173") == "http://localhost:5173"
    assert auth.public_origin("https://LitFinder.Example.com:443") == "https://litfinder.example.com"
    assert auth.public_origin("http://[::1]:5001") == "http://[::1]:5001"


# -- helpers ---------------------------------------------------------------------------

@pytest.mark.parametrize("given, expected, same", [
    ("abc", "abc", True),
    ("abc", "abd", False),
    ("abc", "abcd", False),
    (None, "abc", False),
    ("abc", None, False),
    ("", "", False),
    (None, None, False),
    ("café", "café", True),
    ("café", "cafe", False),
    ("é", "abc", False),
    (b"abc", "abc", False),
])
def test_same_token(given, expected, same):
    assert auth.same_token(given, expected) is same


@pytest.mark.parametrize("value", [
    None, "", "//evil.com", "https://evil.com", "/\\evil.com", "javascript:alert(1)", "/api/me",
    "/results\tq", "/a" * 300, "saved", "/\x7f", "///evil.com",
])
def test_safe_next_refuses_anything_but_a_page_on_this_site(value):
    assert auth.safe_next(value) == "/"


@pytest.mark.parametrize("value", ["/", "/results?q=x", "/paper?id=https://doi.org/10.1/x", "/saved#top"])
def test_safe_next_keeps_pages_on_this_site(value):
    assert auth.safe_next(value) == value


def test_login_ignores_a_next_to_another_site(client, accounts):
    _, params = start_login(client, "github", "https://evil.com/")
    assert finish_login(client, "github", params).headers["Location"] == f"{PUBLIC_URL}/"


VALID = dict(GITHUB_OAUTH_CLIENT_ID="id", GITHUB_OAUTH_CLIENT_SECRET="secret", GOOGLE_OAUTH_CLIENT_ID=None,
             GOOGLE_OAUTH_CLIENT_SECRET=None, DATABASE_URL="postgresql://u:p@db/litfinder", SECRET_KEY="k" * 32,
             PUBLIC_URL="https://litfinder.example.com")


@pytest.mark.parametrize("changes", [
    {},
    {"GITHUB_OAUTH_CLIENT_ID": None, "GITHUB_OAUTH_CLIENT_SECRET": None, "DATABASE_URL": None, "SECRET_KEY": None},
    {"GOOGLE_OAUTH_CLIENT_ID": "gid", "GOOGLE_OAUTH_CLIENT_SECRET": "gsecret"},
    {"PUBLIC_URL": "http://localhost:5173"},
    {"PUBLIC_URL": "http://127.0.0.1:5001"},
    {"PUBLIC_URL": "http://[::1]:5001"},
    {"PUBLIC_URL": "https://3-14-15-92.sslip.io"},
    # Sign-in off: the other settings aren't used, so a site without sign-in starts whatever they are
    {"GITHUB_OAUTH_CLIENT_ID": None, "GITHUB_OAUTH_CLIENT_SECRET": None, "PUBLIC_URL": "http://192.168.1.5:5001"},
    {"GITHUB_OAUTH_CLIENT_ID": None, "GITHUB_OAUTH_CLIENT_SECRET": None,
     "PUBLIC_URL": "https://litfinder.example.com, www.litfinder.example.com", "SECRET_KEY": "short"},
])
def test_valid_account_settings(changes):
    auth.validate_accounts_config(SimpleNamespace(**{**VALID, **changes}))


@pytest.mark.parametrize("changes, message", [
    ({"GITHUB_OAUTH_CLIENT_SECRET": None},
     "Set both GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET, or neither"),
    ({"GITHUB_OAUTH_CLIENT_ID": None},
     "Set both GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET, or neither"),
    ({"GOOGLE_OAUTH_CLIENT_ID": "gid"},
     "Set both GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET, or neither"),
    ({"GOOGLE_OAUTH_CLIENT_SECRET": "gsecret"},
     "Set both GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET, or neither"),
    ({"DATABASE_URL": None}, "Sign-in needs a database: set DATABASE_URL"),
    ({"SECRET_KEY": None}, auth.SECRET_KEY_ERROR),
    ({"SECRET_KEY": "k" * 31}, auth.SECRET_KEY_ERROR),
    ({"PUBLIC_URL": "http://litfinder.example.com"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "https://litfinder.example.com/"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "https://litfinder.example.com/app"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "https://litfinder.example.com?x=1"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "https://litfinder.example.com#x"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "https://user@litfinder.example.com"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "https://litfinder.example.com:99999"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "litfinder.example.com"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": "ftp://litfinder.example.com"}, auth.PUBLIC_URL_ERROR),
    ({"PUBLIC_URL": " https://litfinder.example.com"}, auth.PUBLIC_URL_ERROR),
    # A half-set pair is refused even though sign-in is then off
    ({"GITHUB_OAUTH_CLIENT_SECRET": None, "DATABASE_URL": None, "SECRET_KEY": None, "PUBLIC_URL": "x"},
     "Set both GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET, or neither"),
])
def test_invalid_account_settings(changes, message):
    with pytest.raises(ValueError) as error:
        auth.validate_accounts_config(SimpleNamespace(**{**VALID, **changes}))
    assert str(error.value) == message


def test_startup_checks_the_account_settings(monkeypatch):
    monkeypatch.setattr(api_server.Config, "GITHUB_OAUTH_CLIENT_ID", "id")
    with pytest.raises(ValueError, match="Set both GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET"):
        api_server.Config.validate()
    assert api_server.initialize_app() is False


# -- oauth.py ------------------------------------------------------------------------------

def test_providers_need_both_halves_and_never_show_the_secret():
    providers = oauth.build_providers("gh-id", "gh-secret", "g-id", None)
    assert list(providers) == ["github"]
    assert "gh-secret" not in repr(providers["github"])
    state = auth.AccountsState(None, providers, PUBLIC_URL, FakeOAuthHTTP())
    assert "gh-secret" not in repr(state)
    assert oauth.build_providers(None, None, "", "") == {}


def test_pkce_matches_rfc_7636():
    # The example in RFC 7636, appendix B
    assert oauth.pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") == \
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    verifier, challenge = oauth.new_pkce()
    assert 43 <= len(verifier) <= 128 and oauth.pkce_challenge(verifier) == challenge
    assert oauth.new_pkce()[0] != verifier


def test_oauth_http_sends_json_requests():
    fake = FakeRequests(SimpleNamespace(status_code=200, json=lambda: {"access_token": "t"}))
    http = oauth.OAuthHTTP(session=fake)
    assert http.post_form("https://github.com/login/oauth/access_token", {"code": "c"}) == {"access_token": "t"}
    assert http.get_json("https://api.github.com/user", "t") == {"access_token": "t"}
    (_, _, post), (_, _, get) = fake.calls
    assert post["data"] == {"code": "c"} and post["headers"]["Accept"] == "application/json"
    assert post["timeout"] == (5, 15)
    assert get["headers"]["Authorization"] == "Bearer t" and get["headers"]["User-Agent"] == "LitFinder"


@pytest.mark.parametrize("response, message", [
    (SimpleNamespace(status_code=401, json=lambda: {"error": "invalid_client", "error_description": "secret xyz"}),
     "oauth2.googleapis.com answered HTTP 401: invalid_client"),
    (SimpleNamespace(status_code=400, json=lambda: {"error": "<script>"}),
     "oauth2.googleapis.com answered HTTP 400: unknown"),
    (SimpleNamespace(status_code=502, json=lambda: [1]), "oauth2.googleapis.com answered HTTP 502"),
    (NotJSON(), "oauth2.googleapis.com did not answer with a JSON object"),
    (SimpleNamespace(status_code=200, json=lambda: ["not", "an", "object"]),
     "oauth2.googleapis.com did not answer with a JSON object"),
    (requests.ConnectionError("https://oauth2.googleapis.com/token?code=the-code refused"),
     "Could not reach oauth2.googleapis.com (ConnectionError)"),
])
def test_oauth_http_errors_are_safe_to_log(response, message):
    http = oauth.OAuthHTTP(session=FakeRequests(response))
    with pytest.raises(oauth.OAuthError) as error:
        http.post_form("https://oauth2.googleapis.com/token", {"code": "the-code", "client_secret": "g-secret"})
    assert str(error.value) == message
    assert error.value.__cause__ is None


def test_exchange_code_needs_an_access_token():
    provider = oauth.build_providers("gh-id", "gh-secret", None, None)["github"]
    for answer in ({}, {"access_token": ""}, {"access_token": 5}):
        with pytest.raises(oauth.OAuthError, match="without an access token"):
            oauth.exchange_code(FakeOAuthHTTP(token=answer), provider, "c", "http://x/cb", "v")


@pytest.mark.parametrize("url, kept", [
    ("https://avatars.githubusercontent.com/u/1?v=4", True),
    ("https://lh3.googleusercontent.com/a/x=s96-c", True),
    ("http://avatars.githubusercontent.com/u/1", False),
    ("https://avatars.githubusercontent.com.evil.com/u/1", False),
    ("https://evil.com/googleusercontent.com", False),
    ("https://googleusercontent.com/x", False),
    ("https://user@avatars.githubusercontent.com/u/1", False),
    ("https://avatars.githubusercontent.com:8443/u/1", False),
    ("https://avatars.githubusercontent.com/" + "x" * 500, False),
    ("javascript:alert(1)", False),
    (None, False),
    (42, False),
])
def test_only_avatars_from_github_and_google_are_kept(url, kept):
    assert oauth.safe_avatar(url) == (url if kept else None)


def test_profiles_are_cleaned_up():
    providers = oauth.build_providers("a", "b", "c", "d")
    http = FakeOAuthHTTP(users={
        GITHUB_USER_URL: {"id": 7, "login": "grace", "name": "  ", "avatar_url": "https://evil.com/a.png"},
        GOOGLE_USER_URL: {"sub": "1234", "name": "G" * 300},
    })
    github = oauth.fetch_identity(http, providers["github"], "t")
    assert (github.subject, github.login, github.display_name, github.avatar_url) == ("7", "grace", "grace", None)
    google = oauth.fetch_identity(http, providers["google"], "t")
    assert (google.subject, google.login, google.display_name) == ("1234", None, "G" * 200)
    for profile, provider in (({"id": "7", "login": "x"}, "github"), ({"id": True}, "github"),
                              ({"name": "No sub"}, "google"), ({"sub": ""}, "google")):
        http.users[GITHUB_USER_URL if provider == "github" else GOOGLE_USER_URL] = profile
        with pytest.raises(oauth.OAuthError):
            oauth.fetch_identity(http, providers[provider], "t")
    http.users[GOOGLE_USER_URL] = {"sub": "9"}
    assert oauth.fetch_identity(http, providers["google"], "t").display_name == "Google user"
