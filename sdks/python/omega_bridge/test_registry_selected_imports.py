"""In-process checks of the selected-discovery import guard's sys.meta_path view.

Run: PYTHONPATH=sdks/python $HOME/py312/bin/python -m unittest \
    omega_bridge.test_registry_selected_imports
Deterministic and local: no network, model, child process or Studio. These cover the
row 40 lens P3s: rebinding sys.meta_path during discovery, a guard copied out of the
view, the view's read-modify-write race, and the guard reaching a sort key.
"""
from __future__ import annotations

from contextlib import contextmanager
import importlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import threading
import unittest

from omega_bridge._load_errors import load_error
from omega_bridge.adapters import langgraph as adapter
from omega_bridge.registry import _SelectedImports, selected_catalog

NAME = "guard_fixture_graph"
SOURCE = '''import sys
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
{prelude}
class State(TypedDict):
    value: str
builder = StateGraph(State)
builder.add_node("memory", lambda state: {{}})
builder.add_edge(START, "memory")
builder.add_edge("memory", END)
agent = builder.compile()
'''


class Finder:
    """An inert meta path finder: it never claims a module."""

    def find_spec(self, fullname, path, target=None):
        return None


@contextmanager
def selected_project(prelude=""):
    with TemporaryDirectory(prefix="omega-selected-imports-") as directory:
        root = Path(directory)
        (root / (NAME + ".py")).write_text(SOURCE.format(prelude=prelude))
        config = root / "langgraph.json"
        config.write_text(json.dumps({"graphs": {"chosen": f"./{NAME}.py:agent"}}))
        sys.path.insert(0, str(root))
        importlib.invalidate_caches()
        try:
            yield root, config
        finally:
            sys.path.remove(str(root))
            sys.modules.pop(NAME, None)


class SelectedImportGuardTests(unittest.TestCase):
    def setUp(self):
        self.original = sys.meta_path
        self.entries = list(sys.meta_path)

    def tearDown(self):
        # Never leak a test's finder or guard into the rest of the process.
        sys.meta_path = self.original
        self.original[:] = self.entries

    def test_rebinding_sys_meta_path_during_discovery_is_refused(self):
        # A new list bypasses the guard for every later import; discovery must not succeed.
        with selected_project("sys.meta_path = list(sys.meta_path)") as (root, config):
            with self.assertRaises(ValueError):
                selected_catalog(root, config, [adapter])
        self.assertIs(sys.meta_path, self.original)
        self.assertFalse(any(isinstance(finder, _SelectedImports) for finder in sys.meta_path))

    def test_guard_copied_out_of_the_view_is_inert_after_discovery(self):
        with selected_project("COPIED = sys.meta_path.copy()") as (root, config):
            selected_catalog(root, config, [adapter])
            guard = sys.modules[NAME].COPIED[0]
            self.assertIsInstance(guard, _SelectedImports)
            # A later import through the copied list must not run the finished discovery's policy.
            self.assertIsNone(guard.find_spec(NAME, None))
        self.assertIs(sys.meta_path, self.original)
        self.assertNotIn(guard, sys.meta_path)

    def test_guard_registered_into_the_original_list_leaves_with_discovery(self):
        imports = _SelectedImports()
        with imports.guard():
            self.original.insert(0, sys.meta_path[0])  # Through a reference saved before discovery.
        self.assertIs(sys.meta_path, self.original)
        self.assertNotIn(imports, self.original)

    def test_view_reads_and_rewrites_see_a_registration_made_through_a_saved_reference(self):
        imports, saved, front = _SelectedImports(), Finder(), Finder()
        with imports.guard():
            self.original.append(saved)
            self.assertEqual(sys.meta_path, [imports, *self.original])
            self.assertIs(next(reversed(sys.meta_path)), saved)
            self.assertIs((sys.meta_path + [])[-1], saved)
            self.assertIs(([front] + sys.meta_path)[-1], saved)
            sys.meta_path[:] = [front] + sys.meta_path
            self.assertIs(sys.meta_path[0], imports)
        self.assertEqual(self.original, [front, *self.entries, saved])

    def test_sort_key_may_import_during_discovery(self):
        imports = _SelectedImports()
        sys.modules.pop("colorsys", None)
        with imports.guard():
            sys.meta_path.sort(key=lambda finder: (importlib.import_module("colorsys"), 0)[1])
            self.assertIs(sys.meta_path[0], imports)
        self.assertEqual(self.original, self.entries)

    def test_concurrent_view_registration_is_not_lost_by_a_view_rewrite(self):
        imports, late = _SelectedImports(), Finder()
        worker = None

        class Count:
            # Runs inside the view's read-modify-write: another thread registers through the view.
            def __index__(self):
                nonlocal worker
                worker = threading.Thread(target=sys.meta_path.append, args=(late,))
                worker.start()
                worker.join(1.0)
                return 1

        with imports.guard():
            sys.meta_path *= Count()
            worker.join()
            self.assertIs(sys.meta_path[0], imports)
            self.assertIn(late, sys.meta_path)
        self.assertIn(late, self.original)

    def test_sort_key_never_receives_the_guard(self):
        imports, seen = _SelectedImports(), []
        with imports.guard():
            sys.meta_path.sort(key=lambda finder: (seen.append(finder), 0)[1])
            self.assertIs(sys.meta_path[0], imports)
        self.assertNotIn(imports, seen)
        self.assertEqual(seen, self.entries)
        self.assertIs(sys.meta_path, self.original)


class GraphPathTests(unittest.TestCase):
    """Where a graph of langgraph.json may stand: in any folder and file of the project, also one that no import statement can name."""

    def catalog(self, graphs, files):
        with TemporaryDirectory(prefix="omega-graph-paths-") as directory:
            root, paths, finders, modules = Path(directory).resolve(), list(sys.path), list(sys.meta_path), set(sys.modules)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            (root / "langgraph.json").write_text(json.dumps({"graphs": graphs}))
            sys.path.insert(0, str(root))
            importlib.invalidate_caches()
            try:
                return {name: (entry, agent, load_error(root, *entry["loadError"]) if agent is None else None)
                        for name, (entry, _, agent) in selected_catalog(root, root / "langgraph.json", [adapter]).items()}
            finally:
                sys.path[:] = paths
                sys.meta_path[:] = finders
                for name in set(sys.modules) - modules:
                    if name.split(".")[0] in ("src", "agents", "desk", "good") or name.startswith("omega_graph_"):
                        sys.modules.pop(name)

    def test_a_folder_or_a_file_may_have_any_plain_name(self):
        plain = SOURCE.format(prelude="")
        files = {name: plain for name in ("my-agents/tutor.py", "my agents/tutor.py", "my-tutor.py", "v1.2/tutor.py", "class/tutor.py", "agents/tutor.py")}
        found = self.catalog({f"g{index}": f"./{name}:agent" for index, name in enumerate(files)}, files)
        self.assertEqual([error for _, _, error in found.values()], [None] * len(files))
        self.assertEqual(len({id(agent) for _, agent, _ in found.values()}), len(files))
        self.assertEqual([entry["id"] for entry, _, _ in found.values()], sorted(found))

    def test_two_graphs_of_one_such_file_share_it_and_its_name_is_the_same_in_every_start(self):
        source = SOURCE.format(prelude="NAME = __name__\nLOADED = object()") + "agent.name = NAME\nsecond = builder.compile()\nsecond.loaded = agent.loaded = LOADED\n"
        first, again = (self.catalog({"a": "./my-tutor.py:agent", "b": "./my-tutor.py:second"}, {"my-tutor.py": source}) for _ in range(2))
        self.assertIs(first["a"][1].loaded, first["b"][1].loaded)
        self.assertEqual(first["a"][1].name, again["a"][1].name)
        self.assertRegex(first["a"][1].name, r"^omega_graph_my_tutor_[0-9a-f]{8}$")

    def test_a_path_needs_no_dot_and_slash_in_front(self):
        found = self.catalog({"a": "agents/tutor.py:agent"}, {"agents/tutor.py": SOURCE.format(prelude="")})
        self.assertIsNone(found["a"][2])

    def test_a_graph_in_src_can_import_its_own_package(self):
        files = {"src/desk/__init__.py": "", "src/desk/settings.py": "TONE = 'kind'\n",
                 "src/desk/graph.py": SOURCE.format(prelude="from desk.settings import TONE")}
        self.assertIsNone(self.catalog({"a": "./src/desk/graph.py:agent"}, files)["a"][2])

    def test_src_is_asked_only_for_what_nobody_else_has(self):
        plain = SOURCE.format(prelude="")
        # A folder without __init__.py stays before a package of src, as a graph of its own and as an import.
        files = {"agents/tutor.py": plain, "src/agents/__init__.py": "", "src/desk/graph.py": SOURCE.format(prelude="from good.words import SAID\nassert SAID == 'root'"),
                 "good/words.py": "SAID = 'root'\n", "src/good/__init__.py": "", "src/good/words.py": "SAID = 'src'\n"}
        found = self.catalog({"a": "./agents/tutor.py:agent", "b": "./src/desk/graph.py:agent"}, files)
        self.assertEqual([found[name][2] for name in "ab"], [None, None])

    def test_a_path_out_of_the_project_is_refused(self):
        for path in ("../good.py", "./my-agents/../good.py", "/good.py", "./my-agents//good.py", "./my\\agents/good.py"):
            with self.assertRaises(ValueError, msg=path):
                self.catalog({"a": f"{path}:agent"}, {"good.py": SOURCE.format(prelude="")})

    def test_an_error_in_such_a_file_names_it_and_a_command_that_shows_it(self):
        found = self.catalog({"a": "./my agents/tutor.py:agent", "b": "./good.py:agent"},
                             {"my agents/tutor.py": "value = 1\nint('made-up-value')\n", "good.py": SOURCE.format(prelude="")})
        self.assertIsNone(found["b"][2])
        error = found["a"][2]
        self.assertEqual(error["message"], "ValueError (my agents/tutor.py:2)")
        self.assertIn("""-c "import runpy; runpy.run_path('my agents/tutor.py')"`""", error["hint"])


if __name__ == "__main__":
    unittest.main()
