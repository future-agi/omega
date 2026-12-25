"""langgraph.json `module.path:attr` graph specs (langgraph-cli: a ref with no "/" and no ".py" is a module): real SDK, child.

A graph spec like `pkg.agents.graph:make_graph` loads as a `./pkg/agents/graph.py:make_graph` path does, resolved only
inside the project root (a package's __init__.py first), with a graph object used as-is and a factory (sync or async)
called with the run's config. A missing module or attribute, an absolute path, `..` and a symlink out of the root are
refused at load, before any project code is imported. No model or external network; no Studio or deployment claim.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys

SELECTION_SHA256 = "efb8f99bb162be5926405800934874cb4516f26d53148760e8c5c422e0db51ba"
S = None
FACTORIES = """

def make(config):
    return build("selected").compile()

async def make_async(config):
    return build("selected").compile()
"""


def package(source, extra=None):
    return {"pkg/__init__.py": "", "pkg/agents/__init__.py": "", "pkg/agents/graph.py": source, **(extra or {})}


def cases():
    graph_source = S.TEMPLATE_GRAPH + FACTORIES

    class ModuleSpecs(S.Assertions):
        def clean(self):
            for name in [name for name in sys.modules if name.split(".")[0] in ("pkg", "evil")]:
                sys.modules.pop(name)
            importlib.invalidate_caches()

        def setUp(self):
            self.clean()

        def tearDown(self):
            self.clean()

        def served(self, config, entries, extras=None, expected_ids=None):
            with S.project(config=config, extras=extras or package(graph_source)) as root:
                catalog = S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                self.assertEqual(sorted(catalog), sorted(entries))
                with S.child(root) as runtime:
                    self.ready(runtime, entries)
                    expected = asyncio.run(S.native_turn(root / "oracle.sqlite3"))
                    for entry in entries:
                        self.turn(runtime, entry, expected, thread=entry)

        def test_deep_package_module_spec_runs_a_compiled_graph(self):
            self.served({"graphs": {"agent": "pkg.agents.graph:graph"}}, ["agent"])

        def test_module_spec_factory_runs(self):
            self.served({"graphs": {"agent": "pkg.agents.graph:make"}}, ["agent"])

        def test_module_spec_async_factory_runs(self):
            self.served({"graphs": {"agent": "pkg.agents.graph:make_async"}}, ["agent"])

        def test_package_itself_is_a_module_spec(self):
            self.served({"graphs": {"agent": "pkg:graph"}}, ["agent"], extras={"pkg/__init__.py": S.TEMPLATE_GRAPH})

        def test_mixed_file_path_and_module_specs_serve_together(self):
            self.served({"graphs": {"a": "./pkg/agents/graph.py:graph", "b": "pkg.agents.graph:make", "c": "pkg.agents.graph:make_async"}},
                        ["a", "b", "c"])

        def refused_alone(self, root):
            """The reason of the one graph `agent`, which did not load."""
            entry, adapter, _ = S.REGISTRY.discover(root, S.REGISTRY.load_adapters())["agent"]
            self.assertIsNone(adapter)
            return str(entry["loadError"][0])

        def test_missing_module_missing_attribute_and_unsafe_specs_are_refused_at_load(self):
            for ref, reason in (("pkg.agents.nothere:graph", "The module pkg.agents.nothere is not in this project"),
                                ("pkg.agents.graph:nothere", "`nothere` in pkg/agents/graph.py does not exist")):
                self.clean()
                with S.project(config={"graphs": {"agent": ref}}, extras=package(graph_source)) as root:
                    self.assertIn(reason, self.refused_alone(root))
                    self.assertEqual("pkg" in sys.modules, ref.endswith(":nothere"))  # Only a missing attribute is found after the import.
            for ref in ("/abs/pkg/graph.py:graph", "/abs.module:graph",
                        "pkg.agents.graph:_private", "..pkg:graph", "pkg..agents:graph", "pkg/agents/graph:graph"):
                self.clean()
                with S.project(config={"graphs": {"agent": ref}}, extras=package(graph_source)) as root:
                    with self.assertRaises(ValueError, msg=ref):
                        S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                    self.assertNotIn("pkg", sys.modules, ref)

        def test_an_installed_package_named_in_a_spec_is_not_imported(self):
            # fi-security: no dynamic import of installed packages by name; the module resolves only inside the project root.
            self.assertNotIn("this", sys.modules)
            for ref in ("this:s", "json.tool:main", "langgraph.graph:StateGraph"):
                with S.project(config={"graphs": {"agent": ref}}, extras=package(graph_source)) as root:
                    self.assertIn("The module " + ref.partition(":")[0] + " is not in this project", self.refused_alone(root))
            self.assertNotIn("this", sys.modules)
            self.assertNotIn("json.tool", sys.modules)

        def test_the_module_is_imported_once_at_start_not_per_run(self):
            marked = "from pathlib import Path\nwith (Path(__file__).resolve().parents[2] / 'imports.log').open('a') as log:\n    log.write('import\\n')\n"
            extras = package(marked + graph_source)
            with S.project(config={"graphs": {"agent": "pkg.agents.graph:make"}}, extras=extras) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["agent"])
                    expected = asyncio.run(S.native_turn(root / "oracle.sqlite3"))
                    for thread in ("one", "two"):
                        self.turn(runtime, "agent", expected, thread=thread)
                self.assertEqual((root / "imports.log").read_text().splitlines(), ["import"])

        def test_a_symlinked_package_out_of_the_root_is_refused_before_import(self):
            import tempfile
            with tempfile.TemporaryDirectory(prefix="langgraph-module-outside-") as outside:
                (Path(outside) / "evil").mkdir()
                (Path(outside) / "evil/__init__.py").write_text(S.UNIMPORTABLE, encoding="utf-8")
                (Path(outside) / "evil/graph.py").write_text(S.UNIMPORTABLE + S.TEMPLATE_GRAPH, encoding="utf-8")
                with S.project(config={"graphs": {"agent": "evil.graph:graph"}}, extras=package(graph_source)) as root:
                    (root / "evil").symlink_to(Path(outside) / "evil")
                    with self.assertRaises(ValueError):
                        S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                    self.assertNotIn("evil", sys.modules)

    return (ModuleSpecs,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_module_specs_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    (red,) = cases()
    classes = (red,)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-module-specs-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR module_specs_fixture", flush=True)
        raise SystemExit(2)
