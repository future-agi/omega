"""Cloud-only unittest seams using the BUILT bridge and real pinned LangGraph.

python -I -B /checkout/sdks/python/omega_bridge/fixtures/langgraph-python/tests/test_context_presets.py \
  --bridge-root /checkout/packages/studio-adapter-bridge/dist --out /proof/context-python.json

No pytest dependency, provider calls, fake SDK, model stand-in or test runs on import.
Separate from the TypeScript store/resolver tests: NOT a full Studio deployment invocation.
"""
import argparse
import asyncio
import contextlib
import http.client
import importlib
import importlib.metadata
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import unittest

FIXTURE = Path(__file__).resolve().with_name("context_graph.py")
BRIDGE_ROOT = None
ADAPTER = None
REGISTRY = None
GRAPH_MODULE = None
PINS = {"langgraph": "1.2.22", "langchain": "1.5.0", "langchain-core": "1.8.0",
        "langgraph-checkpoint": "4.3.1", "langgraph-checkpoint-sqlite": "3.1.3"}

def pinned(name, installed, root):
    """The admitted langgraph/checkpoint/sqlite ranges live in the adapter's version table; langchain stays exact."""
    path = Path(root) / "omega_bridge/adapters/_langgraph_versions.py"
    spec = importlib.util.spec_from_file_location("_bridge_langgraph_versions", path)
    table = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(table)
    return table.in_range(name, installed) if name in table.RANGES else installed == PINS[name]


def request(entry="graph", **extra):
    return {"runId": "run-" + secrets.token_hex(8), "entryId": entry, "threadId": "host-thread",
            "input": {"ping": "unchanged"}, "previous": None, "history": [], "resume": None,
            "traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01", "contentLane": False, **extra}


def replay_request(checkpoint, **extra):
    return {"entryId": "graph", "runId": "replay-" + secrets.token_hex(8), "checkpointId": checkpoint,
            "traceparent": "", "contentLane": False, **extra}


class Child:
    """Only the real bootstrap is launched; its discovery selects the real compiled fixture graphs."""
    def __init__(self, explicit=False, replay_graph=False):
        self.explicit = explicit
        self.process = None
        self.tmp = tempfile.TemporaryDirectory(prefix="context-child-")
        self.project = Path(self.tmp.name)
        (self.project / "context_graph.py").write_bytes(FIXTURE.read_bytes())
        (self.project / "langgraph.json").write_text(json.dumps({"graphs": {
            "graph": "./context_graph.py:" + ("replay_graph" if replay_graph else "graph"),
            "plain": "./context_graph.py:plain"}}))
        self.data = self.project / "data"
        self.data.mkdir()
        self.token = secrets.token_urlsafe(24)
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            self.port = reservation.getsockname()[1]

    def __enter__(self):
        env = {"PATH": os.defpath, "HOME": str(self.project), "TMPDIR": str(self.project),
               "OMEGA_BRIDGE_PORT": str(self.port), "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": self.token,
               "OMEGA_BRIDGE_DATA": str(self.data), "OMEGA_BRIDGE_PROTOCOL": "omega-bridge/1",
               "LANGSMITH_TRACING": "false", "LANGCHAIN_TRACING_V2": "false"}
        args = [sys.executable, "-I", "-B", str(BRIDGE_ROOT / "omega_bridge" / "bootstrap.py")]
        if self.explicit:
            args.append("context_graph:invoke")
        try:
            self.process = subprocess.Popen(args, cwd=self.project, env=env, stdin=subprocess.DEVNULL,
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if self.process.poll() is not None:
                    raise RuntimeError("SETUP: child exited before health")
                try:
                    status, body = self.call("GET", "health")
                    if status == 200 and body.get("ready") is True:
                        status, description = self.call("GET", "describe")
                        entries = description.get("entries", [])
                        if status != 200 or any("loadError" in entry for entry in entries):
                            raise RuntimeError("SETUP: real graph discovery failed")
                        expected = {"agent"} if self.explicit else {"graph", "plain"}
                        if {entry["id"] for entry in entries} != expected:
                            raise RuntimeError("SETUP: selected catalog mismatch")
                        return self
                except (OSError, http.client.HTTPException):
                    pass
                time.sleep(0.02)
            raise RuntimeError("SETUP: child health timeout")
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        if self.process is not None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.tmp.cleanup()

    def call(self, method, endpoint, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        try:
            data = None if body is None else json.dumps(body).encode()
            connection.request(method, "/omega-bridge/v1/" + endpoint, data,
                               {"Authorization": "Bearer " + self.token, "Content-Type": "application/json"})
            response = connection.getresponse()
            text = response.read().decode()
            if response.getheader("Content-Type", "").startswith("text/event-stream"):
                frames = []
                for event in text.split("\n\n"):
                    lines = event.splitlines()
                    kinds = [line[6:].strip() for line in lines if line.startswith("event:")]
                    payloads = [line[5:].strip() for line in lines if line.startswith("data:")]
                    if kinds and payloads:
                        frames.append({"kind": kinds[-1], **json.loads("\n".join(payloads))})
                return response.status, frames
            return response.status, json.loads(text)
        finally:
            connection.close()

    def run(self, body):
        return self.call("POST", "runs", body)

    def calls(self):
        marker = self.project / "node-calls"
        return len(marker.read_text().splitlines()) if marker.exists() else 0


def output(case, child, body):
    status, frames = child.run(body)
    case.assertEqual(status, 200)
    case.assertEqual(frames[-1]["kind"], "final")
    return frames[-1]["output"]


class ContextPresets(unittest.TestCase):
    def test_select_and_find_advertise_real_context_schema_with_local_defs(self):
        selected = ADAPTER.select(GRAPH_MODULE, "graph")
        expected = GRAPH_MODULE.graph.get_context_jsonschema()
        self.assertIn("$defs", expected)
        self.assertEqual(selected.entry.get("contextSchema"), expected)
        found = {item.entry["id"]: item for item in ADAPTER.find(GRAPH_MODULE)}
        self.assertEqual(found[selected.entry["id"]].entry["contextSchema"], expected)
        self.assertIs(selected.agent, GRAPH_MODULE.graph)

    def test_schema_absence_remains_absent_for_plain_graph(self):
        selected = ADAPTER.select(GRAPH_MODULE, "plain")
        self.assertIsNone(GRAPH_MODULE.plain.get_context_jsonschema())
        self.assertNotIn("contextSchema", selected.entry)
        self.assertIsNone(GRAPH_MODULE.graph.checkpointer)

    def test_unrenderable_context_schema_keeps_settings_free_graph_loadable(self):
        source = """from dataclasses import dataclass
from typing import Callable
from typing_extensions import TypedDict
from langgraph.graph import StateGraph

class State(TypedDict, total=False):
    ping: str

@dataclass
class Handlers:
    handler: Callable[[], None]

def node(state: State) -> State:
    return {"ping": state.get("ping", "")}

def build(context_schema):
    return (StateGraph(State, context_schema=context_schema).add_node("n", node)
            .set_entry_point("n").set_finish_point("n").compile())

handlers = build(Handlers)
mapping = build(dict)
"""
        module = type(sys)("parity16_unrenderable")
        exec(compile(source, "parity16_unrenderable", "exec"), module.__dict__)
        for name, label in (("handlers", "Handlers"), ("mapping", "dict")):
            with self.assertRaises(Exception):
                getattr(module, name).get_context_jsonschema()
            diagnostics = io.StringIO()
            try:
                with contextlib.redirect_stderr(diagnostics):
                    selected = ADAPTER.select(module, name)
            except Exception as error:
                self.fail("select raised " + type(error).__name__ + " for " + name)
            self.assertIn("context schema not advertised: " + label, diagnostics.getvalue())
            self.assertNotIn("contextSchema", selected.entry)
            self.assertIs(selected.agent, getattr(module, name))
        try:
            with contextlib.redirect_stderr(io.StringIO()):
                found = ADAPTER.find(module)
        except Exception as error:
            self.fail("find raised " + type(error).__name__)
        self.assertEqual({item.entry["id"] for item in found},
                         {"parity16_unrenderable.handlers", "parity16_unrenderable.mapping"})

    def test_registry_rejects_malformed_present_context_schema(self):
        selected = ADAPTER.select(GRAPH_MODULE, "graph")
        for value in (None, [], "object", False):
            with self.assertRaises(ValueError):
                REGISTRY.validate_entry({**selected.entry, "contextSchema": value})

    def test_registry_retains_optional_context_without_filtering_original_json(self):
        context = {"label": "A", "accepted_extra": {"keep": True}, "thread_id": "business"}
        with tempfile.TemporaryDirectory() as directory:
            state = REGISTRY.thread_state(request(context=context), Path(directory))
            self.assertEqual(state.get("context"), context)
            self.assertEqual(state["threadId"], "host-thread")
            empty = REGISTRY.thread_state(request(context={}), Path(directory))
            self.assertIn("context", empty)
            self.assertEqual(empty["context"], {})

    def test_registry_settings_free_state_keeps_exact_legacy_shape(self):
        body = request()
        with tempfile.TemporaryDirectory() as directory:
            state = REGISTRY.thread_state(body, Path(directory))
            expected = {key: body[key] for key in ("runId", "entryId", "threadId", "previous", "history", "resume", "traceparent", "contentLane")}
            self.assertEqual({key: value for key, value in state.items() if key != "dataDir"}, expected)
            self.assertTrue(Path(state["dataDir"]).is_dir())

    def test_child_rejects_malformed_context_before_state_or_node(self):
        with Child() as child:
            for context in (None, [], "A", 1):
                status, _ = child.run(request(context=context))
                self.assertEqual(status, 400)
                self.assertEqual(child.calls(), 0)
                self.assertFalse((child.data / "adapters").exists())

    def test_child_context_without_schema_passes_through_and_must_be_an_object(self):
        # A graph that declares no context schema gets the caller's object as is; anything else never reaches its node.
        with Child() as child:
            for context in (None, [], "A", 1, True):
                status, _ = child.run(request(entry="plain", context=context))
                self.assertEqual(status, 400)
                self.assertEqual(child.calls(), 0)
            status, frames = child.run(request(entry="plain", context={"label": "A"}))
            self.assertEqual((status, frames[-1]["kind"]), (200, "final"))
            self.assertEqual(frames[-1]["output"]["context"], {"label": "A"})
            self.assertEqual(child.calls(), 1)

    def test_child_configurable_remains_unsupported(self):
        with Child() as child:
            status, _ = child.run(request(configurable={"thread_id": "foreign"}))
            self.assertEqual(status, 400)
            self.assertEqual(child.calls(), 0)

    def test_invalid_typed_context_never_invokes_node(self):
        # Deliberate direct-child contract: SDK TypedDict coercion alone is NOT validation.
        # Admission may return 400 or the adapter may publish an error frame; neither may call the node.
        with Child() as child:
            for context in ({}, {"label": "C"}, {"label": 1}):
                status, result = child.run(request(context=context))
                self.assertTrue(status == 400 or (status == 200 and result[-1]["kind"] == "error"))
                self.assertEqual(child.calls(), 0)

    def test_real_runtime_context_changes_output_for_resolved_versions_without_thread_takeover(self):
        # These are resolved value snapshots, not a Python reimplementation of Studio's version store.
        # Actual store/default/pin/activation/queue resolution is covered by the separate TypeScript suite.
        v1 = {"label": "A", "optional": "old", "thread_id": "business", "accepted_extra": {"keep": True}}
        v2 = {"label": "B", "thread_id": "other-business"}
        snapshots = [(1, v1), (2, v2), (1, v1), (1, v1), (2, v2)]
        with Child() as child:
            for count, (version, context) in enumerate(snapshots, 1):
                body = request(context=context)
                before = json.dumps(body, sort_keys=True)
                result = output(self, child, body)
                self.assertEqual(result["context"], context, "resolved version " + str(version))
                self.assertEqual(result["label"], context["label"])
                self.assertEqual(result["host_thread"], "host-thread")
                self.assertEqual(result["count"], count)
                self.assertEqual(result["ping"], "unchanged")
                self.assertEqual(json.dumps(body, sort_keys=True), before)
            other = output(self, child, request(threadId="other-host", context=v2))
            self.assertEqual((other["host_thread"], other["count"]), ("other-host", 1))
            for _ in range(2):
                stateless = request(threadId=None, context=v1)
                result = output(self, child, stateless)
                self.assertEqual((result["host_thread"], result["count"]), (stateless["runId"], 1))
            dbs = list(child.data.glob("adapters/*/threads/*/checkpoints.sqlite3"))
            self.assertEqual(len(dbs), 2)

    def test_absent_context_remains_compatible_with_context_and_plain_graphs(self):
        with Child() as child:
            for entry in ("graph", "plain"):
                result = output(self, child, request(entry=entry))
                self.assertIsNone(result["context"])
                self.assertEqual(result["label"], "ABSENT")
                self.assertEqual(result["host_thread"], "host-thread")
                self.assertEqual(result["count"], 1)

    def test_explicit_callable_keeps_complete_extension_request(self):
        with Child(explicit=True) as child:
            body = request(entry="agent", context=None, configurable={"extension": True}, extra="kept")
            self.assertEqual(output(self, child, body), body)
            self.assertEqual(child.calls(), 0)

    def replay_seed(self, child, **extra):
        original = output(self, child, request(**extra))
        status, history = child.call("POST", "threads/host-thread/history", {"entryId": "graph", "limit": 100})
        self.assertEqual(status, 200)
        selected = [row for row in history["checkpoints"] if row["next"] == ["read_context"]]
        self.assertEqual(len(selected), 1)
        return original, selected[0]["checkpoint_id"], history["checkpoints"]

    def test_replay_context_reaches_downstream_runtime_through_child(self):
        # Exercises the shipped bootstrap -> registry.thread_state -> replay -> Runtime.context chain.
        # RED on 881f0968: the old replay route rejects context (400), rather than running with it.
        context = {"label": "B", "thread_id": "business-id", "nested": {"value": "unchanged"}}
        with Child(replay_graph=True) as child:
            original, checkpoint, _ = self.replay_seed(child, context=context)
            status, frames = child.call("POST", "threads/host-thread/replay", replay_request(checkpoint, context=context))
            self.assertEqual(status, 200, "replay must accept the same validated context as a run")
            self.assertEqual(frames[-1]["kind"], "final")
            self.assertEqual(frames[-1]["output"], original)
            self.assertEqual(frames[-1]["output"]["context"], context)
            self.assertEqual(frames[-1]["output"]["host_thread"], "host-thread")
            self.assertEqual(child.calls(), 2)

    def test_adapter_replay_context_reaches_downstream_runtime_and_validates(self):
        # The adapter-only seam independently catches a missing **context_options on astream.
        graph = GRAPH_MODULE.replay_graph
        context = {"label": "A", "nested": {"value": "kept"}}
        with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory):
            state = REGISTRY.thread_state(request(context=context), Path(directory))

            async def exercise():
                seeded = [frame async for frame in ADAPTER.run(graph, {"ping": "native"}, state)]
                before = await ADAPTER.native_history(graph, state, limit=100)
                checkpoint = next(row["checkpoint_id"] for row in before if row["next"] == ["read_context"])
                replayed = [frame async for frame in ADAPTER.replay(graph, None, state, checkpoint_id=checkpoint)]
                self.assertEqual(replayed[-1]["kind"], "final")
                self.assertEqual(replayed[-1]["output"]["context"], context, "replay astream must receive context")
                self.assertEqual(replayed[-1]["output"], seeded[-1]["output"])
                stable = await ADAPTER.native_history(graph, state, limit=100)
                for bad in ({}, {"label": 1}, {"label": "C"}):
                    with self.assertRaises(ValueError):
                        _ = [frame async for frame in ADAPTER.replay(graph, None, {**state, "context": bad}, checkpoint_id=checkpoint)]
                    self.assertEqual(await ADAPTER.native_history(graph, state, limit=100), stable)

            asyncio.run(exercise())
            self.assertIsNone(graph.checkpointer)

    def test_child_replay_emits_each_new_root_checkpoint_with_native_id(self):
        # No context in this test: identity regressions cannot be masked by the context-route fix.
        with Child(replay_graph=True) as child:
            _, checkpoint, before = self.replay_seed(child)
            status, frames = child.call("POST", "threads/host-thread/replay", replay_request(checkpoint, checkpointIdentity=True))
            self.assertEqual(status, 200, "replay must accept checkpointIdentity")
            self.assertEqual(frames[-1]["kind"], "final")
            status, history = child.call("POST", "threads/host-thread/history", {"entryId": "graph", "limit": 100})
            self.assertEqual(status, 200)
            old_ids = {row["checkpoint_id"] for row in before}
            new = [row for row in reversed(history["checkpoints"]) if row["checkpoint_id"] not in old_ids]
            # The native SDK decides how many root checkpoints a replay persists (E2B on the pinned
            # 1.2.22 recorded 3: read_context and finish, plus one more); the contract is that each
            # one is emitted with its native id, so compare with native history, not a fixed count.
            self.assertGreaterEqual(len(new), 2)
            emitted = [frame for frame in frames if frame["kind"] == "checkpoint"]
            self.assertTrue(all(set(frame) == {"kind", "checkpointId", "next"} for frame in emitted))
            fresh = [frame for frame in emitted if frame["checkpointId"] not in old_ids]
            self.assertEqual(fresh, [{"kind": "checkpoint", "checkpointId": row["checkpoint_id"], "next": row["next"]} for row in new])
            self.assertEqual([frame["data"] for frame in frames if frame["kind"] == "update"],
                             [{"event": "graph_update"}, {"event": "graph_update"}])
            self.assertTrue(all(frames.index(frame) < len(frames) - 1 for frame in fresh))
            # The original branch is immutable; every emitted identity is a persisted native snapshot.
            after = {row["checkpoint_id"]: row for row in history["checkpoints"]}
            self.assertTrue(all(after[row["checkpoint_id"]] == row for row in before))
            self.assertTrue(all(frame["checkpointId"] in after for frame in emitted))

    def test_adapter_replay_emits_each_new_root_checkpoint_with_native_id(self):
        graph = GRAPH_MODULE.replay_graph
        with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory):
            state = REGISTRY.thread_state(request(checkpointIdentity=True), Path(directory))

            async def exercise():
                _ = [frame async for frame in ADAPTER.run(graph, {"ping": "native"}, state)]
                before = await ADAPTER.native_history(graph, state, limit=100)
                checkpoint = next(row["checkpoint_id"] for row in before if row["next"] == ["read_context"])
                frames = [frame async for frame in ADAPTER.replay(graph, None, state, checkpoint_id=checkpoint)]
                after = await ADAPTER.native_history(graph, state, limit=100)
                old_ids = {row["checkpoint_id"] for row in before}
                new = [row for row in reversed(after) if row["checkpoint_id"] not in old_ids]
                self.assertGreaterEqual(len(new), 2)  # native history decides the count; see the child test
                emitted = [frame for frame in frames if frame["kind"] == "checkpoint" and frame["checkpointId"] not in old_ids]
                self.assertEqual(emitted, [{"kind": "checkpoint", "checkpointId": row["checkpoint_id"], "next": row["next"]} for row in new],
                                 "replay must emit the SDK's persisted root identities, not just update markers")
                for frame in frames:
                    REGISTRY.validate_frame(frame)

            asyncio.run(exercise())

    def test_replay_identity_opt_in_is_not_implicit(self):
        with Child(replay_graph=True) as child:
            original, checkpoint, _ = self.replay_seed(child)
            status, frames = child.call("POST", "threads/host-thread/replay", replay_request(checkpoint))
            self.assertEqual(status, 200)
            self.assertEqual(frames[-1], {"kind": "final", "output": original})
            self.assertFalse(any(frame["kind"] == "checkpoint" for frame in frames))

    def test_replay_rejects_malformed_extensions_before_node_or_state(self):
        with Child(replay_graph=True) as child:
            for extra in ({"context": None}, {"context": []}, {"context": "A"}, {"entryId": "plain", "context": None},
                          {"checkpointIdentity": False}, {"checkpointIdentity": 1}, {"checkpointIdentity": "true"}):
                status, result = child.call("POST", "threads/host-thread/replay", replay_request("unused-sdk-id", **extra))
                self.assertEqual((status, result), (400, {"error": "checkpoint_replay_invalid_request"}))
                self.assertEqual(child.calls(), 0)
                self.assertFalse((child.data / "adapters").exists())

    def test_resume_stays_unsupported_without_executing_node(self):
        with Child() as child:
            status, frames = child.run(request(resume={"answer": True}))
            self.assertEqual(status, 200)
            self.assertEqual((frames[-1]["kind"], frames[-1].get("code")), ("error", "unsupported_resume"))
            self.assertEqual(child.calls(), 0)


class Results(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.rows = []

    def addSuccess(self, test):
        super().addSuccess(test)
        self.rows.append({"name": test.id(), "status": "passed"})

    def addFailure(self, test, error):
        super().addFailure(test, error)
        self.rows.append({"name": test.id(), "status": "failed", "category": "assertion"})

    def addError(self, test, error):
        super().addError(test, error)
        self.rows.append({"name": test.id(), "status": "error", "category": "setup_or_execution_error_not_red"})


def main():
    global BRIDGE_ROOT, ADAPTER, REGISTRY, GRAPH_MODULE
    parser = argparse.ArgumentParser()
    parser.add_argument("--bridge-root", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    BRIDGE_ROOT = Path(args.bridge_root).resolve(strict=True)
    # Prerequisites fail separately from named assertions; no missing imports are counted as RED.
    for name in PINS:
        if not pinned(name, importlib.metadata.version(name), BRIDGE_ROOT):
            raise RuntimeError("SETUP: pinned SDK version mismatch: " + name)
    for relative in ("omega_bridge/bootstrap.py", "omega_bridge/registry.py", "omega_bridge/adapters/langgraph.py"):
        if not (BRIDGE_ROOT / relative).is_file():
            raise RuntimeError("SETUP: missing built bridge asset")
    sys.path.insert(0, str(BRIDGE_ROOT))
    ADAPTER = importlib.import_module("omega_bridge.adapters.langgraph")
    REGISTRY = importlib.import_module("omega_bridge.registry")
    spec = importlib.util.spec_from_file_location("parity16_graph", FIXTURE)
    GRAPH_MODULE = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = GRAPH_MODULE
    spec.loader.exec_module(GRAPH_MODULE)
    result = unittest.TextTestRunner(verbosity=2, resultclass=Results).run(unittest.defaultTestLoader.loadTestsFromTestCase(ContextPresets))
    Path(args.out).write_text(json.dumps({"tests": result.rows, "run": result.testsRun,
                                        "failures": len(result.failures), "errors": len(result.errors),
                                        "sdk": PINS}, indent=2) + "\n")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
