"""Frozen tests-first AgentChat 0.7.5 packet. Optional SDK imports occur in cases.

Run only in the supplied cloud container. Missing adapter is an assertion RED,
never a collection ImportError or a reason to skip these cases.
"""
import asyncio
import copy
import hashlib
import http.client
import importlib.util
import inspect
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from types import ModuleType
import unittest
import uuid

FIXTURE = Path(__file__).resolve().parent
PROJECT = FIXTURE / "project"
SOURCE_SHA = "257875b2f304da2e7c982125f58195a0c94f2ab64fb52c592e464a060b66a58d"
ENTRY = "quickstart.agent"
ROOT = Path(os.environ.get("P53_OUTPUT", "/evidence")).resolve()


def fresh_marker():
    return uuid.uuid4().hex


def prompt(marker):
    return f"Remember marker={marker}; What is the weather in New York?"


def weather_answer(marker):
    from model_seam import WEATHER
    return WEATHER + " Remembered marker=" + marker + "."


def recall_answer(marker):
    from model_seam import WEATHER
    return "Prior marker=" + marker + "; prior weather=" + WEATHER


def fixture_module():
    from model_seam import patch_model_constructor
    openai, original = patch_model_constructor()
    try:
        spec = importlib.util.spec_from_file_location("p53_weather_fixture", PROJECT / "quickstart.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        openai.OpenAIChatCompletionClient = original


def adapter(test):
    from omega_bridge.registry import load_adapters
    matches = [a for a in load_adapters() if "autogen_agentchat" in a.IMPORT_ROOTS]
    test.assertEqual(len(matches), 1, "AgentChat native discovery entry absent: expected one registered adapter")
    return matches[0]


def state(run_id, directory, previous=None, thread="thread-a", content=True):
    return {"runId": run_id, "entryId": ENTRY, "threadId": thread, "previous": previous,
            "history": [], "resume": None, "traceparent": "", "contentLane": content,
            "dataDir": str(directory)}


async def native_oracle(module, task):
    from autogen_agentchat.base import TaskResult
    from autogen_agentchat.messages import ModelClientStreamingChunkEvent
    chunks = []
    final = None
    async for item in module.agent.run_stream(task=task):
        if isinstance(item, ModelClientStreamingChunkEvent):
            chunks.append(item.content)
        if isinstance(item, TaskResult):
            final = item.messages[-1].content
    saved = await module.agent.save_state()
    await module.model_client.close()
    return final, saved, chunks


class Child:
    def __init__(self, test, directory, gate=False):
        self.test = test
        self.directory = directory
        self.directory.mkdir(parents=True, exist_ok=True)
        self.data = directory / "data"
        self.data.mkdir(exist_ok=True)
        self.audit_file = directory / ("audit-" + uuid.uuid4().hex + ".jsonl")
        self.release = directory / "stream-release"
        self.gate = gate
        self.token = uuid.uuid4().hex  # Ephemeral local transport token, never emitted.
        self.process = None

    def records(self):
        if not self.audit_file.exists():
            return []
        # A reader can observe the final append in progress; ignore only that partial line.
        lines = self.audit_file.read_bytes().splitlines(keepends=True)
        return [json.loads(line) for line in lines if line.endswith(b"\n")]

    def __enter__(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
               "HOME": str(self.directory), "TMPDIR": str(self.directory),
               "OMEGA_BRIDGE_PORT": str(self.port), "OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_TOKEN": self.token,
               "OMEGA_BRIDGE_PROTOCOL": "omega-bridge/1", "OMEGA_BRIDGE_DATA": str(self.data),
               "P53_AUDIT_FILE": str(self.audit_file)}
        if self.gate:
            env["P53_STREAM_RELEASE"] = str(self.release)
        self.log = (self.directory / (self.audit_file.stem + "-child.log")).open("wb")
        self.process = subprocess.Popen([sys.executable, "-I", "-B", str(FIXTURE / "preloader.py")],
                                        cwd=PROJECT, env=env, stdout=self.log, stderr=self.log)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                self.close()
                self.test.fail("Real bootstrap child exited before transport readiness; see preserved child log")
            try:
                status, health = self.request("GET", "/health")
                if status == 200:
                    self.test.assertEqual(health, {"ready": True})
                    return self
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(0.05)
        self.close()
        self.test.fail("Real bootstrap child never reached transport readiness")

    def close(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        if hasattr(self, "log"):
            self.log.close()

    def __exit__(self, *exc):
        self.close()
        print("P53_AUDIT " + json.dumps({"file": self.audit_file.name, "records": self.records()}, sort_keys=True),
              flush=True)

    def request(self, method, suffix, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        try:
            connection.request(method, "/omega-bridge/v1" + suffix,
                               body=None if body is None else json.dumps(body),
                               headers={"Authorization": "Bearer " + self.token,
                                        "Content-Type": "application/json"})
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def discover(self):
        status, described = self.request("GET", "/describe")
        self.test.assertEqual(status, 200)
        self.test.assertEqual(described["protocol"], "omega-bridge/1")
        self.test.assertEqual(described["agent"]["language"], "python")
        entries = described["entries"]
        self.test.assertEqual([entry["id"] for entry in entries], [ENTRY],
                              "AgentChat native discovery entry absent or non-runnable")
        entry = entries[0]
        self.test.assertNotIn("loadError", entry)
        self.test.assertEqual(entry["framework"], "autogen-agentchat")
        self.test.assertEqual(entry["state"], "save")
        self.test.assertIs(entry["interrupts"], False)
        self.test.assertIn("message", entry["streams"])
        print("P53_DESCRIBE " + json.dumps(described, sort_keys=True), flush=True)
        return entry

    def body(self, task, previous=None, thread="thread-a", content=True, resume=None):
        body = state(uuid.uuid4().hex, self.data, previous, thread, content)
        del body["dataDir"]  # Only the real bootstrap computes this private namespace.
        return {**body, "input": task, "resume": resume}

    def run(self, body, on_frame=None):
        self.test.assertEqual(body["history"], [], "SAVE tests must never inject replay history")
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        frames = []
        try:
            connection.request("POST", "/omega-bridge/v1/runs", body=json.dumps(body),
                               headers={"Authorization": "Bearer " + self.token,
                                        "Content-Type": "application/json"})
            response = connection.getresponse()
            self.test.assertEqual(response.status, 200)
            self.test.assertEqual(response.getheader("Content-Type"), "text/event-stream")
            kind = None
            data = []
            while True:
                line = response.readline()
                if not line:
                    self.test.assertIsNone(kind, "Unterminated SSE frame")
                    self.test.assertFalse(data)
                    break
                if line in (b"\n", b"\r\n"):
                    self.test.assertIsNotNone(kind)
                    payload = json.loads("\n".join(data))
                    self.test.assertNotIn("kind", payload, "Wire payload must omit kind")
                    frame = {"kind": kind, **payload}
                    frames.append(frame)
                    if on_frame is not None:
                        on_frame(frame, frames)
                    kind, data = None, []
                elif line.startswith(b"event: "):
                    self.test.assertIsNone(kind)
                    kind = line[7:].decode().strip()
                elif line.startswith(b"data: "):
                    data.append(line[6:].decode().rstrip("\r\n"))
                else:
                    self.test.fail("Unexpected SSE line")
        finally:
            connection.close()
        evidence = {"request": body, "frames": frames}
        (self.directory / ("wire-" + body["runId"] + ".json")).write_text(json.dumps(evidence, sort_keys=True))
        print("P53_WIRE " + json.dumps(evidence, sort_keys=True), flush=True)
        return frames

    def saved_by_native(self, saved):
        self.test.assertTrue(any(r["event"] == "native_save" and r["state"] == saved for r in self.records()),
                             "final.save is not an observed actual AssistantAgent.save_state result")

    def used_clients_closed(self):
        deadline = time.monotonic() + 3
        while True:
            records = self.records()
            used = {r["client"] for r in records if r["event"] == "model_call"}
            closed = {r["client"] for r in records if r["event"] == "client_close"}
            if used and used <= closed:
                break
            if time.monotonic() >= deadline:
                self.test.fail("Used model clients were not closed in their request execution scope")
            time.sleep(0.01)
        self.test.assertFalse([r for r in records if r["event"] in
                               ("closed_client_reuse", "cross_loop_client_reuse", "cross_loop_close")])
        return used


class PacketCase(unittest.TestCase):
    def setUp(self):
        self.directory = ROOT / self.id().rsplit(".", 1)[-1]
        self.directory.mkdir(parents=True, exist_ok=True)

    def terminal(self, frames, output, content=True):
        terminal = [i for i, frame in enumerate(frames) if frame["kind"] in ("final", "error", "interrupt")]
        self.assertEqual(terminal, [len(frames) - 1], "Exactly one terminal, no duplicate or late frames")
        final = frames[-1]
        self.assertEqual(final["kind"], "final", final)
        self.assertEqual(final["output"], output)
        self.assertIn("save", final)
        self.assertIsInstance(final["save"], dict)
        self.assertEqual(final["save"].get("type"), "AssistantAgentState")
        self.assertIn("llm_context", final["save"])
        json.dumps(final, allow_nan=False)
        chunks = [f["text"] for f in frames if f["kind"] == "message"]
        if content:
            self.assertEqual("".join(chunks), output, "No repeated terminal text or user/tool-message echo")
        else:
            self.assertEqual(chunks, [])
        return final


class NeighborTests(PacketCase):
    def test_n01_source_and_sdk_pins(self):
        from importlib.metadata import version
        self.assertEqual(hashlib.sha256((PROJECT / "quickstart.py").read_bytes()).hexdigest(), SOURCE_SHA)
        for package in ("autogen-agentchat", "autogen-core", "autogen-ext"):
            self.assertEqual(version(package), "0.7.5")
        module = fixture_module()
        from autogen_agentchat.agents import AssistantAgent
        self.assertIsInstance(module.agent, AssistantAgent)
        self.assertEqual(module.agent.name, "weather_agent")
        config = module.agent.dump_component().config
        self.assertEqual(config["system_message"], "You are a helpful assistant.")
        self.assertIs(config["reflect_on_tool_use"], True)
        self.assertIs(config["model_client_stream"], True)
        asyncio.run(module.model_client.close())

    def test_n02_native_tool_state_and_component_oracle(self):
        from autogen_agentchat.agents import AssistantAgent
        from model_seam import RECALL, WEATHER
        module = fixture_module()
        marker = fresh_marker()

        async def check():
            output, saved, chunks = await native_oracle(module, prompt(marker))
            self.assertEqual(output, weather_answer(marker))
            self.assertEqual("".join(chunks), output)
            self.assertIn(WEATHER, json.dumps(saved))
            restored = AssistantAgent.load_component(module.agent.dump_component())
            self.assertIsNot(restored, module.agent)
            self.assertIsNot(restored._model_client, module.model_client)
            await restored.load_state(saved)
            result = await restored.run(task=RECALL)
            self.assertEqual(result.messages[-1].content, recall_answer(marker))
            await restored.on_reset(__import__("autogen_core").CancellationToken())
            result = await restored.run(task=RECALL)
            self.assertEqual(result.messages[-1].content, "No prior marker.")
            await restored._model_client.close()
        asyncio.run(check())

    def test_n03_unused_cancel_and_empty_thread_forget(self):
        with Child(self, self.directory) as child:
            self.assertEqual(child.request("POST", "/runs/unused/cancel", {}), (404, {"error": "run_not_active"}))
            self.assertEqual(child.request("DELETE", "/threads/unused"), (200, {"status": "forgotten"}))

    def test_n04_registry_rejects_invalid_id(self):
        from omega_bridge.registry import validate_entry
        entry = {"id": "x" * 65, "label": "weather_agent", "framework": "autogen-agentchat",
                 "state": "save", "streams": ["message"], "interrupts": False, "requiredEnv": []}
        with self.assertRaises(ValueError):
            validate_entry(entry)
        entry["id"] = ENTRY
        validate_entry(entry)


class AdapterTests(PacketCase):
    def test_r01_metadata_without_sdk_import(self):
        code = '''
import importlib.abc, inspect, sys
class NoSDK(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split('.')[0] in ('autogen_agentchat', 'autogen_core', 'autogen_ext'):
            raise AssertionError('Adapter metadata imported optional SDK: ' + fullname)
sys.meta_path.insert(0, NoSDK())
from omega_bridge.registry import load_adapters
matches = [a for a in load_adapters() if 'autogen_agentchat' in a.IMPORT_ROOTS]
assert len(matches) == 1, 'AgentChat native discovery entry absent: expected one registered adapter'
a = matches[0]
assert isinstance(a.ADAPTER_ID, str) and a.ADAPTER_ID
assert isinstance(a.IMPORT_ROOTS, tuple)
assert inspect.isasyncgenfunction(a.run)
assert not any(n.split('.')[0] in ('autogen_agentchat', 'autogen_core', 'autogen_ext') for n in sys.modules)
print('METADATA_WITHOUT_SDK_OK')
'''
        result = subprocess.run([sys.executable, "-I", "-B", "-c", code], cwd=self.directory,
                                capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("METADATA_WITHOUT_SDK_OK", result.stdout)

    def test_r02_native_identity_alias_and_distinct(self):
        found_adapter = adapter(self)
        from omega_bridge.registry import Found
        from autogen_agentchat.agents import AssistantAgent
        from model_seam import HistoryModelClient
        native = fixture_module().agent
        other = AssistantAgent("another_weather_agent", model_client=HistoryModelClient())
        module = ModuleType("examples")
        module.z_alias = native
        module.a_alias = native
        module._hidden = native
        module.second = other
        module.impostor = type("AssistantAgent", (), {"name": "weather_agent"})()
        module.unrelated_callable = lambda: None
        observation = self.directory / "find-observation.jsonl"
        old_observation = os.environ.get("P53_AUDIT_FILE")
        os.environ["P53_AUDIT_FILE"] = str(observation)
        try:
            matches = found_adapter.find(module)
        finally:
            if old_observation is None:
                del os.environ["P53_AUDIT_FILE"]
            else:
                os.environ["P53_AUDIT_FILE"] = old_observation
        self.assertFalse(observation.exists(), "find must not instantiate, invoke or close a model client")
        self.assertIsInstance(matches, tuple)
        self.assertTrue(all(isinstance(item, Found) for item in matches))
        self.assertEqual({item.entry["id"] for item in matches}, {"examples.a_alias", "examples.second"})
        self.assertEqual({id(item.agent) for item in matches}, {id(native), id(other)})
        self.assertEqual(native.name, "weather_agent")
        self.assertEqual(found_adapter.find(ModuleType("empty")), ())
        for agent in (native, other):
            asyncio.run(agent._model_client.close())

    def test_r03_id_refusal_is_registry_owned(self):
        found_adapter = adapter(self)
        from omega_bridge.registry import validate_entry
        module = ModuleType("m" * 63)
        module.agent = fixture_module().agent
        matches = found_adapter.find(module)
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0].entry["id"], module.__name__ + ".agent", "Never truncate an entry ID")
        with self.assertRaises(ValueError):
            validate_entry(matches[0].entry)
        asyncio.run(module.agent._model_client.close())

    def test_r04_direct_async_generator_exact_native_save(self):
        found_adapter = adapter(self)
        marker = fresh_marker()
        native = fixture_module()
        oracle = fixture_module()
        thread_state = state("direct-run", self.directory)
        before = copy.deepcopy(thread_state)

        async def check():
            expected, saved, _ = await native_oracle(oracle, prompt(marker))
            stream = found_adapter.run(native.agent, prompt(marker), thread_state)
            self.assertTrue(inspect.isasyncgen(stream))
            frames = [frame async for frame in stream]  # Exhaust, including any illegal late frame.
            final = self.terminal(frames, expected)
            self.assertEqual(final["save"], saved)
            self.assertEqual(thread_state, before, "ThreadState is read-only-by-contract")
        asyncio.run(check())

    def test_r05_child_targetless_discovery_and_readiness(self):
        with Child(self, self.directory) as child:
            child.discover()
            starts = [r for r in child.records() if r["event"] == "child_start"]
            self.assertEqual(len(starts), 1)
            self.assertEqual(len(starts[0]["argv"]), 1)
            self.assertEqual(starts[0]["isolated"], 1)
            self.assertIs(starts[0]["dont_write_bytecode"], True)
            self.assertEqual(starts[0]["project"], str(PROJECT))
            self.assertFalse([r for r in child.records() if r["event"] == "model_call"])

    def test_r06_caller_save_restart_and_negative_controls(self):
        from model_seam import RECALL, WEATHER
        marker = fresh_marker()
        with Child(self, self.directory) as first_child:
            first_child.discover()
            first = self.terminal(first_child.run(first_child.body(prompt(marker))), weather_answer(marker))
            first_child.saved_by_native(first["save"])
            weather = [r for r in first_child.records() if r["event"] == "native_weather_return"]
            self.assertEqual([(r["city"], r["result"]) for r in weather], [("New York", WEATHER)])
            first_pid = first_child.process.pid
            digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
            namespace = first_child.data / "adapters" / digest(ENTRY) / "threads" / digest("thread-a")
            self.assertTrue(namespace.is_dir())
        self.assertIsNotNone(first_child.process.returncode)
        # Exact wire save, not a reconstructed or second history copy. Same root after restart.
        previous = json.loads(json.dumps(first["save"]))

        async def continuation_oracle():
            independent = fixture_module()
            await independent.agent.load_state(copy.deepcopy(previous))
            return await native_oracle(independent, RECALL)

        expected_output, expected_save, _ = asyncio.run(continuation_oracle())
        self.assertEqual(expected_output, recall_answer(marker))
        with Child(self, self.directory) as second_child:
            self.assertNotEqual(second_child.process.pid, first_pid)
            self.assertEqual(second_child.data, first_child.data)
            second_child.discover()
            second = self.terminal(second_child.run(second_child.body(RECALL, previous=previous)), recall_answer(marker))
            second_child.saved_by_native(second["save"])
            self.assertEqual(second["save"], expected_save, "No duplicated native conversation history")
            self.assertTrue(any(r["event"] == "native_load" and r["state"] == previous
                                for r in second_child.records()))
            for thread in ("thread-a", "unrelated-thread"):
                empty = self.terminal(second_child.run(second_child.body(RECALL, thread=thread)), "No prior marker.")
                self.assertNotIn(marker, json.dumps(empty["save"]))
            self.assertTrue(namespace.is_dir())

    def test_r07_stream_reaches_wire_before_model_terminal(self):
        marker = fresh_marker()
        with Child(self, self.directory, gate=True) as child:
            child.discover()
            observed = []

            def release_after_first_message(frame, frames):
                if frame["kind"] == "message" and not observed:
                    self.assertEqual(len([f for f in frames if f["kind"] == "message"]), 1)
                    self.assertFalse([f for f in frames if f["kind"] in ("final", "error", "interrupt")])
                    self.assertFalse([r for r in child.records() if r["event"] == "model_result" and r["text"]],
                                     "Message was buffered until model completion")
                    observed.append(time.monotonic_ns())
                    child.release.write_text("first wire message observed\n")

            frames = child.run(child.body(prompt(marker)), release_after_first_message)
            final = self.terminal(frames, weather_answer(marker))
            self.assertEqual(len(observed), 1)
            self.assertEqual(len([f for f in frames if f["kind"] == "message"]), 2)
            child.saved_by_native(final["save"])

    def test_r08_content_lane_false_no_text_side_channel(self):
        marker = fresh_marker()
        with Child(self, self.directory) as child:
            child.discover()
            frames = child.run(child.body(prompt(marker), content=False))
            final = self.terminal(frames, weather_answer(marker), content=False)
            child.saved_by_native(final["save"])
            for frame in frames:
                if frame["kind"] in ("custom", "update"):
                    encoded = json.dumps(frame)
                    for text in (marker, "The weather", "73 degrees", "Sunny", "Remembered marker"):
                        self.assertNotIn(text, encoded, "Content suppressed from messages was smuggled into another lane")

    def test_r09_fresh_request_loops_and_model_cleanup(self):
        from model_seam import RECALL
        marker = fresh_marker()
        with Child(self, self.directory) as child:
            child.discover()
            first = self.terminal(child.run(child.body(prompt(marker))), weather_answer(marker))
            first_used = child.used_clients_closed()
            self.terminal(child.run(child.body(RECALL, thread="thread-b")), "No prior marker.")
            second_used = child.used_clients_closed()
            self.assertTrue(second_used - first_used, "New request must not reuse a closed/global model loop")
            self.terminal(child.run(child.body(RECALL, previous=first["save"])), recall_answer(marker))
            third_used = child.used_clients_closed()
            self.assertTrue(third_used - second_used)

    def test_r10_nonnull_resume_is_400(self):
        from model_seam import RECALL
        with Child(self, self.directory) as child:
            child.discover()
            status, _ = child.request("POST", "/runs", child.body(RECALL, resume={"continue": True}))
            self.assertEqual(status, 400)
            self.assertFalse([r for r in child.records() if r["event"] == "model_call"])

    def test_r11_inherited_provider_subclass_is_rejected(self):
        found_adapter = adapter(self)
        from autogen_agentchat.agents import AssistantAgent
        from autogen_agentchat.base import Response
        from autogen_agentchat.messages import TextMessage
        from model_seam import HistoryModelClient

        class InheritedProviderAgent(AssistantAgent):
            async def on_messages_stream(self, messages, cancellation_token):
                yield Response(chat_message=TextMessage(content="Subclass behavior", source=self.name))

        definition = fixture_module()
        native = InheritedProviderAgent("weather_agent", model_client=HistoryModelClient(),
                                        tools=[definition.get_weather], reflect_on_tool_use=True,
                                        model_client_stream=True)
        module = ModuleType("subclass_example")
        module.agent = native
        self.assertIs(found_adapter.find(module)[0].agent, native)

        async def check():
            clone = AssistantAgent.load_component(native.dump_component())
            self.assertIs(type(clone), AssistantAgent, "Native inherited-provider loss must be demonstrated")
            await clone._model_client.close()
            frames = [frame async for frame in found_adapter.run(
                native, prompt(fresh_marker()), state("subclass-run", self.directory))]
            self.assertEqual(frames, [{"kind": "error", "message": "Adapter execution failed",
                                       "code": "adapter_failed"}],
                             "A subclass must not silently run with base-class behavior")
            await native._model_client.close()
            await definition.model_client.close()
        asyncio.run(check())
