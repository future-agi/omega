"""Which keys an adapter asks for, asks for no longer because the project has its own, and names as missing. Without the frameworks themselves."""
import sys
from types import ModuleType, SimpleNamespace

import pytest

from omega_bridge import project_environment, registry
from omega_bridge.adapters import claude_agent_sdk, openai_agents, pydantic_ai, strands

KEYS = ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "SEARCH_TOKEN")


@pytest.fixture
def environment(monkeypatch):
    """The environment at the start of the process, and what the project set since then."""
    def of(start=(), project=()):
        for name in KEYS:
            monkeypatch.delenv(name, raising=False)
        for name in (*start, *project):
            monkeypatch.setenv(name, "synthetic")
        monkeypatch.setattr(project_environment, "_AT_START", frozenset(start))

    return of


@pytest.fixture
def entry(monkeypatch):
    """The entry that an adapter describes for a project with one agent of a stand-in for its framework."""
    def of(adapter, package, name, agent, **modules):
        sdk = ModuleType(package)
        setattr(sdk, name, type(agent))
        for module, content in {package: sdk, **modules}.items():
            monkeypatch.setitem(sys.modules, module, content)
        project = ModuleType("project")
        project.agent = agent
        (found,) = adapter.find(project)
        registry.validate_entry(found.entry)
        return found.entry

    return of


def names(described):
    return described["requiredEnv"], described.get("optionalEnv", []), described.get("missingEnv", [])


def test_the_openai_agents_sdk_needs_no_key_from_here_when_the_project_has_one(environment, entry, monkeypatch):
    agent = type("Agent", (), {"name": "Assistant", "model": None})()
    monkeypatch.setitem(sys.modules, "agents.models", ModuleType("agents.models"))
    describe = lambda: names(entry(openai_agents, "agents", "Agent", agent))[:2]
    environment()
    assert describe() == (["OPENAI_API_KEY"], [])
    environment(start=["OPENAI_API_KEY"])
    assert describe() == (["OPENAI_API_KEY"], [])
    environment(project=["OPENAI_API_KEY"])
    assert describe() == ([], ["OPENAI_API_KEY"])
    # A key or a client that the project gives the SDK in code.
    environment()
    models = ModuleType("agents.models")
    models._openai_shared = SimpleNamespace(get_default_openai_key=lambda: None, get_default_openai_client=lambda: object())
    monkeypatch.setitem(sys.modules, "agents.models", models)
    assert describe() == ([], ["OPENAI_API_KEY"])


def test_the_claude_agent_sdk_likewise(environment, entry):
    client = type("ClaudeSDKClient", (), {})()
    environment()
    assert names(entry(claude_agent_sdk, "claude_agent_sdk", "ClaudeSDKClient", client))[:2] == (["ANTHROPIC_API_KEY"], ["ANTHROPIC_BASE_URL"])
    environment(project=["ANTHROPIC_API_KEY"])
    assert names(entry(claude_agent_sdk, "claude_agent_sdk", "ClaudeSDKClient", client))[:2] == ([], ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"])


@pytest.mark.parametrize(("model", "missing"), [
    ("openai:gpt-4o", ["OPENAI_API_KEY"]), ("anthropic:claude", ["ANTHROPIC_API_KEY"]), ("test", []), ("groq:llama", []), (object(), []), (None, []),
])
def test_pydantic_ai_names_the_key_of_a_model_that_is_only_named(environment, entry, monkeypatch, model, missing):
    monkeypatch.setitem(sys.modules, "omega_bridge._tracing", SimpleNamespace(initialize_tracing=lambda: None))
    agent = type("Agent", (), {"model": model})()
    environment()
    assert names(entry(pydantic_ai, "pydantic_ai", "Agent", agent))[2] == missing
    environment(project=KEYS)
    assert names(entry(pydantic_ai, "pydantic_ai", "Agent", agent))[2] == []


def test_strands_names_the_key_of_openais_own_client(environment, entry, monkeypatch):
    monkeypatch.setattr(strands, "_validate", lambda agent: None)
    kind = type("OpenAIModel", (), {"__module__": "strands.models.openai"})

    def lacks(client_args, custom=None):
        model = kind()
        model.client_args, model._custom_client = client_args, custom
        return names(entry(strands, "strands", "Agent", type("Agent", (), {"model": model})()))[2]

    environment()
    assert lacks({}) == ["OPENAI_API_KEY"]
    assert lacks({"base_url": "http://127.0.0.1:1"}) == ["OPENAI_API_KEY"]
    assert lacks({"api_key": "the project's own"}) == []
    assert lacks({}, custom=object()) == []
    environment(start=["OPENAI_API_KEY"])
    assert lacks({}) == []


def test_an_entry_says_that_its_framework_runs_models_of_any_provider(environment):
    environment(start=["OPENAI_API_KEY"], project=["GEMINI_API_KEY"])
    catalog = registry.with_own_environment({"a": ({}, SimpleNamespace(ANY_PROVIDER=True), None), "b": ({}, SimpleNamespace(), None)})
    assert catalog["a"][0]["anyProvider"] is True
    assert "anyProvider" not in catalog["b"][0]
    assert catalog["a"][0]["ownEnv"]["GEMINI_API_KEY"] is None and "OPENAI_API_KEY" not in catalog["a"][0]["ownEnv"]


def test_every_framework_of_any_provider_says_so():
    any_provider = {adapter.ADAPTER_ID for adapter in registry.load_adapters() if getattr(adapter, "ANY_PROVIDER", False)}
    assert any_provider == {"autogen-agentchat", "crewai", "google-adk", "langgraph", "pydantic-ai", "strands"}
