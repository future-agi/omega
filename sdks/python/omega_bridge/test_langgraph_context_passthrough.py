"""Per-run LangGraph `context` for a graph with no context_schema, through the pinned real SDK and child.

Ruling RSI-LANGGRAPH-CONTEXT-WITHOUT-SCHEMA (amended): the child passes such a context through to `Runtime.context`
and `get_runtime().context` under configurable's own limits (a JSON object, 64 KiB of compact UTF-8, reserved keys),
and does not interpret it. A graph that declares a context_schema keeps strict validation. Planted values in
pass-through context, in schema'd context and in configurable stay out of the child's logs, its OTLP export (the
payload the host's trace relay forwards) and its error bodies.
No model or external network; loopback HTTP is the existing child transport. Run as a script with the same explicit
bindings as test_langgraph_configurable.py.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import http.server
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import threading

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"plain": "./selected.py:agent", "typed": "./selected.py:typed"}
SOURCE = '''import json
from typing import TypedDict
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langgraph.graph import StateGraph, START, END
from langgraph.runtime import Runtime, get_runtime

class State(TypedDict, total=False):
    node_context: object
    tool_context: object
    configurable_keys: list

@tool
def lookup(query: str) -> str:
    """Return the run context the tool sees."""
    return json.dumps(get_runtime().context, sort_keys=True)

def read(state: State, runtime: Runtime, config: RunnableConfig):
    return {"node_context": runtime.context, "tool_context": json.loads(lookup.invoke({"query": "q"})),
            "configurable_keys": sorted(key for key in config["configurable"] if not key.startswith("__"))}

class Typed(TypedDict):
    token: str
    limit: int

def build(**options):
    builder = StateGraph(State, **options)
    builder.add_node("read", read)
    builder.add_edge(START, "read")
    builder.add_edge("read", END)
    return builder.compile()

agent = build()
typed = build(context_schema=Typed)
'''
RESERVED = ("thread_id", "checkpoint_id", "checkpoint_ns", "checkpoint_map", "__", "__pregel_send", "__custom",
            "langgraph_auth_user", "langgraph_auth_user_id", "langgraph_auth_permissions")
# What a refused run body gets back: the same 400 and body configurable's refusals get.
REFUSED = (400, {"error": "Invalid run request"})
REPLAY_REFUSED = (400, {"error": "checkpoint_replay_invalid_request"})


def body(entry="plain", **extra):
    return {"runId": "context-run-" + secrets.token_hex(6), "entryId": entry, "threadId": "stable",
            "input": {}, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True, **extra}


def raw_request(runtime, endpoint, payload):
    """POST bytes as given (json.dumps keeps NaN/Infinity tokens); returns status and the whole bounded body."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(payload).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        data = response.read(4194305)
        if len(data) > 4194304:
            raise RuntimeError("fixture_response_too_large")
        return response.status, data
    finally:
        connection.close()


def json_reply(status_and_raw):
    status, raw = status_and_raw
    try:
        return status, json.loads(raw)
    except ValueError:
        return status, raw


def final_output(raw):
    lines = [line[6:] for line in raw.splitlines() if line.startswith(b"data: ")]
    events = [line[7:] for line in raw.splitlines() if line.startswith(b"event: ")]
    return events[-1].decode() if events else None, json.loads(lines[-1]) if lines else None


def sized(size, key="payload"):
    prefix = json.dumps({key: ""}, separators=(",", ":"))
    return {key: "x" * (size - len(prefix))}


def native(context, typed=False):
    """The oracle: the same graph source compiled and invoked in process by the SDK itself."""
    namespace = {}
    exec(compile(SOURCE, "selected.py", "exec"), namespace)
    graph = namespace["typed" if typed else "agent"]
    return graph.invoke({}, context=context) if context is not None else graph.invoke({})


class _Collector(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        self.server.payloads.append(self.path.encode() + b"\n" + bytes(str(self.headers), "latin-1") + self.rfile.read(length))
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *unused):
        pass


@contextlib.contextmanager
def otlp_collector():
    """A loopback OTLP/HTTP collector standing in for the host's trace relay: it keeps every payload it receives."""
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Collector)
    server.payloads = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()


@contextlib.contextmanager
def logged_child(root, extra_env, log):
    """The harness child, with its stdout and stderr written to `log` and extra environment (the relay's OTLP target)."""
    harness = S.HARNESS
    real = harness.subprocess.Popen

    def popen(argv, **options):
        if "runtime_child.py" not in " ".join(map(str, argv)):
            return real(argv, **options)  # e.g. the Postgres-mode harness starting its throwaway cluster
        # The bootstrap itself, not runtime_child.py around it: that shim sends the child's log to /dev/null, and no model runs here.
        argv = [sys.executable, "-I", "-B", argv[argv.index("--bootstrap") + 1]]
        options["env"] = {**options["env"], **extra_env}
        options["stdout"] = log
        options["stderr"] = log
        return real(argv, **options)
    harness.subprocess.Popen = popen
    try:
        runtime = S.child(root).__enter__()
    finally:
        harness.subprocess.Popen = real
    try:
        yield runtime
    finally:
        runtime.__exit__(None, None, None)


def relay_env(collector):
    endpoint = "http://127.0.0.1:%d" % collector.server_address[1]
    headers = "x-omega-trace-relay=fixture-capability"
    return {"OTEL_EXPORTER_OTLP_ENDPOINT": endpoint, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": endpoint + "/v1/traces",
            "OTEL_EXPORTER_OTLP_HEADERS": headers, "OTEL_EXPORTER_OTLP_TRACES_HEADERS": headers,
            "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/protobuf",
            "OTEL_BSP_SCHEDULE_DELAY": "50"}


def cases():
    class ContextPassthrough(S.Assertions):
        def output(self, runtime, entry="plain", **extra):
            status, frames = runtime.request("POST", "runs", body(entry, **extra))
            self.assertEqual(status, 200)
            return self.terminal(frames)["output"]

        def test_schemaless_graph_reads_context_in_node_and_tool_like_native_oracle(self):
            context = {"user": "fixture-user", "nested": {"list": [None, True, 2, 1.5, "雪"], "thread_id": "business"}}
            expected = native(context)
            self.assertEqual(expected["node_context"], context)
            self.assertEqual(expected["tool_context"], context)
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                entries = {entry["id"]: entry for entry in self.ready(runtime, ["plain", "typed"])}
                self.assertNotIn("contextSchema", entries["plain"])
                self.assertIn("contextSchema", entries["typed"])
                out = self.output(runtime, context=context)
                self.assertEqual((out["node_context"], out["tool_context"]), (expected["node_context"], expected["tool_context"]))
                # Per run: omitting it gives the SDK's own default (None), as natively.
                self.assertEqual(self.output(runtime)["node_context"], native(None)["node_context"])
                self.assertEqual(self.output(runtime, context={})["node_context"], native({})["node_context"])

        def test_schemaless_context_composes_with_configurable_and_replay(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["plain", "typed"])
                out = self.output(runtime, context={"region": "eu"}, configurable={"user_id": "u"})
                self.assertEqual(out["node_context"], {"region": "eu"})
                self.assertIn("user_id", out["configurable_keys"])
                status, raw = raw_request(runtime, "threads/stable/history", {"entryId": "plain", "limit": 10})
                self.assertEqual(status, 200)
                snapshots = [row for row in json.loads(raw)["checkpoints"] if row["next"] == ["read"]]
                self.assertTrue(snapshots)
                status, frames = runtime.request("POST", "threads/stable/replay", {
                    "entryId": "plain", "runId": "replay-context", "checkpointId": snapshots[0]["checkpoint_id"],
                    "traceparent": "", "contentLane": True, "context": {"region": "us"}})
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["node_context"], {"region": "us"})

        def test_schemaless_context_exactly_64_kib_accepted_and_one_more_byte_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["plain", "typed"])
                self.assertEqual(self.output(runtime, context=sized(65536))["node_context"], sized(65536))
                self.assertEqual(json_reply(raw_request(runtime, "runs", body(context=sized(65537)))), REFUSED)
                # The size counts compact UTF-8 bytes, as configurable's does.
                wide = {"payload": "雪" * 21840 + "xx"}
                self.assertEqual(len(json.dumps(wide, ensure_ascii=False, separators=(",", ":")).encode()), 65536)
                self.assertEqual(self.output(runtime, context=wide)["node_context"], wide)
                self.assertEqual(json_reply(raw_request(runtime, "runs", body(context={"payload": wide["payload"] + "x"}))), REFUSED)
                self.assertEqual(json_reply(raw_request(runtime, "runs", body(configurable={"payload": wide["payload"] + "x"}))), REFUSED)

        def test_schemaless_context_json_values_accepted_and_non_json_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["plain", "typed"])
                self.assertEqual(self.output(runtime, context={"x": 1.5, "y": [None, False]})["node_context"], {"x": 1.5, "y": [None, False]})
                for value in ({"x": float("nan")}, {"x": float("inf")}, {"nested": [float("-inf")]}, None, [], "context", 1, True):
                    self.assertEqual(json_reply(raw_request(runtime, "runs", body(context=value))), REFUSED)
                    self.assertEqual(json_reply(raw_request(runtime, "runs", body(configurable=value))), REFUSED)

        def test_schemaless_context_business_keys_accepted_and_reserved_keys_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["plain", "typed"])
                self.assertEqual(self.output(runtime, context={"user": {"thread_id": "nested-ok"}})["node_context"],
                                 {"user": {"thread_id": "nested-ok"}})
                for key in RESERVED:
                    self.assertEqual(json_reply(raw_request(runtime, "runs", body(context={key: "foreign"}))), REFUSED)
                    self.assertEqual(json_reply(raw_request(runtime, "runs", body(configurable={key: "foreign"}))), REFUSED)
                    replay = {"entryId": "plain", "runId": "invalid-replay", "checkpointId": "foreign",
                              "traceparent": "", "contentLane": True}
                    self.assertEqual(json_reply(raw_request(runtime, "threads/stable/replay", {**replay, "context": {key: "x"}})), REPLAY_REFUSED)
                    self.assertEqual(json_reply(raw_request(runtime, "threads/stable/replay", {**replay, "configurable": {key: "x"}})), REPLAY_REFUSED)

    class ContextGuards(S.Assertions):
        def test_declared_context_schema_keeps_strict_validation(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["plain", "typed"])
                status, frames = runtime.request("POST", "runs", body("typed", context={"token": "t", "limit": 2}))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["node_context"], {"token": "t", "limit": 2})
                for context in ({"token": "t"}, {"token": "t", "limit": "2"}, {"token": 1, "limit": 2}, {"token": "t", "limit": 2.5}):
                    status, frames = runtime.request("POST", "runs", body("typed", context=context))
                    self.assertEqual(status, 200)
                    # Refused before the graph starts: one error frame, no node and no checkpoint.
                    self.assertEqual([frame["kind"] for frame in frames], ["error"])
                    self.assertEqual(frames[0]["code"], "adapter_failed")
                    self.assertTrue(frames[0]["message"].startswith("Adapter execution failed"))
                self.assertEqual(json_reply(raw_request(runtime, "runs", body("typed", context=[]))), REFUSED)

        def planted_runs(self, runtime, planted):
            """Every way a planted value reaches the child: accepted runs, refused runs and failed runs. Returns all bodies."""
            bodies = []
            accepted = [body(context={"api_token": planted["plain"]}, configurable={"user_token": planted["configurable"]}),
                        body("typed", context={"token": planted["typed"], "limit": 1}, configurable={"user_token": planted["configurable"]})]
            failing = [body("typed", context={"token": planted["typed"], "limit": planted["typed"]}),  # schema'd context, invalid
                       body("typed", context={"token": planted["typed"]}, configurable={"user_token": planted["configurable"]})]
            refused = [body(context={"api_token": planted["plain"], "thread_id": "x"}),
                       body(context={"api_token": planted["plain"], "pad": "x" * 65536}),
                       body(configurable={"user_token": planted["configurable"], "pad": "x" * 65536}),
                       body(context={"api_token": planted["plain"], "nan": float("nan")}),
                       body("typed", context={"token": planted["typed"], "limit": 1, "nan": float("nan")})]
            for payload in accepted:
                status, raw = raw_request(runtime, "runs", payload)
                self.assertEqual(status, 200)
                kind, final = final_output(raw)
                self.assertEqual(kind, "final")
                bodies.append(raw)
                yield "accepted", payload, final
            for payload in failing:
                status, raw = raw_request(runtime, "runs", payload)
                self.assertEqual(status, 200)
                self.assertEqual(final_output(raw)[0], "error")
                bodies.append(raw)
                yield "failed", payload, raw
            for payload in refused:
                status, raw = raw_request(runtime, "runs", payload)
                self.assertEqual(status, 400)
                bodies.append(raw)
                yield "refused", payload, raw

        def exercise(self):
            planted = {name: name + "-planted-" + secrets.token_hex(16) for name in ("plain", "typed", "configurable")}
            with S.project(SOURCE, GRAPHS) as root, otlp_collector() as collector, tempfile.TemporaryFile() as log:
                with logged_child(root, relay_env(collector), log) as runtime:
                    self.ready(runtime, ["plain", "typed"])
                    rows = list(self.planted_runs(runtime, planted))
                # The pass-through context reached the graph (so the absences below are not vacuous).
                finals = [final for kind, _, final in rows if kind == "accepted"]
                self.assertEqual(finals[0]["output"]["node_context"], {"api_token": planted["plain"]})
                self.assertEqual(finals[1]["output"]["node_context"], {"token": planted["typed"], "limit": 1})
                log.flush()
                log.seek(0)
                logs = log.read()
            return planted, rows, logs, collector.payloads

        def test_planted_values_absent_from_child_logs(self):
            planted, _, logs, _ = self.exercise()
            self.assertEqual(logs.count(b"failed: ValidationError: "), 2)  # Both failed runs are in the log.
            for value in planted.values():
                self.assertNotIn(value.encode(), logs)

        def test_planted_values_absent_from_otlp_relay_payloads(self):
            planted, _, _, payloads = self.exercise()
            for value in planted.values():
                for payload in payloads:
                    self.assertNotIn(value.encode(), payload)

        def test_planted_values_absent_from_error_bodies(self):
            planted, rows, _, _ = self.exercise()
            errors = [raw for kind, _, raw in rows if kind in ("failed", "refused")]
            self.assertEqual(len(errors), 7)
            for raw in errors:
                for value in planted.values():
                    self.assertNotIn(value.encode(), raw)

    return ContextPassthrough, ContextGuards


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "guards"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_context_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, guards = cases()
    classes = (red,) if args.suite == "red" else (guards,) if args.suite == "guards" else (guards, red)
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
    record = {"schema": "langgraph-context-passthrough-tests/1", "cases": result.rows,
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
        print("SETUP_ERROR context_passthrough_fixture", flush=True)
        raise SystemExit(2)
