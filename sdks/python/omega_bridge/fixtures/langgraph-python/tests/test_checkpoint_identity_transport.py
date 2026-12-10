"""CLOUD-ONLY durable checkpoint identity extension of the pinned-SDK P4b runner (row 23 slice D).

Use --bridge-root/--bootstrap/--out as in test_langgraph.py. All P4b cases run unchanged, followed by the R23E
cases. A run that asks for checkpointIdentity on a thread gets one `checkpoint` frame per root SDK checkpoint,
emitted after the SDK persisted it (durability "sync"), carrying exactly the SDK checkpoint ID and its next nodes.
An ordinary run is unchanged. BASE expects the named RED cases and one GREEN control (R23E-OPT-IN-UNCHANGED).
No cases execute on import; no raw checkpoints or exception details are logged.
"""
from __future__ import annotations

import asyncio
import http.client
import operator
import importlib.util
import json
from pathlib import Path
import secrets
import tempfile
from typing import Annotated, TypedDict

SPEC = importlib.util.spec_from_file_location(
    "_identity_history", Path(__file__).with_name("test_native_history_transport.py"))
history = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(history)
transport, p4b, check, expect = history.transport, history.p4b, history.check, history.expect
FRAMES = {"message", "update", "custom", "checkpoint", *p4b.TERMINALS}


def body(prompt, thread, **extra):
    return {"runId": "run-" + secrets.token_hex(12), "entryId": p4b.ENTRY, "threadId": thread,
            "input": p4b.native_input(prompt), "previous": None, "history": [], "resume": None,
            "traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01", "contentLane": True, **extra}


def run(child, payload):
    """POST /runs; returns (status, frames) reading SSE to EOF, accepting checkpoint frames."""
    connection = http.client.HTTPConnection("127.0.0.1", child.port, timeout=60)
    try:
        connection.request("POST", "/omega-bridge/v1/runs", json.dumps(payload).encode(),
                           {"Authorization": "Bearer " + child.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            response.read(1048577)
            return response.status, []
        frames, event, data = [], None, []
        for raw in response:
            line = raw.decode("utf-8").rstrip("\r\n")
            if not line:
                if data:
                    check(event in FRAMES)
                    frames.append({"kind": event, **json.loads("\n".join(data))})
                event, data = None, []
            elif line.startswith("event:"):
                event = line[6:].lstrip()
            elif line.startswith("data:"):
                data.append(line[5:].lstrip())
        return 200, frames
    finally:
        connection.close()


def case_sdk_id_boundary(ctx):
    ctx.product()
    thread = "identity / quoted ' thread"
    with tempfile.TemporaryDirectory(prefix="identity-real-child-") as root:
        with p4b.RuntimeChild(ctx, Path(root) / "data") as child:
            status, frames = run(child, body("identity-first", thread, checkpointIdentity=True))
            check(status == 200)
            p4b.terminal(frames)
            emitted = [frame for frame in frames if frame["kind"] == "checkpoint"]
            expect(emitted, "checkpoint_identity_frames_missing")
            snapshots = asyncio.run(history.sdk_snapshots(ctx.load_project().agent,
                                                          transport.directory(child, thread), thread))
            # Oldest first, exactly the SDK's own root checkpoints of this run, and nothing else.
            check([set(frame) for frame in emitted] == [{"kind", "checkpointId", "next"}] * len(emitted))
            check([frame["checkpointId"] for frame in emitted] == [item["checkpoint_id"] for item in reversed(snapshots)])
            check([frame["next"] for frame in emitted] == [item["next"] for item in reversed(snapshots)])
            check(any(frame["next"] and frame["next"] != ["__start__"] for frame in emitted[:-1]))
            check(emitted[-1]["next"] == [])
            # Each frame precedes the terminal: identity is emitted during the run, never inferred after it.
            check(frames.index(emitted[-1]) < len(frames) - 1)


def case_opt_in_unchanged(ctx):
    with transport.server(ctx) as child:
        status, frames = run(child, body("ordinary-run", "plain-thread"))
        check(status == 200)
        p4b.terminal(frames)
        check(not any(frame["kind"] == "checkpoint" for frame in frames))


def case_identity_needs_thread(ctx):
    with transport.server(ctx) as child:
        for extra, thread in (({"checkpointIdentity": True}, None), ({"checkpointIdentity": "yes"}, "t"),
                              ({"checkpointIdentity": False}, "t"), ({"checkpointIdentity": 1}, "t")):
            status, frames = run(child, body("refused", thread, **extra))
            expect(status == 400 and not frames, "checkpoint_identity_request_not_validated")


def case_frame_validated(ctx):
    from omega_bridge import registry

    try:
        accepted = registry.validate_frame({"kind": "checkpoint", "checkpointId": "sdk-1", "next": ["tools", "fetch data", "__start__"]})
    except Exception:
        accepted = None
    expect(accepted == ("checkpoint", {"checkpointId": "sdk-1", "next": ["tools", "fetch data", "__start__"]}),
           "checkpoint_frame_rejected")
    for bad in ({"kind": "checkpoint", "checkpointId": "", "next": []},
                {"kind": "checkpoint", "checkpointId": "x", "next": "tools"},
                {"kind": "checkpoint", "checkpointId": "x", "next": [7]},
                {"kind": "checkpoint", "checkpointId": "x" * 201, "next": []},
                {"kind": "checkpoint", "checkpointId": "x", "next": [], "extra": 1},
                {"kind": "checkpoint", "checkpointId": "x", "next": [""]},
                {"kind": "checkpoint", "checkpointId": "x", "next": ["a\nb"]},
                {"kind": "checkpoint", "checkpointId": "x", "next": ["x" * 201]},
                {"kind": "checkpoint", "next": []}):
        try:
            registry.validate_frame(bad)
        except Exception:
            continue
        raise p4b.ProductFailure("invalid_checkpoint_frame_accepted")


class Fan(TypedDict):
    seen: Annotated[int, operator.add]


def case_native_next_verbatim(ctx):
    """65 pending nodes whose names are not plain names: next is the SDK's own list, verbatim, and the run succeeds."""
    ctx.product()
    from langgraph.graph import END, START, StateGraph

    names = [f"fetch data {index}" for index in range(65)]
    builder = StateGraph(Fan)
    for name in names:
        builder.add_node(name, lambda state: {"seen": 1})
        builder.add_edge(START, name)
        builder.add_edge(name, END)
    graph = builder.compile()
    with tempfile.TemporaryDirectory(prefix="identity-fanout-") as directory:
        state = {**p4b.thread_state(directory), "checkpointIdentity": True}

        async def collect():
            return [frame async for frame in ctx.adapter().run(graph, {"seen": 0}, state)]

        frames = asyncio.run(collect())
        emitted = [frame for frame in frames if frame["kind"] == "checkpoint"]
        expect(emitted and frames[-1]["kind"] == "final", "checkpoint_identity_frames_missing")
        from omega_bridge import registry

        for frame in emitted:
            registry.validate_frame(frame)
        snapshots = asyncio.run(history.sdk_snapshots(graph, Path(directory), state["threadId"]))
        check([frame["checkpointId"] for frame in emitted] == [item["checkpoint_id"] for item in reversed(snapshots)])
        # The stream and the history list the same pending names in different orders (both the SDK's own).
        check([sorted(frame["next"]) for frame in emitted] == [sorted(item["next"]) for item in reversed(snapshots)])
        check(any(sorted(frame["next"]) == sorted(names) for frame in emitted))
        check(frames[-1]["output"]["seen"] == 65)


CASES = (
    ("R23E-SDK-ID-BOUNDARY", "runtime", case_sdk_id_boundary),
    ("R23E-OPT-IN-UNCHANGED", "transport-seam", case_opt_in_unchanged),
    ("R23E-IDENTITY-NEEDS-THREAD", "transport-seam", case_identity_needs_thread),
    ("R23E-FRAME-VALIDATED", "unit", case_frame_validated),
    ("R23E-NATIVE-NEXT-VERBATIM", "unit+sdk", case_native_next_verbatim),
)


def main():
    p4b.CASES = (*p4b.CASES, *CASES)
    original = p4b.proof_bindings

    def bindings(ctx):
        result = original(ctx)
        for name in ("test_checkpoint_identity_transport.py", "test_native_history_transport.py",
                     "test_thread_copy_transport.py", "test_langgraph.py"):
            result["fixture/tests/" + name] = p4b.digest(Path(__file__).with_name(name))
        return result

    p4b.proof_bindings = bindings
    return p4b.main()


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception:
        print("! R23E-FIXTURE-SETUP", flush=True)
        exit_code = 2
    raise SystemExit(exit_code)
