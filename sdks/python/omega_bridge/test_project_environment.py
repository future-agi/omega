"""What the bridge says of the keys and addresses that a project set itself: names and hosts, and nothing else of a value."""
import json
from types import SimpleNamespace

from omega_bridge import project_environment, registry


def test_names_what_the_project_set_and_no_value(monkeypatch):
    monkeypatch.setattr(project_environment, "_AT_START", frozenset(project_environment.os.environ) | {"GIVEN_API_KEY"})
    for name, value in {
        "GIVEN_API_KEY": "synthetic one", "OPENAI_API_KEY": "synthetic two", "OPENAI_BASE_URL": "https://me:synthetic@Gateway.example:8443/v1?key=synthetic",
        "AZURE_OPENAI_ENDPOINT": "not an address", "GROQ_BASE_URL": "http://[broken", "DATABASE_PASSWORD": "synthetic three", "OMEGA_X_KEY": "synthetic", "EMPTY_API_KEY": "",
    }.items():
        monkeypatch.setenv(name, value)
    own = project_environment.own_environment()
    assert own == {"OPENAI_API_KEY": None, "OPENAI_BASE_URL": "gateway.example", "AZURE_OPENAI_ENDPOINT": None, "GROQ_BASE_URL": None}
    assert "synthetic" not in json.dumps(own)
    entry = {"id": "agent"}
    assert registry.with_own_environment({"agent": (entry, SimpleNamespace(), None)})["agent"][0]["ownEnv"] == own


def test_says_nothing_when_the_project_set_nothing(monkeypatch):
    monkeypatch.setattr(project_environment, "_AT_START", frozenset(project_environment.os.environ))
    entry = {"id": "agent"}
    registry.with_own_environment({"agent": (entry, SimpleNamespace(), None)})
    assert entry == {"id": "agent"}
