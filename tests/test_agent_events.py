"""
The agent's progress events (on_event) and cancellation (should_stop).
"""
import threading

from agent import ResearchAgent

from conftest import FakeLLM, FakeOpenAlex, answer, completion, make_work, tool_call

SEARCH = {"query": "gnn drug discovery", "from_year": None, "to_year": None,
          "min_citations": None, "sort": "relevance", "limit": 5}


def make_agent(llm, openalex=None, max_steps=6):
    return ResearchAgent(llm, "test-model", openalex or FakeOpenAlex(),
                         lambda work: {"id": work["id"], "title": work["title"]}, max_steps=max_steps)


class Recorder:
    """Collects events from any thread, with the thread each one came from"""

    def __init__(self):
        self.lock = threading.Lock()
        self.events = []

    def __call__(self, name, data):
        with self.lock:
            self.events.append((name, data, threading.current_thread()))

    def named(self, name):
        return [data for event, data, _ in self.events if event == name]

    @property
    def names(self):
        return [name for name, _, _ in self.events]


def without_timing(result):
    result = dict(result, metadata=dict(result["metadata"]))
    del result["metadata"]["processing_time"]
    return result


def test_events_follow_the_run_in_order():
    events = Recorder()
    llm = FakeLLM([completion(tool_calls=[tool_call("call_1", "search_papers", SEARCH)]), answer(["W1"])])
    result = make_agent(llm).run("gnn for drug discovery", on_event=events)

    assert events.names == ["run_started", "step_started", "llm_finished", "tool_started", "tool_finished",
                            "step_started", "llm_finished"]
    assert events.named("run_started") == [{"model": "test-model", "max_steps": 6}]
    assert events.named("step_started") == [{"step": 1, "final": False}, {"step": 2, "final": False}]
    first, second = events.named("llm_finished")
    assert first == {"step": 1, "tool_calls": 1,
                     "usage": {"prompt_tokens": 100, "completion_tokens": 20, "llm_calls": 1}}
    assert second == {"step": 2, "tool_calls": 0,
                      "usage": {"prompt_tokens": 200, "completion_tokens": 40, "llm_calls": 2}}
    assert events.named("tool_started") == [
        {"step": 1, "call_id": "call_1", "tool": "search_papers", "arguments": SEARCH}]

    # tool_finished is the trace entry plus the call id and a preview of what the tool found
    finished, = events.named("tool_finished")
    trace_entry, = result["agent"]["trace"]
    assert finished == {**trace_entry, "call_id": "call_1", "preview": ["Paper 1", "Paper 2", "Paper 3"]}
    assert finished is not trace_entry


def test_usage_in_events_is_a_copy():
    events = Recorder()
    llm = FakeLLM([completion(tool_calls=[tool_call("call_1", "search_papers", SEARCH)]), answer(["W1"])])
    result = make_agent(llm).run("gnn", on_event=events)
    first = events.named("llm_finished")[0]["usage"]
    assert first["llm_calls"] == 1 and result["agent"]["usage"]["llm_calls"] == 2


def test_parallel_tool_calls_emit_from_the_tool_threads():
    events = Recorder()
    llm = FakeLLM([
        completion(tool_calls=[
            tool_call("call_a", "search_papers", SEARCH),
            tool_call("call_b", "search_authors", {"name": "Ada", "limit": 2}),
            tool_call("call_c", "get_paper", {"paper_id": "W3"}),
        ]),
        answer(["W3"], authors=["A1"]),
    ])
    result = make_agent(llm).run("who works on gnn", on_event=events)

    started, finished = events.named("tool_started"), events.named("tool_finished")
    assert sorted(e["call_id"] for e in started) == ["call_a", "call_b", "call_c"]
    assert sorted(e["call_id"] for e in finished) == ["call_a", "call_b", "call_c"]
    tool_threads = {thread for name, _, thread in events.events if name.startswith("tool_")}
    assert tool_threads - {threading.main_thread()}

    by_call = {e["call_id"]: e for e in finished}
    assert by_call["call_a"]["preview"] == ["Paper 1", "Paper 2", "Paper 3"]
    assert by_call["call_b"]["preview"] == ["Ada"]
    assert by_call["call_c"]["preview"] == ["Paper 3"]
    # The trace (and the tool messages) keep the call order, whatever order the calls finished in
    assert [t["tool"] for t in result["agent"]["trace"]] == ["search_papers", "search_authors", "get_paper"]


def script():
    return [completion(tool_calls=[tool_call("call_1", "search_papers", SEARCH),
                                   tool_call("call_2", "get_paper", {"paper_id": "W2"})]),
            answer(["W2", "W1"])]


def test_events_do_not_change_the_result():
    with_events = make_agent(FakeLLM(script())).run("gnn", on_event=Recorder())
    without = make_agent(FakeLLM(script())).run("gnn")
    assert without_timing(with_events) == without_timing(without)


def test_a_failing_event_handler_does_not_break_the_run():
    def explode(name, data):
        raise RuntimeError("handler bug")

    result = make_agent(FakeLLM(script())).run("gnn", on_event=explode)
    assert result["status"] == "success"
    assert without_timing(result) == without_timing(make_agent(FakeLLM(script())).run("gnn"))


def test_should_stop_cancels_before_the_next_llm_call():
    events = Recorder()
    llm = FakeLLM(script())
    result = make_agent(llm).run("gnn", on_event=events,
                                 should_stop=lambda: bool(events.named("tool_finished")))

    assert result["status"] == "error" and result["message"] == "Cancelled"
    assert len(llm.requests) == 1
    assert result["agent"]["steps"] == 1 and len(result["agent"]["trace"]) == 2
    assert events.named("step_started") == [{"step": 1, "final": False}]


def test_the_last_step_still_forces_an_answer():
    events = Recorder()
    keep_searching = completion(tool_calls=[tool_call("call_x", "search_papers", SEARCH)])
    llm = FakeLLM([keep_searching, keep_searching, answer(["W1"])])
    result = make_agent(llm, max_steps=3).run("gnn", on_event=events)

    assert [r["tool_choice"] for r in llm.requests] == ["auto", "auto", "none"]
    assert result["status"] == "success"
    assert events.named("step_started")[-1] == {"step": 3, "final": True}
    assert events.named("llm_finished")[-1]["tool_calls"] == 0


def test_preview_rules():
    preview = ResearchAgent._preview
    assert preview({"error": "bad arguments"}) == []
    assert preview({"papers": [{"paper_id": "W1", "title": "A"}, {"paper_id": "W2", "title": None},
                               {"paper_id": "W3", "title": "C"}, {"paper_id": "W4", "title": "D"}]}) == ["A", "W2", "C"]
    assert preview({"paper_id": "W9", "title": None, "authors": ["X"]}) == ["W9"]
    assert preview({"authors": [{"author_id": "A1", "name": "Ada"}]}) == ["Ada"]
    assert preview({"total_matches": 0}) == []
    long = preview({"papers": [{"paper_id": "W1", "title": "x" * 500}]})[0]
    assert len(long) <= 160 and long.endswith("…")


def test_unparseable_arguments_are_passed_through():
    events = Recorder()
    llm = FakeLLM([completion(tool_calls=[tool_call("call_1", "search_papers", "{not json")]), answer(["W1"])])
    make_agent(llm, FakeOpenAlex([make_work(1)])).run("gnn", on_event=events)
    assert events.named("tool_started")[0]["arguments"] == "{not json"
    assert events.named("tool_finished")[0]["preview"] == []
