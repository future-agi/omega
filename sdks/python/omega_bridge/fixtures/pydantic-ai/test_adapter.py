"""Real SDK tests. The missing BASE adapter fails inside cases, not collection."""
import asyncio
from contextlib import contextmanager
from copy import deepcopy
from datetime import date
from hashlib import sha256
import importlib
import importlib.metadata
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
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import pytest
from pydantic import BaseModel
from pydantic_ai import Agent, models
from pydantic_ai.messages import (ModelMessagesTypeAdapter, ModelResponse, TextPart,
                                  ToolCallPart, ToolReturnPart, UserPromptPart)
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.test import TestModel as NativeTestModel

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ["PYDANTIC_PROOF_ROOT"]).resolve()
DIST = ROOT / "packages/studio-adapter-bridge/dist"
BOOTSTRAP = DIST / "omega_bridge/bootstrap.py"
PRODUCT = DIST / "omega_bridge/adapters/pydantic_ai.py"
PROJECT = HERE / "project"
PROJECT_SHA = "b39d6b6c84bfc55dacb7d81a1e53d8bb5bbd1486e281afa5e8b9d60201c4646f"
ENTRY = "production_testing.agent"
ERROR = {"kind": "error", "message": "Adapter execution failed", "code": "adapter_failed"}
models.ALLOW_MODEL_REQUESTS = False


def adapter():
    assert PRODUCT.is_file(), "packaged Pydantic AI adapter is available"
    sys.path.insert(0, str(DIST))
    return importlib.import_module("omega_bridge.adapters.pydantic_ai")


def state(**changes):
    return {"runId": "run-1", "entryId": ENTRY, "threadId": "thread-1",
            "previous": None, "history": [], "resume": None, "traceparent": "",
            "contentLane": True, "dataDir": "/unused-no-adapter-store", **changes}


def collect(mod, agent, prompt="hello", previous=None, **changes):
    async def execute():
        return [event async for event in mod.run(agent, prompt, state(previous=previous, **changes))]
    return asyncio.run(execute())


def prompt_texts(messages):
    return [p.content for m in messages for p in m.parts if isinstance(p, UserPromptPart)]


def text_model(messages, info):
    return ModelResponse(parts=[TextPart(json.dumps(prompt_texts(messages)))])


def test_control_sdk_version(record_property):
    version = importlib.metadata.version("pydantic-ai-slim")
    record_property("sdk_version", version)
    record_property("python_version", sys.version.split()[0])
    assert version == "2.63.0"
    assert sys.version_info >= (3, 11)
    assert isinstance(Agent.model, property) and Agent.model.fset is not None
    assert callable(ModelMessagesTypeAdapter.validate_json)


def test_control_official_provenance():
    source = (HERE / "upstream/production.md").read_bytes()
    body = source.split(b'```python {title="production_testing.py"}\n', 1)[1].split(b"```", 1)[0]
    assert (PROJECT / "production_testing.py").read_bytes() == body
    assert sha256(body).hexdigest() == PROJECT_SHA
    assert sha256(source).hexdigest() == "6e2202cbc314227c3a2681eaa37981c65479c6c5a7fc2a5817e76ab89a90ca87"
    assert sha256((HERE / "upstream/LICENSE").read_bytes()).hexdigest() == "bc0e89738f36944c8106e1947c3d69631f9c33b8f1bcb60ec4f89d677d2dfcf4"


def test_control_official_native_test():
    spec = importlib.util.spec_from_file_location("official_control", PROJECT / "production_testing.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert type(module.agent) is Agent
    assert module.agent.model == "{{ anthropic:medium }}"
    module.test_support_agent()


def test_metadata_import_without_sdk():
    assert PRODUCT.is_file(), "packaged Pydantic AI adapter is available"
    code = ("import sys,inspect; sys.path.insert(0,sys.argv[1]); "
            "from omega_bridge.adapters import pydantic_ai as a; "
            "assert a.ADAPTER_ID == 'pydantic-ai'; "
            "assert a.IMPORT_ROOTS == ('pydantic_ai',); "
            "assert inspect.isasyncgenfunction(a.run); "
            "assert not any(n == 'pydantic_ai' or n.startswith('pydantic_ai.') for n in sys.modules)")
    result = subprocess.run([sys.executable, "-I", "-B", "-S", "-c", code, str(DIST)],
                            cwd=HERE, capture_output=True, timeout=20)
    assert result.returncode == 0, "metadata imports in an interpreter without site packages"


def test_native_find_identity_aliases_multiple_subclass():
    mod = adapter()
    calls = []

    def no_call(messages, info):
        calls.append(True)
        raise AssertionError("discovery must not infer")

    class SubAgent(Agent):
        pass

    module = ModuleType("sample")
    module.zulu = Agent(FunctionModel(no_call))
    module.alpha = module.zulu
    module.beta = SubAgent(FunctionModel(no_call))
    module._private = Agent(FunctionModel(no_call))
    module.fake = type("Agent", (), {"__call__": lambda self: None})()
    module.callable = lambda: None
    module.Agent = Agent
    found = mod.find(module)
    from omega_bridge.registry import Found, validate_entry
    assert isinstance(found, tuple) and all(type(f) is Found for f in found)
    assert [f.entry["id"] for f in found] == ["sample.alpha", "sample.beta"]
    assert found[0].agent is module.alpha and found[1].agent is module.beta
    for f in found:
        validate_entry(f.entry)
        assert f.entry == {"id": f.entry["id"], "label": f.entry["id"].split(".")[-1],
                           "framework": "pydantic-ai", "state": "save", "streams": [],
                           "interrupts": False, "requiredEnv": [],
                           "optionalEnv": ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
                           "inputSchema": {"type": "string"}}
    assert calls == []
    assert mod.find(ModuleType("empty")) == ()


def test_entry_ids_are_not_truncated():
    mod = adapter()
    module = ModuleType("long" * 18)
    module.agent = Agent(NativeTestModel())
    entry = mod.find(module)[0].entry
    assert entry["id"] == module.__name__ + ".agent"
    from omega_bridge.registry import validate_entry
    with pytest.raises(ValueError):
        validate_entry(entry)


def test_async_generator_exact_native_save_and_no_duplicate_history():
    mod = adapter()

    class RecordingAgent(Agent):
        async def run(self, *args, **kwargs):
            result = await super().run(*args, **kwargs)
            self.recorded_result = result
            return result

    agent = RecordingAgent(FunctionModel(text_model))
    assert inspect.isasyncgenfunction(mod.run)
    first = collect(mod, agent, "first")[0]
    assert first["kind"] == "final"
    assert first["save"] == agent.recorded_result.all_messages_json().decode("utf-8")
    assert ModelMessagesTypeAdapter.validate_json(first["save"])
    history = [{"role": "user", "content": "must-not-be-replayed"}]
    original = deepcopy(history)
    second = collect(mod, agent, "second", first["save"], history=history)
    assert json.loads(second[0]["output"]) == ["first", "second"]
    assert prompt_texts(ModelMessagesTypeAdapter.validate_json(second[0]["save"])) == ["first", "second"]
    assert history == original
    assert json.loads(collect(mod, agent, "isolated")[0]["output"]) == ["isolated"]


def test_native_tools_and_tool_parts_survive_save():
    mod = adapter()
    calls = []
    seen = []

    def model(messages, info):
        seen.append(deepcopy(messages))
        returns = [p for m in messages for p in m.parts if isinstance(p, ToolReturnPart)]
        if not returns:
            return ModelResponse(parts=[ToolCallPart("lookup", {"order": 7}, tool_call_id="lookup-7")])
        return ModelResponse(parts=[TextPart("shipped")])

    agent = Agent(FunctionModel(model))

    @agent.tool_plain
    def lookup(order: int) -> str:
        """Look up an order."""
        calls.append(order)
        return "shipped"

    first = collect(mod, agent, "order seven")[0]
    saved = ModelMessagesTypeAdapter.validate_json(first["save"])
    assert calls == [7]
    assert any(isinstance(p, ToolCallPart) and p.tool_call_id == "lookup-7" for m in saved for p in m.parts)
    assert any(isinstance(p, ToolReturnPart) and p.content == "shipped" for m in saved for p in m.parts)
    collect(mod, agent, "recall order", first["save"])
    assert seen[-1][:-1] == saved
    assert calls == [7]


def test_structured_output_runs_native_validation_and_json_serialization():
    mod = adapter()

    class Answer(BaseModel):
        day: date
        count: int

    agent = Agent(NativeTestModel(custom_output_args={"day": "2026-11-15", "count": 2}), output_type=Answer)
    validations = []

    @agent.output_validator
    def validate_output(output: Answer) -> Answer:
        validations.append(output.count)
        return output.model_copy(update={"count": output.count + 1})

    result = collect(mod, agent)
    assert validations == [2]
    assert result[0]["kind"] == "final"
    assert result[0]["output"] == {"day": "2026-11-15", "count": 3}
    json.dumps(result, allow_nan=False)


@pytest.mark.parametrize("prompt", [None, 5, {}, ["hello"]], ids=["null", "number", "object", "array"])
def test_non_text_input_refused_before_model(prompt):
    mod = adapter()
    calls = []

    def model(messages, info):
        calls.append(True)
        return ModelResponse(parts=[TextPart("wrong")])

    with pytest.raises((ValueError, TypeError)):
        collect(mod, Agent(FunctionModel(model)), prompt)
    assert calls == []


@pytest.mark.parametrize("previous", ["not-json", "{}", "[{}]", {"bad": 1}, "[NaN]"],
                         ids=["syntax", "object-json", "invalid-message", "object", "nonfinite"])
def test_malformed_previous_refused_before_model(previous):
    mod = adapter()
    calls = []

    def model(messages, info):
        calls.append(True)
        return ModelResponse(parts=[TextPart("wrong")])

    with pytest.raises((ValueError, TypeError)):
        collect(mod, Agent(FunctionModel(model)), previous=previous)
    assert calls == []


def test_nonfinite_output_is_refused():
    mod = adapter()
    agent = Agent(NativeTestModel(custom_output_text="finite"))

    @agent.output_validator
    def make_nonfinite(output: str) -> float:
        return float("nan")

    with pytest.raises((ValueError, TypeError)):
        collect(mod, agent)


def snapshot():
    return {str(p.relative_to(PROJECT)): sha256(p.read_bytes()).hexdigest()
            for p in PROJECT.rglob("*") if p.is_file()}


@contextmanager
def child(data_dir):
    assert BOOTSTRAP.is_file(), "trusted packaged P3 bootstrap exists"
    for name in ("bootstrap.py", "registry.py"):
        assert (DIST / "omega_bridge" / name).read_bytes() == (ROOT / "sdks/python/omega_bridge" / name).read_bytes()
    before = snapshot()
    assert before == {"production_testing.py": PROJECT_SHA}
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    bearer = "local-fixture-only"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "FI_", "OMEGA_"))}
    env.update(OMEGA_BRIDGE_PORT=str(port), OMEGA_BRIDGE_SERDE_RESTRICTED="0", OMEGA_BRIDGE_TOKEN=bearer,
               OMEGA_BRIDGE_PROTOCOL="omega-bridge/1", OMEGA_BRIDGE_DATA=str(data_dir))
    proc = subprocess.Popen([sys.executable, "-I", "-B", str(HERE / "child_driver.py"), str(BOOTSTRAP)],
                            cwd=PROJECT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def request(route, body=None, method=None):
        data = None if body is None else json.dumps(body, allow_nan=False).encode()
        req = Request(f"http://127.0.0.1:{port}/omega-bridge/v1/{route}", data=data,
                      headers={"Authorization": "Bearer " + bearer, "Content-Type": "application/json"}, method=method)
        try:
            with urlopen(req, timeout=15) as response:
                return response.status, response.read().decode()
        except HTTPError as error:
            return error.code, error.read().decode()

    try:
        until = time.monotonic() + 20
        while True:
            assert proc.poll() is None, "native child remains alive during discovery"
            try:
                code, raw = request("describe")
                assert code == 200
                break
            except URLError:
                assert time.monotonic() < until, "native child reaches describe"
                time.sleep(0.05)
        yield proc, request, json.loads(raw)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10)
        assert snapshot() == before, "official project stays byte-identical with no new files"


def assert_discovered(description):
    assert description["protocol"] == "omega-bridge/1"
    assert description["entries"] == [{"id": ENTRY, "label": "agent", "framework": "pydantic-ai",
                                        "state": "save", "streams": [], "interrupts": False,
                                        "requiredEnv": [],
                                        "optionalEnv": ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
                                        "inputSchema": {"type": "string"}}], "native SDK agent is discovered"


def run_child(request, prompt="hello", **extra):
    body = state(**extra)
    body.pop("dataDir")
    code, raw = request("runs", {**body, "input": prompt})
    assert code == 200
    result = []
    for block in raw.strip().split("\n\n"):
        event, data = block.split("\n", 1)
        assert event.startswith("event: ") and data.startswith("data: ")
        payload = json.loads(data[6:])
        assert "kind" not in payload
        result.append({"kind": event[7:], **payload})
    return result


def test_c1_packaged_child_native_discovery_and_final(tmp_path, record_property):
    with child(tmp_path / "data") as (_, request, description):
        assert_discovered(description)
        record_property("child_python_version", description["agent"]["version"])
        frames = run_child(request)
        assert len(frames) == 1 and frames[0]["kind"] == "final"
        assert json.loads(frames[0]["output"]) == {"first": "hello", "current": "hello", "prompts": ["hello"], "calls": 1, "native": True}
        assert prompt_texts(ModelMessagesTypeAdapter.validate_json(frames[0]["save"])) == ["hello"]


def test_c2_restart_caller_mediated_save_and_thread_isolation(tmp_path):
    data = tmp_path / "data"
    with child(data) as (proc, request, description):
        assert_discovered(description)
        first = run_child(request, "my order is seven")[0]
    assert proc.returncode is not None
    scoped = data / "adapters" / sha256(ENTRY.encode()).hexdigest() / "threads" / sha256(b"thread-1").hexdigest()
    assert scoped.is_dir()
    with child(data) as (_, request, description):
        assert_discovered(description)
        second = run_child(request, "recall it", previous=first["save"], runId="run-2",
                           history=[{"role": "user", "content": "not native history"}])[0]
        assert json.loads(second["output"])["prompts"] == ["my order is seven", "recall it"]
        assert json.loads(second["output"])["calls"] == 1
        other = run_child(request, "other thread", threadId="other", runId="run-3")[0]
        assert json.loads(other["output"])["prompts"] == ["other thread"]
        without_previous = run_child(request, "no caller save", runId="run-4")[0]
        assert json.loads(without_previous["output"])["prompts"] == ["no caller save"]
    assert (data / "adapters" / sha256(ENTRY.encode()).hexdigest() / "threads" / sha256(b"other").hexdigest()).is_dir()
    assert not any(p.is_file() for p in data.rglob("*")), "adapter creates no second durable store"


def test_child_generic_errors_and_refused_resume_cancel_forget(tmp_path):
    with child(tmp_path / "data") as (_, request, description):
        assert_discovered(description)
        body = state(resume="unsupported")
        body.pop("dataDir")
        assert request("runs", {**body, "input": "hello"})[0] == 400
        assert request("runs/one/cancel", method="POST") == (404, json.dumps({"error": "run_not_active"}))
        assert request("threads/one", method="DELETE") == (200, json.dumps({"status": "forgotten"}))
        assert run_child(request, previous="bad-json") == [ERROR]
        assert run_child(request, {"prompt": "not text"}) == [ERROR]
        assert run_child(request, "raise-private") == [ERROR]
        final = run_child(request, "safe", contentLane=False)
        assert len(final) == 1 and final[0]["kind"] == "final"
        assert json.loads(final[0]["output"])["calls"] == 2
