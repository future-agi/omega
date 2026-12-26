"""Cloud-only selected-export tests; no cases or SDK imports execute on import.

Run with Python -I -B, an installed bridge root, the existing langgraph-python
fixture directory and explicit SHA256 bindings for this arm's product bytes.
RuntimeChild/HTTP/SSE/termination come from that fixture, not a replacement
server. Its existing model initializer seam is unused by these model-free graphs.
This proves only the already-launched Python child, not Studio activation.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib
import importlib.metadata
import importlib.util
import json
import operator
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
from typing import Annotated, TypedDict
import unittest

import _pg_reads as P

HELPER_SHA256 = "edb0c990b4ec5694da984e693964907070e9ec96074b766463b1ace81ea2ba6b"
CHILD_SHA256 = "faf71aeb1effc78d63152596fb8a2b2443a5462fe7ad7853fa03448932bf77c0"
PINS = {"langgraph": "1.2.22", "langchain": "1.5.0", "langchain-core": "1.8.0",
        "langgraph-checkpoint": "4.3.1", "langgraph-checkpoint-sqlite": "3.1.3"}

# Deliberately simple, real SDK graphs. No copied adapter/copy/checkpoint logic.
GRAPH_SOURCE = '''from typing import Annotated, TypedDict
import operator
from pathlib import Path
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def build(label):
    builder = StateGraph(State)
    def step(state):
        if label == "unselected":
            Path(__file__).with_name("unselected-ran").write_text("called")
        return {"total": 1, "steps": [label]}
    builder.add_node("step", step)
    builder.add_edge(START, "step")
    builder.add_edge("step", END)
    return builder

agent = build("selected").compile()
'''
INPUT = {"total": 2, "steps": ["input"]}
RED_METHODS = (
    "test_configured_id_selects_and_runs_only_named_compiled_export",
    "test_selection_does_not_import_unselected_modules",
    "test_unselected_checkpointed_export_does_not_poison_selection",
    "test_config_ids_preserve_export_identity_and_isolate_checkpoint_scopes",
    "test_selected_factory_is_rejected_without_invocation",
    "test_missing_selected_export_is_failure_without_autodiscovery_fallback",
    "test_one_graph_that_does_not_load_leaves_the_others",
    "test_a_load_error_shows_no_text_of_the_project",
    "test_a_module_is_found_in_the_src_folder_as_the_templates_lay_it_out",
)
CONTROL_METHODS = (
    "test_native_sqlite_oracle_reopens_and_isolates",
    "test_no_config_preserves_canonical_ids_ast_exclusions_and_identity",
    "test_user_checkpointers_are_replaced_without_touching_them",
    "test_adapter_run_preserves_export_and_channel_identity",
    "test_http_resume_and_direct_adapter_resume_interrupt_are_distinct",
    "test_inline_env_is_validated_without_reapplying_values",
    "test_dotenv_string_is_accepted_and_never_opened",
    "test_dotenv_string_outside_the_project_is_refused_before_import",
    "test_dependencies_remain_unsupported",
    "test_invalid_inline_env_is_rejected_before_import",
    "test_checkpointer_ttl_is_validated_and_selects_the_graph",
    "test_checkpointer_settings_other_than_ttl_remain_unsupported",
)
# Minimal LangGraph project template (studio #4154/#4284): pyproject + package dir + graph.py.
TEMPLATE_RED_METHODS = (
    "test_root_dependencies_dot_is_accepted",
    "test_python_version_is_accepted_as_metadata",
    "test_dotted_module_ref_is_discovered_and_runs",
    "test_minimal_template_config_runs",
)
TEMPLATE_CONTROL_METHODS = (
    "test_other_dependencies_remain_refused",
    "test_invalid_python_version_is_refused",
    "test_unsafe_dotted_refs_are_refused_before_import",
    "test_dotted_ref_to_an_unloaded_module_outside_the_root_is_not_imported",
    "test_dotted_ref_shadowed_by_a_loaded_module_is_refused",
)
HARNESS = CONTEXT = REGISTRY = ADAPTER = None


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class OracleState(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]


async def native_turn(database, thread="stable", label="selected"):
    """Independent SDK oracle: compile with saver, invoke, then close and reopen.

    It never imports the project module, registry, adapter or graph-copy helper.
    """
    from langgraph.graph import StateGraph, START, END
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        builder = StateGraph(OracleState)
        builder.add_node("step", lambda state: {"total": 1, "steps": [label]})
        builder.add_edge(START, "step")
        builder.add_edge("step", END)
        graph = builder.compile(checkpointer=saver)
        config = {"configurable": {"thread_id": thread}, "callbacks": []}
        output = await graph.ainvoke(INPUT, config=config, durability="sync")
        checkpoint = await saver.aget_tuple(config)
        if checkpoint is None:
            raise RuntimeError("native_checkpoint_missing")
        values = checkpoint.checkpoint["channel_values"]
        if values["total"] != output["total"] or values["steps"] != output["steps"]:
            raise RuntimeError("native_checkpoint_mismatch")
    return output


@contextlib.contextmanager
def project(source=GRAPH_SOURCE, graphs=None, extras=None, config=None):
    """Only the existing fixture's project location changes, never product code."""
    with tempfile.TemporaryDirectory(prefix="langgraph-selection-") as directory:
        root = Path(directory)
        (root / "selected.py").write_text(source, encoding="utf-8")
        for relative, text in (extras or {}).items():
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        if config is not None or graphs is not None:
            (root / "langgraph.json").write_text(
                json.dumps(config if config is not None else {"graphs": graphs}), encoding="utf-8")
        previous_project = HARNESS.PROJECT
        previous_path = list(sys.path)
        names = {"selected", "unselected", "agent", "agent.graph"}  # agent: the minimal template package
        previous_modules = {name: sys.modules.pop(name) for name in names if name in sys.modules}
        HARNESS.PROJECT = root
        sys.path.insert(0, str(root))
        importlib.invalidate_caches()
        try:
            yield root
        finally:
            HARNESS.PROJECT = previous_project
            sys.path[:] = previous_path
            for name in names:
                sys.modules.pop(name, None)
            sys.modules.update(previous_modules)
            importlib.invalidate_caches()


def child(root, data=None):
    return HARNESS.RuntimeChild(CONTEXT, data or root / ".data")


def request(runtime, entry, thread="stable", resume=None):
    # Empty history/previous are invariant, including after actual child restart.
    return runtime.request("POST", "runs", {
        "runId": "selection-" + secrets.token_hex(12), "entryId": entry,
        "threadId": thread, "input": INPUT, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True,
    })


class Assertions(unittest.TestCase):
    def ready(self, runtime, expected):
        status, description = runtime.get("describe")
        self.assertEqual(status, 200)
        self.assertEqual(description["protocol"], "omega-bridge/1")
        entries = description["entries"]
        self.assertEqual(sorted(item["id"] for item in entries), sorted(expected))
        for entry in entries:
            self.assertNotIn("loadError", entry)
            self.assertEqual(entry["framework"], "langgraph")
            self.assertEqual(entry["state"], "native")
            self.assertIs(entry["interrupts"], True)
            self.assertIn("update", entry["streams"])
        return entries

    def failure(self, runtime, message="Adapter discovery failed"):
        for _ in range(2):
            status, description = runtime.get("describe")
            self.assertEqual(status, 200)
            self.assertEqual(description["entries"], [{
                "id": "discovery-error", "label": "Adapter discovery failed",
                "framework": None, "state": "replay", "streams": [],
                "interrupts": False, "requiredEnv": [],
                "loadError": {"code": "discovery_failed", "message": message, "hint": None},
            }])
        status, frames = request(runtime, "discovery-error")
        self.assertEqual(status, 200)
        terminal = self.terminal(frames, "error")
        self.assertEqual((terminal["code"], terminal["message"]), ("discovery_failed", message))
        status, _ = request(runtime, "chosen")
        self.assertEqual(status, 400)

    def graph_failure(self, runtime, entry, reason, ready=(), asked=()):
        """One graph did not load: it is listed under its own name with the reason, a run of it says the same, the others are ready."""
        status, description = runtime.get("describe")
        self.assertEqual(status, 200)
        entries = {item["id"]: item for item in description["entries"]}
        self.assertEqual(sorted(entries), sorted([entry, *ready]))
        failed = entries[entry]
        self.assertEqual({key: failed[key] for key in failed if key != "loadError"}, {
            "id": entry, "label": entry, "framework": None, "state": "replay", "streams": [], "interrupts": False, "requiredEnv": [*asked]})
        self.assertEqual(failed["loadError"]["code"], "module_failed")
        self.assertIn(reason, failed["loadError"]["message"])
        for name in ready:
            self.assertNotIn("loadError", entries[name])
        status, frames = request(runtime, entry)
        self.assertEqual(status, 200)
        terminal = self.terminal(frames, "error")
        self.assertEqual((terminal["code"], terminal["message"]), ("module_failed", failed["loadError"]["message"]))
        return failed["loadError"]

    def terminal(self, frames, kind="final"):
        self.assertTrue(frames)
        self.assertEqual(sum(f["kind"] in {"final", "error", "interrupt", "cancelled"}
                             for f in frames), 1)
        self.assertEqual(frames[-1]["kind"], kind)
        return frames[-1]

    def turn(self, runtime, entry, expected, thread="stable"):
        status, frames = request(runtime, entry, thread)
        self.assertEqual(status, 200)
        final = self.terminal(frames)
        self.assertEqual(final["output"], expected)
        self.assertNotIn("save", final)
        self.assertTrue(any(frame["kind"] == "update" and frame["node"] == "step"
                            for frame in frames))


class SelectedCompiledExports(Assertions):
    def test_configured_id_selects_and_runs_only_named_compiled_export(self):
        with project(GRAPH_SOURCE + '\nother = build("unselected").compile()\n',
                     {"chosen": "./selected.py:agent"}) as root:
            expected = asyncio.run(native_turn(root / "oracle.sqlite3"))
            with child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, "chosen", expected)
            self.assertFalse((root / "unselected-ran").exists())

    def test_selection_does_not_import_unselected_modules(self):
        unrelated = ('import langgraph\nfrom pathlib import Path\n'
                     'Path(__file__).with_name("unselected-imported").write_text("imported")\n'
                     'raise RuntimeError("unselected_module_must_not_import")\n')
        with project(graphs={"chosen": "./selected.py:agent"},
                     extras={"unselected.py": unrelated}) as root:
            with child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, "chosen", asyncio.run(native_turn(root / "oracle.sqlite3")))
            self.assertFalse((root / "unselected-imported").exists())

    def test_unselected_checkpointed_export_does_not_poison_selection(self):
        source = GRAPH_SOURCE + '''
from langgraph.checkpoint.memory import InMemorySaver
user_saver = InMemorySaver()
poisoned = build("unselected").compile(checkpointer=user_saver)
'''
        with project(source, {"chosen": "./selected.py:agent"}) as root:
            with child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, "chosen", asyncio.run(native_turn(root / "oracle.sqlite3")))
            module = importlib.import_module("selected")
            saver, channels = module.poisoned.checkpointer, module.poisoned.channels
            catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
            self.assertIs(catalog["chosen"][2], module.agent)
            self.assertIs(module.poisoned.checkpointer, saver)
            self.assertIs(saver, module.user_saver)
            self.assertIs(module.poisoned.channels, channels)
            self.assertFalse((root / "unselected-ran").exists())

    def test_config_ids_preserve_export_identity_and_isolate_checkpoint_scopes(self):
        source = GRAPH_SOURCE + "\na_alias = agent\nz_alias = agent\n"
        graphs = {"left": "./selected.py:z_alias", "right": "./selected.py:z_alias"}
        with project(source, graphs) as root:
            module = importlib.import_module("selected")
            catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
            self.assertEqual(sorted(catalog), ["left", "right"])
            for name in ("left", "right"):
                self.assertEqual(catalog[name][0]["id"], name)
                self.assertIs(catalog[name][1], ADAPTER)
                self.assertIs(catalog[name][2], vars(module)["z_alias"])
            data = root / ".data"
            with child(root, data) as runtime:
                self.ready(runtime, ["left", "right"])
                for name in ("left", "left", "right"):
                    expected = asyncio.run(native_turn(root / (name + "-oracle.sqlite3")))
                    self.turn(runtime, name, expected)
                self.turn(runtime, "left", asyncio.run(native_turn(root / "other-oracle.sqlite3", "other")), "other")
                previous_process = runtime.process
            self.assertIsNotNone(previous_process.poll())
            # New process, SAME data root; no replay/history or restored Python objects.
            with child(root, data) as restarted:
                self.assertIsNot(restarted.process, previous_process)
                self.ready(restarted, ["left", "right"])
                for name in ("left", "right"):
                    expected = asyncio.run(native_turn(root / (name + "-oracle.sqlite3")))
                    self.turn(restarted, name, expected)
                self.turn(restarted, "left", asyncio.run(native_turn(root / "other-oracle.sqlite3", "other")), "other")
            directories = set()
            for name, thread in (("left", "stable"), ("right", "stable"), ("left", "other")):
                # Independently assert configured public-ID/thread hashing, not state_parts().
                scope = data / "adapters" / hashlib.sha256(name.encode()).hexdigest() / "threads" / hashlib.sha256(thread.encode()).hexdigest()
                directories.add(scope)
                if P.is_pg():
                    # Postgres: the deployment's tables hold the entry's own rows under its scoped thread id.
                    self.assertTrue(P.thread_checkpoint_rows(scope / "checkpoints.sqlite3", thread, entry=name))
                else:
                    self.assertEqual((scope / "checkpoints.sqlite3").read_bytes()[:16], b"SQLite format 3\x00")
            self.assertEqual(len(directories), 3)
            self.assertIsNone(module.agent.checkpointer)

    def test_selected_factory_is_rejected_without_invocation(self):
        # One named RED, four bounded unsupported targets. Sibling makes fallback visible.
        # One-config factories are supported (test_langgraph_graph_factory.py); two plain arguments are not.
        for target, reason in (("factory_compiled", "Graph factories with two arguments"),
                               ("factory_builder", "Graph factories must return a CompiledStateGraph"),
                               ("callable_value", "Graph factories take no argument"), ("builder", "is a StateGraph that is not compiled")):
            source = GRAPH_SOURCE + '''
builder = build("selected")
def touched():
    Path(__file__).with_name("factory-called").write_text("called")
def factory_compiled(config, extra):
    touched()
    return agent
def factory_builder(config):
    touched()
    return builder
def callable_value(*args, **kwargs):
    touched()
    return {"not": "a graph"}
'''
            with project(source, {"chosen": "./selected.py:" + target}) as root:
                with child(root) as runtime:
                    self.graph_failure(runtime, "chosen", "`" + target + "` in selected.py")
                    self.graph_failure(runtime, "chosen", reason)
                # A one-config factory is called (as LangGraph Platform calls it) before its uncompiled
                # builder result is refused; the other three are refused by signature or type alone.
                self.assertEqual((root / "factory-called").exists(), target == "factory_builder")

    def test_missing_selected_export_is_failure_without_autodiscovery_fallback(self):
        # A graph that names something that is not there is refused under its own name.
        for target, reason in (("./selected.py:missing", "`missing` in selected.py does not exist"),
                               ("./missing.py:agent", "./missing.py is not in this project"),
                               ("missing.graph:agent", "The module missing.graph is not in this project")):
            with project(GRAPH_SOURCE, config={"graphs": {"chosen": target}}) as root:
                with child(root) as runtime:
                    self.graph_failure(runtime, "chosen", reason)
        # A setting that breaks the format is refused for the whole file.
        configs = (
            {"graphs": {}},
            {"graphs": {"chosen": "./selected.js:agent"}},
            {"graphs": {"chosen": "./selected.py:_private"}},
            # dependencies ["."] is accepted; a local directory that does not exist stays refused.
            {"graphs": {"chosen": "./selected.py:agent"}, "dependencies": ["./other"]},
        )
        for config in configs:
            with project(GRAPH_SOURCE + "\n_private = agent\n", config=config) as root:
                with child(root) as runtime:
                    self.failure(runtime)


    def test_one_graph_that_does_not_load_leaves_the_others(self):
        broken = {
            "package.py": ("from no_such_package import thing\n" + GRAPH_SOURCE, "ModuleNotFoundError: No module named 'no_such_package' (package.py:1)"),
            "raises.py": (GRAPH_SOURCE + "\nraise RuntimeError('no database')\n", "RuntimeError (raises.py:"),
            "syntax.py": ("x = 1\ndef agent(:\n", "syntax.py:2:11 has a syntax error: "),
            "ends.py": ("import sys\nsys.exit(3)\n", "ends.py ends the program while it is loaded"),
            "lookup.py": ("import os\nkey = os.environ['NO_SUCH_VARIABLE']\n", "KeyError (lookup.py:2)"),
        }
        for name, (source, reason) in broken.items():
            with project(GRAPH_SOURCE, {"good": "./selected.py:agent", "bad": "./" + name + ":agent"}, extras={name: source}) as root:
                with child(root) as runtime:
                    error = self.graph_failure(runtime, "bad", reason, ready=("good",), asked=("NO_SUCH_VARIABLE",) if name == "lookup.py" else ())
                    self.assertIn({"package.py": "Studio runs ", "raises.py": " of raises.py stopped it.", "ends.py": "__main__", "lookup.py": "lookup.py line 2 needs NO_SUCH_VARIABLE."}.get(name, " of " + name + " and save the file."), error["hint"])
                    _, frames = request(runtime, "good")
                    self.terminal(frames)

    def test_a_load_error_shows_no_text_of_the_project(self):
        with project(GRAPH_SOURCE + "\nraise RuntimeError('refused sk-proj-abcdefgh12345678')\n", {"chosen": "./selected.py:agent"}) as root:
            with child(root) as runtime:
                error = self.graph_failure(runtime, "chosen", "RuntimeError (selected.py:")
                self.assertNotIn("abcdefgh", json.dumps(error))

    def test_a_module_is_found_in_the_src_folder_as_the_templates_lay_it_out(self):
        for extras, dependencies in (({"src/simple_agent/__init__.py": "", "src/simple_agent/graph.py": GRAPH_SOURCE}, ["."]),
                                     ({"libs/one/simple_agent/graph.py": GRAPH_SOURCE}, ["./libs/one"]),
                                     ({"libs/one/src/simple_agent/graph.py": GRAPH_SOURCE}, ["./libs/one"])):
            config = {"dependencies": dependencies, "graphs": {"chosen": "simple_agent.graph:agent"}}
            with project("raise AssertionError('not selected')\n", config=config, extras=extras) as root:
                with child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    _, frames = request(runtime, "chosen")
                    self.terminal(frames)


class SelectionControls(Assertions):
    def test_inline_env_is_validated_without_reapplying_values(self):
        from unittest.mock import patch
        for env in ({}, {"STUDIO_TEST_INLINE": "inline-value"}):
            config = {"graphs": {"chosen": "./selected.py:agent"}, "env": env}
            source = 'import os\nassert os.environ["STUDIO_TEST_INLINE"] == "already-staged"\n' + GRAPH_SOURCE
            with patch.dict(os.environ, {"STUDIO_TEST_INLINE": "already-staged"}):
                with project(source, config=config) as root:
                    try:
                        catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
                    except ValueError:
                        self.fail("inline environment configuration should be accepted")
                    self.assertEqual(list(catalog), ["chosen"])
                    self.assertEqual(os.environ["STUDIO_TEST_INLINE"], "already-staged")

    def assert_config_refused_before_import(self, settings):
        source = 'raise AssertionError("configuration imported before validation")\n' + GRAPH_SOURCE
        with project(source, config={"graphs": {"chosen": "./selected.py:agent"}, **settings}) as root:
            with self.assertRaises(ValueError):
                REGISTRY.discover(root, REGISTRY.load_adapters())
            self.assertNotIn("selected", sys.modules)

    def test_dotenv_string_is_accepted_and_never_opened(self):
        # Studio reads, validates and stages the file; discovery only checks the path, so it neither needs the file
        # nor reads it, and an unreadable name never reaches the project's code.
        for env in (".env", "./.env", "config/prod.env"):
            with project(GRAPH_SOURCE, config={"graphs": {"chosen": "./selected.py:agent"}, "env": env}) as root:
                self.assertFalse((root / env).exists())
                try:
                    catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
                except ValueError:
                    self.fail("a dotenv path should be accepted")
                self.assertEqual(list(catalog), ["chosen"])

    def test_dotenv_string_outside_the_project_is_refused_before_import(self):
        for env in ("", "/etc/passwd", "../.env", "a/../../.env", "a\\b", "x\x00y"):
            self.assert_config_refused_before_import({"env": env})

    def test_dependencies_remain_unsupported(self):
        # ["."] and other existing project directories are accepted since langgraph-json-extended-keys;
        # a local directory that does not exist, and a non-list, are still refused.
        for dependencies in (["./other"], "."):
            self.assert_config_refused_before_import({"dependencies": dependencies})

    def test_invalid_inline_env_is_rejected_before_import(self):
        for env in (None, [], {"BAD-NAME": "x"}, {"NUMBER": 1}, {"NULL": "a\x00b"},
                    {"OMEGA_TEST_INLINE": "x"}, {"FI_TEST": "x"}, {"PYTHONPATH": "x"},
                    {f"NAME_{index}": "x" for index in range(101)}):
            self.assert_config_refused_before_import({"env": env})

    def test_checkpointer_ttl_is_validated_and_selects_the_graph(self):
        # Serve's thread sweep applies the policy; discovery only validates it and keeps owned checkpoints.
        for ttl in ({"default_ttl": 5}, {"strategy": "delete", "sweep_interval_minutes": 2, "default_ttl": 60},
                    {"default_ttl": 52_560_000, "sweep_interval_minutes": 52_560_000},
                    # Integral JSON numbers Studio's validator accepts too (JSON.parse gives 60 and 100).
                    {"default_ttl": 60.0, "sweep_interval_minutes": 5.0}, {"default_ttl": 1e2}):
            config = {"graphs": {"chosen": "./selected.py:agent"}, "checkpointer": {"ttl": ttl}}
            with project(config=config) as root:
                try:
                    catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
                except ValueError:
                    self.fail("checkpointer.ttl should be accepted")
                self.assertEqual(list(catalog), ["chosen"])

    def test_checkpointer_settings_other_than_ttl_remain_unsupported(self):
        for checkpointer in ({}, None, [], {"ttl": None}, {"ttl": {}}, {"serde": {}},
                             {"ttl": {"default_ttl": 5}, "serde": {}}, {"path": "./saver.py:saver"},
                             {"ttl": {"strategy": "keep", "default_ttl": 5}}, {"ttl": {"strategy": None, "default_ttl": 5}},
                             {"ttl": {"sweep_interval_minutes": 5}}, {"ttl": {"default_ttl": 0}},
                             {"ttl": {"default_ttl": -1}}, {"ttl": {"default_ttl": 1.5}}, {"ttl": {"default_ttl": "5"}},
                             {"ttl": {"default_ttl": True}}, {"ttl": {"default_ttl": 52_560_001}},
                             {"ttl": {"default_ttl": 52_560_001.0}}, {"ttl": {"default_ttl": float("nan")}},
                             {"ttl": {"default_ttl": float("inf")}}, {"ttl": {"default_ttl": 5, "sweep_interval_minutes": 2.5}},
                             {"ttl": {"default_ttl": 5, "sweep_interval_minutes": 0}},
                             {"ttl": {"default_ttl": 5, "refresh_on_read": True}}):
            self.assert_config_refused_before_import({"checkpointer": checkpointer})

    def test_native_sqlite_oracle_reopens_and_isolates(self):
        with tempfile.TemporaryDirectory(prefix="selection-oracle-") as directory:
            root = Path(directory)
            self.assertEqual(asyncio.run(native_turn(root / "a.sqlite3")),
                             {"total": 3, "steps": ["input", "selected"]})
            self.assertEqual(asyncio.run(native_turn(root / "a.sqlite3")),
                             {"total": 6, "steps": ["input", "selected"] * 2})
            self.assertEqual(asyncio.run(native_turn(root / "b.sqlite3")),
                             {"total": 3, "steps": ["input", "selected"]})
            self.assertEqual(asyncio.run(native_turn(root / "a.sqlite3", "other")),
                             {"total": 3, "steps": ["input", "selected"]})

    def test_no_config_preserves_canonical_ids_ast_exclusions_and_identity(self):
        source = GRAPH_SOURCE + '''
a_alias = agent
z_alias = agent
builder = build("selected")
def callable_value():
    Path(__file__).with_name("callable-called").write_text("called")
    return agent
'''
        excluded = 'import langgraph\nraise RuntimeError("excluded_module_imported")\n'
        with project(source, extras={"tests/excluded.py": excluded, "test_excluded.py": excluded,
                                     "unrelated.py": 'raise RuntimeError("not_a_candidate")\n'}) as root:
            module = importlib.import_module("selected")
            catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
            self.assertEqual(list(catalog), ["selected.a_alias"])
            self.assertIs(catalog["selected.a_alias"][2], module.agent)
            with child(root) as runtime:
                self.ready(runtime, ["selected.a_alias"])
                self.turn(runtime, "selected.a_alias", asyncio.run(native_turn(root / "oracle.sqlite3")))
            self.assertFalse((root / "callable-called").exists())

    def test_user_checkpointers_are_replaced_without_touching_them(self):
        for configured in ("False", "InMemorySaver()"):
            source = GRAPH_SOURCE + '\nfrom langgraph.checkpoint.memory import InMemorySaver\nuser_saver = ' + configured + '\nagent = build("selected").compile(checkpointer=user_saver)\n'
            for graphs in (None, {"chosen": "./selected.py:agent"}):
                with project(source, graphs) as root:
                    module = importlib.import_module("selected")
                    channels, saver = module.agent.channels, module.agent.checkpointer
                    catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
                    self.assertEqual(len(catalog), 1)
                    self.assertIs(next(iter(catalog.values()))[2], module.agent)
                    with child(root) as runtime:
                        entry = next(iter(runtime.get("describe")[1]["entries"]))
                        self.assertNotIn("loadError", entry)
                        self.turn(runtime, entry["id"], asyncio.run(native_turn(root / "oracle.sqlite3")))
                    self.assertIs(module.agent.checkpointer, saver)
                    self.assertIs(saver, module.user_saver)
                    self.assertIs(module.agent.channels, channels)
                    if saver is not False:
                        self.assertEqual(list(saver.list(None)), [])

    def test_adapter_run_preserves_export_and_channel_identity(self):
        with project() as root:
            module = importlib.import_module("selected")
            graph = module.agent
            channels, originals = graph.channels, dict(graph.channels)
            data = root / ".direct"
            data.mkdir()
            for turn in range(2):
                # One run id per run: the SDK reads it from the configurable, and one id on one thread is the same run resumed.
                state = {**HARNESS.thread_state(data), "runId": "unit-run-" + str(turn)}
                frames = asyncio.run(HARNESS.collect(ADAPTER, graph, INPUT, state))
                expected = asyncio.run(native_turn(root / "oracle.sqlite3", "unit-thread"))
                self.assertEqual(self.terminal(frames)["output"], expected)
                self.assertIsNone(graph.checkpointer)
                self.assertIs(graph.channels, channels)
                self.assertEqual(set(graph.channels), set(originals))
                for key, value in originals.items():
                    self.assertIs(graph.channels[key], value)

    def test_http_resume_and_direct_adapter_resume_interrupt_are_distinct(self):
        with project() as root:
            with child(root) as runtime:
                self.ready(runtime, ["selected.agent"])
                status, frames = request(runtime, "selected.agent", resume={"approve": True})
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
            module = importlib.import_module("selected")
            data = root / ".direct"
            data.mkdir()
            state = HARNESS.thread_state(data)
            state["resume"] = {"approve": True}
            frames = asyncio.run(HARNESS.collect(ADAPTER, module.agent, INPUT, state))
            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
            state["resume"] = None
            graph = module.build("selected").compile(interrupt_before=["step"])
            frames = asyncio.run(HARNESS.collect(ADAPTER, graph, INPUT, state))
            self.assertEqual(self.terminal(frames, "interrupt"),
                             {"kind": "interrupt", "value": {"breakpoint": "before", "node": "step"}})
            REGISTRY.validate_frame(frames[-1])
            state["resume"] = False
            frames = asyncio.run(HARNESS.collect(ADAPTER, graph, INPUT, state))
            self.assertEqual(self.terminal(frames)["output"], {"total": 3, "steps": ["input", "selected"]})


TEMPLATE_GRAPH = GRAPH_SOURCE.replace('agent = build("selected").compile()', 'graph = build("selected").compile()')
TEMPLATE = {"pyproject.toml": '[project]\nname = "agent"\nversion = "0.0.1"\n',
            "agent/__init__.py": "", "agent/graph.py": TEMPLATE_GRAPH}
UNIMPORTABLE = 'raise AssertionError("configuration imported before validation")\n'


class MinimalTemplateConfig(Assertions):
    def template_turn(self, config, extras=TEMPLATE, export_module="agent.graph", run=True):
        with project(config=config, extras=extras) as root:
            try:
                catalog = REGISTRY.discover(root, REGISTRY.load_adapters())
            except ValueError:
                self.fail("minimal template configuration should be accepted")
            self.assertEqual(list(catalog), ["agent"])
            module = importlib.import_module(export_module)
            self.assertIs(catalog["agent"][2], vars(module)["graph"])
            self.assertEqual(catalog["agent"][0]["id"], "agent")
            if run:
                with child(root) as runtime:
                    self.ready(runtime, ["agent"])
                    self.turn(runtime, "agent", asyncio.run(native_turn(root / "oracle.sqlite3")))

    def test_root_dependencies_dot_is_accepted(self):
        self.template_turn({"graphs": {"agent": "./agent/graph.py:graph"}, "dependencies": ["."]})

    def test_python_version_is_accepted_as_metadata(self):
        # Metadata only: the child runs on this suite's interpreter even when the setting names another one.
        running = sys.version
        current = "%d.%d" % sys.version_info[:2]
        other = "3.13" if current == "3.11" else "3.11"
        for index, version in enumerate((other, "3.11", "3.12", "3.13", "3.12-slim", "3.11-slim-bookworm", "3.12-Bookworm")):
            self.template_turn({"graphs": {"agent": "./agent/graph.py:graph"}, "python_version": version},
                               run=index == 0)
        self.assertEqual(sys.version, running)

    def test_dotted_module_ref_is_discovered_and_runs(self):
        self.template_turn({"graphs": {"agent": "agent.graph:graph"}})
        # A package's __init__.py is a module too.
        package = {**TEMPLATE, "agent/__init__.py": TEMPLATE_GRAPH}
        self.template_turn({"graphs": {"agent": "agent:graph"}}, extras=package, export_module="agent", run=False)

    def test_minimal_template_config_runs(self):
        self.template_turn({"$schema": "https://langgra.ph/schema.json", "dependencies": ["."],
                            "python_version": "3.12", "graphs": {"agent": "agent.graph:graph"}, "env": {}})

    def assert_template_refused_before_import(self, config, extras=None):
        files = {**TEMPLATE, "agent/__init__.py": UNIMPORTABLE, "agent/graph.py": UNIMPORTABLE + TEMPLATE_GRAPH,
                 **(extras or {})}
        with project(config=config, extras=files) as root:
            with self.assertRaises(ValueError):
                REGISTRY.discover(root, REGISTRY.load_adapters())
            self.assertNotIn("agent", sys.modules)
            self.assertNotIn("agent.graph", sys.modules)
            self.assertNotIn("selected", sys.modules)

    def test_other_dependencies_remain_refused(self):
        # langgraph-json-extended-keys: [], "./" and repeats are accepted like langgraph-cli; a missing local
        # directory, a URL, a non-list and non-text entries stay refused.
        for dependencies in (["./other"], ["https://example.invalid/pkg.tar.gz"], [1], [None],
                             ".", None, {".": "."}, [".", "./other"]):
            self.assert_template_refused_before_import(
                {"graphs": {"agent": "./agent/graph.py:graph"}, "dependencies": dependencies})

    def test_invalid_python_version_is_refused(self):
        for version in ("2.7", "3.10", "3", "3.12.1", "3.12-bullseye", "4", "", " 3.12", "3.12\n",
                        "\uff13.\uff11\uff12", 3.12, 3, None, ["3.12"]):
            self.assert_template_refused_before_import(
                {"graphs": {"agent": "./agent/graph.py:graph"}, "python_version": version})

    def test_unsafe_dotted_refs_are_refused_before_import(self):
        refs = ("..x:y", ".agent.graph:graph", "agent..graph:graph",
                "agent.graph.:graph", "agent.graph", "agent.graph:",
                "agent.graph:_private", "agent.graph:graph:extra", "agent/graph:graph",
                "agent.class:graph", "agent.graph:class", "agent.graph:1graph",
                ":graph", "agent.graph :graph")
        for ref in refs:
            self.assert_template_refused_before_import({"graphs": {"agent": ref}})
        # A module that is not in the project, also one Python could import: refused under the graph's own name.
        # A name that ends in .py is read as the path of a file.
        for ref, missing in (("os.path:join", "The module os.path"), ("json:loads", "The module json"),
                             ("agent.missing:graph", "The module agent.missing"),
                             ("agent.graph.py:graph", "./agent.graph.py")):
            files = {**TEMPLATE, "agent/__init__.py": UNIMPORTABLE, "agent/graph.py": UNIMPORTABLE + TEMPLATE_GRAPH}
            with project(config={"graphs": {"agent": ref}}, extras=files) as root:
                entry, _, _ = REGISTRY.discover(root, REGISTRY.load_adapters())["agent"]
                self.assertIn(missing + " is not in this project", str(entry["loadError"][0]))
                self.assertNotIn("agent", sys.modules)
        # A module or package that resolves outside the project root through a symlink.
        with tempfile.TemporaryDirectory(prefix="langgraph-outside-") as outside:
            (Path(outside) / "linked").mkdir()
            (Path(outside) / "linked/__init__.py").write_text(UNIMPORTABLE, encoding="utf-8")
            (Path(outside) / "linked/graph.py").write_text(UNIMPORTABLE + TEMPLATE_GRAPH, encoding="utf-8")
            (Path(outside) / "module.py").write_text(UNIMPORTABLE + TEMPLATE_GRAPH, encoding="utf-8")
            for ref, link, target in (("linked.graph:graph", "linked", "linked"),
                                      ("agent.module:graph", "agent/module.py", "module.py"),
                                      ("linked:graph", "linked", "linked")):
                with project(config={"graphs": {"agent": ref}},
                             extras={**TEMPLATE, "agent/__init__.py": UNIMPORTABLE}) as root:
                    (root / link).symlink_to(Path(outside) / target)
                    with self.assertRaises(ValueError):
                        REGISTRY.discover(root, REGISTRY.load_adapters())
                    self.assertNotIn("linked", sys.modules)
                    self.assertNotIn("agent", sys.modules)

    def test_dotted_ref_to_an_unloaded_module_outside_the_root_is_not_imported(self):
        # Importable from sys.path but not under the project root: refused before Python imports it.
        with tempfile.TemporaryDirectory(prefix="langgraph-outside-") as outside:
            (Path(outside) / "outsidetemplate.py").write_text(UNIMPORTABLE + TEMPLATE_GRAPH, encoding="utf-8")
            sys.path.append(outside)
            try:
                with project(config={"graphs": {"agent": "outsidetemplate:graph"}}, extras=TEMPLATE) as root:
                    entry, _, _ = REGISTRY.discover(root, REGISTRY.load_adapters())["agent"]
                    self.assertIn("The module outsidetemplate is not in this project", str(entry["loadError"][0]))
                self.assertNotIn("outsidetemplate", sys.modules)
            finally:
                sys.path.remove(outside)
                sys.modules.pop("outsidetemplate", None)

    def test_dotted_ref_shadowed_by_a_loaded_module_is_refused(self):
        # The project's json.py is not what "json" imports; the selected-import guard refuses it.
        stdlib = sys.modules["json"]
        with project(config={"graphs": {"agent": "json:graph"}},
                     extras={**TEMPLATE, "json.py": TEMPLATE_GRAPH}) as root:
            with self.assertRaises(ValueError):
                REGISTRY.discover(root, REGISTRY.load_adapters())
        self.assertIs(sys.modules["json"], stdlib)


def pinned(name, installed, root):
    """The admitted langgraph/checkpoint/sqlite ranges live in the adapter's version table; langchain stays exact."""
    path = Path(root) / "omega_bridge/adapters/_langgraph_versions.py"
    spec = importlib.util.spec_from_file_location("_bridge_langgraph_versions", path)
    table = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(table)
    return table.in_range(name, installed) if name in table.RANGES else installed == PINS[name]


def preflight(args):
    global HARNESS, CONTEXT, REGISTRY, ADAPTER
    root = Path(args.bridge_root).resolve(strict=True)
    bootstrap = Path(args.bootstrap).resolve(strict=True)
    fixture = Path(args.fixture).resolve(strict=True)
    if bootstrap != root / "omega_bridge/bootstrap.py" or sys.version.split()[0] != "3.12.3":
        raise RuntimeError("bootstrap_or_python_binding_failed")
    bindings = {"omega_bridge/registry.py": args.registry_sha256,
                "omega_bridge/bootstrap.py": args.bootstrap_sha256,
                "omega_bridge/adapters/langgraph.py": args.adapter_sha256}
    for relative, expected in bindings.items():
        if re.fullmatch(r"[0-9a-f]{64}", expected) is None or digest(root / relative) != expected:
            raise RuntimeError("installed_product_binding_failed")
    if digest(fixture / "tests/test_langgraph.py") != HELPER_SHA256 or digest(fixture / "runtime_child.py") != CHILD_SHA256:
        raise RuntimeError("existing_harness_binding_failed")
    versions = {name: importlib.metadata.version(name) for name in (*PINS, "aiosqlite")}
    if not all(pinned(name, versions[name], root) for name in PINS):
        raise RuntimeError("sdk_binding_failed")
    spec = importlib.util.spec_from_file_location("_existing_langgraph_fixture", fixture / "tests/test_langgraph.py")
    HARNESS = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(HARNESS)
    CONTEXT = HARNESS.Context(args)
    # Retain the existing helper's SDK and fixture integrity prerequisites.
    HARNESS.source_integrity()
    CONTEXT.product()
    REGISTRY = importlib.import_module("omega_bridge.registry")
    ADAPTER = importlib.import_module("omega_bridge.adapters.langgraph")
    for module, relative in ((REGISTRY, "omega_bridge/registry.py"), (ADAPTER, "omega_bridge/adapters/langgraph.py")):
        if Path(module.__file__).resolve() != root / relative:
            raise RuntimeError("installed_import_origin_failed")
    # An SDK/import/oracle failure cannot masquerade as six selection failures.
    with tempfile.TemporaryDirectory(prefix="selection-preflight-") as directory:
        if asyncio.run(native_turn(Path(directory) / "native.sqlite3")) != {"total": 3, "steps": ["input", "selected"]}:
            raise RuntimeError("native_oracle_unavailable")
    return bindings, versions


class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.rows = []

    def row(self, test, status, reason):
        self.rows.append({"id": type(test).__name__ + "." + test._testMethodName,
                          "status": status, "reason": reason})

    def addSuccess(self, test):
        super().addSuccess(test)
        self.row(test, "PASS", "named_assertions_satisfied")

    def addFailure(self, test, error):
        # Do not retain or print assertion payloads/paths/tokens.
        self.row(test, "RED", "behavior_assertion_failed")

    def addError(self, test, error):
        self.row(test, "SETUP_ERROR", "unclassified_runtime_or_dependency_failure")

    def addSkip(self, test, reason):
        self.row(test, "SETUP_ERROR", "skips_are_not_accepted")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    cases = ([] if args.suite == "red" else [(SelectionControls, name) for name in CONTROL_METHODS])
    cases += ([] if args.suite == "red" else [(MinimalTemplateConfig, name) for name in TEMPLATE_CONTROL_METHODS])
    cases += ([] if args.suite == "controls" else [(SelectedCompiledExports, name) for name in RED_METHODS])
    cases += ([] if args.suite == "controls" else [(MinimalTemplateConfig, name) for name in TEMPLATE_RED_METHODS])
    result, bindings, versions = Result(), {}, {}
    try:
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            bindings, versions = preflight(args)
            P.bind(sys.modules[__name__])
    except Exception:
        for cls, method in cases:
            result.row(cls(method), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
    else:
        with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            for cls, method in cases:
                cls(method).run(result)
    expected = [cls.__name__ + "." + method for cls, method in cases]
    valid = [row["id"] for row in result.rows] == expected
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    record = {"schema": "langgraph-selection-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings,
              "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": digest(__file__), "helper_sha256": HELPER_SHA256,
              "scope": "installed Python child only; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows):
        return 2
    return 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        code = main()
    except Exception:
        print("SETUP_ERROR selection_fixture", flush=True)
        code = 2
    raise SystemExit(code)
