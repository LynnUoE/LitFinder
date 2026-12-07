"""
The recall service (recall/, in Go) seen from the backend: the fixture that keeps the two
implementations alike, the client, and the fallback to recall in this process.
"""
import json
import os

import pytest
import requests

import retrieval
from conftest import FakeOpenAlex, make_work
from literature_searcher import LiteratureSearcher, create_literature_searcher
from retrieval import RECALL_SEARCHES, RecallServiceError, fuse, recall_remote, title_key

PARITY_PATH = os.path.join(os.path.dirname(__file__), "..", "recall", "testdata", "parity.json")


def test_python_still_gives_what_the_go_tests_expect():
    """recall/fuse_test.go checks Go against this file; this checks the file against Python."""
    with open(PARITY_PATH, encoding="utf-8") as f:
        parity = json.load(f)
    assert len(parity["titles"]) >= 300
    wrong = [(c["title"], title_key(c["title"]), c["key"]) for c in parity["titles"] if title_key(c["title"]) != c["key"]]
    assert wrong == []
    fused = fuse(parity["fuse"]["lists"])
    assert [{"id": w["id"], "_rrf": w["_rrf"]} for w in fused] == parity["fuse"]["expected"]


class FakeService:
    """Stands in for requests.post: records the call and gives one canned answer."""

    def __init__(self, status=200, body=None, error=None):
        self.status, self.body, self.error = status, body, error
        self.calls = []

    def __call__(self, url, json=None, timeout=None):
        self.calls.append({"url": url, "json": json, "timeout": timeout})
        if self.error:
            raise self.error
        response = requests.Response()
        response.status_code = self.status
        response._content = self.body if isinstance(self.body, bytes) else __import__("json").dumps(self.body).encode()
        return response


def test_recall_remote_sends_the_arguments_of_recall(monkeypatch):
    works = [{**make_work(1, "Alpha"), "_rrf": 0.03}, {**make_work(2, "Beta"), "_rrf": 0.01}]
    service = FakeService(body={"works": works, "searches": 3, "failed": [], "cache_hits": 1})
    monkeypatch.setattr(retrieval.requests, "post", service)

    got = recall_remote("http://recall:8090/", ["graph networks"], from_year=2020, min_citations=5,
                        semantic_query="GNNs for molecules")
    assert got == works
    assert service.calls == [{"url": "http://recall:8090/recall", "timeout": (3, 75), "json": {
        "queries": ["graph networks"], "semantic_query": "GNNs for molecules", "from_year": 2020, "to_year": None,
        "min_citations": 5, "per_query": 25, "searches": [list(pair) for pair in RECALL_SEARCHES]}}]


def test_recall_remote_logs_the_searches_that_failed(monkeypatch, caplog):
    failed = [{"query": "q", "sort": "relevance_score:desc", "field": "fulltext", "error": "HTTP 500: oops"}]
    monkeypatch.setattr(retrieval.requests, "post", FakeService(body={"works": [], "failed": failed}))
    with caplog.at_level("WARNING", logger="retrieval"):
        assert recall_remote("http://recall:8090", ["q"]) == []
    assert "Search 'q' (relevance_score:desc, fulltext) failed: HTTP 500: oops" in caplog.text


def test_recall_remote_reports_openalex_failures_as_recall_does(monkeypatch):
    message = "All OpenAlex searches failed: OpenAlex daily request budget exhausted; it resets in 5.0 hours"
    monkeypatch.setattr(retrieval.requests, "post", FakeService(status=502, body={"error": message}))
    with pytest.raises(RuntimeError, match="daily request budget exhausted") as raised:
        recall_remote("http://recall:8090", ["q"])
    assert not isinstance(raised.value, RecallServiceError) and str(raised.value) == message


@pytest.mark.parametrize("service, message", [
    (FakeService(error=requests.exceptions.ConnectionError("refused, with the address in it")), "ConnectionError"),
    (FakeService(error=requests.exceptions.ReadTimeout()), "ReadTimeout"),
    (FakeService(status=502, body=b"<html>Bad Gateway</html>"), "JSONDecodeError"),  # A proxy's page, not the service's
    (FakeService(status=400, body={"error": "per_query must be between 1 and 200"}), "HTTP 400: per_query must be"),
    (FakeService(status=504, body={"error": "recall timed out"}), "HTTP 504: recall timed out"),
    (FakeService(status=200, body={"works": None}), "HTTP 200"),
    (FakeService(status=200, body=["not", "an", "object"]), "unexpected body"),
])
def test_recall_remote_tells_a_broken_service_from_a_failed_search(monkeypatch, service, message):
    monkeypatch.setattr(retrieval.requests, "post", service)
    with pytest.raises(RecallServiceError, match=message):
        recall_remote("http://recall:8090", ["q"])


STRUCTURED = {"research_areas": ["Chemistry"], "expertise": ["alpha"], "search_keywords": ["beta"],
              "search_queries": ["alpha beta"]}


def make_searcher(openalex, url="http://recall:8090"):
    searcher = LiteratureSearcher("test-key", "test@example.com", retrieval_strategy="multi_query",
                                  recall_service_url=url)
    searcher.openalex_client = openalex
    searcher.query_processor.process_query = lambda q: dict(STRUCTURED)
    return searcher


def test_search_recalls_through_the_service(monkeypatch):
    service = FakeService(body={"works": [{**make_work(7, "From the service"), "_rrf": 0.03}], "failed": []})
    monkeypatch.setattr(retrieval.requests, "post", service)
    openalex = FakeOpenAlex([make_work(1, "From this process")])
    result = make_searcher(openalex).search("alpha beta", from_year=2021)

    assert [r["title"] for r in result["results"]] == ["From the service"]
    assert openalex.calls == []  # The service made the OpenAlex requests
    assert service.calls[0]["json"]["queries"] == ["alpha beta"] and service.calls[0]["json"]["from_year"] == 2021


def test_search_falls_back_when_the_service_is_down(monkeypatch):
    monkeypatch.setattr(retrieval.requests, "post", FakeService(error=requests.exceptions.ConnectionError()))
    openalex = FakeOpenAlex([make_work(1, "From this process")])
    searcher = make_searcher(openalex)
    warnings = []
    monkeypatch.setattr(searcher.logger, "warning", warnings.append)
    result = searcher.search("alpha beta")

    assert result["status"] == "success" and [r["title"] for r in result["results"]] == ["From this process"]
    assert len(openalex.calls) == len(RECALL_SEARCHES)
    assert warnings == ["Recall service unavailable (ConnectionError); searching OpenAlex from this process"]


def test_search_does_not_retry_openalex_when_the_service_says_it_failed(monkeypatch):
    monkeypatch.setattr(retrieval.requests, "post",
                        FakeService(status=502, body={"error": "All OpenAlex searches failed: HTTP 503: down"}))
    openalex = FakeOpenAlex([make_work(1)])
    result = make_searcher(openalex).search("alpha beta")
    assert result["status"] == "error" and result["http_status"] == 502
    assert result["message"] == "Error from OpenAlex API: All OpenAlex searches failed: HTTP 503: down"
    assert openalex.calls == []


def test_the_service_is_off_unless_configured(monkeypatch):
    import api_server
    assert api_server.Config.RECALL_SERVICE_URL is None
    monkeypatch.setattr("literature_searcher.create_reranker", lambda spec, llm_client=None: None)
    assert create_literature_searcher("k", "e@example.com").recall_service_url is None
    assert create_literature_searcher("k", "e@example.com", recall_service_url="  ").recall_service_url is None
    configured = create_literature_searcher("k", "e@example.com", recall_service_url=" http://recall:8090 ")
    assert configured.recall_service_url == "http://recall:8090"

    # Without an address nothing is posted anywhere
    def no_post(*args, **kwargs):
        raise AssertionError("the recall service was called")
    monkeypatch.setattr(retrieval.requests, "post", no_post)
    assert make_searcher(FakeOpenAlex([make_work(1)]), url=None).search("alpha beta")["status"] == "success"
