"""Cloud-only per-run configurable tests using the pinned real SDK and child.

No model or external network; loopback HTTP is the existing child transport.
Run as a script with the same explicit bindings as test_langgraph_selection.py.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE = '''from typing import TypedDict
from langchain_core.runnables import RunnableConfig
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    seen: dict

def read(state, config: RunnableConfig):
    settings = config["configurable"]
    return {"seen": {"user_id": settings.get("user_id", "anonymous"),
                     "model": settings.get("model", "default"),
                     "options": settings.get("options"),
                     "thread_id": settings["thread_id"]}}

builder = StateGraph(State)
builder.add_node("read", read)
builder.add_edge(START, "read")
builder.add_edge("read", END)
agent = builder.compile()
'''
DEFAULT = {"user_id": "anonymous", "model": "default", "options": None, "thread_id": "stable"}
RESERVED = ("thread_id", "checkpoint_id", "checkpoint_ns", "checkpoint_map", "__", "__pregel_send", "__custom",
            "langgraph_auth_user", "langgraph_auth_user_id", "langgraph_auth_permissions")


def body(**extra):
    return {"runId": "configurable-run-" + secrets.token_hex(6), "entryId": "chosen", "threadId": "stable",
            "input": {}, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True, **extra}


def raw_request(runtime, endpoint, payload, *, configurable_json=None):
    """Read bounded raw bytes; optionally preserve JSON.stringify's number spelling."""
    encoded = json.dumps(payload).encode()
    if configurable_json is not None:
        assert "configurable" not in payload
        encoded = encoded[:-1] + b',"configurable":' + configurable_json + b'}'
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint,
                           encoded,
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        data = response.read(1048577)
        if len(data) > 1048576:
            raise RuntimeError("fixture_response_too_large")
        return response.status, data
    finally:
        connection.close()


def wire_configurable(number, size):
    """These are the nested number tokens JSON.stringify uses for 1e-7 and 1e-6."""
    prefix, suffix = b'{"options":{"amount":' + number + b'},"payload":"', b'"}'
    encoded = prefix + b'x' * (size - len(prefix) - len(suffix)) + suffix
    assert len(encoded) == size
    return encoded


def cases():
    class ConfigurableBehavior(S.Assertions):
        def output(self, runtime, **extra):
            status, frames = runtime.request("POST", "runs", body(**extra))
            self.assertEqual(status, 200)
            return self.terminal(frames)["output"]["seen"]

        def test_node_reads_json_configurable_without_context_schema(self):
            settings = {"user_id": "fixture-user", "model": "fixture-model",
                        "options": {"nested": [None, True, 2, 1.5, "雪"], "thread_id": "business-data"}}
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.output(runtime, configurable=settings), {**settings, "thread_id": "stable"})
                self.assertEqual(settings["options"]["thread_id"], "business-data")

        def test_600_nested_arrays_in_configurable_are_accepted(self):
            nested = None
            for _ in range(600):
                nested = [nested]
            settings = {"payload": nested}
            compact = json.dumps(settings, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self.assertEqual(S.REGISTRY._compact_json_size(settings), len(compact))
            self.assertTrue(S.REGISTRY.valid_configurable(settings))
            self.assertTrue(S.REGISTRY.valid_configurable(settings, json.dumps(body(configurable=settings))))

        def test_configurable_durability_streams_and_admission_options_compose(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = runtime.request("POST", "runs", body(
                    configurable={"user_id": "combined"}, durability="async",
                    streamModes=["debug", "tasks"], multitaskStrategy="interrupt"))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["seen"], {**DEFAULT, "user_id": "combined"})
                events = {frame.get("data", {}).get("event") for frame in frames if frame["kind"] == "update"}
                self.assertTrue({"graph_debug", "graph_task"} <= events)
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)
                self.assertEqual(self.output(runtime), DEFAULT)
                for invalid in ({"durability": "invalid"}, {"streamModes": ["values"]},
                                {"multitaskStrategy": "not-a-strategy"}):
                    status, _ = runtime.request("POST", "runs", body(configurable={}, **invalid))
                    self.assertEqual(status, 400)

        def test_configurable_is_per_run_and_omission_restores_defaults(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for user in ("first", "second"):
                    self.assertEqual(self.output(runtime, configurable={"user_id": user}), {**DEFAULT, "user_id": user})
                self.assertEqual(self.output(runtime), DEFAULT)
                self.assertEqual(self.output(runtime, configurable={}), DEFAULT)

        def test_replay_uses_new_configurable_after_child_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.output(runtime), DEFAULT)
                    status, raw = raw_request(runtime, "threads/stable/history", {"entryId": "chosen", "limit": 10})
                    self.assertEqual(status, 200)
                    snapshots = [row for row in json.loads(raw)["checkpoints"] if row["next"] == ["read"]]
                    self.assertEqual(len(snapshots), 1)
                    checkpoint_id = snapshots[0]["checkpoint_id"]
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    request = {"entryId": "chosen", "runId": "replay-configurable", "checkpointId": checkpoint_id,
                               "traceparent": "", "contentLane": True,
                               "configurable": {"user_id": "replay-user", "model": "replay-model"}}
                    status, frames = restarted.request("POST", "threads/stable/replay", request)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"]["seen"],
                                     {**DEFAULT, "user_id": "replay-user", "model": "replay-model"})

        def assert_wire_number_boundary(self, runtime, endpoint, payload):
            for number in (b"1e-7", b"0.000001"):
                exact = wire_configurable(number, 65536)
                # Python changes these tokens in opposite directions: 1e-07 and 1e-06.
                reencoded = json.dumps(json.loads(exact), ensure_ascii=False, separators=(",", ":")).encode()
                self.assertNotEqual(len(reencoded), len(exact))
                payload = {**payload, "runId": payload["runId"] + "-" + secrets.token_hex(6)}  # one run id per run
                status, raw = raw_request(runtime, endpoint, payload, configurable_json=exact)
                self.assertEqual(status, 200)
                self.assertIn(b"event: final\n", raw)
                final = json.loads([line[6:] for line in raw.splitlines() if line.startswith(b"data: ")][-1])
                self.assertEqual(final["output"]["seen"],
                                 {**DEFAULT, "options": {"amount": json.loads(number)}})
                status, _ = raw_request(runtime, endpoint, payload,
                                        configurable_json=wire_configurable(number, 65537))
                self.assertEqual(status, 400)

        def test_wire_number_size_boundary_for_real_child_run(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assert_wire_number_boundary(runtime, "runs", body())

        def test_wire_number_size_boundary_for_real_child_replay(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.output(runtime), DEFAULT)
                status, raw = raw_request(runtime, "threads/stable/history", {"entryId": "chosen", "limit": 10})
                self.assertEqual(status, 200)
                snapshots = [row for row in json.loads(raw)["checkpoints"] if row["next"] == ["read"]]
                self.assertEqual(len(snapshots), 1)
                self.assert_wire_number_boundary(runtime, "threads/stable/replay", {
                    "entryId": "chosen", "runId": "wire-number-replay", "checkpointId": snapshots[0]["checkpoint_id"],
                    "traceparent": "", "contentLane": True})

        def test_compact_utf8_size_boundary_accepts_exactly_64_kib(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for text in ("x" * 65522, "雪" * 21840 + "xx"):
                    self.assertEqual(self.output(runtime, configurable={"payload": text}), DEFAULT)
                    status, _ = runtime.request("POST", "runs", body(configurable={"payload": text + "x"}))
                    self.assertEqual(status, 400)

    class ConfigurableControls(S.Assertions):
        def test_reserved_keys_are_refused_with_400_for_run_and_replay(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for key in RESERVED:
                    settings = {key: "foreign"}
                    status, _ = runtime.request("POST", "runs", body(configurable=settings))
                    self.assertEqual(status, 400)
                    status, _ = runtime.request("POST", "threads/stable/replay", {
                        "entryId": "chosen", "runId": "invalid-replay", "checkpointId": "foreign",
                        "traceparent": "", "contentLane": True, "configurable": settings})
                    self.assertEqual(status, 400)
                self.assertFalse((root / ".data/adapters").exists())

        def test_non_objects_and_nonfinite_values_are_refused_with_400(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value in (None, [], "settings", 1, True, {"nested": [float("nan")]}, {"x": float("inf")}):
                    status, _ = raw_request(runtime, "runs", body(configurable=value))
                    self.assertEqual(status, 400)
                    status, _ = raw_request(runtime, "threads/stable/replay", {
                        "entryId": "chosen", "runId": "invalid-replay", "checkpointId": "foreign",
                        "traceparent": "", "contentLane": True, "configurable": value})
                    self.assertEqual(status, 400)
                self.assertFalse((root / ".data/adapters").exists())

        def test_oversize_object_is_refused_before_state_creation(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, _ = runtime.request("POST", "runs", body(configurable={"payload": "x" * 65523}))
                self.assertEqual(status, 400)
                self.assertFalse((root / ".data/adapters").exists())

        def test_omitted_configurable_preserves_exact_sse_bytes(self):
            expected = (b'event: update\ndata: {"node": "read", "data": {"event": "graph_update"}}\n\n'
                        b'event: final\ndata: {"output": {"seen": {"user_id": "anonymous", "model": "default", '
                        b'"options": null, "thread_id": "stable"}}}\n\n')
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for _ in range(2):
                    status, raw = raw_request(runtime, "runs", body())
                    self.assertEqual(status, 200)
                    self.assertEqual(raw, expected)

    return ConfigurableBehavior, ConfigurableControls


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
    spec = importlib.util.spec_from_file_location("_configurable_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-configurable-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no model, external network or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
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
        print("SETUP_ERROR configurable_fixture", flush=True)
        raise SystemExit(2)
