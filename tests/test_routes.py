import pytest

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
