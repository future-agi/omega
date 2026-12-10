"""Deterministic child-side checks for langgraph.json `http.app`, no network.

Run: PYTHONPATH=sdks/python $HOME/py312/bin/python -m unittest \
    omega_bridge.test_langgraph_http_app
The graph bridge child only validates the selector; it never imports the app
module. Serving the app is the Node agent server's ASGI mount, proven there.
"""
from __future__ import annotations

from contextlib import contextmanager
import importlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from omega_bridge.adapters import langgraph as adapter
from omega_bridge.registry import selected_catalog

GRAPH = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    value: str
builder = StateGraph(State)
builder.add_node("step", lambda state: {})
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''
APP = 'raise AssertionError("the graph child imported the http.app module")\n'
# langgraph-api's http settings that omega serve enforces or refuses by name; the graph child ignores them.
SERVE_HTTP = {
    "cors": {"allow_origins": ["https://app.example"], "allow_methods": ["GET"], "allow_headers": ["x-key"],
             "allow_credentials": True, "allow_origin_regex": "^https://.*\\.example$", "expose_headers": ["x-id"],
             "max_age": 600},
    "configurable_headers": {"includes": ["x-tenant"], "excludes": ["authorization"]},
    "disable_assistants": True, "disable_mcp": True, "disable_meta": True, "disable_runs": False,
    "disable_store": True, "disable_threads": False, "disable_ui": True, "disable_webhooks": True,
    "mount_prefix": "/prefix", "middleware_order": "middleware_first", "enable_custom_route_auth": False,
    "logging_headers": {"includes": ["x-request-id"]},
}
WEBHOOKS = {"env_prefix": "LG_WEBHOOK_", "url": {"allowed_domains": ["hooks.example"]}, "headers": {"x-secret": "${{ env.SECRET }}"}}


@contextmanager
def selected_project(http, files=None, extra=None):
    with TemporaryDirectory(prefix="omega-http-app-") as directory:
        root = Path(directory).resolve()
        name = "http_app_fixture_graph"
        (root / (name + ".py")).write_text(GRAPH)
        for relative, text in (files if files is not None else {"src/webapp.py": APP}).items():
            (root / relative).parent.mkdir(parents=True, exist_ok=True)
            (root / relative).write_text(text)
        document = {"graphs": {"chosen": f"./{name}.py:agent"}}
        if http is not ...:
            document["http"] = http
        document.update(extra or {})
        config = root / "langgraph.json"
        config.write_text(json.dumps(document))
        sys.path.insert(0, str(root))
        importlib.invalidate_caches()
        try:
            yield root, config
        finally:
            sys.path.remove(str(root))
            for module in (name, "src", "src.webapp", "webapp"):
                sys.modules.pop(module, None)


class HttpAppConfigTests(unittest.TestCase):
    def test_http_app_is_accepted_without_importing_the_app(self):
        with selected_project({"app": "./src/webapp.py:app"}) as (root, config):
            catalog = selected_catalog(root, config, [adapter])
            self.assertEqual(list(catalog), ["chosen"])
            self.assertNotIn("src.webapp", sys.modules)

    def test_package_initializer_app_is_accepted(self):
        with selected_project({"app": "./web/__init__.py:api"}, {"web/__init__.py": APP}) as (root, config):
            self.assertEqual(list(selected_catalog(root, config, [adapter])), ["chosen"])

    def test_serve_enforced_http_settings_and_webhooks_are_accepted_and_ignored(self):
        # The agent server enforces these (gwcv2 serve writers); the graph child accepts them and reads none.
        for app in ({}, {"app": "./src/webapp.py:app"}):
            for http in (dict(SERVE_HTTP, **app), {"cors": SERVE_HTTP["cors"], **app}, {"disable_meta": True, **app},
                         {"configurable_headers": {"includes": ["x-*"]}, **app},
                         {"mount_prefix": "/api", "middleware_order": "auth_first", "enable_custom_route_auth": True,
                          "logging_headers": {"includes": ["*"]}, **app}):
                for extra in ({}, {"webhooks": WEBHOOKS}):
                    with self.subTest(http=http, extra=extra), selected_project(http, extra=extra) as (root, config):
                        catalog = selected_catalog(root, config, [adapter])
                        self.assertEqual(list(catalog), ["chosen"])
                        self.assertNotIn("src.webapp", sys.modules)
        with selected_project(..., extra={"webhooks": WEBHOOKS}) as (root, config):
            self.assertEqual(list(selected_catalog(root, config, [adapter])), ["chosen"])

    def test_ignored_values_are_not_validated_by_the_child(self):
        # Serve validates them; the bridge only checks the key names.
        for http, webhooks in (({"cors": None, "disable_ui": "yes"}, None), ({"configurable_headers": [1]}, "https://x"),
                               ({"logging_headers": 7}, {"anything": True})):
            with self.subTest(http=http), selected_project(http, extra={"webhooks": webhooks}) as (root, config):
                self.assertEqual(list(selected_catalog(root, config, [adapter])), ["chosen"])

    def test_unknown_http_or_top_level_keys_stay_refused_before_import(self):
        for http, extra in (({"app": "./src/webapp.py:app", "routes": []}, {}), ({"cors": {}, "unknown": True}, {}),
                            ({"disable_everything": True}, {}), ({"max_age": 600}, {}), ({"url": "https://x"}, {}),
                            ({"cors": {}}, {"ui_extra": {}}), ({"cors": {}}, {"webhook": {}}), (..., {"http_app": "./src/webapp.py:app"}),
                            (None, {}), ("./src/webapp.py:app", {}), (["./src/webapp.py:app"], {}), (True, {})):
            with self.subTest(http=http, extra=extra), selected_project(http, extra=extra) as (root, config):
                with self.assertRaises(ValueError):
                    selected_catalog(root, config, [adapter])
                self.assertNotIn("http_app_fixture_graph", sys.modules)

    def test_app_selector_safety_matches_graph_selectors(self):
        for selector in ("./src/webapp.py", "./src/webapp.py:_app", "./src/webapp.py:class", "src/webapp.py:app",
                         "./../webapp.py:app", "./src/../webapp.py:app", "/tmp/webapp.py:app", "./src/missing.py:app",
                         "./__init__.py:app", "./src/webapp.py:app:x", "./src/webapp.py:app\u00e9", 7):
            with self.subTest(selector=selector), selected_project({"app": selector}) as (root, config):
                with self.assertRaises(ValueError):
                    selected_catalog(root, config, [adapter])
                self.assertNotIn("http_app_fixture_graph", sys.modules)

    def test_symlinked_app_module_or_directory_is_refused(self):
        with selected_project({"app": "./src/linked.py:app"}) as (root, config):
            os.symlink(root / "src/webapp.py", root / "src/linked.py")
            with self.assertRaises(ValueError):
                selected_catalog(root, config, [adapter])
        with selected_project({"app": "./alias/webapp.py:app"}) as (root, config):
            os.symlink(root / "src", root / "alias", target_is_directory=True)
            with self.assertRaises(ValueError):
                selected_catalog(root, config, [adapter])


if __name__ == "__main__":
    unittest.main()
