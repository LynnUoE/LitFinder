"""
Research agent: the LLM decides which literature tools to call (function
calling) and finishes with a structured, grounded answer (Structured Outputs).

Loop:
  1. Send the conversation + tool schemas to the model.
  2. If it returns tool calls, run them (in parallel), append each result as a
     role="tool" message with the matching tool_call_id, and go to 1.
  3. Otherwise its reply is the final AgentAnswer. On the last allowed step we
     set tool_choice="none" so the model has to answer with what it has.

run() can report its progress as it goes: on_event receives run_started, step_started,
llm_finished, tool_started and tool_finished events (the API streams them to the client),
and should_stop lets the caller cancel the run before its next LLM call.

The final answer may only cite papers/authors that tools actually returned;
anything else is dropped and reported in the trace. Each paper also carries
its title, which must match the ID: a reason written for one paper but
attached to another's ID is moved to the paper whose title it names, or
dropped.
"""
import json
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Dict, List, Optional

from openai import APIError, OpenAI
from pydantic import BaseModel, Field, ValidationError

from llm import create_with_schema, parse_reply
from openalex_client import OpenAlexClient
from retrieval import Reranker, title_key
from tools import ToolExecutor, tool_result_json

logger = logging.getLogger("ResearchAgent")

# on_event(name, data): progress events, also called from the tool threads
EventHandler = Callable[[str, Dict], None]

# Longest preview string in a tool_finished event
PREVIEW_CHARS = 160

# The error message of a run that should_stop ended
CANCELLED = "Cancelled"

SYSTEM_PROMPT = """You are a research assistant that finds academic literature using tools backed by OpenAlex.

How to work:
- Break the request into its key concepts and run focused searches of 2-6 key terms. Several narrow searches beat one long query.
- Use sort "relevance" and leave from_year, to_year and min_citations null, unless the request itself asks for a period, recent work or highly cited work.
- If the request is about researchers (who works on X, papers by Y), use search_authors and get_author_papers.
- Judge relevance from titles and abstracts. Use get_paper when an abstract is missing or truncated and the paper looks promising.
- If a search returns papers that are off-topic, rephrase it with other key terms and search again.
- If a tool returns an error, fix the arguments and try again.
- Stop searching once you have enough evidence, usually after 2-4 rounds of tool calls.

Final answer:
- Recommend only papers and authors that appeared in tool results, using their exact IDs. Never invent IDs.
- Recommend only papers whose title or abstract is about the request. Recommending fewer papers is better than including off-topic ones.
- Rank papers by how directly they address the request, not by citation count alone.
- Each reason must say what the paper actually does, based on its title and abstract. Never claim a paper covers something its abstract doesn't mention.
- Abstracts often describe earlier work before the paper's own contribution ("In this paper, we ..."). Describe what this paper proposes or finds, not the claims it cites, which it may refute. If an abstract ends with "..." and your reason depends on the paper's findings, check it with get_paper.
- If you can't say from the abstract how a paper addresses the request, leave it out rather than stretching a connection."""


class SelectedPaper(BaseModel):
    title: str = Field(description="The paper's title exactly as returned by a tool")
    paper_id: str = Field(description="paper_id of that title exactly as returned by a tool, e.g. 'W2741809807'")
    reason: str = Field(description="One or two sentences on why this paper matches the request")


class SelectedAuthor(BaseModel):
    author_id: str = Field(description="author_id exactly as returned by a tool, e.g. 'A5023888391'")
    reason: str = Field(description="Why this researcher is relevant to the request")


class AgentAnswer(BaseModel):
    """Final answer of the research agent"""
    summary: str = Field(description="2-4 sentences on what was found and how it answers the request")
    papers: List[SelectedPaper] = Field(description="Most relevant papers, best first; usually 5-10")
    authors: List[SelectedAuthor] = Field(description="Relevant researchers if the request is about people, otherwise empty")


class ResearchAgent:
    def __init__(
        self,
        llm_client: OpenAI,
        model: str,
        openalex_client: OpenAlexClient,
        format_paper: Callable[[Dict], Dict],
        max_steps: int = 6,
        max_parallel_tools: int = 4,
        reranker: Optional[Reranker] = None,
    ):
        """
        Args:
            llm_client: OpenAI (or OpenAI-compatible) client
            model: Chat model that supports tool calling
            openalex_client: Client the tools query
            format_paper: Turns a raw OpenAlex work into the API's publication dict
            max_steps: Maximum number of LLM calls; the last one must answer
            max_parallel_tools: Maximum tool calls run concurrently
            reranker: Optional reranker for relevance-sorted search_papers results
        """
        self.llm = llm_client
        self.model = model
        self.openalex_client = openalex_client
        self.format_paper = format_paper
        self.max_steps = max_steps
        self.max_parallel_tools = max_parallel_tools
        self.reranker = reranker

    def run(self, query: str, max_steps: Optional[int] = None, *,
            on_event: Optional[EventHandler] = None,
            should_stop: Optional[Callable[[], bool]] = None) -> Dict:
        """
        Args:
            query: The user's request
            max_steps: Maximum number of LLM calls (clamped to 2-10); None uses the default
            on_event: Called as on_event(name, data) with progress events, also from the tool
                threads, so it must be thread-safe. Exceptions it raises are logged and ignored.
            should_stop: Checked before every LLM call; when it returns True the run ends with
                the error CANCELLED ("Cancelled").

        Returns the same dict whether or not on_event is given.
        """
        def emit(name: str, data: Dict) -> None:
            if on_event is None:
                return
            try:
                on_event(name, data)
            except Exception:
                logger.exception(f"Agent event handler failed on {name}")

        start = time.time()
        max_steps = max(2, min(max_steps or self.max_steps, 10))
        executor = ToolExecutor(self.openalex_client, reranker=self.reranker)
        messages: List[Dict] = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": query},
        ]
        trace: List[Dict] = []
        usage = {"prompt_tokens": 0, "completion_tokens": 0, "llm_calls": 0}

        def agent_meta(steps: int) -> Dict:
            return {"model": self.model, "steps": steps, "trace": trace, "usage": usage}

        answer: Optional[AgentAnswer] = None
        emit("run_started", {"model": self.model, "max_steps": max_steps})
        for step in range(1, max_steps + 1):
            if should_stop is not None and should_stop():
                return self._error(query, CANCELLED, agent_meta(step - 1), start)
            is_last_step = step == max_steps
            emit("step_started", {"step": step, "final": is_last_step})
            try:
                response = create_with_schema(
                    self.llm, self.model, messages, AgentAnswer,
                    tools=executor.tool_schemas,
                    tool_choice="none" if is_last_step else "auto",
                )
            except APIError as e:
                logger.error(f"LLM call failed at step {step}: {e}")
                return self._error(query, f"LLM call failed: {e}", agent_meta(step), start)

            usage["llm_calls"] += 1
            if response.usage:
                usage["prompt_tokens"] += response.usage.prompt_tokens
                usage["completion_tokens"] += response.usage.completion_tokens

            message = response.choices[0].message
            wants_tools = bool(message.tool_calls) and not is_last_step
            # A fresh copy of the running totals: the event is serialised later, on another thread
            emit("llm_finished", {"step": step, "tool_calls": len(message.tool_calls) if wants_tools else 0,
                                  "usage": dict(usage)})
            if wants_tools:
                messages.append({
                    "role": "assistant",
                    "content": message.content,
                    "tool_calls": [
                        {"id": c.id, "type": "function",
                         "function": {"name": c.function.name, "arguments": c.function.arguments}}
                        for c in message.tool_calls
                    ],
                })
                # The API requires one role="tool" message per tool_call_id, in any order
                for call, result, duration in self._run_tool_calls(executor, message.tool_calls, step, emit):
                    messages.append({"role": "tool", "tool_call_id": call.id, "content": tool_result_json(result)})
                    trace.append(self._trace_entry(step, call, result, duration))
                continue

            try:
                answer = parse_reply(message, AgentAnswer)
            except (ValidationError, ValueError) as e:
                logger.error(f"Invalid final answer: {e}")
                return self._error(query, f"Model returned an invalid final answer: {e}", agent_meta(step), start)
            break

        return self._build_result(query, answer, executor, agent_meta(step), start)

    # -- helpers -------------------------------------------------------------

    def _run_tool_calls(self, executor: ToolExecutor, calls, step: int = 0,
                        emit: Optional[EventHandler] = None) -> List:
        """
        Run a turn's tool calls concurrently; returns (call, result, duration_ms) in call order.
        tool_started and tool_finished events are emitted from the threads that run the calls,
        so tool_finished events arrive in the order the calls finish.
        """
        emit = emit or (lambda name, data: None)

        def run_one(call):
            emit("tool_started", {"step": step, "call_id": call.id, "tool": call.function.name,
                                  "arguments": self._parse_arguments(call)})
            t = time.time()
            result = executor.execute(call.function.name, call.function.arguments)
            duration = int((time.time() - t) * 1000)
            emit("tool_finished", {**self._trace_entry(step, call, result, duration),
                                   "call_id": call.id, "preview": self._preview(result)})
            return call, result, duration

        if len(calls) == 1:
            return [run_one(calls[0])]
        with ThreadPoolExecutor(max_workers=min(len(calls), self.max_parallel_tools)) as pool:
            return list(pool.map(run_one, calls))

    @staticmethod
    def _parse_arguments(call):
        """A tool call's arguments as JSON, or the raw string if they don't parse"""
        try:
            return json.loads(call.function.arguments)
        except (json.JSONDecodeError, TypeError):
            return call.function.arguments

    @classmethod
    def _trace_entry(cls, step: int, call, result: Dict, duration_ms: int) -> Dict:
        arguments = cls._parse_arguments(call)
        if "error" in result:
            summary = f"error: {result['error']}"
        elif "papers" in result:
            summary = f"{len(result['papers'])} papers"
        elif "paper_id" in result:  # get_paper (its details also carry an 'authors' list)
            summary = result.get("title") or result["paper_id"]
        elif "authors" in result:
            summary = f"{len(result['authors'])} authors"
        else:
            summary = "ok"
        return {"step": step, "tool": call.function.name, "arguments": arguments,
                "result": summary, "duration_ms": duration_ms}

    @staticmethod
    def _preview(result: Dict, limit: int = 3) -> List[str]:
        """Up to `limit` titles or names a tool returned, for showing progress; [] on an error"""
        if "error" in result:
            items = []
        elif "papers" in result:
            items = [p.get("title") or p.get("paper_id") for p in result["papers"][:limit]]
        elif "paper_id" in result:  # get_paper, as in _trace_entry
            items = [result.get("title") or result["paper_id"]]
        elif "authors" in result:
            items = [a.get("name") or a.get("author_id") for a in result["authors"][:limit]]
        else:
            items = []
        texts = [str(item) for item in items if item]
        return [t if len(t) <= PREVIEW_CHARS else t[:PREVIEW_CHARS - 1].rstrip() + "…" for t in texts]

    @staticmethod
    def _match_title(paper: SelectedPaper, executor: ToolExecutor) -> Optional[str]:
        """
        The ID of the returned paper this answer entry is about: its own ID if the
        titles agree, else the paper whose title the entry names (the model mixed up
        IDs), else None.
        """
        def same(a: str, b: str) -> bool:
            # The model sometimes shortens a title, e.g. drops the subtitle
            short, full = sorted((a, b), key=len)
            return bool(short) and (short == full or (len(short) >= 20 and full.startswith(short)))

        paper_id = paper.paper_id.strip().replace("https://openalex.org/", "")
        wanted = title_key(paper.title)
        work = executor.seen_papers.get(paper_id)
        if work is not None and same(wanted, title_key(work.get("title") or "")):
            return paper_id
        matches = [pid for pid, w in executor.seen_papers.items() if same(wanted, title_key(w.get("title") or ""))]
        return matches[0] if len(matches) == 1 else None

    def _build_result(self, query: str, answer: AgentAnswer, executor: ToolExecutor,
                      agent: Dict, start: float) -> Dict:
        # Grounding: keep only IDs the tools actually returned, and whose title matches the answer's
        dropped: List[str] = []
        remapped: List[str] = []
        results, seen = [], set()
        for paper in answer.papers:
            given_id = paper.paper_id.strip().replace("https://openalex.org/", "")
            paper_id = self._match_title(paper, executor)
            if paper_id is None:
                dropped.append(given_id)
                continue
            if paper_id != given_id:
                remapped.append(f"{given_id}->{paper_id}")
            if paper_id in seen:
                continue
            seen.add(paper_id)
            publication = self.format_paper(executor.seen_papers[paper_id])
            publication["agent_reason"] = paper.reason
            results.append(publication)

        # Preserve the agent's ranking for clients that sort by relevance_score
        for rank, publication in enumerate(results):
            publication["relevance_score"] = round(1 - rank / max(len(results), 1), 3)

        authors = []
        for author in answer.authors:
            author_id = author.author_id.strip().replace("https://openalex.org/", "")
            if author_id in executor.seen_authors:
                authors.append({**executor.seen_authors[author_id], "reason": author.reason})
            else:
                dropped.append(author_id)

        if dropped:
            logger.warning(f"Dropped IDs not returned by any tool or whose title didn't match: {dropped}")
        if remapped:
            logger.warning(f"Moved reasons to the paper whose title they named: {remapped}")
        agent["dropped_ids"] = dropped
        agent["remapped_ids"] = remapped
        return {
            "status": "success",
            "original_query": query,
            "summary": answer.summary,
            "results": results,
            "authors": authors,
            "agent": agent,
            "metadata": {
                "total_results": len(results),
                "processing_time": round(time.time() - start, 2),
            },
        }

    @staticmethod
    def _error(query: str, message: str, agent: Dict, start: float) -> Dict:
        return {
            "status": "error",
            "message": message,
            "http_status": 502,
            "original_query": query,
            "results": [],
            "agent": agent,
            "metadata": {"total_results": 0, "processing_time": round(time.time() - start, 2)},
        }
