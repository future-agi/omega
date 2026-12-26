"""Extended langgraph.json keys against the real Python child and the real pinned SDK.

Every langgraph-cli key (build-only keys, dependencies, ui, ui_config) is accepted on the same terms as
langgraph-cli 0.4.43 `validate_config` / `dev`; none is applied at run time. The existing hash-bound selection
helper supplies the child transport and reporting only. This is Python child proof, not deployment evidence.

Optional oracle: set OMEGA_LANGGRAPH_CLI_PYTHON to a python with `langgraph-cli[inmem]` and every accept/refuse
decision below is cross-checked against langgraph_cli.config.validate_config in that interpreter.
"""
from __future__ import annotations

import argparse
import builtins
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SELECTION_SHA256 = "0664f471cb7c3dd71c3c188614efb0e22ab212d2f80fcd90d0b4337b22ac7282"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
SECRET = "pip-index-secret-0f3a9c"
ORACLE_PYTHON = os.environ.get("OMEGA_LANGGRAPH_CLI_PYTHON")
# build-only keys with an oracle-valid value; each must load and run identically to the run without it.
BUILD_KEYS = {
    "pip_installer": "uv",
    "keep_pkg_tools": ["pip", "wheel"],
    "api_version": "0.4",
    "dockerfile_lines": ["RUN echo build-only", "ENV EXTRA=1"],
    "base_image": "langchain/langgraph-api:3.12",
    "image_distro": "wolfi",
    "ui": {"agent": "./src/agent/ui.tsx"},
    "ui_config": {"shared": ["react"]},
    "pip_config_file": "./pip.conf",
}
# validate_config type-checks only these; the other keys' shapes follow langgraph-cli's published schema.
ORACLE_VALIDATED = {"pip_installer", "keep_pkg_tools", "api_version", "image_distro"}
# values the oracle refuses; each must be refused before any project import.
REFUSED = (
    {"pip_installer": "conda"}, {"pip_installer": 1}, {"keep_pkg_tools": ["npm"]}, {"keep_pkg_tools": "pip"},
    {"keep_pkg_tools": 2}, {"api_version": "1.2.3.4"}, {"api_version": 1}, {"api_version": "latest"},
    {"image_distro": "bullseye"}, {"image_distro": "alpine"}, {"dockerfile_lines": "RUN x"},
    {"dockerfile_lines": [1]}, {"base_image": 7}, {"base_image": " "}, {"ui": "x"}, {"ui": {"a": 1}},
    {"ui_config": []}, {"pip_config_file": "../pip.conf"}, {"pip_config_file": "/etc/pip.conf"},
    {"pip_config_file": "./missing.conf"}, {"pip_config_file": 3},
)


def oracle_accepts(settings):
    """True/False from langgraph-cli's own validate_config, or None without the optional oracle interpreter."""
    if ORACLE_PYTHON is None:
        return None
    config = {"graphs": {"chosen": "./selected.py:agent"}, "dependencies": ["."], **settings}
    script = ("import json,sys,pathlib,tempfile\nfrom langgraph_cli.config import validate_config\n"
              "try:\n    validate_config(json.loads(sys.argv[1]))\nexcept BaseException as e:\n    sys.exit(3)\n")
    return subprocess.run([ORACLE_PYTHON, "-c", script, json.dumps(config)], capture_output=True).returncode == 0


def cases():
    class StagedResult(S.Result):
        pass

    class Extended(S.Assertions):
        def discover(self, root):
            return S.REGISTRY.discover(root, S.REGISTRY.load_adapters())

        def run_turn(self, root, data=None, thread="stable"):
            with S.child(root, data or root / ".data") as runtime:
                status, description = runtime.get("describe")
                self.assertEqual(status, 200)
                (entry,) = description["entries"]
                self.assertNotIn("loadError", entry)
                self.assertEqual(entry["id"], "chosen")
                status, frames = S.request(runtime, "chosen", thread)
                self.assertEqual(status, 200)
                return entry, self.terminal(frames)["output"]

        def config(self, **settings):
            return {"graphs": GRAPHS, **settings}

        def files(self, root):
            (root / "pip.conf").write_text(f"[global]\nindex-url = https://user:{SECRET}@example.invalid/simple\n")

        def test_each_build_key_loads_and_runs_with_equal_output(self):
            with S.project(config=self.config()) as root:
                _, expected = self.run_turn(root)
            for key, value in BUILD_KEYS.items():
                with S.project(config=self.config(**{key: value})) as root:
                    self.files(root)
                    entry, output = self.run_turn(root)
                    self.assertEqual(output, expected, key)
                    self.assertEqual(entry["build"][key], value, key)

        def test_build_keys_together_load_and_run(self):
            with S.project(config=self.config(**BUILD_KEYS)) as root:
                self.files(root)
                entry, output = self.run_turn(root)
                self.assertEqual(entry["build"], BUILD_KEYS)
                self.assertEqual(output["steps"], ["input", "selected"])

        def test_oracle_refused_values_are_refused_before_any_import(self):
            source = 'raise AssertionError("project imported before validation")\n' + S.GRAPH_SOURCE
            for settings in REFUSED:
                with S.project(source, config=self.config(**settings)) as root:
                    self.files(root)
                    with self.assertRaises(ValueError, msg=repr(settings)):
                        self.discover(root)
                    self.assertNotIn("selected", sys.modules, repr(settings))
                    verdict = oracle_accepts(settings)
                    if verdict is not None and set(settings) <= ORACLE_VALIDATED:
                        self.assertFalse(verdict, repr(settings))

        def test_oracle_valid_values_are_accepted_by_both(self):
            for key, value in BUILD_KEYS.items():
                with S.project(config=self.config(**{key: value})) as root:
                    self.files(root)
                    self.assertEqual(list(self.discover(root)), ["chosen"], key)
                    verdict = oracle_accepts({key: value})
                    if verdict is not None and key in ORACLE_VALIDATED:
                        self.assertTrue(verdict, key)

        def test_pip_config_file_outside_root_or_symlink_is_refused(self):
            with tempfile.TemporaryDirectory(prefix="outside-pip-") as outside:
                (Path(outside) / "pip.conf").write_text(SECRET)
                with S.project(config=self.config(pip_config_file="./linked.conf")) as root:
                    (root / "linked.conf").symlink_to(Path(outside) / "pip.conf")
                    with self.assertRaises(ValueError):
                        self.discover(root)
                with S.project(config=self.config(pip_config_file="./inner/pip.conf")) as root:
                    (root / "real").mkdir()
                    (root / "real" / "pip.conf").write_text(SECRET)
                    (root / "inner").symlink_to(root / "real")
                    with self.assertRaises(ValueError):
                        self.discover(root)

        def test_local_dependency_directory_is_importable_like_dev(self):
            source = "import shared_util\n" + S.GRAPH_SOURCE.replace(
                '"steps": [label]', '"steps": [label, shared_util.TAG]')
            with S.project(source, config=self.config(dependencies=[".", "./libs/shared"]),
                           extras={"libs/shared/shared_util.py": "TAG = 'shared'\n"}) as root:
                before = list(sys.path)
                entry, output = self.run_turn(root)
                self.assertEqual(output["steps"], ["input", "selected", "shared"])
                self.assertEqual(entry["build"]["dependencies"], {"local": [".", "./libs/shared"], "requirements": []})
                self.assertEqual(sys.path, before)  # the child process, not this one, got the path entries

        def test_dependency_escapes_are_refused_without_importing_outside_the_project(self):
            with tempfile.TemporaryDirectory(prefix="outside-dep-") as outside:
                (Path(outside) / "outside_util.py").write_text("raise AssertionError('imported from outside')\n")
                source = "import outside_util\n" + S.GRAPH_SOURCE
                for label, dependency in (("dotdot", "../" + Path(outside).name), ("dotdot-in", "./libs/../libs"),
                                          ("absolute", outside), ("symlink", "./linked")):
                    with S.project(source, config=self.config(dependencies=[".", dependency]),
                                   extras={"libs/x.py": ""}) as root:
                        (root / "linked").symlink_to(outside)
                        with self.assertRaises(ValueError, msg=label):
                            self.discover(root)
                        self.assertNotIn("outside_util", sys.modules, label)

        def test_installed_requirement_loads_and_uninstalled_name_fails_at_import_naming_the_module(self):
            with S.project("import httpx\n" + S.GRAPH_SOURCE, config=self.config(dependencies=[".", "httpx>=0.20"])) as root:
                entry, output = self.run_turn(root)
                self.assertEqual(entry["build"]["dependencies"]["requirements"], ["httpx>=0.20"])
            source = "import omega_not_installed_pkg\n" + S.GRAPH_SOURCE
            with S.project(source, config=self.config(dependencies=[".", "omega-not-installed-pkg"])) as root:
                with patch("subprocess.run", side_effect=AssertionError("nothing is installed")), \
                        patch("subprocess.Popen", side_effect=AssertionError("nothing is installed")):
                    ((entry, _, _),) = S.REGISTRY.discover(root, S.REGISTRY.load_adapters()).values()
                error, _ = entry["loadError"]
                self.assertIsInstance(error, ModuleNotFoundError)
                self.assertEqual(error.name, "omega_not_installed_pkg")

        def test_invalid_requirements_are_refused_before_import(self):
            source = 'raise AssertionError("imported")\n' + S.GRAPH_SOURCE
            for dependency in ("git+https://example.invalid/x.git", "pkg @ https://example.invalid/p.whl", "-r req.txt",
                               "a b", "pkg; python_version<'3'", "", "pkg[", "//x", 5):
                with S.project(source, config=self.config(dependencies=[".", dependency])) as root:
                    with self.assertRaises(ValueError, msg=repr(dependency)):
                        self.discover(root)
                    self.assertNotIn("selected", sys.modules)

        def test_ui_and_ui_config_run_and_ui_files_are_never_read(self):
            opened = []
            real_open = builtins.open
            ui = {"agent": "./src/agent/ui.tsx"}

            def recording(file, *args, **kwargs):
                opened.append(str(file))
                return real_open(file, *args, **kwargs)

            with S.project(config=self.config(ui=ui, ui_config={"shared": ["react"]}),
                           extras={"src/agent/ui.tsx": "export default {}\n"}) as root:
                with patch.object(builtins, "open", recording):
                    catalog = self.discover(root)
                self.assertFalse([name for name in opened if name.endswith("ui.tsx")])
                self.assertEqual(catalog["chosen"][0]["build"], {"ui": ui, "ui_config": {"shared": ["react"]}})
                entry, output = self.run_turn(root)
                self.assertEqual(entry["build"]["ui"], ui)

        def test_pip_config_file_is_never_opened_or_echoed(self):
            opened = []
            real_open = builtins.open
            real_read_text, real_read_bytes = Path.read_text, Path.read_bytes

            def recording(file, *args, **kwargs):
                opened.append(str(file))
                return real_open(file, *args, **kwargs)

            def note(real):
                def wrapper(self, *args, **kwargs):
                    opened.append(str(self))
                    return real(self, *args, **kwargs)
                return wrapper

            with S.project(config=self.config(pip_config_file="./pip.conf")) as root:
                self.files(root)
                with patch.object(builtins, "open", recording), patch.object(Path, "read_text", note(real_read_text)), \
                        patch.object(Path, "read_bytes", note(real_read_bytes)):
                    catalog = self.discover(root)
                self.assertFalse([name for name in opened if name.endswith("pip.conf")])
                with S.child(root, root / ".data") as runtime:
                    status, description = runtime.get("describe")
                    status_run, frames = S.request(runtime, "chosen")
                self.assertEqual((status, status_run), (200, 200))
                everything = json.dumps([description, frames, {k: v[0] for k, v in catalog.items()}])
                self.assertNotIn(SECRET, everything)
                self.assertNotIn("index-url", everything)

        def test_reopened_thread_keeps_byte_equal_state_after_keys_are_added(self):
            def snapshot(directory):
                # The project Store's own migration marker (store/.legacy-migrated) is written by any first start of the
                # child, a describe included; thread state, checkpoints and every other file must stay byte-equal.
                return {str(path.relative_to(directory)): hashlib.sha256(path.read_bytes()).hexdigest()
                        for path in sorted(directory.rglob("*"))
                        if path.is_file() and path.suffix != ".lock" and path.relative_to(directory).as_posix() != "store/.legacy-migrated"}

            with S.project(config=self.config()) as root:
                data = root / ".data-a"
                self.run_turn(root, data)
                before = snapshot(data)
                (root / "langgraph.json").write_text(json.dumps(self.config(**{**BUILD_KEYS, "dependencies": ["."]})))
                self.files(root)
                with S.child(root, data) as runtime:
                    status, description = runtime.get("describe")  # reopen without running
                self.assertEqual(status, 200)
                self.assertNotIn("loadError", description["entries"][0])
                after_describe = snapshot(data)
                _, second = self.run_turn(root, data)
            with S.project(config=self.config()) as control:
                data_b = control / ".data-b"
                self.run_turn(control, data_b)
                _, expected = self.run_turn(control, data_b)
            self.assertEqual(second, expected)
            self.assertEqual(after_describe, before)

    return Extended, StagedResult


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    artifacts = Path(__file__).resolve().parents[3] / ".omega" / "extended-keys-tests"
    artifacts.mkdir(parents=True, exist_ok=True)
    tempfile.tempdir = str(artifacts)
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_extended_keys_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    Extended, Result = cases()
    selected = [(Extended, name) for name in sorted(vars(Extended)) if name.startswith("test_")]
    result, bindings, versions = Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    record = {"schema": "langgraph-extended-keys-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__), "selection_helper_sha256": SELECTION_SHA256,
              "langgraph_cli_oracle": ORACLE_PYTHON is not None,
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows):
        return 2
    return 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR extended_keys_fixture", flush=True)
        raise SystemExit(2)
