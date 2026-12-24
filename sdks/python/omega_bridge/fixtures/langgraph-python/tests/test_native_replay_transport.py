"""CLOUD-ONLY native replay transport extension of the pinned-SDK P4b runner.

Same --bridge-root/--bootstrap/--out CLI; original twelve P4b cases unchanged.
Eight original behavior cases expect named RED assertions on BASE, with two
GREEN routing controls and an additional entry-isolation case. Real-child
replay uses the official graph/model-only seam;
reservation and lifecycle cases use the actual HTTP handler/catalog seam.
No cases execute on import; no raw checkpoints or exception details are logged.
This proves child transport only, not a Studio replay workflow.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import operator
from pathlib import Path
import tempfile
import threading
import time
from typing import Annotated, TypedDict
from unittest.mock import patch
from urllib.parse import quote

SPEC = importlib.util.spec_from_file_location(
    "_replay_transport_history", Path(__file__).with_name("test_native_history_transport.py"))
history_transport = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(history_transport)
transport = history_transport.transport
p4b, check, expect = transport.p4b, transport.check, history_transport.expect
CAPABILITY = "idle-root-sdk-v1"
BUSY = (409, {"error": "thread_busy"})


def replay_body(checkpoint="selected-sdk-id", run="replay-run", content=True, entry=p4b.ENTRY):
    return {"entryId": entry, "runId": run, "checkpointId": checkpoint,
            "traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01", "contentLane": content}


def replay(child, checkpoint="selected-sdk-id", thread="source", run="replay-run", content=True,
           entry=p4b.ENTRY):
    return child.request("POST", "threads/" + quote(thread, safe="") + "/replay",
                         replay_body(checkpoint, run, content, entry))


def snapshots(child, thread="source"):
    status, body = history_transport.history(child, thread)
    check(status == 200)
    return body["checkpoints"]


class TraceState(TypedDict):
    events: Annotated[list[str], operator.add]


def seed_trace(child, thread="source"):
    from langgraph.graph import END, START, StateGraph

    calls = []
    builder = StateGraph(TraceState)

    def node(name):
        def invoke(state):
            calls.append((name, list(state["events"])))
            return {"events": [name + "-" + str(sum(label == name for label, _ in calls))]}
        return invoke

    for name in ("first", "second", "last"):
        builder.add_node(name, node(name))
    for before, after in ((START, "first"), ("first", "second"), ("second", "last"), ("last", END)):
        builder.add_edge(before, after)
    entry, adapter, _ = child.control["catalog"][p4b.ENTRY]
    child.control["catalog"][p4b.ENTRY] = (entry, adapter, builder.compile())
    body = {**replay_body(run="seed-trace"), "threadId": thread, "input": {"events": ["original"]},
            "previous": None, "history": [], "resume": None}
    del body["checkpointId"]
    status, frames = child.request("POST", "runs", body)
    check(status == 200)
    check(p4b.terminal(frames)["output"]["events"] == ["original", "first-1", "second-1", "last-1"])
    selected = [item for item in snapshots(child, thread) if item["next"] == ["second"]]
    check(len(selected) == 1)
    return selected[0]["checkpoint_id"], calls


def case_middle(ctx):
    with transport.server(ctx) as child:
        selected, calls = seed_trace(child)
        before = snapshots(child)
        status, frames = replay(child, selected)
        expect(status == 200, "replay_middle_route_missing")
        check([name for name, _ in calls] == ["first", "second", "last", "second", "last"])
        check(calls[3][1] == ["original", "first-1"])
        check(p4b.terminal(frames)["output"]["events"] ==
              ["original", "first-1", "second-2", "last-2"])
        check([frame["node"] for frame in frames if frame["kind"] == "update"] == ["second", "last"])
        after = {item["checkpoint_id"]: item for item in snapshots(child)}
        check(all(after[item["checkpoint_id"]] == item for item in before))
    # Unmodified child, persisted SDK identity, encoded thread and process restart.
    thread = "replay / quoted ' thread"
    with tempfile.TemporaryDirectory(prefix="replay-real-child-") as root:
        data = Path(root) / "data"
        with p4b.RuntimeChild(ctx, data) as child:
            transport.seed(child, thread, "replay-original")
            selected = [item for item in snapshots(child, thread) if item["next"] == ["llm_call"]]
            check(len(selected) == 1)
        with p4b.RuntimeChild(ctx, data) as child:
            for content in (True, False):
                status, frames = replay(child, selected[0]["checkpoint_id"], thread, content=content)
                check(status == 200)
                p4b.assert_output(p4b.terminal(frames)["output"], "replay-original", 1, ctx.seam)
                text = "".join(frame["text"] for frame in frames if frame["kind"] == "message")
                check(text == (ctx.seam.expected_reply("replay-original", 1) if content else ""))


def case_none_input(ctx):
    with transport.server(ctx) as child:
        seen, closed = [], []

        async def capture(agent, input, state, *, checkpoint_id):
            seen.append((input, state, checkpoint_id))
            try:
                yield {"kind": "message", "text": "content-lane-probe"}
                yield {"kind": "update", "node": "probe", "data": {"ok": True}}
                yield {"kind": "final", "output": {"replayed": True}}
            finally:
                closed.append(True)

        with patch.object(child.adapter, "replay", capture):
            for content in (False, True):
                status, frames = replay(child, content=content)
                expect(len(seen) == len(closed) == (2 if content else 1), "replay_none_input_hook_not_selected")
                check(status == 200 and p4b.terminal(frames)["output"] == {"replayed": True})
                input, state, checkpoint = seen[-1]
                check(input is None and checkpoint == "selected-sdk-id")
                check(state == {"entryId": p4b.ENTRY, "threadId": "source", "runId": "replay-run",
                                "previous": None, "history": [], "resume": None,
                                "traceparent": replay_body()["traceparent"], "contentLane": content,
                                "dataDir": str(transport.directory(child, "source"))})
                check(any(frame["kind"] == "message" for frame in frames) is content)
            # Caller fields on ordinary runs never select the internal replay path.
            body = {**replay_body(run="ordinary"), "threadId": "ordinary", "input": p4b.native_input("normal"),
                    "previous": None, "history": [], "resume": None, "replay": True}
            status, frames = child.request("POST", "runs", body)
            check(status == 200 and len(seen) == 2)
            p4b.assert_output(p4b.terminal(frames)["output"], "normal", 1, ctx.seam)

        async def invalid(*args, **kwargs):
            yield {"kind": "update", "node": "not/a/node", "data": None}

        with patch.object(child.adapter, "replay", invalid):
            status, frames = replay(child)
            check(status == 200 and p4b.terminal(frames, "error")["code"] == "adapter_failed")
        check(not child.control["ACTIVE"] and not child.control["CHECKPOINT_OPERATIONS"])


def case_unknown_terminal(ctx):
    with transport.server(ctx) as child:
        transport.seed(child)
        transport.seed(child, "foreign", "foreign-original")
        foreign = snapshots(child, "foreign")[0]["checkpoint_id"]
        before = transport.native.rows(transport.directory(child, "source"))
        refusals = set()
        for checkpoint in ("unknown-sdk-checkpoint", foreign):
            status, frames = replay(child, checkpoint)
            expect(status == 200, "replay_unknown_not_streaming")
            check(len(frames) == 1 and set(frames[0]) == {"kind", "message", "code"})
            check((frames[0]["kind"], frames[0]["code"]) == ("error", "adapter_failed"))
            # The reason is given, and it is the same for an unknown checkpoint and for another thread's.
            check(frames[0]["message"].startswith("Adapter execution failed: "))
            refusals.add(frames[0]["message"])
            check(not any(text in frames[0]["message"] for text in (checkpoint, "foreign")))
            check(transport.native.rows(transport.directory(child, "source")) == before)
            check(not child.control["ACTIVE"] and not child.control["CHECKPOINT_OPERATIONS"])
        check(len(refusals) == 1)
        check(child.run("after-unknown", thread="source")[0] == 200)


def wait_entered(entered, pending, code):
    deadline = time.monotonic() + 10
    while not entered.wait(0.01):
        expect(not pending.done(), code)
        expect(time.monotonic() < deadline, code + "_timeout")


def assert_replay_blocks(child):
    expect(child.run("must-not-run", thread="source") == BUSY, "replay_run_overlap_admitted")
    check(replay(child, run="overlap") == BUSY)
    check(history_transport.history(child) == BUSY)
    check(transport.forget(child, "source") == BUSY)
    for source, target in (("source", "target"), ("target", "source")):
        check(transport.copy(child, source, target) == BUSY)
    check(replay(child, thread="other") == (409, {"error": "run_active"}))
    with child.control["CONTROL"]:
        check("replay-run" in child.control["ACTIVE"])
        check((p4b.ENTRY, "source") in child.control["CHECKPOINT_OPERATIONS"])
    check(child.get("health")[0] == 200)


def case_run_mutex(ctx):
    with transport.server(ctx) as child:
        for phase in ("reserved", "running", "finishing", "closing"):
            with child.control["CONTROL"]:
                child.control["ACTIVE"]["held"] = {"entryId": p4b.ENTRY, "threadId": "source", "phase": phase}
            try:
                expect(replay(child) == BUSY, "replay_did_not_refuse_active_run")
            finally:
                with child.control["CONTROL"]:
                    del child.control["ACTIVE"]["held"]
        for reservation in ("FORGETTING", "COPYING", "CHECKPOINT_OPERATIONS"):
            with child.control["CONTROL"]:
                child.control[reservation].add((p4b.ENTRY, "source"))
            try:
                check(replay(child) == BUSY)
            finally:
                with child.control["CONTROL"]:
                    child.control[reservation].remove((p4b.ENTRY, "source"))
        selected, _ = seed_trace(child)
        for fail in (False, True):
            with history_transport.held_sdk_close(fail=fail) as (entered, release, settled):
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pending = pool.submit(replay, child, selected)
                    try:
                        wait_entered(entered, pending, "replay_never_entered_sdk_close")
                        assert_replay_blocks(child)
                        check(not pending.done() and not settled.is_set())
                    finally:
                        release.set()
                    status, frames = pending.result(timeout=10)
                    check(status == 200 and settled.is_set())
                    p4b.terminal(frames, "error" if fail else "final")
            check(not child.control["ACTIVE"] and not child.control["CHECKPOINT_OPERATIONS"])
        with transport.copying(child) as (pending, release, _, _):
            try:
                check(replay(child) == BUSY and replay(child, thread="target") == BUSY)
            finally:
                release.set()
            check(pending.result(timeout=10)[0] == 200)
        with history_transport.held_sdk_close() as (entered, release, _):
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(history_transport.history, child)
                try:
                    history_transport.wait_entered(entered, pending)
                    check(replay(child) == BUSY)
                finally:
                    release.set()
                check(pending.result(timeout=10)[0] == 200)


def case_other_entry_independent(ctx):
    with transport.server(ctx) as child:
        selected, _ = seed_trace(child)
        for phase in ("reserved", "running", "finishing", "closing"):
            record = {"entryId": "other-entry", "threadId": "source", "phase": phase}
            with child.control["CONTROL"]:
                child.control["ACTIVE"]["held"] = record
            try:
                status, frames = replay(child, selected)
                expect(status == 200, "replay_blocked_by_other_entry_run")
                p4b.terminal(frames)
                check(child.control["ACTIVE"]["held"] is record)
            finally:
                with child.control["CONTROL"]:
                    del child.control["ACTIVE"]["held"]
        thread = ("other-entry", "source")
        for reservation in ("FORGETTING", "COPYING", "CHECKPOINT_OPERATIONS"):
            with child.control["CONTROL"]:
                child.control[reservation].add(thread)
            try:
                status, frames = replay(child, selected)
                expect(status == 200, "replay_blocked_by_other_entry_reservation")
                p4b.terminal(frames)
                check(thread in child.control[reservation])
            finally:
                with child.control["CONTROL"]:
                    child.control[reservation].remove(thread)


def case_cancel_cleanup(ctx):
    with transport.server(ctx) as child:
        selected, _ = seed_trace(child)
        entered, closed = threading.Event(), threading.Event()
        original = child.adapter.replay

        async def paused(*args, **kwargs):
            stream = original(*args, **kwargs)
            try:
                async for event in stream:
                    yield event
                    entered.set()
                    await asyncio.Event().wait()
            finally:
                await stream.aclose()
                closed.set()

        # The shared run reader accepts only run terminals; a cancelled replay ends with "cancelled".
        with (patch.object(child.adapter, "replay", paused),
              patch.object(p4b, "TERMINALS", p4b.TERMINALS | {"cancelled"}),
              history_transport.held_sdk_close() as (closing, release, settled)):
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(replay, child, selected)
                try:
                    wait_entered(entered, pending, "replay_cancel_never_entered_stream")
                    assert_replay_blocks(child)
                    check(transport.request(child, "POST", "runs/replay-run/cancel") ==
                          (202, {"status": "requested"}))
                    wait_entered(closing, pending, "replay_cancel_did_not_close_sdk")
                    assert_replay_blocks(child)
                    check(not settled.is_set() and not closed.is_set() and not pending.done())
                    check(transport.request(child, "POST", "runs/replay-run/cancel")[0] == 202)
                finally:
                    release.set()
                status, frames = pending.result(timeout=10)
                check(status == 200 and settled.is_set() and closed.is_set())
                p4b.terminal(frames, "cancelled")
        check(transport.request(child, "POST", "runs/replay-run/cancel")[0] == 404)
        check(not child.control["ACTIVE"] and not child.control["CHECKPOINT_OPERATIONS"])
        # Deterministic disconnected-writer seam, while the actual SDK stream is open.
        handler = child.server.RequestHandlerClass
        original_emit = handler.emit

        def disconnected(self, kind, payload):
            if kind == "update":
                raise BrokenPipeError
            return original_emit(self, kind, payload)

        with (patch.object(handler, "emit", disconnected),
              history_transport.held_sdk_close() as (closing, release, settled)):
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(replay, child, selected)
                try:
                    wait_entered(closing, pending, "replay_disconnect_did_not_close_sdk")
                    assert_replay_blocks(child)
                    check(not settled.is_set() and not pending.done())
                finally:
                    release.set()
                check(pending.result(timeout=10) == (200, []))
                check(settled.is_set())
        check(not child.control["ACTIVE"] and not child.control["CHECKPOINT_OPERATIONS"])
        check(transport.forget(child, "source")[0] == 200)


def case_bad_request(ctx):
    with transport.server(ctx) as child:
        valid = replay_body()
        endpoint = "threads/source/replay"
        check(transport.request(child, "POST", endpoint, valid,
                                headers={"Authorization": "Bearer wrong"})[0] == 401)
        bodies = [None, [], {}, {**valid, "entryId": "unknown"}, {**valid, "entryId": []}]
        bodies += [{key: value for key, value in valid.items() if key != missing} for missing in valid]
        for name in ("runId", "checkpointId"):
            bodies += [{**valid, name: value} for value in (None, 1, [], "", " ", "bad\nvalue", "\ud800")]
        bodies += [{**valid, "traceparent": value} for value in (None, 1, [])]
        bodies += [{**valid, "contentLane": value} for value in (None, 0, 1, "true")]
        bodies += [{**valid, key: None} for key in ("configurable", "checkpoint_ns", "namespace", "input",
                                                   "context", "previous", "history", "resume", "threadId", "dataDir")]
        for body in bodies:
            expect(transport.request(child, "POST", endpoint, body) ==
                   (400, {"error": "checkpoint_replay_invalid_request"}), "replay_bad_request_fixed_code_missing")
        for endpoint in ("threads//replay", "threads/bad/path/replay", "threads/%00/replay",
                         "threads/%FF/replay", "threads/%ZZ/replay", "threads/%20/replay"):
            check(transport.request(child, "POST", endpoint, valid) ==
                  (400, {"error": "checkpoint_replay_invalid_request"}))
        for endpoint in ("threads/source/replay/extra", "threads/source/replay?x=1", "threads/source/replaycat"):
            check(transport.request(child, "POST", endpoint, valid) == (400, {"error": "invalid_thread_operation"}))
        for raw, headers in ((b"{", {}), (b'{"entryId": NaN}', {}), (b"", {"Content-Length": "-1"}),
                             (b"", {"Content-Length": "1048577"})):
            check(transport.request(child, "POST", "threads/source/replay", raw=raw, headers=headers) ==
                  (400, {"error": "checkpoint_replay_invalid_request"}))
        check(not list(child.data.iterdir()))
        check(not child.control["ACTIVE"] and not child.control["CHECKPOINT_OPERATIONS"])


def case_unsupported(ctx):
    with transport.server(ctx) as child:
        unsupported = (409, {"error": "checkpoint_replay_unsupported"})
        expect(replay(child, entry="unsupported") == unsupported, "replay_unsupported_not_409")
        for supported in (False, 1, None):
            with patch.object(child.adapter, "supports_native_replay", lambda agent: supported):
                check(replay(child) == unsupported)
        for name in ("native_history", "replay"):
            with patch.object(child.adapter, name, None):
                check(replay(child) == unsupported)
        with patch.object(child.adapter, "supports_native_replay", side_effect=RuntimeError("private-gate-detail")):
            check(replay(child) == (500, {"error": "checkpoint_replay_failed"}))
        check(not list(child.data.iterdir()))
        check(not child.control["ACTIVE"] and not child.control["CHECKPOINT_OPERATIONS"])


def case_describe(ctx):
    with transport.server(ctx) as child:
        def described():
            status, body = child.get("describe")
            check(status == 200)
            return {entry["id"]: entry for entry in body["entries"]}

        expect(described()[p4b.ENTRY].get("checkpointReplay") == CAPABILITY, "replay_describe_capability_missing")
        for entry, _, _ in child.control["catalog"].values():
            entry["checkpointReplay"] = "adapter-forged-value"
        check(described()[p4b.ENTRY]["checkpointReplay"] == CAPABILITY)
        check("checkpointReplay" not in described()["unsupported"])
        for supported in (False, 1, None):
            with patch.object(child.adapter, "supports_native_replay", lambda agent: supported):
                check("checkpointReplay" not in described()[p4b.ENTRY])
        for name in ("native_history", "replay"):
            with patch.object(child.adapter, name, None):
                check("checkpointReplay" not in described()[p4b.ENTRY])
        check(described()[p4b.ENTRY]["threadCopy"] == transport.CAPABILITY)


def case_history_still_routes(ctx):
    with transport.server(ctx) as child:
        transport.seed(child)
        expected = asyncio.run(history_transport.sdk_snapshots(
            ctx.load_project().agent, transport.directory(child, "source"), "source"))
        check(snapshots(child) == expected)


CASES = (
    ("R23C-REPLAY-MIDDLE", "runtime+transport-seam", case_middle),
    ("R23C-REPLAY-NONE-INPUT", "transport-seam", case_none_input),
    ("R23C-REPLAY-UNKNOWN-TERMINAL", "transport-seam", case_unknown_terminal),
    ("R23C-REPLAY-RUN-MUTEX", "transport-seam", case_run_mutex),
    ("R23C-REPLAY-OTHER-ENTRY-INDEPENDENT", "transport-seam", case_other_entry_independent),
    ("R23C-CANCEL-CLEANUP", "transport-seam", case_cancel_cleanup),
    ("R23C-BAD-REQUEST-400", "transport-seam", case_bad_request),
    ("R23C-UNSUPPORTED-409", "transport-seam", case_unsupported),
    ("R23C-DESCRIBE-ADVERTISES", "transport-seam", case_describe),
    ("R23C-COPY-STILL-ROUTES", "transport-seam", history_transport.case_copy_still_routes),
    ("R23C-HISTORY-STILL-ROUTES", "transport-seam", case_history_still_routes),
)


def main():
    p4b.CASES = (*p4b.CASES, *CASES)
    original = p4b.proof_bindings

    def bindings(ctx):
        result = original(ctx)
        helper = ctx.root / "omega_bridge" / "adapters" / "_langgraph_thread_copy.py"
        result["omega_bridge/adapters/_langgraph_thread_copy.py"] = p4b.digest(helper)
        for name in ("test_native_replay_transport.py", "test_native_history_transport.py",
                     "test_thread_copy_transport.py", "test_thread_copy.py", "test_langgraph.py"):
            result["fixture/tests/" + name] = p4b.digest(Path(__file__).with_name(name))
        return result

    p4b.proof_bindings = bindings
    return p4b.main()


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        print("! R23C-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
