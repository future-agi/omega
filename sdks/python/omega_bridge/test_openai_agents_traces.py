"""The one line about the OpenAI Agents SDK's traces: said only when they go to OpenAI while the project's calls go elsewhere."""
import os
from types import ModuleType, SimpleNamespace

import pytest

from omega_bridge.adapters import openai_agents as adapter

LINE = ("The OpenAI Agents SDK also sends its traces, with your key, to OpenAI. "
        "To stop: OPENAI_AGENTS_DISABLE_TRACING=1\n")
GATEWAY = "https://gateway.example/v1"


@pytest.fixture
def said(monkeypatch, capsys):
    """Runs `find` over a project of one agent, with the parts of the SDK that say where its traces go, and returns what was printed."""
    class Agent:
        name, model = "Assistant", None

    def run(environment, provider=None, exporter_key=None, broken=False, times=1):
        sdk, tracing = ModuleType("agents"), ModuleType("agents.tracing")
        setup, processors = ModuleType("agents.tracing.setup"), ModuleType("agents.tracing.processors")
        default = object()
        processors._global_processor = default if provider is not None else None
        processors._global_exporter = None if exporter_key is None else SimpleNamespace(_api_key=exporter_key)
        if provider is not None:
            provider = SimpleNamespace(
                _manual_disabled=provider.get("disabled"),
                _multi_processor=SimpleNamespace(_processors=(default,) if provider.get("default", True) else (object(),)),
            )
        if not broken:
            setup.GLOBAL_TRACE_PROVIDER = provider
        sdk.Agent, sdk.tracing, tracing.setup, tracing.processors = Agent, tracing, setup, processors
        for module in (sdk, tracing, setup, processors):
            monkeypatch.setitem(__import__("sys").modules, module.__name__, module)
        for name in [name for name in os.environ if name.startswith("OPENAI_")]:
            monkeypatch.delenv(name)
        for name, value in environment.items():
            monkeypatch.setenv(name, value)
        monkeypatch.setattr(adapter, "_traces_said", False)
        project = ModuleType("project")
        project.agent = Agent()
        for _ in range(times):
            assert [item.entry["id"] for item in adapter.find(project)] == ["project.agent"]
        return capsys.readouterr().err

    return run


def test_names_the_key_and_leaves_its_address_to_the_host(said):
    class Agent:
        pass

    said({})
    from agents import Agent as Native

    project = ModuleType("project")
    project.agent = Native()
    (found,) = adapter.find(project)
    assert found.entry["requiredEnv"] == ["OPENAI_API_KEY"]
    assert "optionalEnv" not in found.entry


def test_says_it_once_when_the_calls_go_to_another_host(said):
    elsewhere = {"OPENAI_API_KEY": "synthetic", "OPENAI_BASE_URL": GATEWAY}
    assert said(elsewhere, times=3) == LINE
    # The SDK's default provider was made already, by the project or by an earlier run.
    assert said(elsewhere, provider={}) == LINE
    assert said({**elsewhere, "OPENAI_AGENTS_DISABLE_TRACING": "0"}) == LINE


@pytest.mark.parametrize("environment", [
    {},
    {"OPENAI_API_KEY": "synthetic"},
    {"OPENAI_BASE_URL": GATEWAY},
    {"OPENAI_API_KEY": "synthetic", "OPENAI_BASE_URL": ""},
    {"OPENAI_API_KEY": "synthetic", "OPENAI_BASE_URL": "https://api.openai.com/v1"},
    {"OPENAI_API_KEY": "synthetic", "OPENAI_BASE_URL": "http://[broken"},
    {"OPENAI_API_KEY": "synthetic", "OPENAI_BASE_URL": GATEWAY, "OPENAI_AGENTS_DISABLE_TRACING": "1"},
    {"OPENAI_API_KEY": "synthetic", "OPENAI_BASE_URL": GATEWAY, "OPENAI_AGENTS_DISABLE_TRACING": "True"},
])
def test_says_nothing_without_a_reason(said, environment):
    assert said(environment) == ""


def test_says_nothing_when_the_project_has_decided(said):
    elsewhere = {"OPENAI_API_KEY": "synthetic", "OPENAI_BASE_URL": GATEWAY}
    # set_tracing_disabled(True), a target of its own (set_trace_processors), a key of its own (set_tracing_export_api_key).
    assert said(elsewhere, provider={"disabled": True}) == ""
    assert said(elsewhere, provider={"default": False}) == ""
    assert said(elsewhere, exporter_key="another synthetic") == ""
    assert said(elsewhere, exporter_key="synthetic") == LINE
    # An SDK whose parts are named differently: nothing certain, so nothing is said and the agent is still found.
    assert said(elsewhere, broken=True) == ""
