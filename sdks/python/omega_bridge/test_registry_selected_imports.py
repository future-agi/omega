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


if __name__ == "__main__":
    unittest.main()
