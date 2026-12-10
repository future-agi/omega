"""Cloud-only LangGraph time travel on breakpoint and interrupt graphs; real pinned SDK, SQLite and child.

Native behaviour (plain langgraph + sqlite saver, observed on the pinned SDK): replaying from a checkpoint
before a static breakpoint pauses at it again; replaying from the checkpoint where the breakpoint paused
continues past it; replaying from a checkpoint with a pending interrupt pauses again at interrupt().
The pause stays answerable through the ordinary resume path. Reuses the replay-interrupt harness.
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

import _pg_reads as P

HERE = Path(__file__).parent
SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
R = None
BEFORE_ASK = {"breakpoint": "before", "node": "ask"}
SEED = {"total": 5, "steps": ["input", "before", "seed", "last"]}
ANSWERED = {"total": 5, "steps": ["input", "before", "replay-approved", "last"]}


def database(root):
    return R.directory(root) / "checkpoints.sqlite3"


def cases():
    class TimeTravel(R.cases()[1].__mro__[1]):
        def first_run_and_resume(self, runtime, root, graph, node, resume):
            status, frames = S.request(runtime, "chosen")
            self.assertEqual(status, 200)
            self.terminal(frames, "interrupt")
            status, frames = S.request(runtime, "chosen", resume=resume)
            self.assertEqual(status, 200)
            self.terminal(frames, "final")
            return asyncio.run(R.selected_id(database(root), graph, node))

    class TimeTravelTests(TimeTravel):
        def test_static_breakpoint_graph_advertises_checkpoint_replay(self):
            with S.project(R.source(static=True), R.GRAPHS) as root:
                with S.child(root) as runtime:
                    entry, = self.ready(runtime, ["chosen"])
                    self.assertEqual(entry.get("checkpointReplay"), "idle-root-sdk-v1")

        def test_replay_before_a_static_breakpoint_pauses_there_again_and_resumes(self):
            with S.project(R.source(static=True), R.GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    checkpoint = self.first_run_and_resume(runtime, root, graph, "before", True)
                    status, frames = R.replay(runtime, checkpoint)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": BEFORE_ASK})
                    status, frames = S.request(runtime, "chosen", resume=True)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "final"), {"kind": "final", "output": SEED})

        def test_replay_from_the_static_pause_checkpoint_continues_past_it(self):
            with S.project(R.source(static=True), R.GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    checkpoint = self.first_run_and_resume(runtime, root, graph, "ask", True)
                    status, frames = R.replay(runtime, checkpoint)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "final"), {"kind": "final", "output": SEED})

        def test_replay_from_a_checkpoint_with_a_pending_interrupt_pauses_again_and_resumes(self):
            with S.project(R.source(), R.GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                (root / "enable-pause").touch()
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    checkpoint = self.first_run_and_resume(runtime, root, graph, "ask", R.ANSWER)
                    status, frames = R.replay(runtime, checkpoint)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": R.PROMPT})
                    status, frames = S.request(runtime, "chosen", resume=R.ANSWER)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "final"), {"kind": "final", "output": ANSWERED})

    return (TimeTravelTests,)


def main():
    global S, R
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all",), default="all")
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_time_travel_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    rspec = importlib.util.spec_from_file_location("_time_travel_replay_harness", HERE / "test_langgraph_replay_interrupts.py")
    R = importlib.util.module_from_spec(rspec)
    sys.modules[rspec.name] = R
    rspec.loader.exec_module(R)
    R.S = S
    P.bind(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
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
    record = {"schema": "langgraph-time-travel-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__), "selection_helper_sha256": SELECTION_SHA256,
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
        print("SETUP_ERROR time_travel_fixture", flush=True)
        raise SystemExit(2)
