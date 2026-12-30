"""Which files of a folder without langgraph.json are agents when they make their graph with LangChain or Deep Agents.

Run: PYTHONPATH=sdks/python python -m pytest sdks/python/omega_bridge/test_graph_makers.py
Local: a stand-in model, no network. The Deep Agents case needs that package.
"""
import importlib
import json
import sys

import pytest

from omega_bridge import registry
from omega_bridge.test_load_errors import Bridge

MODEL = "from langchain_core.language_models.fake_chat_models import FakeListChatModel\nmodel = FakeListChatModel(responses=['hi'])\n"
LANGCHAIN = "from langchain.agents import create_agent\n" + MODEL + "agent = create_agent(model=model, tools=[])\n"
DEEP = "from deepagents import create_deep_agent\n" + MODEL + "deep = create_deep_agent(model=model)\n"
GRAPH = """from langgraph.graph import END, START, MessagesState, StateGraph
graph = StateGraph(MessagesState).add_node("a", lambda state: {}).add_edge(START, "a").add_edge("a", END).compile()
"""


@pytest.fixture
def discovered(tmp_path, monkeypatch):
    """Writes a project and returns its catalog entries by id."""
    names = []

    def run(files):
        for name, text in files.items():
            (tmp_path / name).write_text(text)
            names.append(name.removesuffix(".py"))
        monkeypatch.syspath_prepend(str(tmp_path))
        importlib.invalidate_caches()
        return {key: entry for key, (entry, _, _) in registry.discover(tmp_path.resolve(), registry.load_adapters()).items()}

    yield run
    for name in names:
        sys.modules.pop(name, None)


def test_a_folder_with_only_create_agent(discovered):
    pytest.importorskip("langchain.agents")
    entries = discovered({"made_here.py": LANGCHAIN})
    assert list(entries) == ["made_here.agent"]
    assert entries["made_here.agent"]["framework"] == "langgraph" and "loadError" not in entries["made_here.agent"]


def test_a_folder_with_only_create_deep_agent(discovered):
    pytest.importorskip("deepagents")
    assert list(discovered({"made_deep.py": DEEP})) == ["made_deep.deep"]


def test_a_folder_that_names_a_framework_keeps_its_list_and_runs_no_more_of_its_files(discovered):
    pytest.importorskip("langchain.agents")
    ran = LANGCHAIN + "raise RuntimeError('this file ran')\n"
    assert list(discovered({"named_graph.py": GRAPH, "beside.py": ran})) == ["named_graph.graph"]
    assert "beside" not in sys.modules


@pytest.mark.parametrize("source", [
    "from langchain.agents import AgentState\nraise RuntimeError('this file ran')\n",
    "import langchain\nraise RuntimeError('this file ran')\n",
    "from .agents import create_agent\nraise RuntimeError('this file ran')\n",
    "from mine import create_agent\nraise RuntimeError('this file ran')\n",
])
def test_a_file_that_makes_no_graph_is_not_run(discovered, source):
    assert discovered({"other_file.py": source}) == {}
    assert "other_file" not in sys.modules


def test_a_file_that_does_not_load_says_why(discovered):
    pytest.importorskip("langchain.agents")
    entries = discovered({"broken_here.py": "from langchain.agents import create_agent\nimport not_installed_here\n"})
    assert list(entries) == ["broken_here"] and "loadError" in entries["broken_here"]


def test_the_bridge_process_lists_it(tmp_path):
    pytest.importorskip("langchain.agents")
    (tmp_path / "agent.py").write_text(LANGCHAIN)
    bridge = Bridge(tmp_path, {})
    try:
        entries = bridge.describe()
    finally:
        printed = bridge.end()
    assert [entry["id"] for entry in entries] == ["agent.agent"], printed
    assert "messages" in json.dumps(entries[0]["inputSchema"])
