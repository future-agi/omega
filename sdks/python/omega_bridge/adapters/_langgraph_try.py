"""Tries a LangGraph release that is newer than the tested ones, once, when the bridge starts.

A release outside ``_langgraph_versions.RANGES`` turns a thread's state, history, replay, edit and copy off, and pip installs a
new one within days of its release. So the bridge's own functions run on one small graph in a private folder that is removed
afterwards, and the features stay on only when every answer is the expected one. The layout of the saver's tables is checked
on its own (``saver_schema_matches``). Nothing of the project is read or run, no database server is used and nothing is traced.
"""
import asyncio
import contextlib
import io
import operator
import tempfile
from pathlib import Path
from typing import Annotated, TypedDict

from . import _langgraph_versions as versions

SECONDS = 10


class State(TypedDict, total=False):
    steps: Annotated[list, operator.add]
    answer: object


def _graph():
    from langgraph.graph import END, START, StateGraph
    from langgraph.types import interrupt

    builder = StateGraph(State)
    builder.add_node("before", lambda state: {"steps": ["before"]})
    builder.add_node("ask", lambda state: {"steps": ["ask"], "answer": interrupt({"question": "go on?"})})
    builder.add_node("after", lambda state: {"steps": ["after"]})
    for start, end in ((START, "before"), ("before", "ask"), ("ask", "after"), ("after", END)):
        builder.add_edge(start, end)
    return builder.compile()


def _expect(seen, wanted):
    if seen != wanted:
        raise ValueError("Unexpected answer")


async def _last(frames):
    frame = None
    async for frame in frames:
        pass
    return frame


async def _drive(adapter, root):
    graph, asked, done = _graph(), {"question": "go on?"}, {"steps": ["in", "before", "ask", "after"], "answer": ["yes", 1]}
    for name in ("source", "target"):
        (root / name).mkdir(mode=0o700)
    given = {"steps": ["in"]}

    def thread(run, name="source", **extra):
        return {"threadId": name, "runId": run, "dataDir": str(root / name), "contentLane": True, **extra}

    async def history(name="source"):
        return [(row["checkpoint_id"], list(row["next"]), row["values"])
                for row in await adapter.native_history(graph, thread("read", name), limit=20)]

    paused = await _last(adapter.run(graph, given, thread("first")))
    _expect((paused["kind"], paused["value"]), ("interrupt", asked))
    pending = await adapter.native_pending_interrupts(graph, thread("read"))
    [head] = await adapter.native_thread_states(graph, thread("read"), limit=1)
    _expect((head["values"], head["next"], head["checkpoint"]["checkpoint_id"]), ({"steps": ["in", "before"]}, ["ask"], pending["checkpoint_id"]))
    [task] = head["tasks"]
    [question] = task["interrupts"]
    _expect((question["value"], [{"id": question["id"]}]), (asked, pending["interrupts"]))
    _expect(await _last(adapter.run(graph, given, thread("second", resume=["yes", 1]))), {"kind": "final", "output": done})
    _expect((await adapter.native_pending_interrupts(graph, thread("read")))["interrupts"], [])
    rows = await history()
    _expect([(following, values) for _, following, values in rows], [
        ([], done), (["after"], {"steps": ["in", "before", "ask"], "answer": ["yes", 1]}), (["ask"], {"steps": ["in", "before"]}),
        (["before"], given), (["__start__"], {"steps": []})])
    _expect(await _last(adapter.replay(graph, None, thread("third"), checkpoint_id=rows[1][0])), {"kind": "final", "output": done})
    edit = {"__omega_command__": {"update": {"steps": ["edit"]}}}
    await _last(adapter.run(graph, given, thread("fourth", resume=edit)))
    source = await history()
    _expect(source[0][1:], ([], {**done, "steps": [*done["steps"], "edit"]}))
    await asyncio.to_thread(lambda: adapter.copy_thread(graph, source_thread_id="source", target_thread_id="target",
                                                        source_data_dir=str(root / "source"), target_data_dir=str(root / "target")))
    _expect(await history("target"), source)


def works(adapter):
    """Whether every state feature of the bridge gives the expected answer with the installed releases."""
    from langsmith import tracing_context

    versions.TRIED = True  # The functions under trial ask the same gate.
    try:
        with tempfile.TemporaryDirectory(prefix="omega-langgraph-") as folder, tracing_context(enabled=False), \
                contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            asyncio.run(asyncio.wait_for(_drive(adapter, Path(folder)), SECONDS))
    except Exception:
        versions.TRIED = False
    return versions.TRIED
