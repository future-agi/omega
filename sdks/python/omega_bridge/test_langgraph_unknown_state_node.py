"""Cloud-only LangGraph update_state naming an undeclared as_node answers its own refusal code.

A root StateGraph edit whose as_node is a non-empty string, not reserved (`__...`), and not a declared node answers
`unknown_state_node` before any write; every other refusal keeps `invalid_state_update`. Nothing is written and no node
runs. Same harness, flags and pins as test_langgraph_state_edit.py. Deterministic real SDK; no model or network.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import unittest

import test_langgraph_state_edit as E

S = None


def cases():
    class UnknownStateNode(S.Assertions):
        def refusal(self, runtime, root, value, code):
            seen = E.scope(root).is_dir()  # A fresh thread has no saved state to compare.
            before, before_counts = asyncio.run(E.persisted(root)) if seen else None, E.counts(root)
            status, frames = E.request(runtime, resume=value, identity=True)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], code)
            self.assertEqual(len(frames), 1)
            if seen:
                self.assertEqual(asyncio.run(E.persisted(root)), before)
            self.assertEqual(E.counts(root), before_counts)

        def first_run(self, runtime):
            self.ready(runtime, ["chosen"])
            status, frames = E.request(runtime)
            self.assertEqual(status, 200)
            self.terminal(frames)

        def test_PY_UNKNOWN_STATE_NODE_CODE_after_a_run(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.first_run(runtime)
                self.refusal(runtime, root, E.envelope(update=E.UPDATE, as_node="nope"), "unknown_state_node")

        def test_PY_UNKNOWN_STATE_NODE_CODE_on_a_fresh_thread(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.refusal(runtime, root, E.envelope(update=E.UPDATE, as_node="nope"), "unknown_state_node")

        def test_guard_other_refusals_keep_invalid_state_update(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.first_run(runtime)
                for value in (E.envelope(update={**E.UPDATE, "unknown": 1}, as_node="first"),
                              E.envelope(update={**E.UPDATE, "unknown": 1}, as_node="nope"),
                              *(E.envelope(update=E.UPDATE, as_node=node) for node in ("__start__", "__end__", "", None, 1, []))):
                    self.refusal(runtime, root, value, "invalid_state_update")

        def test_guard_declared_node_succeeds(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.first_run(runtime)
                status, frames = E.request(runtime, resume=E.envelope(update=E.UPDATE, as_node="first"), identity=True)
                self.assertEqual(status, 200)
                self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"])

    return (UnknownStateNode,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != E.SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_unknown_node_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    E.S = S
    E.P.bind(S)
    selected = [(cls, name) for cls in cases() for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            identity_transport = Path(args.fixture) / "tests/test_checkpoint_identity_transport.py"
            if S.digest(identity_transport) != E.IDENTITY_TRANSPORT_SHA256:
                raise RuntimeError("checkpoint_transport_helper_binding_failed")
            identity_spec = importlib.util.spec_from_file_location("_unknown_node_identity_transport", identity_transport)
            E.IDENTITY_TRANSPORT = importlib.util.module_from_spec(identity_spec)
            identity_spec.loader.exec_module(E.IDENTITY_TRANSPORT)
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-unknown-state-node-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__),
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
        print("SETUP_ERROR unknown_state_node_fixture", flush=True)
        raise SystemExit(2)
