"""langgraph.json `http` is a server setting the Python child ignores.

Run: PYTHONPATH=sdks/python $HOME/py312/bin/python -m unittest \
    omega_bridge.test_registry_http_setting
Deterministic and local: no network, model, child process or Studio. omega serve consumes
`http` (CORS, disable_* toggles, configurable_headers) at its front and Studio validates it
before the child starts; the child reads the same langgraph.json from the project root, so
it must accept the key without acting on it. Any other unknown key is still refused.
"""
from __future__ import annotations

import importlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from omega_bridge.adapters import langgraph as adapter
from omega_bridge.registry import selected_catalog

NAME = "http_setting_fixture_graph"
SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    value: str
builder = StateGraph(State)
builder.add_node("step", lambda state: {})
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''
HTTP = {"cors": {"allow_origins": ["https://app.example"]}, "disable_ui": True,
        "configurable_headers": {"includes": ["x-user-*"]}}


class HttpSettingTests(unittest.TestCase):
    def catalog(self, settings):
        with TemporaryDirectory(prefix="omega-http-setting-") as directory:
            root = Path(directory)
            (root / (NAME + ".py")).write_text(SOURCE)
            config = root / "langgraph.json"
            config.write_text(json.dumps({"graphs": {"chosen": f"./{NAME}.py:agent"}, **settings}))
            sys.path.insert(0, str(root))
            importlib.invalidate_caches()
            try:
                return selected_catalog(root, config, [adapter])
            finally:
                sys.path.remove(str(root))
                sys.modules.pop(NAME, None)

    def test_http_block_is_accepted_and_the_graph_is_selected(self):
        catalog = self.catalog({"http": HTTP})
        self.assertEqual(list(catalog), ["chosen"])

    def test_other_unknown_settings_remain_refused(self):
        for settings in ({"unknown": 1}, {"http": HTTP, "unknown": 1}):
            with self.assertRaisesRegex(ValueError, "Unsupported LangGraph configuration settings"):
                self.catalog(settings)


if __name__ == "__main__":
    unittest.main()
