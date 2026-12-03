import io

import pytest
from flask import request

import api_server

# /api endpoints that spend no LLM or OpenAlex credit, so they need no usage limit
FREE = {"health_check"}


@pytest.mark.parametrize("path", ["/api/nope", "/api", "/api/", "/api/search", "/api/publication"])
def test_unknown_api_gets_are_json_404s(client, path):
    response = client.get(path)
    assert response.status_code == 404
    assert response.is_json
    assert response.get_json() == {"status": "error", "message": "Resource not found"}


def test_wrong_method_is_a_json_405_with_allow(client):
    response = client.put("/api/search", json={"query": "gnn"})
    assert response.status_code == 405
    assert response.get_json() == {"status": "error", "message": "Method not allowed"}
    assert "POST" in {method.strip() for method in response.headers["Allow"].split(",")}
    # only GETs of unknown /api paths reach the JSON 404; other methods stop at routing
    response = client.post("/api/nope", json={})
    assert response.status_code == 405
    assert response.get_json() == {"status": "error", "message": "Method not allowed"}


@pytest.fixture
def static_dir(tmp_path, monkeypatch):
    """A stand-in frontend build: the HTML shell, one hashed asset and the favicon"""
    (tmp_path / "index.html").write_text('<!DOCTYPE html><div id="root"></div>')
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "app.js").write_text("console.log('app')")
    (tmp_path / "favicon.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
    monkeypatch.setattr(api_server.Config, "STATIC_FOLDER", str(tmp_path))
    return tmp_path


def assert_is_shell(response):
    assert response.status_code == 200
    assert response.mimetype == "text/html"
    assert b'id="root"' in response.data
    assert "no-cache" in response.headers["Cache-Control"]
    assert response.headers["Content-Security-Policy"] == api_server.CONTENT_SECURITY_POLICY


def test_other_paths_fall_back_to_the_page(client, static_dir):
    assert_is_shell(client.get("/nope/xyz"))


@pytest.mark.parametrize("path", ["/", "/results?q=x", "/paper?id=https://doi.org/10.1/x", "/saved"])
def test_client_side_routes_get_the_shell(client, static_dir, path):
    assert_is_shell(client.get(path))


@pytest.mark.parametrize("path", [
    "/index.html/", "/./index.html", "/foo/../index.html", "/assets/../index.html", "/assets/..%2findex.html",
])
def test_other_spellings_of_index_html_keep_the_shell_headers(client, static_dir, path):
    response = client.get(path)
    assert_is_shell(response)
    assert "immutable" not in response.headers["Cache-Control"]


def test_csp_allows_only_this_origins_scripts():
    directives = dict(d.strip().split(" ", 1) for d in api_server.CONTENT_SECURITY_POLICY.split(";"))
    assert directives["script-src"] == "'self'"
    assert directives["connect-src"] == "'self'"
    assert directives["frame-ancestors"] == "'none'"


@pytest.mark.parametrize("old, new", [
    ("/index.html", "/"),
    ("/result.html?q=graph%20neural%20networks&mode=agent", "/results?q=graph%20neural%20networks&mode=agent"),
    ("/publication.html?id=https%3A%2F%2Fdoi.org%2F10.1%2Fx", "/paper?id=https%3A%2F%2Fdoi.org%2F10.1%2Fx"),
    ("/saved.html", "/saved"),
])
def test_old_page_urls_redirect_and_keep_the_query(client, old, new):
    response = client.get(old)
    assert response.status_code == 301
    assert response.headers["Location"] == new


def test_hashed_assets_are_cached_for_good(client, static_dir):
    response = client.get("/assets/app.js")
    assert response.status_code == 200
    assert response.data == b"console.log('app')"
    assert "immutable" in response.headers["Cache-Control"]
    assert "max-age=31536000" in response.headers["Cache-Control"]
    assert "Content-Security-Policy" not in response.headers


@pytest.mark.parametrize("path", ["/assets/x.js", "/assets/sub", "/nope.png", "/js/app.js"])
def test_missing_files_are_404s_not_the_shell(client, static_dir, path):
    response = client.get(path)
    assert response.status_code == 404
    assert b'id="root"' not in response.data


def test_favicon_is_served(client, static_dir):
    response = client.get("/favicon.svg")
    assert response.status_code == 200
    assert response.mimetype == "image/svg+xml"
    assert "immutable" not in response.headers.get("Cache-Control", "")


def test_a_missing_build_says_how_to_build_it(client, tmp_path, monkeypatch):
    monkeypatch.setattr(api_server.Config, "STATIC_FOLDER", str(tmp_path))
    for path in ("/", "/results?q=x"):
        response = client.get(path)
        assert response.status_code == 503
        assert response.mimetype == "text/plain"
        assert "npm --prefix web run build" in response.get_data(as_text=True)


def test_no_flask_static_route():
    assert "static" not in api_server.app.view_functions


def test_publication_ids_may_contain_slashes():
    urls = api_server.app.url_map.bind("x")
    assert urls.match("/api/publication/10.1/x")[0] == "get_publication_details"
    assert urls.match("/api/publication/10.1/x/analyze")[0] == "analyze_publication"
    assert urls.match("/api/publication/https://doi.org/10.1/x") == (
        "get_publication_details", {"publication_id": "https://doi.org/10.1/x"})


def test_limited_endpoints_exist():
    assert set(api_server.LIMITED_ENDPOINTS) <= set(api_server.app.view_functions)


def test_every_api_endpoint_is_limited_or_known_free():
    for rule in api_server.app.url_map.iter_rules():
        if not rule.rule.startswith("/api"):
            continue
        endpoint = rule.endpoint
        assert (endpoint in api_server.LIMITED_ENDPOINTS or endpoint in FREE
                or endpoint.startswith(("auth.", "library."))), f"{rule.rule} ({endpoint}) has no usage limit"


def test_tests_cannot_reach_a_paid_llm():
    # conftest.py replaces the key from backend/.env and points the LLM at a closed local port
    # compared into a bool so a failure never prints the key itself
    key_is_placeholder = api_server.Config.LLM_API_KEY == "test-placeholder"
    assert key_is_placeholder, "a real LLM key reached the tests"
    assert api_server.Config.LLM_BASE_URL == "http://127.0.0.1:9/v1"
    assert api_server.Config.LLM_HEALTH_CHECK is False
    assert api_server.llm_key_check is None
    assert api_server.Config.RERANKER == "none"


def test_tests_never_use_the_configured_database():
    # A DATABASE_URL in backend/.env never reaches the app in tests; the database tests use their own
    assert api_server.Config.DATABASE_URL is None
    assert api_server.db is None and api_server.db_check is None


AUTH_ENDPOINTS = {"auth.me", "auth.delete_me", "auth.login", "auth.callback", "auth.logout"}


def test_account_endpoints_exist_and_spend_nothing():
    assert AUTH_ENDPOINTS <= set(api_server.app.view_functions)
    assert not AUTH_ENDPOINTS & set(api_server.LIMITED_ENDPOINTS)


@pytest.mark.parametrize("method, path, endpoint", [
    ("GET", "/api/me", "auth.me"),
    ("DELETE", "/api/me", "auth.delete_me"),
    ("GET", "/api/auth/github/login", "auth.login"),
    ("GET", "/api/auth/google/login", "auth.login"),
    ("GET", "/api/auth/github/callback", "auth.callback"),
    ("GET", "/api/auth/google/callback", "auth.callback"),
    ("POST", "/api/auth/logout", "auth.logout"),
    ("GET", "/api/auth/gitlab/login", "static_files"),  # Then a JSON 404
])
def test_account_routes(method, path, endpoint):
    assert api_server.app.url_map.bind("x").match(path, method=method)[0] == endpoint


def test_account_routes_answer_other_methods_with_405(client):
    response = client.post("/api/auth/github/login")
    assert response.status_code == 405
    # Like every GET of a POST-only API path, this is a JSON 404
    response = client.get("/api/auth/logout")
    assert response.status_code == 404 and response.is_json
    response = client.put("/api/me")
    assert response.status_code == 405
    assert {"GET", "DELETE"} <= {method.strip() for method in response.headers["Allow"].split(",")}


LIBRARY_ENDPOINTS = {
    "library.list_saved", "library.list_saved_ids", "library.get_saved", "library.save_paper",
    "library.unsave_paper", "library.clear_saved", "library.import_saved", "library.list_collections",
    "library.create_collection", "library.get_collection", "library.rename_collection",
    "library.delete_collection", "library.add_to_collection", "library.remove_from_collection",
    "library.list_history", "library.delete_history_entry", "library.clear_history", "library.get_agent_run",
}


def test_library_endpoints_exist_and_spend_nothing():
    assert LIBRARY_ENDPOINTS == {e for e in api_server.app.view_functions if e.startswith("library.")}
    assert not LIBRARY_ENDPOINTS & set(api_server.LIMITED_ENDPOINTS)


@pytest.mark.parametrize("method, path, endpoint, args", [
    ("GET", "/api/saved", "library.list_saved", {}),
    ("GET", "/api/saved/ids", "library.list_saved_ids", {}),
    ("GET", "/api/saved/3", "library.get_saved", {"saved_id": 3}),
    ("POST", "/api/saved", "library.save_paper", {}),
    ("DELETE", "/api/saved/3", "library.unsave_paper", {"saved_id": 3}),
    ("DELETE", "/api/saved", "library.clear_saved", {}),
    ("POST", "/api/saved/import", "library.import_saved", {}),
    ("GET", "/api/collections", "library.list_collections", {}),
    ("POST", "/api/collections", "library.create_collection", {}),
    ("GET", "/api/collections/4", "library.get_collection", {"collection_id": 4}),
    ("PATCH", "/api/collections/4", "library.rename_collection", {"collection_id": 4}),
    ("DELETE", "/api/collections/4", "library.delete_collection", {"collection_id": 4}),
    ("PUT", "/api/collections/4/papers/3", "library.add_to_collection", {"collection_id": 4, "saved_id": 3}),
    ("DELETE", "/api/collections/4/papers/3", "library.remove_from_collection", {"collection_id": 4, "saved_id": 3}),
    ("GET", "/api/history", "library.list_history", {}),
    ("DELETE", "/api/history/5", "library.delete_history_entry", {"entry_id": 5}),
    ("DELETE", "/api/history", "library.clear_history", {}),
    ("GET", "/api/agent-runs/6", "library.get_agent_run", {"run_id": 6}),
    ("GET", "/api/saved/abc", "static_files", {"path": "api/saved/abc"}),  # Then a JSON 404
])
def test_library_routes(method, path, endpoint, args):
    assert api_server.app.url_map.bind("x").match(path, method=method) == (endpoint, args)


def test_library_routes_answer_other_methods_with_405(client):
    response = client.put("/api/saved")
    assert response.status_code == 405
    assert {"GET", "POST", "DELETE"} <= {method.strip() for method in response.headers["Allow"].split(",")}
    assert client.post("/api/saved/3").status_code == 405
    assert client.get("/api/saved/import").status_code == 404  # A GET of a POST-only path
    assert client.get("/api/saved/abc").get_json() == {"status": "error", "message": "Resource not found"}


@pytest.mark.parametrize("path", ["/api/me", "/api/health_check", "/api/nope", "/api/saved"])
def test_api_answers_are_never_cached(client, path):
    assert client.get(path).headers["Cache-Control"] == "no-store"


def test_the_stream_keeps_its_own_cache_header():
    # no_store_api only fills in a missing Cache-Control
    with api_server.app.test_request_context("/api/agent-search/stream"):
        response = api_server.app.response_class("x", headers={"Cache-Control": "no-cache"})
        assert api_server.no_store_api(response).headers["Cache-Control"] == "no-cache"


def test_pages_are_not_marked_no_store(client, static_dir):
    assert "no-store" not in client.get("/results?q=x").headers["Cache-Control"]
    assert "no-store" not in client.get("/assets/app.js").headers["Cache-Control"]


@pytest.mark.parametrize("path", ["/api/search", "/api/agent-search", "/api/agent-search/stream", "/api/auth/logout",
                                  "/api/saved", "/api/saved/import"])
def test_bodies_over_2_mb_are_json_413s(client, searcher, path):
    body = '{"query": "' + "x" * (2 * 1024 * 1024) + '"}'
    response = client.post(path, data=body, content_type="application/json")
    assert response.status_code == 413
    assert response.get_json() == {"status": "error", "code": "too_large",
                                   "message": "The request body is too large (at most 2 MB)"}


# A chunked body has no Content-Length; gunicorn and the dev server mark its end with wsgi.input_terminated
CHUNKED = {"headers": {"Transfer-Encoding": "chunked", "Content-Type": "application/json"},
           "environ_overrides": {"wsgi.input_terminated": True}}


@pytest.mark.parametrize("path", ["/api/search", "/api/advanced-search", "/api/process-query", "/api/agent-search",
                                  "/api/agent-search/stream", "/api/auth/logout", "/api/saved/import"])
def test_chunked_bodies_over_2_mb_are_json_413s(client, searcher, path):
    body = b'{"query": "' + b"x" * (3 * 1024 * 1024) + b'"}'
    response = client.post(path, input_stream=io.BytesIO(body), **CHUNKED)
    assert response.status_code == 413
    assert response.get_json()["code"] == "too_large"


def test_a_chunked_body_under_the_limit_reaches_the_view():
    with api_server.app.test_request_context("/api/search", method="POST",
                                             input_stream=io.BytesIO(b'{"query": "gnn"}'), **CHUNKED):
        assert request.content_length is None
        assert api_server.reject_large_bodies() is None
        assert request.get_json() == {"query": "gnn"}


@pytest.mark.parametrize("status, code", [(401, "unauthenticated"), (403, "forbidden")])
def test_401_and_403_are_json(status, code):
    with api_server.app.test_request_context("/api/x"):
        from werkzeug.exceptions import default_exceptions
        response = api_server.app.handle_user_exception(default_exceptions[status]())
        response = api_server.app.make_response(response)
    assert response.status_code == status
    assert response.get_json()["code"] == code and response.get_json()["status"] == "error"
