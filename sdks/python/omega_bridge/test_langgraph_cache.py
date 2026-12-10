"""Real SDK node-cache tests through the installed bridge's HTTP/copy path.

Model-free deterministic fixtures, not provider/Studio/deployment evidence.
SqliteCache is bundled with pinned langgraph-checkpoint-sqlite 3.1.3; it does
NOT require a separate langgraph-cache-sqlite distribution. The SQLite contract
here is entry-scoped persistence, including a fresh child process. Every graph
is compiled once by its application; subsequent compilation is forbidden.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import tempfile
import time
from typing import TypedDict

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
TTL_SECONDS = 2
SOURCE = '''from pathlib import Path
import json
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.config import get_stream_writer
from langgraph.types import CachePolicy

class State(TypedDict):
    value: int
    computed: int

class NodeInput(TypedDict):
    value: int

def expensive(state):
    with Path(__file__).with_name("executions.jsonl").open("a") as log:
        log.write(json.dumps(state["value"]) + "\\n")
    get_stream_writer()({"cache_node": "expensive"})
    return {"computed": state["value"] * 10}

builder = StateGraph(State)
# Restrict the cache input to the request value, not previous checkpoint output.
builder.add_node("expensive", expensive, input_schema=NodeInput, cache_policy=CachePolicy())
builder.add_edge(START, "expensive")
builder.add_edge("expensive", END)
agent = builder.compile()

# Observe the real SDK copy, never replace its implementation or execution.
# The recorded identity checks also catch mutation of the application export.
original_cache = agent.cache
original_channels = agent.channels
original_channel_objects = dict(agent.channels)
original_copy = type(agent).copy

def observed_copy(self, update=None):
    copied = original_copy(self, update=update)
    if self is agent:
        record = {
            "backend": None if copied.cache is None else type(copied.cache).__name__,
            "caller_cache_preserved": copied.cache is original_cache,
            "export_unchanged": (
                agent.cache is original_cache and agent.checkpointer is None
                and agent.channels is original_channels
                and set(agent.channels) == set(original_channel_objects)
                and all(agent.channels[k] is v for k, v in original_channel_objects.items())),
        }
        with Path(__file__).with_name("copies.jsonl").open("a") as log:
            log.write(json.dumps(record) + "\\n")
    return copied

type(agent).copy = observed_copy

def forbidden_recompile(*args, **kwargs):
    raise AssertionError("adapter_must_copy_not_recompile")

StateGraph.compile = forbidden_recompile
'''
OWN_SOURCE = SOURCE.replace("agent = builder.compile()", '''from langgraph.cache.memory import InMemoryCache
class ApplicationCache(InMemoryCache):
    pass
user_cache = ApplicationCache()
agent = builder.compile(cache=user_cache)''')
NO_POLICY_SOURCE = SOURCE.replace(
    ', cache_policy=CachePolicy()', '')
TTL_SOURCE = SOURCE.replace('CachePolicy()', f'CachePolicy(ttl={TTL_SECONDS})')
CHILD_SOURCE = SOURCE.replace('agent = builder.compile()', '''child = builder.compile()
outer = StateGraph(State)
outer.add_node("child", child)
outer.add_edge(START, "child")
outer.add_edge("child", END)
agent = outer.compile()''')
CONFIG_SOURCE = SOURCE.replace(
    '    computed: int', '    computed: int\n    cache_config: dict[str, int]'
).replace(
    'class NodeInput(TypedDict):\n    value: int',
    'class NodeInput(TypedDict):\n    value: int\n    cache_config: dict[str, int]'
).replace(
    'json.dumps(state["value"])',
    'json.dumps([state["value"], state["cache_config"]["offset"]])'
).replace(
    'return {"computed": state["value"] * 10}',
    'return {"computed": state["value"] * 10 + state["cache_config"]["offset"]}'
).replace(
    'builder = StateGraph(State)', '''def capture_config(state, config):
    return {"cache_config": {"offset": config["configurable"]["offset"]}}

builder = StateGraph(State)
builder.add_node("capture_config", capture_config)'''
).replace(
    'CachePolicy()',
    'CachePolicy(key_func=lambda state: json.dumps([state["value"], state["cache_config"]], sort_keys=True))'
).replace(
    'builder.add_edge(START, "expensive")',
    'builder.add_edge(START, "capture_config")\nbuilder.add_edge("capture_config", "expensive")'
)
INTERRUPT_SOURCE = SOURCE.replace(
    'from langgraph.types import CachePolicy',
    'from langgraph.types import CachePolicy, interrupt'
).replace(
    '    computed: int', '    computed: int\n    answer: str\n    completed: bool'
).replace(
    'builder = StateGraph(State)', '''def ask(state):
    with Path(__file__).with_name("ask-executions.jsonl").open("a") as log:
        log.write(json.dumps(state["value"]) + "\\n")
    answer = interrupt({"question": "Approve cached work?"})
    with Path(__file__).with_name("answers.jsonl").open("a") as log:
        log.write(json.dumps(answer) + "\\n")
    return {"answer": answer}

def after(state):
    with Path(__file__).with_name("after-executions.jsonl").open("a") as log:
        log.write(json.dumps(state["value"]) + "\\n")
    get_stream_writer()({"cache_node": "after"})
    return {"completed": True}

builder = StateGraph(State)
builder.add_node("ask", ask)
# The cached nodes depend only on value; approval stays in an uncached node.
builder.add_node("after", after, input_schema=NodeInput, cache_policy=CachePolicy())'''
).replace(
    'builder.add_edge("expensive", END)', '''builder.add_edge("expensive", "ask")
builder.add_edge("ask", "after")
builder.add_edge("after", END)'''
)


def rows(root, name):
    path = root / (name + ".jsonl")
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def entry_dir(root, entry="chosen"):
    return root / ".data" / "adapters" / hashlib.sha256(entry.encode()).hexdigest()


def cache_databases(root):
    """Locate the SDK cache table without prescribing a product filename."""
    found = []
    for path in root.rglob("*"):
        if not path.is_file() or path.is_symlink():
            continue
        with path.open("rb") as stream:
            if stream.read(16) != b"SQLite format 3\x00":
                continue
        with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
            if connection.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='cache'").fetchone():
                found.append(path)
    return found


async def replay_checkpoint(root, entry, thread):
    """Read the pending node checkpoint, without recompiling the fixture graph."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END

    database = entry_dir(root, entry) / "threads" / hashlib.sha256(thread.encode()).hexdigest() / "checkpoints.sqlite3"
    # Independent native shape for state-history decoding, never the application
    # builder and never passed to the bridge. HTTP replay still copies its export.
    builder = StateGraph(OracleState)
    builder.add_node("expensive", lambda state: {"computed": state["value"] * 10})
    builder.add_edge(START, "expensive")
    builder.add_edge("expensive", END)
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        graph = builder.compile(checkpointer=saver)
        snapshots = graph.aget_state_history({"configurable": {"thread_id": thread}})
        try:
            async for snapshot in snapshots:
                if snapshot.next == ("expensive",):
                    return snapshot.config["configurable"]["checkpoint_id"]
        finally:
            await snapshots.aclose()
    raise AssertionError("pending_cache_node_checkpoint_missing")


class OracleState(TypedDict):
    value: int
    computed: int


async def native_cache_oracle(directory):
    """Independent SDK check of policy-only, copied-cache, and reopen behavior."""
    from langgraph.cache.sqlite import SqliteCache
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import CachePolicy

    calls = []

    def compute(state):
        calls.append(state["value"])
        return {"computed": state["value"] * 10}

    builder = StateGraph(OracleState)
    builder.add_node("expensive", compute, cache_policy=CachePolicy())
    builder.add_edge(START, "expensive")
    builder.add_edge("expensive", END)
    exported = builder.compile()
    for _ in range(2):
        await exported.ainvoke({"value": 7})
    without_backend = list(calls)
    calls.clear()
    path = str(directory / "oracle.sqlite3")
    for _ in range(2):
        backend = SqliteCache(path=path)
        try:
            copied = exported.copy(update={"cache": backend, "channels": dict(exported.channels)})
            assert copied.cache is backend and exported.cache is None
            assert await copied.ainvoke({"value": 7}) == {"value": 7, "computed": 70}
        finally:
            # Pinned SDK has no public close/context-manager; explicit fixture
            # cleanup uses its connection rather than depending on finalization.
            backend._conn.close()
    return {"policy_without_backend": without_backend, "sqlite_reopen": calls}


def cases():
    class CacheAssertions(S.Assertions):
        def turn(self, runtime, value=7, *, entry="chosen", thread="stable", node="expensive"):
            status, frames = runtime.request("POST", "runs", {
                "runId": "cache-" + secrets.token_hex(12), "entryId": entry,
                "threadId": thread, "input": {"value": value}, "previous": None,
                "history": [], "resume": None, "traceparent": "", "contentLane": True,
            })
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {
                "kind": "final", "output": {"value": value, "computed": value * 10}})
            self.assertTrue(any(f["kind"] == "update" and f["node"] == node for f in frames))
            self.assertFalse(any(f.get("node") == "__metadata__" for f in frames))
            return frames

        def replay(self, runtime, root, thread, *, checkpoint=None):
            if checkpoint is None:
                checkpoint = asyncio.run(replay_checkpoint(root, "chosen", thread))
            status, frames = runtime.request("POST", f"threads/{thread}/replay", {
                "entryId": "chosen", "runId": "cache-replay-" + secrets.token_hex(12),
                "checkpointId": checkpoint, "traceparent": "", "contentLane": True,
            })
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {
                "kind": "final", "output": {"value": 7, "computed": 70}})
            return frames

        def copies(self, root, count, backend="SqliteCache", caller_owned=False):
            evidence = rows(root, "copies")
            self.assertEqual(len(evidence), count)
            for copy in evidence:
                self.assertEqual(copy["backend"], backend)
                self.assertIs(copy["caller_cache_preserved"], caller_owned)
                self.assertIs(copy["export_unchanged"], True)

    class CacheBehavior(CacheAssertions):
        def test_identical_input_across_run_ids_executes_once(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime)
                self.turn(runtime)
                self.assertEqual(rows(root, "executions"), [7])
                self.copies(root, 2)

        def test_native_parity_threaded_and_threadless_runs_share_entry_cache(self):
            # Native compiled-graph caches key node input, not checkpoint thread.
            # Do not add automatic thread scoping to the adapter-owned backend.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for thread in (None, "a", "b", None):
                    self.turn(runtime, thread=thread)
                self.assertEqual(rows(root, "executions"), [7])
                self.copies(root, 4)

        def test_config_dependent_key_includes_config_captured_in_node_input(self):
            # key_func receives only node input, not a second RunnableConfig.
            # An uncached node captures the selected request config before lookup.
            with S.project(CONFIG_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for thread, offset in (("a", 1), ("b", 2), ("c", 1)):
                    status, frames = runtime.request("POST", "runs", {
                        "runId": "cache-config-" + secrets.token_hex(12), "entryId": "chosen",
                        "threadId": thread, "input": {"value": 7}, "previous": None,
                        "history": [], "resume": None, "traceparent": "", "contentLane": True,
                        "configurable": {"offset": offset},
                    })
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": {
                        "value": 7, "computed": 70 + offset, "cache_config": {"offset": offset}}})
                self.assertEqual(rows(root, "executions"), [[7, 1], [7, 2]])
                self.copies(root, 3)

        def test_cache_hits_around_interrupt_preserve_pause_and_each_resume_answer(self):
            with S.project(INTERRUPT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for index, (thread, answer) in enumerate((("a", "first-approved"),
                                                         ("b", "second-approved"))):
                    for resume in (None, answer):
                        status, frames = runtime.request("POST", "runs", {
                            "runId": "cache-interrupt-" + secrets.token_hex(12), "entryId": "chosen",
                            "threadId": thread, "input": {"value": 7} if resume is None else {},
                            "previous": None, "history": [], "resume": resume,
                            "traceparent": "", "contentLane": True,
                        })
                        self.assertEqual(status, 200)
                        if resume is None:
                            self.assertEqual(self.terminal(frames, "interrupt"), {
                                "kind": "interrupt", "value": {"question": "Approve cached work?"}})
                            expected_custom = [{"cache_node": "expensive"}] if index == 0 else []
                            self.assertEqual(rows(root, "after-executions"), [] if index == 0 else [7])
                        else:
                            self.assertEqual(self.terminal(frames), {"kind": "final", "output": {
                                "value": 7, "computed": 70, "answer": answer, "completed": True}})
                            expected_custom = [{"cache_node": "after"}] if index == 0 else []
                            self.assertEqual(rows(root, "after-executions"), [7])
                        self.assertEqual([f["data"] for f in frames if f["kind"] == "custom"], expected_custom)
                        self.assertEqual(rows(root, "executions"), [7])
                    # Even with both neighboring nodes cached, ask pauses again
                    # and records this thread's answer, not the earlier approval.
                    self.assertEqual(rows(root, "ask-executions"), [7] * (2 * (index + 1)))
                self.assertEqual(rows(root, "answers"), ["first-approved", "second-approved"])
                self.copies(root, 4)

        def test_different_input_reexecutes_and_each_key_is_cached(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value in (7, 8, 7, 8):
                    self.turn(runtime, value, thread=None)
                self.assertEqual(rows(root, "executions"), [7, 8])
                self.copies(root, 4)

        def test_short_ttl_expires_after_an_initial_cache_hit(self):
            with S.project(TTL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, thread=None)
                self.turn(runtime, thread=None)
                self.assertEqual(rows(root, "executions"), [7])
                # Real SDK wall-clock TTL; no patched production clocks.
                time.sleep(TTL_SECONDS + 0.2)
                self.turn(runtime, thread=None)
                self.assertEqual(rows(root, "executions"), [7, 7])
                self.copies(root, 3)

        def test_entry_cache_survives_child_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.turn(runtime, thread=None)
                    previous = runtime.process
                self.assertIsNotNone(previous.poll())
                with S.child(root) as restarted:
                    self.assertNotEqual(restarted.process.pid, previous.pid)
                    self.ready(restarted, ["chosen"])
                    self.turn(restarted, thread="new-thread")
                self.assertEqual(rows(root, "executions"), [7])
                self.copies(root, 2)
                databases = cache_databases(root / ".data")
                self.assertEqual(len(databases), 1)
                self.assertEqual(databases[0].parent, entry_dir(root))

        def test_same_export_under_two_entries_has_isolated_cache(self):
            graphs = {name: "./selected.py:agent" for name in ("left", "right")}
            with S.project(SOURCE, graphs) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.turn(runtime, entry="left")
                self.assertEqual(rows(root, "executions"), [7])
                self.turn(runtime, entry="right")
                self.assertEqual(rows(root, "executions"), [7, 7])
                self.turn(runtime, entry="left")
                self.turn(runtime, entry="right")
                self.assertEqual(rows(root, "executions"), [7, 7])
                self.copies(root, 4)
                self.assertEqual(sorted(path.parent for path in cache_databases(root / ".data")),
                                 sorted(entry_dir(root, entry) for entry in graphs))

        def test_replay_cache_hit_does_not_repeat_side_effects_or_custom_writer(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    first = self.turn(runtime, thread="replay-thread")
                    replayed = self.replay(runtime, root, "replay-thread")
                self.assertEqual([f["data"] for f in first if f["kind"] == "custom"],
                                 [{"cache_node": "expensive"}])
                self.assertFalse(any(f["kind"] == "custom" for f in replayed))
                self.assertEqual(rows(root, "executions"), [7])
                self.copies(root, 2)

        def test_C178_replay_cache_miss_reexecutes_side_effect_and_custom_writer(self):
            from langgraph.cache.sqlite import SqliteCache

            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, thread="replay-thread")
                checkpoint = asyncio.run(replay_checkpoint(root, "chosen", "replay-thread"))
                self.assertEqual(rows(root, "executions"), [7])
                cache_path, = cache_databases(entry_dir(root))
                # This entry cache contains only the fixture's expensive node; leave its checkpoints intact.
                cache = SqliteCache(path=str(cache_path))
                try:
                    cache.clear()
                finally:
                    cache._conn.close()
                replayed = self.replay(runtime, root, "replay-thread", checkpoint=checkpoint)
                self.assertEqual(rows(root, "executions"), [7, 7])
                self.assertEqual([f["data"] for f in replayed if f["kind"] == "custom"],
                                 [{"cache_node": "expensive"}])
                self.copies(root, 2)

    class CacheControls(CacheAssertions):
        def test_child_policies_do_not_inject_an_unused_parent_cache(self):
            with S.project(CHILD_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, thread=None, node="child")
                self.turn(runtime, thread=None, node="child")
                self.assertEqual(rows(root, "executions"), [7, 7])
                self.copies(root, 2, None, caller_owned=True)
                self.assertEqual(cache_databases(root / ".data"), [])

        def test_native_policy_requires_backend_and_sqlite_copy_reopens(self):
            with S.project() as root:
                self.assertEqual(asyncio.run(native_cache_oracle(root)), {
                    "policy_without_backend": [7, 7], "sqlite_reopen": [7]})

        def test_application_cache_is_preserved_on_every_copy(self):
            with S.project(OWN_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value, thread in ((7, "a"), (7, "b"), (8, None), (7, None)):
                    self.turn(runtime, value, thread=thread)
                self.replay(runtime, root, "a")
                self.assertEqual(rows(root, "executions"), [7, 8])
                self.copies(root, 5, "ApplicationCache", caller_owned=True)
                self.assertEqual(cache_databases(root / ".data"), [])

        def test_no_policy_does_not_inject_cache_or_skip_execution(self):
            with S.project(NO_POLICY_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, thread="uncached")
                self.turn(runtime, thread="uncached")
                self.replay(runtime, root, "uncached")
                self.assertEqual(rows(root, "executions"), [7, 7, 7])
                self.copies(root, 3, None, caller_owned=True)
                self.assertEqual(cache_databases(root / ".data"), [])

    return CacheBehavior, CacheControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_cache_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native = S.Result(), {}, {}, {}
    workspace = Path(__file__).resolve().parents[3] / ".omega" / "langgraph-cache-tests"
    workspace.mkdir(parents=True, exist_ok=True)
    previous_tempdir = tempfile.tempdir
    try:
        with tempfile.TemporaryDirectory(dir=workspace) as temporary:
            tempfile.tempdir = temporary
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    bindings, versions = S.preflight(args)
                    # This import is supplied by the already-pinned checkpoint
                    # package. Missing support is SETUP_ERROR, never fake RED.
                    from langgraph.cache.sqlite import SqliteCache
                    with S.project() as root:
                        native = asyncio.run(native_cache_oracle(root))
                    if native != {"policy_without_backend": [7, 7], "sqlite_reopen": [7]}:
                        raise RuntimeError("native_cache_unavailable")
                except Exception:
                    for cls, name in selected:
                        result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for cls, name in selected:
                        cls(name).run(result)
    finally:
        tempfile.tempdir = previous_tempdir
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {
        "schema": "langgraph-cache-tests/1", "cases": result.rows,
        "exact_ids_and_count": valid, "installed_sha256": bindings,
        "installed_versions": versions, "python": sys.version.split()[0],
        "test_sha256": S.digest(__file__), "selection_helper_sha256": SELECTION_SHA256,
        "native_cache_oracle": native,
        "cache_contract": "SqliteCache bundled in langgraph-checkpoint-sqlite; entry-scoped, survives child restart",
        "ttl_seconds": TTL_SECONDS,
        "scope": "installed Python child HTTP/copy path; real deterministic SDK; no provider/Studio/deployment claim",
        "all_pass": valid and all(row["status"] == "PASS" for row in result.rows),
    }
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR cache_fixture", flush=True)
        raise SystemExit(2)
