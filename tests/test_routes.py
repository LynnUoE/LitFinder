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


def test_other_paths_fall_back_to_the_page(client):
    response = client.get("/nope/xyz")
    assert response.status_code == 200
    assert response.mimetype == "text/html"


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
