"""
POST /api/agent-search/stream: the agent's steps as Server-Sent Events, the shared cap on running
agent searches, cancellation when the client goes away, and saving a signed-in user's answers.
"""
import json
import logging
import socket
import ssl
import threading
import time

import httpx2 as httpx
import openai
import pytest
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

import api_server
from agent import ResearchAgent
from models import AgentRun, SearchHistory, User
from usage_limits import HOUR, Limit, UsageLimiter

from conftest import (FakeLLM, FakeOpenAlex, answer, clock_free, completion, give_id_to_another_account, make_work,
                      sign_in, start_session, tool_call)

STREAM = "/api/agent-search/stream"
SEARCH = {"query": "gnn drug discovery", "from_year": None, "to_year": None,
          "min_citations": None, "sort": "relevance", "limit": 5}


def script():
    return [completion(tool_calls=[tool_call("call_1", "search_papers", SEARCH)]), answer(["W2", "W1"])]


def make_agent(llm):
    return ResearchAgent(llm, "test-model", FakeOpenAlex(), lambda w: {"id": w["id"], "title": w["title"]})


@pytest.fixture
def use_agent(monkeypatch):
    """Serve agent searches with a ResearchAgent on a fake LLM (never a real one)"""
    def use(llm):
        monkeypatch.setattr(api_server, "research_agent", make_agent(llm))
        return llm
    return use


@pytest.fixture
def slots(monkeypatch):
    """A fresh cap of 2 agent searches, so a test can check that every slot comes back"""
    semaphore = threading.BoundedSemaphore(2)
    monkeypatch.setattr(api_server, "agent_slots", semaphore)
    return semaphore


def all_free(semaphore, total=2):
    taken = 0
    while semaphore.acquire(blocking=False):
        taken += 1
    for _ in range(taken):
        semaphore.release()
    return taken == total


def parse_sse(body: str):
    """[(event, data)] from an SSE body; comments (heartbeats) are skipped"""
    events = []
    for block in body.split("\n\n"):
        name, data = None, []
        for line in block.split("\n"):
            if line.startswith("event: "):
                name = line[len("event: "):]
            elif line.startswith("data: "):
                data.append(line[len("data: "):])
        if name is not None:
            events.append((name, json.loads("\n".join(data))))
    return events


def test_streams_the_steps_then_the_json_body(client, use_agent, slots):
    use_agent(FakeLLM(script()))
    response = client.post(STREAM, json={"query": "gnn for drug discovery"})

    assert response.status_code == 200
    assert response.headers["Content-Type"] == "text/event-stream; charset=utf-8"
    assert response.headers["Cache-Control"] == "no-cache"
    assert response.headers["X-Accel-Buffering"] == "no"
    assert "Connection" not in response.headers
    body = response.get_data(as_text=True)
    assert body.startswith(": stream opened\n\n")

    events = parse_sse(body)
    assert [name for name, _ in events] == [
        "run_started", "step_started", "llm_finished", "tool_started", "tool_finished",
        "step_started", "llm_finished", "result"]
    assert events[4][1]["preview"] == ["Paper 1", "Paper 2", "Paper 3"]

    # The last event is what POST /api/agent-search returns for the same run, plus run_id
    result = events[-1][1]
    use_agent(FakeLLM(script()))
    plain = client.post("/api/agent-search", json={"query": "gnn for drug discovery"}).get_json()
    assert result["status"] == "success"
    assert set(result) == set(plain) | {"run_id"}
    assert result["run_id"] is None
    assert "response_time" in result and "response_time" in plain
    assert clock_free({k: v for k, v in result.items() if k != "run_id"}) == clock_free(plain)
    assert all_free(slots)


def test_options_reach_the_agent(client, use_agent, slots):
    use_agent(FakeLLM([answer(["W1"])]))
    events = parse_sse(client.post(STREAM, json={"query": "gnn", "options": {"max_steps": 99}}).get_data(as_text=True))
    assert events[0] == ("run_started", {"model": "test-model", "max_steps": 10})


def test_an_llm_failure_ends_with_the_error_body(client, use_agent, slots):
    error = openai.APIConnectionError(request=httpx.Request("POST", "https://fake.test/v1/chat/completions"))
    use_agent(FakeLLM([error]))
    events = parse_sse(client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True))

    name, result = events[-1]
    assert name == "result"
    assert result["status"] == "error" and "LLM call failed" in result["message"]
    assert result["agent"]["model"] == "test-model" and result["agent"]["steps"] == 1
    assert "http_status" not in result
    assert all_free(slots)


def test_an_unexpected_exception_ends_with_a_generic_error(client, use_agent, slots, monkeypatch):
    agent = make_agent(FakeLLM([]))

    def broken_run(*args, **kwargs):
        raise RuntimeError("secret internals")

    monkeypatch.setattr(agent, "run", broken_run)
    monkeypatch.setattr(api_server, "research_agent", agent)
    body = client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True)

    assert parse_sse(body) == [("error", {"status": "error",
                                          "message": "The agent stopped unexpectedly. Please try again."})]
    assert "secret internals" not in body
    assert all_free(slots)


@pytest.mark.parametrize("path", [STREAM, "/api/agent-search"])
@pytest.mark.parametrize("payload, message", [
    ({}, "Missing query parameter"),
    ({"query": "   "}, "Missing query parameter"),
    ({"query": "gnn", "options": {"max_steps": True}}, "options.max_steps must be an integer"),
    ({"query": "gnn", "options": {"max_steps": "3"}}, "options.max_steps must be an integer"),
    ({"query": "gnn", "options": "fast"}, "options must be an object"),
    (["gnn"], "Missing query parameter"),
    ({"query": None}, "Missing query parameter"),
    ({"query": 42}, "query must be text of at most 1000 characters"),
    ({"query": [{"type": "text", "text": "gnn"}]}, "query must be text of at most 1000 characters"),
    ({"query": "x" * 1001}, "query must be text of at most 1000 characters"),
])
def test_invalid_requests_are_json_400s(client, path, payload, message):
    response = client.post(path, json=payload)
    assert response.status_code == 400
    assert response.get_json() == {"status": "error", "message": message}


@pytest.mark.parametrize("path", [STREAM, "/api/agent-search"])
def test_a_query_of_1000_characters_is_accepted(client, use_agent, slots, path):
    llm = use_agent(FakeLLM([answer(["W1"])]))
    query = "gnn " * 250
    response = client.post(path, json={"query": query})
    assert response.status_code == 200
    response.get_data()  # The stream's agent runs on a worker thread: read to the end so it has finished
    assert llm.requests[0]["messages"][-1] == {"role": "user", "content": query}


@pytest.mark.parametrize("path", [STREAM, "/api/agent-search"])
def test_a_body_that_is_not_json_is_a_400(client, path):
    response = client.post(path, data="query=gnn", content_type="application/x-www-form-urlencoded")
    assert response.status_code == 400
    assert response.get_json()["message"] == "Missing query parameter"


def test_the_stream_shares_the_agent_usage_limit(client, monkeypatch):
    limiter = UsageLimiter({"agent": Limit(1, 0)}, labels={"agent": "agent searches"})
    monkeypatch.setattr(api_server, "usage_limiter", limiter)
    limiter.check("agent", "127.0.0.1")  # A JSON agent search used up this client's hour

    response = client.post(STREAM, json={"query": "gnn"}, environ_base={"REMOTE_ADDR": "127.0.0.1"})
    assert response.status_code == 429
    assert response.is_json
    assert response.headers["Retry-After"] == str(HOUR)
    body = response.get_json()
    assert body["code"] == "rate_limited" and body["retry_after"] == HOUR


@pytest.mark.parametrize("path", [STREAM, "/api/agent-search"])
def test_busy_when_every_agent_slot_is_taken(client, use_agent, monkeypatch, path):
    llm = use_agent(FakeLLM(script()))
    full = threading.BoundedSemaphore(1)
    full.acquire()
    monkeypatch.setattr(api_server, "agent_slots", full)

    response = client.post(path, json={"query": "gnn"})
    assert response.status_code == 503
    assert response.headers["Retry-After"] == "30"
    assert response.get_json() == {
        "status": "error", "code": "busy", "retry_after": 30,
        "message": "Too many agent searches are running right now. Please try again in a minute."}
    assert llm.requests == []


def test_the_json_endpoint_gives_its_slot_back(client, use_agent, slots):
    use_agent(FakeLLM(script()))
    assert client.post("/api/agent-search", json={"query": "gnn"}).status_code == 200
    use_agent(FakeLLM([RuntimeError("boom")]))
    assert client.post("/api/agent-search", json={"query": "gnn"}).status_code == 500
    assert all_free(slots)


def stats_change(before):
    return {key: api_server.request_stats[key] - before[key]
            for key in ("total_requests", "successful_requests", "failed_requests")}


def test_no_slot_leaks_when_the_agent_cannot_be_built(client, slots, monkeypatch):
    def broken():
        raise RuntimeError("bad configuration")

    monkeypatch.setattr(api_server, "get_research_agent", broken)
    before = dict(api_server.request_stats)
    response = client.post(STREAM, json={"query": "gnn"})
    assert response.status_code == 500
    assert response.is_json
    assert all_free(slots)
    assert stats_change(before) == {"total_requests": 1, "successful_requests": 0, "failed_requests": 1}


def test_no_slot_leaks_when_the_worker_cannot_start(client, use_agent, slots, monkeypatch):
    llm = use_agent(FakeLLM(script()))

    def cannot_start(self):
        raise RuntimeError("can't start new thread")

    monkeypatch.setattr(threading.Thread, "start", cannot_start)
    before = dict(api_server.request_stats)
    response = client.post(STREAM, json={"query": "gnn"})
    monkeypatch.undo()

    assert response.status_code == 500
    assert response.is_json
    assert llm.requests == []
    assert all_free(slots)
    assert stats_change(before) == {"total_requests": 1, "successful_requests": 0, "failed_requests": 1}


def test_parallel_tool_calls_stream_before_the_result(client, use_agent, slots):
    queries = ["gnn drug discovery", "molecular property prediction", "graph transformers"]
    calls = [tool_call(f"call_{n}", "search_papers", dict(SEARCH, query=q)) for n, q in enumerate(queries, 1)]
    use_agent(FakeLLM([completion(tool_calls=calls), answer(["W1"])]))
    events = parse_sse(client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True))
    names = [name for name, _ in events]

    assert names[:3] == ["run_started", "step_started", "llm_finished"]
    assert events[2][1]["tool_calls"] == 3
    tool_events = events[3:9]
    assert sorted(name for name, _ in tool_events) == ["tool_finished"] * 3 + ["tool_started"] * 3
    for call_id in ("call_1", "call_2", "call_3"):
        started, finished = [i for i, (_, data) in enumerate(tool_events) if data["call_id"] == call_id]
        assert tool_events[started][0] == "tool_started" and tool_events[finished][0] == "tool_finished"
    assert names[9:] == ["step_started", "llm_finished", "result"]
    # The trace in the result keeps the order the model asked for the calls in
    assert [entry["arguments"]["query"] for entry in events[-1][1]["agent"]["trace"]] == queries
    assert all_free(slots)


class BrokenOpenAlex(FakeOpenAlex):
    def search_works(self, query="", **kwargs):
        raise RuntimeError("upstream internals")


def test_an_exception_after_some_events_still_ends_with_the_error(client, slots, monkeypatch):
    agent = ResearchAgent(FakeLLM(script()), "test-model", BrokenOpenAlex(),
                          lambda w: {"id": w["id"], "title": w["title"]})
    monkeypatch.setattr(api_server, "research_agent", agent)
    body = client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True)

    assert parse_sse(body) == [
        ("run_started", {"model": "test-model", "max_steps": 6}),
        ("step_started", {"step": 1, "final": False}),
        ("llm_finished", {"step": 1, "tool_calls": 1,
                          "usage": {"prompt_tokens": 100, "completion_tokens": 20, "llm_calls": 1}}),
        ("tool_started", {"step": 1, "call_id": "call_1", "tool": "search_papers", "arguments": SEARCH}),
        ("error", api_server.AGENT_STREAM_ERROR),
    ]
    assert "upstream internals" not in body
    assert all_free(slots)


def test_text_that_utf8_cannot_encode_still_reaches_the_client(client, slots, monkeypatch):
    # Python's JSON decoder (and so requests' .json()) turns an unpaired \ud835 escape from OpenAlex
    # into a lone surrogate. The stream sends ASCII-only JSON, so it still encodes.
    broken = json.loads('"Broken \\ud835 name"')
    works = [make_work(1), make_work(2, title=json.loads('"Broken \\ud835 title"')), make_work(3)]
    works[0]["authorships"].append({"author": {"display_name": broken}})

    def use_agent():
        monkeypatch.setattr(api_server, "research_agent", ResearchAgent(
            FakeLLM(script()), "test-model", FakeOpenAlex(works),
            lambda w: {"id": w["id"], "title": w["title"],
                       "authors": [a["author"]["display_name"] for a in w["authorships"]]}))

    use_agent()
    body = client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True)
    assert body.isascii()
    events = parse_sse(body)
    assert events[4][1]["preview"][1] == works[1]["title"]
    name, result = events[-1]
    assert name == "result" and result["status"] == "success"

    use_agent()
    plain = client.post("/api/agent-search", json={"query": "gnn"}).get_json()
    assert result["results"] == plain["results"]
    assert broken in result["results"][0]["authors"]  # W1's (W2 is dropped: the answer names it "Paper 2")
    assert all_free(slots)


def test_an_event_that_cannot_be_serialised_ends_the_stream_with_the_error(client, slots, monkeypatch):
    agent = make_agent(FakeLLM([]))

    def odd_run(query, max_steps=None, *, on_event=None, should_stop=None):
        on_event("run_started", {("not", "a", "string"): 1})
        return {"status": "error", "message": "Cancelled", "http_status": 502}

    monkeypatch.setattr(agent, "run", odd_run)
    monkeypatch.setattr(api_server, "research_agent", agent)
    body = client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True)
    for worker in [t for t in threading.enumerate() if t.name == "agent-stream"]:
        worker.join(timeout=5)

    assert parse_sse(body) == [("error", api_server.AGENT_STREAM_ERROR)]
    assert all_free(slots)


def test_openalex_failures_never_reveal_the_api_key(client, slots, monkeypatch):
    import requests
    from urllib.parse import urlencode
    from openalex_client import OpenAlexClient

    def unreachable(method, url, params=None, timeout=None):
        raise requests.exceptions.ConnectionError(
            f"Max retries exceeded with url: /works?{urlencode(params)} (Caused by NewConnectionError())")

    openalex = OpenAlexClient("ops@example.com", api_key="SECRET-KEY", max_retries=1, rate_limit_delay=0)
    openalex.session.request = unreachable
    monkeypatch.setattr(api_server, "research_agent", ResearchAgent(
        FakeLLM([completion(tool_calls=[tool_call("call_1", "search_papers", SEARCH)]), answer([])]),
        "test-model", openalex, lambda w: {"id": w["id"], "title": w["title"]}))
    body = client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True)

    finished, = [data for name, data in parse_sse(body) if name == "tool_finished"]
    assert finished["result"] == "error: OpenAlex search failed: Request to OpenAlex failed (ConnectionError)"
    assert finished["preview"] == []
    assert parse_sse(body)[-1][0] == "result"
    assert "SECRET-KEY" not in body and "example.com" not in body


class SlowLLM(FakeLLM):
    """A FakeLLM whose every call takes `delay` seconds"""

    def __init__(self, responses, delay):
        super().__init__(responses)
        self.delay = delay

    def _create(self, **kwargs):
        time.sleep(self.delay)
        return super()._create(**kwargs)


def test_heartbeats_keep_a_quiet_stream_open(client, use_agent, slots, monkeypatch):
    monkeypatch.setattr(api_server, "STREAM_HEARTBEAT_SECONDS", 0.01)
    use_agent(SlowLLM(script(), delay=0.05))
    body = client.post(STREAM, json={"query": "gnn"}).get_data(as_text=True)

    assert ": ping\n\n" in body
    assert parse_sse(body)[-1][0] == "result"


class GatedLLM(FakeLLM):
    """A FakeLLM whose first call waits until the test opens the gate"""

    def __init__(self, responses):
        super().__init__(responses)
        self.gate = threading.Event()

    def _create(self, **kwargs):
        self.gate.wait(timeout=5)
        return super()._create(**kwargs)


def test_a_client_that_goes_away_stops_the_agent(client, use_agent, slots, caplog):
    # Without the disconnect, the run would make a second LLM call
    caplog.set_level(logging.INFO)
    llm = use_agent(GatedLLM(script()))
    before = dict(api_server.request_stats)
    response = client.post(STREAM, json={"query": "gnn for a private topic"}, buffered=False)
    assert next(iter(response.response)) == b": stream opened\n\n"
    worker, = [t for t in threading.enumerate() if t.name == "agent-stream"]

    response.close()  # What the server does when a write to the client fails
    llm.gate.set()
    worker.join(timeout=5)

    assert not worker.is_alive()
    assert len(llm.requests) == 1
    assert all_free(slots)
    # Leaving is what visitors do: not a failure, and not an error line holding their query
    assert stats_change(before) == {"total_requests": 1, "successful_requests": 0, "failed_requests": 0}
    assert api_server.request_stats["cancelled_requests"] - before["cancelled_requests"] == 1
    assert "Agent search cancelled" in caplog.text
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert "private topic" not in caplog.text


@pytest.fixture
def socket_pair():
    """(server end, client end) of a connected pair of sockets"""
    server_end, client_end = socket.socketpair()
    yield server_end, client_end
    server_end.close()
    client_end.close()


def test_client_gone_tells_a_closed_connection_from_an_open_one(socket_pair):
    server_end, client_end = socket_pair
    assert not api_server.client_gone(server_end)

    client_end.sendall(b"x")
    assert not api_server.client_gone(server_end)  # The client sent more, so it is still there
    assert server_end.recv(1) == b"x"  # Peeking left the byte in place

    client_end.close()
    assert api_server.client_gone(server_end)


def test_client_gone_without_a_connection():
    assert not api_server.client_gone(None)


def test_client_gone_cannot_peek_at_tls(socket_pair):
    server_end, client_end = socket_pair
    tls = ssl.create_default_context().wrap_socket(server_end, server_hostname="litfinder.test",
                                                   do_handshake_on_connect=False)
    client_end.close()
    try:
        assert not api_server.client_gone(tls)  # A failed write still notices this one
    finally:
        tls.close()


class UnpeekableSocket:
    """A readable socket whose recv raises `error`"""

    def __init__(self, sock, error):
        self.sock, self.error = sock, error

    def fileno(self):
        return self.sock.fileno()

    def recv(self, size, flags=0):
        raise self.error


@pytest.mark.parametrize("error, gone", [
    (ValueError("non-zero flags not allowed in calls to recv()"), False),
    (ConnectionResetError(), True),
])
def test_client_gone_when_peeking_fails(socket_pair, error, gone):
    server_end, client_end = socket_pair
    client_end.sendall(b"x")  # Readable, so client_gone peeks
    assert api_server.client_gone(UnpeekableSocket(server_end, error)) is gone


class TakenBytesSocket:
    """A socket that polls as readable, but whose bytes another reader took before the peek"""

    def __init__(self, readable, empty):
        self.readable, self.empty = readable, empty

    def fileno(self):
        return self.readable.fileno()

    def recv(self, size, flags=0):
        return self.empty.recv(size, flags)


def test_client_gone_does_not_block_when_the_bytes_are_gone(socket_pair):
    readable, sender = socket_pair
    sender.sendall(b"x")
    empty, empty_peer = socket.socketpair()  # Blocking, as gunicorn's sockets are
    answers = []
    peek = threading.Thread(target=lambda: answers.append(
        api_server.client_gone(TakenBytesSocket(readable, empty))), daemon=True)
    try:
        peek.start()
        peek.join(timeout=2)
        assert not peek.is_alive(), "client_gone blocked"
        assert answers == [False]
    finally:
        empty_peer.close()  # Ends a blocked peek
        peek.join(timeout=2)
        empty.close()


@pytest.mark.parametrize("key", ["gunicorn.socket", "werkzeug.socket"])
def test_the_agent_stops_as_soon_as_the_connection_closes(client, use_agent, slots, socket_pair, key):
    # No write has to fail first: the stream is not read while the agent works
    server_end, client_end = socket_pair
    llm = use_agent(GatedLLM(script()))
    response = client.post(STREAM, json={"query": "gnn"}, buffered=False, environ_base={key: server_end})
    chunks = iter(response.response)
    assert next(chunks) == b": stream opened\n\n"
    worker, = [t for t in threading.enumerate() if t.name == "agent-stream"]

    client_end.close()  # The client goes away during the first LLM call
    llm.gate.set()
    worker.join(timeout=5)

    assert not worker.is_alive()
    assert len(llm.requests) == 1
    assert all_free(slots)
    events = parse_sse(b"".join(chunks).decode())
    response.close()
    assert [name for name, _ in events] == [
        "run_started", "step_started", "llm_finished", "tool_started", "tool_finished", "result"]
    assert events[-1][1]["status"] == "error" and events[-1][1]["message"] == "Cancelled"


def test_an_open_connection_lets_the_run_finish(client, use_agent, slots, socket_pair):
    server_end, _ = socket_pair
    llm = use_agent(FakeLLM(script()))
    body = client.post(STREAM, json={"query": "gnn"}, environ_base={"gunicorn.socket": server_end})

    assert parse_sse(body.get_data(as_text=True))[-1][1]["status"] == "success"
    assert len(llm.requests) == 2
    assert all_free(slots)


# -- saving a signed-in user's answer ---------------------------------------------------------

def rows(database, model):
    with database.session() as session:
        return session.scalars(select(model).order_by(model.id)).all()


def run_stream(client, query="gnn for drug discovery"):
    """POST the stream, read it to the end; returns (response, events)"""
    response = client.post(STREAM, json={"query": query})
    return response, parse_sse(response.get_data(as_text=True))


def test_a_signed_in_users_answer_is_saved(client, accounts, database, use_agent, slots):
    user_id = sign_in(client, database)
    use_agent(FakeLLM(script()))
    response, events = run_stream(client)
    assert "Set-Cookie" not in response.headers

    name, result = events[-1]
    assert name == "result" and result["status"] == "success"
    run_id = result["run_id"]
    assert isinstance(run_id, int) and not isinstance(run_id, bool)
    entry, = rows(database, SearchHistory)
    assert (entry.user_id, entry.mode, entry.query, entry.filters, entry.result_count) == (
        user_id, "agent", "gnn for drug discovery", {}, len(result["results"]))
    run, = rows(database, AgentRun)
    assert (run.id, run.search_id) == (run_id, entry.id)
    assert (run.model, run.steps, run.llm_calls, run.prompt_tokens, run.completion_tokens, run.tool_calls) == (
        "test-model", 2, 2, 200, 40, 1)
    assert run.processing_time == result["metadata"]["processing_time"]
    # The answer as it was streamed, response_time included, without the run_id
    assert run.result == {key: value for key, value in result.items() if key != "run_id"}

    # It reopens from the history without a new run
    assert client.get("/api/history").get_json()["entries"][0]["agent_run_id"] == run_id
    saved = client.get(f"/api/agent-runs/{run_id}").get_json()["run"]
    assert saved["query"] == "gnn for drug discovery" and saved["result"] == result
    assert all_free(slots)


def test_an_anonymous_answer_is_not_saved(client, accounts, database, use_agent, slots, monkeypatch, caplog):
    def session():
        raise AssertionError("an anonymous search used the database")
    use_agent(FakeLLM(script()))
    with monkeypatch.context() as patch:
        patch.setattr(database, "session", session)
        _, events = run_stream(client)
    name, result = events[-1]
    assert name == "result" and result["status"] == "success" and result["run_id"] is None
    assert "Could not save the agent run" not in caplog.text  # It never asked the database
    assert rows(database, SearchHistory) == [] and rows(database, AgentRun) == []
    assert all_free(slots)


def test_a_failed_run_is_not_saved(client, accounts, database, use_agent, slots):
    sign_in(client, database)
    use_agent(FakeLLM([openai.APIConnectionError(request=httpx.Request("POST", "https://fake.test/v1/chat"))]))
    _, events = run_stream(client)
    name, result = events[-1]
    assert name == "result" and result["status"] == "error" and result["run_id"] is None
    assert rows(database, SearchHistory) == []
    assert all_free(slots)


def test_an_answer_whose_account_is_gone_is_still_delivered(client, accounts, database, use_agent, slots, caplog):
    # The session still names the user (a stale cookie), but the account was deleted elsewhere
    user_id = sign_in(client, database)
    with database.session() as session:
        session.delete(session.get(User, user_id))
    use_agent(FakeLLM(script()))
    _, events = run_stream(client)

    name, result = events[-1]
    assert name == "result" and result["status"] == "success" and result["run_id"] is None
    assert [name for name, _ in events].count("error") == 0
    assert rows(database, SearchHistory) == [] and rows(database, AgentRun) == []
    assert "Could not save the agent run" not in caplog.text  # Nothing failed: there is no account to save to
    assert all_free(slots)


def test_an_answer_is_never_saved_into_another_account_given_the_sessions_id(client, accounts, database,
                                                                             use_agent, slots, caplog):
    # The database was restored from a backup taken before this account was created, and the next
    # sign-up, Grace, got its id
    user_id = sign_in(client, database)
    give_id_to_another_account(database, user_id)
    use_agent(FakeLLM(script()))
    response, events = run_stream(client)

    assert "Set-Cookie" not in response.headers
    name, result = events[-1]
    assert name == "result" and result["status"] == "success" and result["run_id"] is None
    assert rows(database, SearchHistory) == [] and rows(database, AgentRun) == []
    assert "Could not save the agent run" not in caplog.text

    # Grace's own answers are saved
    newcomer = api_server.app.test_client()
    start_session(newcomer, user_id, "github", "2")
    use_agent(FakeLLM(script()))
    _, events = run_stream(newcomer)
    run_id = events[-1][1]["run_id"]
    run, = rows(database, AgentRun)
    entry, = rows(database, SearchHistory)
    assert (run.id, entry.user_id) == (run_id, user_id)
    assert all_free(slots)


def test_an_answer_is_not_saved_if_the_sessions_id_is_given_away_during_the_run(client, accounts, database,
                                                                                use_agent, slots):
    # The worker checks the account when it saves, not only when the request starts
    user_id = sign_in(client, database)
    llm = use_agent(GatedLLM(script()))
    response = client.post(STREAM, json={"query": "gnn"}, buffered=False)
    chunks = iter(response.response)
    assert next(chunks) == b": stream opened\n\n"
    give_id_to_another_account(database, user_id)
    llm.gate.set()
    events = parse_sse(b"".join(chunks).decode())
    response.close()

    name, result = events[-1]
    assert name == "result" and result["status"] == "success" and result["run_id"] is None
    assert rows(database, SearchHistory) == [] and rows(database, AgentRun) == []
    assert all_free(slots)


@pytest.mark.parametrize("failure", [OperationalError("INSERT", {}, Exception("connection refused")),
                                     RuntimeError("bug")])
def test_an_answer_that_cannot_be_saved_is_still_delivered(client, accounts, database, use_agent, slots,
                                                            monkeypatch, caplog, failure):
    sign_in(client, database)

    def session():
        raise failure

    monkeypatch.setattr(database, "session", session)
    use_agent(FakeLLM(script()))
    response, events = run_stream(client)

    assert response.status_code == 200
    name, result = events[-1]
    assert name == "result" and result["status"] == "success" and result["run_id"] is None
    assert f"Could not save the agent run: {type(failure).__name__}" in caplog.text
    assert all_free(slots)


def test_the_worker_saves_after_the_request_has_ended(client, accounts, database, use_agent, slots):
    # The run finishes (and is saved) after the view returned: the worker uses only what it was
    # given, never the request's session
    user_id = sign_in(client, database)
    llm = use_agent(GatedLLM(script()))
    response = client.post(STREAM, json={"query": "gnn"}, buffered=False)
    chunks = iter(response.response)
    assert next(chunks) == b": stream opened\n\n"
    llm.gate.set()
    events = parse_sse(b"".join(chunks).decode())
    response.close()

    run_id = events[-1][1]["run_id"]
    assert isinstance(run_id, int)
    run, = rows(database, AgentRun)
    entry, = rows(database, SearchHistory)
    assert (run.id, entry.user_id) == (run_id, user_id)
    assert all_free(slots)
