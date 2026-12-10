"""CLOUD-ONLY native replay extension of the real pinned-SDK P4b harness.

Use test_langgraph.py's --bridge-root/--bootstrap/--out arguments. All original
P4b cases run unchanged, then the eleven R23A cases. On BASE each new case fails at
the missing-hook assertion, not independently at its later behavior assertions.
No cases execute on import. This is adapter-local, not Studio/wire acceptance.
"""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
import importlib.metadata
import importlib.util
import inspect
import json
import operator
from pathlib import Path
import sys
import tempfile
from typing import Annotated, TypedDict
import uuid
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "_native_replay_p4b", Path(__file__).with_name("test_langgraph.py"))
p4b = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(p4b)
check = p4b.check
DB = "checkpoints.sqlite3"


class TraceState(TypedDict):
    events: Annotated[list[str], operator.add]


def hooks(ctx):
    adapter = ctx.adapter()
    if not all(callable(getattr(adapter, name, None)) for name in (
            "supports_native_replay", "native_history", "replay")):
        raise p4b.ProductFailure("native_replay_primitive_missing")
    check(inspect.iscoroutinefunction(adapter.native_history))
    check(inspect.isasyncgenfunction(adapter.replay))
    check(adapter.supports_native_replay(ctx.load_project().agent) is True)
    return adapter


def trace_graph(*, interrupted=False, **compile_options):
    from langgraph.graph import END, START, StateGraph
    from langgraph.types import interrupt

    calls = []
    builder = StateGraph(TraceState)
    def node(name):
        def execute(state):
            calls.append((name, list(state["events"])))
            if interrupted and name == "second":
                interrupt("fixture-approval")
            count = sum(label == name for label, _ in calls)
            return {"events": [f"{name}-{count}"]}
        return execute
    for name in ("first", "second", "last"):
        builder.add_node(name, node(name))
    for before, after in ((START, "first"), ("first", "second"),
                          ("second", "last"), ("last", END)):
        builder.add_edge(before, after)
    return builder.compile(**compile_options), calls


async def seed(adapter, graph, state, text="original"):
    frames = await p4b.collect(adapter, graph, {"events": [text]}, state)
    check(p4b.terminal(frames)["output"]["events"] ==
          [text, "first-1", "second-1", "last-1"])


async def snapshots(graph, state):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    thread_id = state["threadId"] if state["threadId"] is not None else state["runId"]
    async with AsyncSqliteSaver.from_conn_string(str(Path(state["dataDir"]) / DB)) as saver:
        bound = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        return [snapshot async for snapshot in bound.aget_state_history(
            {"configurable": {"thread_id": thread_id, "checkpoint_ns": ""}})]


def snapshot_id(snapshot):
    return snapshot.config["configurable"]["checkpoint_id"]


def middle(items):
    selected = [snapshot for snapshot in items if snapshot.next == ("second",)]
    check(len(selected) == 1)
    return snapshot_id(selected[0])


async def history(adapter, graph, state, limit=100):
    try:
        return await adapter.native_history(graph, state, limit=limit)
    except Exception:
        raise p4b.ProductFailure("native_history_failed") from None


async def replay_frames(adapter, graph, state, checkpoint_id, input=None, on_final=None):
    generator = adapter.replay(graph, input, state, checkpoint_id=checkpoint_id)
    check(inspect.isasyncgen(generator))
    frames = []
    try:
        async for frame in generator:
            if frame.get("kind") == "final" and on_final is not None:
                await on_final()
            frames.append(frame)
    except Exception:
        raise p4b.ProductFailure("native_replay_failed") from None
    finally:
        await generator.aclose()
    return frames


async def refused(adapter, graph, state, checkpoint_id, *, code=None):
    frames = []
    generator = adapter.replay(graph, None, state, checkpoint_id=checkpoint_id)
    try:
        try:
            async for frame in generator:
                frames.append(frame)
        except (ValueError, TypeError):
            check(not frames)
        else:
            final = p4b.terminal(frames, "error")
            if code is not None:
                check(final.get("code") == code)
    finally:
        await generator.aclose()


async def history_refused(adapter, graph, state, limit=100):
    try:
        await adapter.native_history(graph, state, limit=limit)
    except (ValueError, TypeError):
        return
    raise p4b.ProductFailure("native_history_refusal_required")


@contextmanager
def observe_sdk():
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.pregel import Pregel
    savers, streams, seen = [], [], set()
    def profile(frame, event, arg):
        if event != "call":
            return
        if frame.f_code is AsyncSqliteSaver.__init__.__code__:
            savers.append(frame.f_locals["self"])
        if frame.f_code is Pregel.astream.__code__ and frame not in seen:
            # Resumptions also emit profile calls, after SDK config normalization.
            seen.add(frame)
            streams.append(json.loads(json.dumps({key: frame.f_locals.get(key) for key in
                            ("input", "config", "stream_mode", "version", "durability")})))
    previous = sys.getprofile()
    try:
        sys.setprofile(profile)
        yield savers, streams
    finally:
        sys.setprofile(previous)


async def assert_closed(savers):
    check(bool(savers))
    for saver in savers:
        try:
            await saver.conn.execute("SELECT 1")
        except ValueError:
            continue
        raise p4b.ProductFailure("native_replay_saver_not_closed")


def case_capability(ctx):
    adapter = hooks(ctx)
    graph = ctx.load_project().agent
    original, channels = dict(graph.__dict__), dict(graph.channels)
    check(adapter.supports_native_replay(object()) is False)
    check(adapter.supports_native_replay(graph) == adapter.supports_thread_copy(graph))
    check(graph.__dict__ == original and all(graph.channels[k] is v for k, v in channels.items()))
    module = p4b.ModuleType("replay_catalog")
    module.agent = graph
    entry = adapter.find(module)[0].entry
    check(entry["interrupts"] is True)
    check(not {"nativeReplay", "nativeHistory", "supports_native_replay", "replay"} & entry.keys())


def case_history(ctx):
    adapter = hooks(ctx)
    async def exercise(directory):
        # A stateless run (no thread id) deletes its own rows when it completes, as a native
        # langgraph-api temporary thread does; so it leaves no history to read.
        stateless, stateless_calls = trace_graph()
        fallback = {**p4b.thread_state(directory), "threadId": None, "runId": "fallback-run"}
        await seed(adapter, stateless, fallback)
        check(len(stateless_calls) == 3)
        check(await snapshots(stateless, fallback) == [])
        check(await history(adapter, stateless, fallback) == [])
        graph, calls = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        expected = await snapshots(graph, state)
        with observe_sdk() as (savers, streams):
            rows = await history(adapter, graph, state)
        await assert_closed(savers)
        check(not streams and len(calls) == 3 and len(rows) == len(expected) > 3)
        check(json.loads(json.dumps(rows, allow_nan=False)) == rows)
        for row, snapshot in zip(rows, expected):
            check(set(row) == {"checkpoint_id", "parent_checkpoint_id", "checkpoint_ns", "next", "values"})
            check(isinstance(row["checkpoint_id"], str) and bool(row["checkpoint_id"]))
            check(row["checkpoint_id"] == snapshot_id(snapshot))
            parent = None if snapshot.parent_config is None else snapshot.parent_config["configurable"]["checkpoint_id"]
            check(row["parent_checkpoint_id"] == parent)
            check(row["checkpoint_ns"] == snapshot.config["configurable"]["checkpoint_ns"] == "")
            check(row["next"] == list(snapshot.next) and row["values"] == snapshot.values)
        ids = {row["checkpoint_id"] for row in rows}
        check(all(row["parent_checkpoint_id"] is None or row["parent_checkpoint_id"] in ids for row in rows))
        check(await history(adapter, graph, state, limit=2) == rows[:2])
        check(await history(adapter, graph, {**state, "threadId": "absent"}) == [])
        for invalid in (0, -1, True, None, "2"):
            await history_refused(adapter, graph, state, limit=invalid)
        messages = Path(directory) / "messages"
        messages.mkdir()
        message_state = p4b.thread_state(messages)
        official = ctx.load_project().agent
        await p4b.collect(adapter, official, p4b.native_input("history-messages"), message_state)
        message_rows = await history(adapter, official, message_state)
        p4b.assert_output(message_rows[0]["values"], "history-messages", 1, ctx.seam)
    with tempfile.TemporaryDirectory(prefix="native-replay-history-") as directory:
        asyncio.run(exercise(directory))


def case_middle(ctx):
    adapter = hooks(ctx)
    async def exercise(directory):
        graph, calls = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        selected = middle(await snapshots(graph, state))
        original, channels = dict(graph.__dict__), graph.channels
        with observe_sdk() as (savers, _):
            frames = await replay_frames(adapter, graph, state, selected,
                                         on_final=lambda: assert_closed(savers))
        check([name for name, _ in calls] == ["first", "second", "last", "second", "last"])
        check(calls[3][1] == ["original", "first-1"])
        check(p4b.terminal(frames)["output"]["events"] ==
              ["original", "first-1", "second-2", "last-2"])
        updates = [frame for frame in frames if frame["kind"] == "update"]
        check([frame["node"] for frame in updates] == ["second", "last"])
        check(all(frame["data"] == {"event": "graph_update"} for frame in updates))
        check(graph.__dict__ == original and graph.channels is channels and graph.checkpointer is None)
        # Early consumer close also releases the SDK stream and saver.
        with observe_sdk() as (savers, _):
            generator = adapter.replay(graph, None, state, checkpoint_id=selected)
            try:
                frame = await anext(generator)
                check(frame["kind"] == "update")
            finally:
                await generator.aclose()
        await assert_closed(savers)
        official = ctx.load_project().agent
        official_state = {**state, "threadId": "message-replay"}
        await p4b.collect(adapter, official, p4b.native_input("replay-messages"), official_state)
        pending = [item for item in await snapshots(official, official_state)
                   if item.next == ("llm_call",)]
        check(len(pending) == 1)
        for content in (True, False):
            with observe_sdk() as (savers, _):
                frames = await replay_frames(adapter, official,
                    {**official_state, "contentLane": content}, snapshot_id(pending[0]),
                    on_final=lambda: assert_closed(savers))
            p4b.assert_output(p4b.terminal(frames)["output"], "replay-messages", 1, ctx.seam)
            messages = [frame["text"] for frame in frames if frame["kind"] == "message"]
            check("".join(messages) == (ctx.seam.expected_reply("replay-messages", 1) if content else ""))
    with tempfile.TemporaryDirectory(prefix="native-replay-middle-") as directory:
        asyncio.run(exercise(directory))


def case_none_input(ctx):
    adapter = hooks(ctx)
    async def exercise(directory):
        graph, calls = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        selected = middle(await snapshots(graph, state))
        state.update(previous={"events": ["omega-previous"]},
                     history=[{"role": "user", "content": "omega-history"}],
                     checkpointId="omega-not-an-sdk-id")
        original = json.dumps(state, sort_keys=True)
        with observe_sdk() as (_, streams):
            frames = await replay_frames(adapter, graph, state, selected,
                                         input={"events": ["must-not-readd-input"]})
        check(bool(streams))
        # A run's configurable also carries the platform run identity (run_id, graph_id and the
        # graph's default assistant_id), as the LangGraph framework page documents.
        for stream in streams:
            configurable = stream["config"]["configurable"]
            check(set(configurable) == {"thread_id", "checkpoint_id", "run_id", "graph_id", "assistant_id"})
            check(configurable["thread_id"] == state["threadId"] and configurable["checkpoint_id"] == selected)
            check(all(isinstance(configurable[key], str) and configurable[key]
                      for key in ("run_id", "graph_id", "assistant_id")))
            check(str(uuid.UUID(configurable["assistant_id"])) == configurable["assistant_id"])
            check({key: value for key, value in stream.items() if key != "config"} == {
                "input": None, "stream_mode": ["messages", "updates", "values", "custom"],
                "version": "v1", "durability": "sync"})
            check(set(stream["config"]) == {"configurable"})
        check(p4b.terminal(frames)["output"]["events"] ==
              ["original", "first-1", "second-2", "last-2"])
        check(calls[3][1] == ["original", "first-1"])
        check(json.dumps(state, sort_keys=True) == original)
    with tempfile.TemporaryDirectory(prefix="native-replay-input-") as directory:
        asyncio.run(exercise(directory))


def case_preserves(ctx):
    adapter = hooks(ctx)
    async def exercise(directory):
        graph, _ = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        before = {snapshot_id(item): item for item in await snapshots(graph, state)}
        selected = middle(list(before.values()))
        await replay_frames(adapter, graph, state, selected)
        branch = {snapshot_id(item): item for item in await snapshots(graph, state)}
        check(before.keys() < branch.keys())
        await replay_frames(adapter, graph, state, selected)
        after = {snapshot_id(item): item for item in await snapshots(graph, state)}
        check(branch.keys() < after.keys())
        for checkpoint_id, item in branch.items():
            saved = after[checkpoint_id]
            check(saved.values == item.values and saved.parent_config == item.parent_config)
        for checkpoint_id, item in before.items():
            check(after[checkpoint_id].values == item.values)
        final_values = [item.values["events"] for item in after.values() if not item.next]
        check(["original", "first-1", "second-1", "last-1"] in final_values)
        check(["original", "first-1", "second-2", "last-2"] in final_values)
        check(["original", "first-1", "second-3", "last-3"] in final_values)
    with tempfile.TemporaryDirectory(prefix="native-replay-preserve-") as directory:
        asyncio.run(exercise(directory))


def case_unknown(ctx):
    adapter = hooks(ctx)
    async def exercise(directory):
        graph, calls = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        before = await history(adapter, graph, state)
        for checkpoint_id in ("unknown-sdk-checkpoint", "omega-checkpoint", "1", "", None, 1):
            with observe_sdk() as (savers, streams):
                await refused(adapter, graph, state, checkpoint_id)
            check(not streams and len(calls) == 3)
            if savers:
                await assert_closed(savers)
        check(await history(adapter, graph, state) == before)
    with tempfile.TemporaryDirectory(prefix="native-replay-unknown-") as directory:
        asyncio.run(exercise(directory))


def case_foreign(ctx):
    adapter = hooks(ctx)
    async def exercise(directory):
        graph, calls = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        selected = middle(await snapshots(graph, state))
        other, other_calls = trace_graph()
        foreign = {**state, "threadId": "foreign-thread"}
        await seed(adapter, other, foreign, "foreign")
        before = await history(adapter, other, foreign)
        with observe_sdk() as (_, streams):
            await refused(adapter, other, foreign, selected)
        check(not streams and len(calls) == len(other_calls) == 3)
        check(await history(adapter, other, foreign) == before)
        isolated = Path(directory) / "isolated"
        isolated.mkdir()
        with observe_sdk() as (_, streams):
            await refused(adapter, graph, {**state, "dataDir": str(isolated)}, selected)
        check(not streams and len(calls) == 3)
    with tempfile.TemporaryDirectory(prefix="native-replay-foreign-") as directory:
        asyncio.run(exercise(directory))


def case_unsupported(ctx):
    adapter = hooks(ctx)
    from langgraph.checkpoint.memory import InMemorySaver
    async def exercise(directory):
        graph, calls = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        selected = middle(await snapshots(graph, state))
        real_version = importlib.metadata.version
        for package in ("langgraph-checkpoint", "langgraph-checkpoint-sqlite"):
            def wrong_version(name):
                return "0.0.0" if name == package else real_version(name)
            with patch("importlib.metadata.version", side_effect=wrong_version):
                check(adapter.supports_native_replay(graph) is False)
                await refused(adapter, graph, state, selected)
                await history_refused(adapter, graph, state)
        with patch("importlib.metadata.version", side_effect=importlib.metadata.PackageNotFoundError):
            check(adapter.supports_native_replay(graph) is False)
            await refused(adapter, graph, state, selected)
            await history_refused(adapter, graph, state)
        # A user's InMemorySaver is replaced by the bridge saver (replay stays on); checkpointer=False promises no persistence.
        other, other_calls = trace_graph(checkpointer=InMemorySaver())
        check(adapter.supports_native_replay(other) is True)
        for configured in (False,):
            other, other_calls = trace_graph(checkpointer=configured)
            check(adapter.supports_native_replay(other) is False)
            await refused(adapter, other, state, selected)
            await history_refused(adapter, other, state)
            check(not other_calls and other.checkpointer is configured)
        for invalid in ({**state, "dataDir": "relative"},
                        {**state, "dataDir": str(Path(directory) / "absent")}):
            await refused(adapter, graph, invalid, selected)
            await history_refused(adapter, graph, invalid)
        linked = Path(directory) / "linked"
        linked.mkdir()
        (linked / DB).symlink_to(Path(directory) / DB)
        await refused(adapter, graph, {**state, "dataDir": str(linked)}, selected)
        await history_refused(adapter, graph, {**state, "dataDir": str(linked)})
        check(len(calls) == 3)
    with tempfile.TemporaryDirectory(prefix="native-replay-unsupported-") as directory:
        asyncio.run(exercise(directory))


def case_nested_resume(ctx):
    adapter = hooks(ctx)
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import END, START, StateGraph
    async def exercise(directory):
        graph, calls = trace_graph()
        state = p4b.thread_state(directory)
        await seed(adapter, graph, state)
        selected = middle(await snapshots(graph, state))
        for resume in ({"approve": True}, {}, False):
            invalid = {**state, "resume": resume}
            await refused(adapter, graph, invalid, selected, code="unsupported_resume")
            await history_refused(adapter, graph, invalid)
        invalid = {**state, "checkpoint_ns": "child:unsupported"}
        await refused(adapter, graph, invalid, selected)
        await history_refused(adapter, graph, invalid)
        check(len(calls) == 3)
        child, child_calls = trace_graph()
        builder = StateGraph(TraceState)
        builder.add_node("child", child)
        builder.add_edge(START, "child")
        builder.add_edge("child", END)
        parent = builder.compile()
        nested_state = {**state, "threadId": "nested"}
        await p4b.collect(adapter, parent, {"events": ["nested-input"]}, nested_state)
        async with AsyncSqliteSaver.from_conn_string(str(Path(directory) / DB)) as saver:
            nested_ids = [item.config["configurable"]["checkpoint_id"] async for item in saver.alist(
                {"configurable": {"thread_id": "nested"}})
                if item.config["configurable"]["checkpoint_ns"]]
        check(bool(nested_ids))
        await refused(adapter, parent, nested_state, nested_ids[0])
        check(len(child_calls) == 3)
        rows = await history(adapter, parent, nested_state)
        check(bool(rows) and all(row["checkpoint_ns"] == "" for row in rows))
        check(not set(nested_ids) & {row["checkpoint_id"] for row in rows})
    with tempfile.TemporaryDirectory(prefix="native-replay-nested-") as directory:
        asyncio.run(exercise(directory))


async def native_paused_replay(options):
    """Native oracle: LangGraph's own astream(None, config at the latest snapshot) of a graph paused at `options`."""
    from langgraph.checkpoint.memory import InMemorySaver
    graph, calls = trace_graph(checkpointer=InMemorySaver(), **options)
    config = {"configurable": {"thread_id": "native-oracle"}}
    async for _ in graph.astream({"events": ["stop"]}, config, stream_mode="updates"):
        pass
    latest = [item async for item in graph.aget_state_history(config)][0]
    count = len(calls)
    chunks = [chunk async for chunk in graph.astream(None, latest.config, stream_mode="updates")]
    paused = [item.value for chunk in chunks for item in chunk.get("__interrupt__", ())]
    return {"interrupts": paused, "calls": len(calls) - count,
            "values": (await graph.aget_state(config)).values}


def case_paused_replay(ctx):
    adapter = hooks(ctx)
    async def exercise(directory):
        state = p4b.thread_state(directory)
        # Replay of a snapshot paused by interrupt() or by interrupt_before runs as native does:
        # the interrupt() pause is reached again, and a compile-time breakpoint runs through.
        for options in ({"interrupted": True}, {"interrupt_before": ["second"]}):
            stopped, stopped_calls = trace_graph(**options)
            stopped_state = {**state, "threadId": "interrupt-" + next(iter(options))}
            frames = await p4b.collect(adapter, stopped, {"events": ["stop"]}, stopped_state)
            expected = "fixture-approval" if options.get("interrupted") else {"breakpoint": "before", "node": "second"}
            check(p4b.terminal(frames, "interrupt") == {"kind": "interrupt", "value": expected})
            latest = (await snapshots(stopped, stopped_state))[0]
            count = len(stopped_calls)
            native = await native_paused_replay(options)
            frames = await replay_frames(adapter, stopped, stopped_state, snapshot_id(latest))
            check(len(stopped_calls) - count == native["calls"])
            if native["interrupts"]:
                check(native["interrupts"] == ["fixture-approval"])
                check(p4b.terminal(frames, "interrupt") == {"kind": "interrupt", "value": native["interrupts"][0]})
            else:
                check(native["values"]["events"] == ["stop", "first-1", "second-1", "last-1"])
                check(p4b.terminal(frames)["output"]["events"] == native["values"]["events"])
    with tempfile.TemporaryDirectory(prefix="native-replay-paused-") as directory:
        asyncio.run(exercise(directory))


def case_run_unchanged(ctx):
    hooks(ctx)
    # Existing real-SDK assertions cover dict-input continuation, channels,
    # messages, finite JSON and closing the saver before publishing final.
    # The new local capability gate must not become a gate on ordinary run.
    with patch("importlib.metadata.version", return_value="0.0.0"):
        p4b.case_copy_asyncgen(ctx)


CASES = (
    ("R23A-LOCAL-CAPABILITY", "unit", case_capability),
    ("R23A-HISTORY-SDK-IDS", "unit", case_history),
    ("R23A-REPLAY-MIDDLE", "unit", case_middle),
    ("R23A-REPLAY-NONE-INPUT", "unit", case_none_input),
    ("R23A-PRESERVES-HISTORY", "unit", case_preserves),
    ("R23A-UNKNOWN-CHECKPOINT", "unit", case_unknown),
    ("R23A-FOREIGN-THREAD-CHECKPOINT", "unit", case_foreign),
    ("R23A-UNSUPPORTED-SAVER-OR-BACKEND", "unit", case_unsupported),
    ("R23A-NESTED-AND-RESUME-REFUSED", "unit", case_nested_resume),
    ("R23A-PAUSED-SNAPSHOT-REPLAYS-AS-NATIVE", "unit", case_paused_replay),
    ("R23A-RUN-UNCHANGED", "unit", case_run_unchanged),
)


def main():
    p4b.CASES = (*p4b.CASES, *CASES)
    original_bindings = p4b.proof_bindings
    def bindings(ctx):
        return {**original_bindings(ctx),
                "fixture/tests/test_native_replay.py": p4b.digest(Path(__file__))}
    p4b.proof_bindings = bindings
    return p4b.main()


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        print("! R23A-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
