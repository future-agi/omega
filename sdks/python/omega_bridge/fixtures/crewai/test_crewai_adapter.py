"""Actual CrewAI 1.15.41 contract tests; execute only in the offline proof image.

No fake SDK modules or replacement executors. Baseline without the adapter has
one missing-feature failure; dependent tests skip rather than cascade at import.
Model output below is simulated provider text, not live-provider evidence.
"""
import asyncio
import copy
import importlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import subprocess
import sys
from types import ModuleType

import pytest

for _name, _value in {
    "OTEL_SDK_DISABLED": "1",
    "CREWAI_DISABLE_TELEMETRY": "1",
    "CREWAI_DISABLE_TRACKING": "1",
    "CREWAI_TRACING_ENABLED": "false",
}.items():
    os.environ[_name] = _value

# Add only the tested, trusted bridge package; never an SDK replacement path.
SDK_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(SDK_ROOT))
ADAPTER = "omega_bridge.adapters.crewai"
MISSING = "CrewAI adapter is absent: real native Flow discovery is not implemented"


def test_crewai_adapter_is_installed():
    assert importlib.util.find_spec(ADAPTER) is not None, MISSING


@pytest.fixture
def adapter():
    if importlib.util.find_spec(ADAPTER) is None:
        pytest.skip(MISSING)
    return importlib.import_module(ADAPTER)


@pytest.fixture
def native():
    from importlib.metadata import version
    assert version("crewai") == "1.15.41"
    from crewai import Agent, Crew, Task
    from crewai.flow import Flow, start
    from crewai.llms.base_llm import BaseLLM
    from crewai.events.types.llm_events import LLMCallType
    from pydantic import BaseModel

    class ModelOnly(BaseLLM):
        def call(self, messages, tools=None, callbacks=None,
                 available_functions=None, from_task=None, from_agent=None,
                 response_model=None):
            self._emit_call_started_event(messages, from_task=from_task,
                                          from_agent=from_agent)
            self._emit_thinking_chunk_event("PRIVATE_REASONING_SENTINEL",
                                           from_task, from_agent)
            self._emit_stream_chunk_event("PRIVATE_TOOL_SENTINEL", from_task,
                                          from_agent, call_type=LLMCallType.TOOL_CALL)
            self._emit_stream_chunk_event("VISIBLE_MODEL_SENTINEL", from_task,
                                          from_agent, call_type=LLMCallType.LLM_CALL)
            answer = "Final Answer: VISIBLE_MODEL_SENTINEL"
            self._emit_call_completed_event(answer, LLMCallType.LLM_CALL,
                                           from_task, from_agent)
            return answer

        async def acall(self, *args, **kwargs):
            return self.call(*args, **kwargs)

    return Agent, Crew, Task, Flow, start, BaseModel, ModelOnly


def state(tmp_path, **changes):
    return {"runId": "unit-run", "entryId": "unit.Flow", "threadId": "thread",
            "previous": None, "history": [], "resume": None, "traceparent": "",
            "contentLane": True, "dataDir": str(tmp_path), **changes}


def collect(adapter, agent, value, thread):
    async def run():
        stream = adapter.run(agent, value, thread)
        assert inspect.isasyncgen(stream)
        try:
            return [event async for event in stream]
        finally:
            await stream.aclose()
    return asyncio.run(run())


def terminal(events):
    endings = [event for event in events if event["kind"] in ("final", "error", "interrupt")]
    assert len(endings) == 1
    assert events[-1] is endings[0]
    assert endings[0]["kind"] == "final"
    json.dumps(endings[0], allow_nan=False)
    return endings[0]


def test_metadata_import_without_optional_sdk(adapter):
    # -S removes site packages, including the real SDK. No fake SDK is supplied.
    code = """
import importlib, sys
sys.path.insert(0, sys.argv[1])
m = importlib.import_module('omega_bridge.adapters.crewai')
assert m.ADAPTER_ID and m.IMPORT_ROOTS == ('crewai',)
assert not any(n == 'crewai' or n.startswith('crewai.') for n in sys.modules)
"""
    result = subprocess.run([sys.executable, "-I", "-B", "-S", "-c", code,
                             str(SDK_ROOT)], capture_output=True, timeout=20)
    assert result.returncode == 0, "metadata import must not require the optional SDK"


def test_find_native_flow_subtypes_aliases_without_construction(adapter, native):
    _, _, _, Flow, start, _, _ = native

    class Parent(Flow):
        def __init__(self, *args, **kwargs):
            raise AssertionError("find constructed a Flow")

        @start()
        def begin(self):
            raise AssertionError("find ran a Flow")

    class Child(Parent):
        pass

    module = ModuleType("discovery")
    module.Flow = Flow
    module.z_alias = Child
    module.a_alias = Child
    module.parent = Parent
    module._hidden = Child
    module.unrelated = object()
    found = adapter.find(module)
    assert isinstance(found, tuple)
    assert {item.entry["id"] for item in found} == {"discovery.a_alias", "discovery.parent"}
    assert next(item for item in found if item.entry["id"].endswith("a_alias")).agent is Child
    for item in found:
        assert item.entry["framework"] == "crewai"
        assert item.entry["state"] == "save"
        assert item.entry["interrupts"] is False
        assert "update" in item.entry["streams"]
        assert "loadError" not in item.entry


def test_find_native_crew_instances_distinct_and_replay(adapter, native):
    Agent, Crew, Task, _, _, _, ModelOnly = native
    llm = ModelOnly(model="proof/model-only")
    agent = Agent(role="researcher", goal="answer", backstory="test", llm=llm)
    first = Crew(agents=[agent], tasks=[Task(description="answer", expected_output="text", agent=agent)])
    second = first.copy()
    module = ModuleType("crews")
    module.z = first
    module.a = first
    module.b = second
    module.Crew = Crew
    found = adapter.find(module)
    assert {item.entry["id"] for item in found} == {"crews.a", "crews.b"}
    assert {id(item.agent) for item in found} == {id(first), id(second)}
    assert all(item.entry["state"] == "replay" and not item.entry["interrupts"] for item in found)


@pytest.mark.parametrize("kind", ["flow", "crew"])
def test_declares_only_verified_optional_offline_controls(adapter, native, kind):
    Agent, Crew, Task, Flow, _, _, ModelOnly = native
    module = ModuleType("offline_controls")
    if kind == "flow":
        class OfflineFlow(Flow):
            pass
        module.agent = OfflineFlow
    else:
        agent = Agent(role="researcher", goal="answer", backstory="test",
                      llm=ModelOnly(model="proof/model-only"))
        module.agent = Crew(agents=[agent], tasks=[
            Task(description="answer", expected_output="text", agent=agent)])
    found = adapter.find(module)
    assert len(found) == 1
    assert found[0].entry["requiredEnv"] == []
    optional = found[0].entry.get("optionalEnv")
    assert optional[:4] == [
        "CREWAI_DISABLE_VERSION_CHECK", "CREWAI_DISABLE_TELEMETRY",
        "CREWAI_DISABLE_TRACKING", "OTEL_SDK_DISABLED",
    ]
    assert {"OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"} <= set(optional)
    assert len(optional) == len(set(optional))


def test_does_not_ask_for_a_key_that_the_project_loaded_itself(adapter, native, monkeypatch):
    from omega_bridge import project_environment

    Agent, Crew, Task, _, _, _, _ = native
    monkeypatch.setattr(project_environment, "_AT_START", frozenset(("OPENAI_API_KEY", "PATH")))
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic, given to this process")
    monkeypatch.setenv("GEMINI_API_KEY", "synthetic, from the project's .env")
    agent = Agent(role="researcher", goal="answer", backstory="test", llm="gpt-4o-mini")
    module = ModuleType("keys")
    module.agent = Crew(agents=[agent], tasks=[Task(description="answer", expected_output="text", agent=agent)])
    (found,) = adapter.find(module)
    optional = found.entry["optionalEnv"]
    assert not {"GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL"} & set(optional)
    assert {"OPENAI_API_KEY", "OPENAI_BASE_URL"} <= set(optional)


def test_flow_previous_uses_native_inputs_current_wins_and_is_json(adapter, native, tmp_path, monkeypatch):
    _, _, _, Flow, start, BaseModel, _ = native
    observed = []
    constructed = []

    class Saved(BaseModel):
        count: int = 0
        note: str = "default"

    class Counter(Flow[Saved]):
        def __init__(self, *args, **kwargs):
            constructed.append(copy.deepcopy(kwargs))
            super().__init__(*args, **kwargs)

        @start()
        def begin(self):
            observed.append(self.state.model_dump(mode="json"))
            self.state.count += 1
            return {"count": self.state.count}

    original = Flow.astream
    inputs = []

    def capture(self, *args, **kwargs):
        inputs.append(copy.deepcopy(kwargs.get("inputs", args[0] if args else None)))
        return original(self, *args, **kwargs)

    monkeypatch.setattr(Flow, "astream", capture)
    prior = {"id": "11111111-1111-4111-8111-111111111111", "count": 4, "note": "old"}
    thread = state(tmp_path, previous=prior)
    before = copy.deepcopy(thread)
    final = terminal(collect(adapter, Counter, {"count": 8, "note": "new"}, thread))
    assert final["output"] == {"count": 9}
    assert final["save"] == {"id": prior["id"], "count": 9, "note": "new"}
    assert inputs == [{"id": prior["id"], "count": 8, "note": "new"}]
    assert observed == [{"id": prior["id"], "count": 8, "note": "new"}]
    assert len(constructed) == 1 and "initial_state" not in constructed[0]
    assert thread == before
    fresh = terminal(collect(adapter, Counter, {}, state(tmp_path)))
    assert len(constructed) == 2
    assert fresh["save"]["id"] != prior["id"]
    assert fresh["save"]["count"] == 1
    assert "history" not in final["save"]


def test_flow_dict_state_and_none_result_are_not_fabricated(adapter, native, tmp_path):
    _, _, _, Flow, start, _, _ = native

    class Dictionary(Flow[dict]):
        @start()
        def begin(self):
            self.state["report"] = "saved report"
            return None

    final = terminal(collect(adapter, Dictionary, {"topic": "native"}, state(tmp_path)))
    assert final["output"] is None
    assert final["save"]["report"] == "saved report"
    assert final["save"]["topic"] == "native"
    assert isinstance(final["save"]["id"], str)


def test_native_session_is_closed_without_cancellation_claim(adapter, native, tmp_path, monkeypatch):
    _, _, _, Flow, start, _, _ = native
    from crewai.types.streaming import AsyncStreamSession
    closed = []
    original = AsyncStreamSession.aclose

    async def observe_close(self):
        closed.append(self)
        return await original(self)

    monkeypatch.setattr(AsyncStreamSession, "aclose", observe_close)

    class Simple(Flow):
        @start()
        def begin(self):
            return "ok"

    terminal(collect(adapter, Simple, {}, state(tmp_path)))
    assert closed and all(isinstance(session, AsyncStreamSession) for session in closed)
    # Closure evidence only; no provider cancellation or durable cleanup assertion.


def test_native_session_closed_when_consumer_closes_generator(adapter, native, tmp_path, monkeypatch):
    _, _, _, Flow, start, _, _ = native
    from crewai.types.streaming import AsyncStreamSession
    closed = []
    original = AsyncStreamSession.aclose

    async def observe_close(self):
        closed.append(self)
        return await original(self)

    monkeypatch.setattr(AsyncStreamSession, "aclose", observe_close)

    class Simple(Flow):
        @start()
        def begin(self):
            return "ok"

    async def consume_one():
        stream = adapter.run(Simple, {}, state(tmp_path))
        await anext(stream)
        await stream.aclose()
    asyncio.run(consume_one())
    assert closed


@pytest.mark.parametrize("content_lane", [True, False], ids=["content-on", "content-off"])
def test_native_model_frames_filter_reasoning_tools_and_state(adapter, native, tmp_path, content_lane):
    Agent, Crew, Task, Flow, start, _, ModelOnly = native

    class RealModelFlow(Flow):
        @start()
        def begin(self):
            self.state["hidden"] = "PRIVATE_STATE_SENTINEL"
            agent = Agent(role="PRIVATE_PROMPT_SENTINEL", goal="answer", backstory="test",
                          llm=ModelOnly(model="proof/model-only"))
            task = Task(description="PRIVATE_PROMPT_SENTINEL", expected_output="text", agent=agent)
            return Crew(agents=[agent], tasks=[task]).kickoff().raw

    events = collect(adapter, RealModelFlow, {}, state(tmp_path, contentLane=content_lane))
    terminal(events)
    messages = [event["text"] for event in events if event["kind"] == "message"]
    assert messages == (["VISIBLE_MODEL_SENTINEL"] if content_lane else [])
    updates = [event for event in events if event["kind"] in ("update", "custom")]
    assert updates, "native Flow streaming must yield real lifecycle updates"
    allowed = {"type", "id", "seq", "timestamp", "channel", "parent_id", "previous_id",
               "flow_name", "method_name", "event_type", "event_id"}
    for event in updates:
        assert event["kind"] == "update", "no invented custom progress frames"
        assert isinstance(event["data"], dict)
        assert set(event["data"]) <= allowed
        assert all(value is None or isinstance(value, (str, int, float, bool))
                   for value in event["data"].values())
    encoded = json.dumps(events[:-1], allow_nan=False)
    for private in ("PRIVATE_REASONING_SENTINEL", "PRIVATE_TOOL_SENTINEL",
                    "PRIVATE_STATE_SENTINEL", "PRIVATE_PROMPT_SENTINEL"):
        assert private not in encoded
    if not content_lane:
        assert "VISIBLE_MODEL_SENTINEL" not in encoded


def test_crew_copy_uses_official_chat_input_without_durable_history_duplication(adapter, native, tmp_path, monkeypatch):
    Agent, Crew, Task, _, _, _, ModelOnly = native
    agent = Agent(role="researcher", goal="answer", backstory="test", llm=ModelOnly(model="proof/model-only"))
    crew = Crew(agents=[agent], tasks=[Task(description="answer {topic}", expected_output="text", agent=agent)])
    copied = []
    started = []
    original_copy = Crew.copy
    original_kickoff = Crew.kickoff

    def observe_copy(self):
        result = original_copy(self)
        copied.append((self, result))
        return result

    def observe_kickoff(self, *args, **kwargs):
        started.append((self, copy.deepcopy(kwargs.get("inputs", args[0] if args else None))))
        return original_kickoff(self, *args, **kwargs)

    monkeypatch.setattr(Crew, "copy", observe_copy)
    monkeypatch.setattr(Crew, "kickoff", observe_kickoff)
    history = [{"role": "user", "content": "old question"},
               {"role": "assistant", "content": "old answer"}]
    thread = state(tmp_path, history=history)
    before = copy.deepcopy(thread)
    final = terminal(collect(adapter, crew, {"topic": "current"}, thread))
    assert copied and copied[0][0] is crew and copied[0][1] is not crew
    assert started and all(item[0] is not crew for item in started)
    chat = started[0][1]["crew_chat_messages"]
    assert isinstance(chat, str)
    assert json.loads(chat) == history
    assert "save" not in final
    assert thread == before
    # Crew.copy does not prove blanket live-client or memory isolation.
