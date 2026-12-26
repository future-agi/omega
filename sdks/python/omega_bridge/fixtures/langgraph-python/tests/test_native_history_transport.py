"""CLOUD-ONLY history transport extension of the pinned-SDK P4b runner.

Use --bridge-root/--bootstrap/--out as in test_langgraph.py. All twelve P4b
cases run unchanged, followed by ten R23B history cases and R24R2 describe-capability
cases. SDK IDs use an unmodified RuntimeChild and an independent SDK snapshot read;
admission/cleanup use the actual HTTP handler with the existing in-process catalog
seam. No Studio claim. Original BASE expectations: seven RED cases and two GREEN
routing controls; the additional entry-isolation case checks the entry-scoped
admission contract, and describe requires the separately advertised stateEdit capability.
No cases execute on import; no raw checkpoints or exception details are logged.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, contextmanager
import importlib.util
import json
from pathlib import Path
import socket
import tempfile
import threading
import time
from unittest.mock import patch
from urllib.parse import quote

SPEC = importlib.util.spec_from_file_location(
    "_history_transport_copy", Path(__file__).with_name("test_thread_copy_transport.py"))
transport = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(transport)
p4b, check = transport.p4b, transport.check


def expect(condition, code):
    if not condition:
        raise p4b.ProductFailure(code)


def history(child, thread="source", limit=100, entry=p4b.ENTRY):
    return transport.request(child, "POST", "threads/" + quote(thread, safe="") + "/history",
                             {"entryId": entry, "limit": limit})


async def sdk_snapshots(graph, directory, thread):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with AsyncSqliteSaver.from_conn_string(str(directory / transport.native.DB)) as saver:
        bound = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        snapshots = bound.aget_state_history(
            {"configurable": {"thread_id": thread, "checkpoint_ns": ""}})
        try:
            items = [{"checkpoint_id": item.config["configurable"]["checkpoint_id"],
                      "parent_checkpoint_id": (None if item.parent_config is None else
                                               item.parent_config["configurable"]["checkpoint_id"]),
                      "checkpoint_ns": item.config["configurable"]["checkpoint_ns"],
                      "next": list(item.next), "values": item.values}
                     async for item in snapshots]
        finally:
            await snapshots.aclose()
    return json.loads(json.dumps(items, default=lambda value: value.model_dump(mode="json"),
                                 allow_nan=False))


def case_sdk_ids(ctx):
    ctx.product()
    thread = "history / quoted ' thread"
    with tempfile.TemporaryDirectory(prefix="history-real-child-") as root:
        data = Path(root) / "data"
        with p4b.RuntimeChild(ctx, data) as child:
            transport.seed(child, thread=thread, first="history-first")
            directory = transport.directory(child, thread)
            expected = asyncio.run(sdk_snapshots(ctx.load_project().agent, directory, thread))
            before = transport.native.rows(directory)
            status, body = history(child, thread)
            expect(status == 200, "history_sdk_ids_route_missing")
            check(set(body) == {"entryId", "threadId", "checkpoints"})
            check(body["entryId"] == p4b.ENTRY and body["threadId"] == thread)
            check(body["checkpoints"] == expected and len(expected) > 2)
            check(all(item["checkpoint_ns"] == "" for item in expected))
            ids = {item["checkpoint_id"] for item in expected}
            check(all(item["parent_checkpoint_id"] is None or
                      item["parent_checkpoint_id"] in ids for item in expected))
            check(transport.native.rows(directory) == before)
        with p4b.RuntimeChild(ctx, data) as fresh:
            check(history(fresh, thread) == (200, body))


def case_limit_order(ctx):
    with transport.server(ctx) as child:
        transport.seed(child)
        status, frames = child.run("history-second", thread="source")
        check(status == 200)
        p4b.terminal(frames)
        expected = asyncio.run(sdk_snapshots(ctx.load_project().agent,
                                           transport.directory(child, "source"), "source"))
        check(len(expected) > 2)
        for limit in (1, 2, 100):
            status, body = history(child, limit=limit)
            expect(status == 200, "history_limit_order_route_missing")
            check(body["checkpoints"] == expected[:limit])
        check(expected[0]["values"]["llm_calls"] == 2)
        check(all(newer["parent_checkpoint_id"] == older["checkpoint_id"]
                  for newer, older in zip(expected, expected[1:])))

        async def oversized(*args, **kwargs):
            return [{**expected[0], "values": {"large": "x" * 1048576}}]

        with patch.object(child.adapter, "native_history", oversized):
            expect(history(child, limit=1) == (413, {"error": "checkpoint_history_too_large"}),
                   "history_snapshot_silently_truncated_or_unbounded")
        check(history(child, limit=1)[0] == 200)

        async def invalid(*args, **kwargs):
            return [{**expected[0], "values": float("nan")}]

        with patch.object(child.adapter, "native_history", invalid):
            check(history(child) == (500, {"error": "checkpoint_history_failed"}))
        check(history(child)[0] == 200)


def case_hook_shapes(ctx):
    adapter = ctx.adapter()
    from omega_bridge import registry

    gate = getattr(registry, "supports_native_replay", None)
    expect(callable(gate), "native_replay_registry_gate_missing")
    graph = ctx.load_project().agent
    check(gate(adapter, graph) is True and gate(None, graph) is False)
    check(adapter in registry.load_adapters())

    def synchronous(*args, **kwargs):
        return True

    async def coroutine(*args, **kwargs):
        return []

    async def async_generator(*args, **kwargs):
        yield None

    def generator(*args, **kwargs):
        yield None

    class AsyncCallable:
        async def __call__(self, *args, **kwargs):
            return True

    class GeneratorCallable:
        def __call__(self, *args, **kwargs):
            yield True

    invalid_hooks = {
        "supports_native_replay": (None, 1, coroutine, async_generator, generator,
                                   AsyncCallable(), GeneratorCallable()),
        "native_history": (None, 1, synchronous, async_generator, generator),
        "replay": (None, 1, synchronous, coroutine, generator),
    }
    for name, invalid in invalid_hooks.items():
        for value in invalid:
            with patch.object(adapter, name, value):
                expect(gate(adapter, graph) is False, "native_replay_bad_hook_admitted")
                try:
                    registry.load_adapters()
                except ValueError:
                    pass
                else:
                    raise p4b.ProductFailure("native_replay_loader_shape_validation_missing")
    for value in (False, 1, "true", None):
        with patch.object(adapter, "supports_native_replay", lambda agent: value):
            check(gate(adapter, graph) is False)
    check(gate(adapter, graph) is True and adapter in registry.load_adapters())


@contextmanager
def held_sdk_close(*, fail=False, first_only=False):
    """Pause inside the SDK saver context's exit, not after native_history returns. With first_only, later savers
    are the SDK's own, so other work on the thread can finish while the first one is held."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    entered, release, settled = threading.Event(), threading.Event(), threading.Event()
    original, opened = AsyncSqliteSaver.from_conn_string, []

    @asynccontextmanager
    async def held(*args, **kwargs):
        if first_only and opened:
            async with original(*args, **kwargs) as saver:
                yield saver
            return
        opened.append(True)
        try:
            async with original(*args, **kwargs) as saver:
                try:
                    yield saver
                    if fail:
                        raise RuntimeError("private-history-failure-detail")
                finally:
                    entered.set()
                    check(await asyncio.to_thread(release.wait, 10))
        finally:
            settled.set()

    with patch.object(AsyncSqliteSaver, "from_conn_string", held):
        try:
            yield entered, release, settled
        finally:
            release.set()


def wait_entered(entered, pending):
    deadline = time.monotonic() + 10
    while not entered.wait(0.01):
        if pending.done():
            expect(pending.result()[0] == 200, "history_never_entered_sdk")
        expect(time.monotonic() < deadline, "history_sdk_barrier_timeout")


def assert_history_blocks(child, checkpoint):
    """A read in flight holds the thread against forget, copy and replay; another read and a run go ahead."""
    busy = (409, {"error": "thread_busy"})
    expect(transport.forget(child, "source") == busy, "history_forget_overlap_admitted")
    for source, target in (("source", "target"), ("target", "source")):
        expect(transport.copy(child, source, target) == busy, "history_copy_overlap_admitted")
    expect(child.request("POST", "threads/source/replay", {
        "entryId": p4b.ENTRY, "runId": "replay-during-read", "checkpointId": checkpoint,
        "traceparent": "", "contentLane": True}) == busy, "history_replay_overlap_admitted")
    status, body = history(child)
    expect(status == 200, "history_refused_during_read")
    before = {row["checkpoint_id"] for row in body["checkpoints"]}
    status, frames = child.run("during-read", thread="source")
    expect(status == 200, "history_run_refused_during_read")
    p4b.terminal(frames)
    status, body = history(child)
    check(status == 200 and before < {row["checkpoint_id"] for row in body["checkpoints"]})
    with child.control["CONTROL"]:  # The later reads gave back only their own share of the reservation.
        check(child.control["READING"] == {(p4b.ENTRY, "source"): 1})
    check(child.get("health")[0] == 200)  # CONTROL is not held during SDK cleanup.


def case_reserves(ctx):
    with transport.server(ctx) as child:
        for phase in ("reserved", "running", "finishing", "closing"):
            record = {"entryId": p4b.ENTRY, "threadId": "source", "phase": phase}
            with child.control["CONTROL"]:
                child.control["ACTIVE"]["held"] = record
            try:
                expect(history(child) == (409, {"error": "thread_busy"}),
                       "history_did_not_refuse_active_run")
            finally:
                with child.control["CONTROL"]:
                    del child.control["ACTIVE"]["held"]
        entered, release = threading.Event(), threading.Event()

        async def slow_forget(*args):
            entered.set()
            check(await asyncio.to_thread(release.wait, 10))

        with patch.object(child.adapter, "forget", slow_forget, create=True):
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(transport.forget, child, "source")
                try:
                    check(entered.wait(10))
                    check(history(child) == (409, {"error": "thread_busy"}))
                    check(not pending.done())
                finally:
                    release.set()
                check(pending.result(timeout=10)[0] == 200)
        transport.seed(child)
        with transport.copying(child) as (pending, release, _, _):
            try:
                for thread in ("source", "target"):
                    check(history(child, thread) == (409, {"error": "thread_busy"}))
            finally:
                release.set()
            check(pending.result(timeout=10)[0] == 200)
        checkpoint = history(child)[1]["checkpoints"][0]["checkpoint_id"]
        for fail in (False, True):
            with held_sdk_close(fail=fail, first_only=True) as (entered, release, settled):
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pending = pool.submit(history, child)
                    try:
                        wait_entered(entered, pending)
                        assert_history_blocks(child, checkpoint)
                        check(not pending.done() and not settled.is_set())
                    finally:
                        release.set()
                    result = pending.result(timeout=10)
                    check(settled.is_set())
                    check(result == (500, {"error": "checkpoint_history_failed"}) if fail
                          else result[0] == 200)
            check(history(child)[0] == 200)
        with held_sdk_close(first_only=True) as (entered, release, settled):
            try:
                with socket.create_connection(("127.0.0.1", child.port), timeout=10) as connection:
                    body = json.dumps({"entryId": p4b.ENTRY, "limit": 2}).encode()
                    head = ("POST /omega-bridge/v1/threads/source/history HTTP/1.1\r\n"
                            f"Host: 127.0.0.1\r\nAuthorization: Bearer {child.token}\r\n"
                            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode()
                    connection.sendall(head + body)
                    check(entered.wait(10))
                assert_history_blocks(child, checkpoint)
                check(not settled.is_set())
            finally:
                release.set()
            check(settled.wait(10))
        deadline = time.monotonic() + 10
        while True:
            status, body = transport.forget(child, "source")
            if status != 409:
                check((status, body) == (200, {"status": "forgotten"}))
                break
            check(time.monotonic() < deadline)
            time.sleep(0.01)
        transport.seed(child)  # No leaked reservation after the disconnected response.
        check(transport.copy(child, target="after-history")[0] == 200)
        check(history(child)[0] == 200)


def case_other_entry_independent(ctx):
    with transport.server(ctx) as child:
        expected = (200, {"entryId": p4b.ENTRY, "threadId": "source", "checkpoints": []})
        for phase in ("reserved", "running", "finishing", "closing"):
            record = {"entryId": "other-entry", "threadId": "source", "phase": phase}
            with child.control["CONTROL"]:
                child.control["ACTIVE"]["held"] = record
            try:
                expect(history(child) == expected, "history_blocked_by_other_entry_run")
                check(child.control["ACTIVE"]["held"] is record)
            finally:
                with child.control["CONTROL"]:
                    del child.control["ACTIVE"]["held"]
        thread = ("other-entry", "source")
        for reservation in ("FORGETTING", "COPYING", "CHECKPOINT_OPERATIONS"):
            with child.control["CONTROL"]:
                child.control[reservation].add(thread)
            try:
                expect(history(child) == expected, "history_blocked_by_other_entry_reservation")
                check(thread in child.control[reservation])
            finally:
                with child.control["CONTROL"]:
                    child.control[reservation].remove(thread)


def case_no_create(ctx):
    adapter, graph = ctx.adapter(), ctx.load_project().agent
    with tempfile.TemporaryDirectory(prefix="history-no-create-") as root:
        directory = Path(root)
        state = p4b.thread_state(directory)
        check(asyncio.run(adapter.native_history(graph, state, limit=1)) == [])
        expect(not list(directory.iterdir()), "native_history_created_missing_database")
    with transport.server(ctx) as child:
        check(history(child, "never-run") ==
              (200, {"entryId": p4b.ENTRY, "threadId": "never-run", "checkpoints": []}))
        expect(not list(child.data.iterdir()), "history_transport_created_missing_scope")
        empty = transport.directory(child, "empty")
        empty.mkdir(parents=True, mode=0o700)
        check(history(child, "empty") ==
              (200, {"entryId": p4b.ENTRY, "threadId": "empty", "checkpoints": []}))
        check(not list(empty.iterdir()))


def case_bad_request(ctx):
    with transport.server(ctx) as child:
        valid = {"entryId": p4b.ENTRY, "limit": 2}
        check(transport.request(child, "POST", "threads/source/history", valid,
                                headers={"Authorization": "Bearer wrong"})[0] == 401)
        bodies = [None, [], {}, {"entryId": p4b.ENTRY}, {"limit": 2},
                  {**valid, "entryId": "unknown"}, {**valid, "entryId": []}]
        bodies += [{**valid, "limit": value} for value in (0, -1, 101, True, False, 1.0, "2", None)]
        bodies += [{**valid, key: "caller-selected"} for key in
                   ("dataDir", "threadId", "checkpoint_ns", "configurable", "extra")]
        for body in bodies:
            expect(transport.request(child, "POST", "threads/source/history", body) ==
                   (400, {"error": "checkpoint_history_invalid_request"}),
                   "history_bad_request_fixed_code_missing")
        for endpoint in ("threads//history", "threads/bad/path/history", "threads/%00/history",
                         "threads/%FF/history", "threads/%ZZ/history", "threads/%20/history"):
            check(transport.request(child, "POST", endpoint, valid) ==
                  (400, {"error": "checkpoint_history_invalid_request"}))
        for endpoint in ("threads/source/history/extra", "threads/source/history?limit=1",
                         "threads/source/unknown", "threads/source/rewind", "threads/source/copycat"):
            check(transport.request(child, "POST", endpoint, valid) ==
                  (400, {"error": "invalid_thread_operation"}))
        for raw, headers in ((b"{", {}), (b'{"entryId": NaN, "limit": 1}', {}),
                             (b"", {"Content-Length": "-1"}),
                             (b"", {"Content-Length": "1048577"})):
            check(transport.request(child, "POST", "threads/source/history", raw=raw,
                                    headers=headers) ==
                  (400, {"error": "checkpoint_history_invalid_request"}))
        check(not list(child.data.iterdir()))


def case_unsupported(ctx):
    with transport.server(ctx) as child:
        expect(history(child, entry="unsupported") ==
               (409, {"error": "checkpoint_history_unsupported"}),
               "history_unsupported_not_409")
        for value in (False, 1, None):
            with patch.object(child.adapter, "supports_native_replay", lambda agent: value):
                check(history(child) == (409, {"error": "checkpoint_history_unsupported"}))
        for name in ("native_history", "replay"):
            with patch.object(child.adapter, name, None):
                check(history(child) == (409, {"error": "checkpoint_history_unsupported"}))
        with patch.object(child.adapter, "supports_native_replay",
                          side_effect=RuntimeError("private-capability-detail")):
            check(history(child) == (500, {"error": "checkpoint_history_failed"}))
        check(not list(child.data.iterdir()))


def case_copy_still_routes(ctx):
    with transport.server(ctx) as child:
        transport.seed(child)
        check(transport.copy(child) == (200, {"status": "copied", "threadId": "target"}))
        transport.native.check_remapped(transport.native.rows(transport.directory(child, "source")),
                                       transport.native.rows(transport.directory(child, "target")))
        status, frames = child.run("copy-control", thread="target")
        check(status == 200)
        p4b.assert_output(p4b.terminal(frames)["output"], "transport-source", 2, ctx.seam)


# What the bridge itself advertises for a LangGraph graph without subgraphs. An entry's own claim never counts.
LANGGRAPH_CAPABILITIES = {
    "threadCopy": transport.CAPABILITY,
    "threadFork": "idle-root-checkpoint-v1",
    "checkpointReplay": "idle-root-sdk-v1",
    "stateEdit": "native-update-only-v1",
    "stateEditContinue": "idle-root-sdk-v1",
    "pendingInterrupts": "head-v1",
    "pauseMarker": "marked-pause-v1",
    "commandInput": "send-pairs-v1",
    "nativeStreamModes": "debug-v1",
    "taskStatus": "task-status-v1",
}


def case_describe_unchanged(ctx):
    with transport.server(ctx) as child:
        status, body = child.get("describe")
        check(status == 200)
        expected = []
        for entry, adapter, agent in child.control["catalog"].values():
            described = {key: value for key, value in entry.items()
                         if key not in LANGGRAPH_CAPABILITIES}
            if adapter is child.adapter:
                described.update(LANGGRAPH_CAPABILITIES)
            expected.append(described)
        check(body["entries"] == expected)
        check(all(not {"nativeReplay", "nativeHistory", "supports_native_replay"}
                  & entry.keys() for entry in body["entries"]))


def case_state_edit_capability(ctx):
    with transport.server(ctx) as child:
        def described():
            status, body = child.get("describe")
            check(status == 200)
            return {entry["id"]: entry for entry in body["entries"]}

        entries = described()
        expect(entries[p4b.ENTRY].get("stateEdit") == "native-update-only-v1",
               "state_edit_capability_missing")
        check("stateEdit" not in entries["unsupported"])
        entry, adapter, graph = child.control["catalog"][p4b.ENTRY]
        from langgraph.checkpoint.memory import InMemorySaver

        # The graph's own saver is replaced by the bridge's, as on LangGraph Platform, so the edit path stays the owned one.
        with patch.dict(child.control["catalog"], {
                p4b.ENTRY: (entry, adapter, graph.copy(update={"checkpointer": InMemorySaver()}))}):
            check(described()[p4b.ENTRY].get("stateEdit") == "native-update-only-v1")
        # A declaration alone, another framework, or a graph that refuses persistence cannot opt into that path.
        for changed_entry, changed_adapter, changed_graph in (
                ({**entry, "stateEdit": "native-update-only-v1"}, None, graph),
                ({**entry, "framework": "other"}, adapter, graph),
                ({**entry, "state": "save"}, adapter, graph),
                (entry, adapter, graph.copy(update={"checkpointer": False}))):
            with patch.dict(child.control["catalog"], {
                    p4b.ENTRY: (changed_entry, changed_adapter, changed_graph)}):
                check("stateEdit" not in described()[p4b.ENTRY])


CASES = (
    ("R24R2-STATE-EDIT-CAPABILITY", "transport-seam", case_state_edit_capability),
    ("R23B-HISTORY-SDK-IDS", "runtime", case_sdk_ids),
    ("R23B-HISTORY-LIMIT-ORDER", "transport-seam", case_limit_order),
    ("R23B-HOOK-SHAPES", "unit", case_hook_shapes),
    ("R23B-HISTORY-RESERVES", "transport-seam", case_reserves),
    ("R23B-HISTORY-OTHER-ENTRY-INDEPENDENT", "transport-seam", case_other_entry_independent),
    ("R23B-HISTORY-NO-CREATE", "unit+transport-seam", case_no_create),
    ("R23B-BAD-REQUEST-400", "transport-seam", case_bad_request),
    ("R23B-UNSUPPORTED-409", "transport-seam", case_unsupported),
    ("R23B-COPY-STILL-ROUTES", "transport-seam", case_copy_still_routes),
    ("R23B-DESCRIBE-UNCHANGED", "transport-seam", case_describe_unchanged),
)


def main():
    p4b.CASES = (*p4b.CASES, *CASES)
    original = p4b.proof_bindings

    def bindings(ctx):
        result = original(ctx)
        helper = ctx.root / "omega_bridge" / "adapters" / "_langgraph_thread_copy.py"
        result["omega_bridge/adapters/_langgraph_thread_copy.py"] = p4b.digest(helper)
        for name in ("test_native_history_transport.py", "test_thread_copy_transport.py",
                     "test_thread_copy.py", "test_langgraph.py"):
            result["fixture/tests/" + name] = p4b.digest(Path(__file__).with_name(name))
        return result

    p4b.proof_bindings = bindings
    return p4b.main()


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        print("! R23B-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
