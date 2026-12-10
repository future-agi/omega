"""Cloud-only root dynamic-interrupt tests; real SDK/SQLite/child, no model.

One pending root or subgraph interrupt is resumable; simultaneous ones are not.
Consecutive root nodes and multiple interrupts in one root node are resumable.
The bridge event check is not Studio activation, Docker, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
PROMPT = {"question": "Approve?"}
ANSWER = "approved-by-human"
OUTPUT = {"total": 3, "steps": ["input", "before", ANSWER]}
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def before(state):
    with Path(__file__).with_name("before-count").open("a") as counter:
        counter.write("x")
    return {"total": 1, "steps": ["before"]}

def ask(state):
    answer = interrupt({"question": "Approve?"})
    return {"steps": [answer]}

builder = StateGraph(State)
builder.add_node("before", before)
builder.add_node("ask", ask)
builder.add_edge(START, "before")
builder.add_edge("before", "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''
# Import actual built bridge modules; the connection is ephemeral test-only data.
BRIDGE_JS = '''import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
const p = JSON.parse(readFileSync(0, "utf8"));
const load = n => import(pathToFileURL(p.root + "/" + n + ".js").href);
const {executeBridgeRun} = await load("events");
const {BridgeClient} = await load("client");
const {BridgeThreadStore} = await load("thread-state");
if (!p.preflight) {
  const client = new BridgeClient({port:p.port, token:p.token});
  const entry = (await client.describe()).entries.find(e => e.id === "chosen");
  const events = [];
  const result = await executeBridgeRun({entry, client,
    threads:new BridgeThreadStore(p.data, entry.id), hidden:[p.token], lastLine:()=>""},
    {id:"interrupt-proof"}, p.input, {sessionId:"stable", onEvent:e=>{events.push(e.kind)}});
  process.stdout.write(JSON.stringify({status:result.status, output:result.output,
    phase:result.checkpoints.at(-1).phase, step:result.steps.at(-1).status, events}));
}
'''


def bridge(payload):
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("cloud_node_unavailable")
    process = subprocess.run([node, "--input-type=module", "-e", BRIDGE_JS],
                             input=json.dumps(payload), text=True, capture_output=True,
                             timeout=30, env={"PATH": os.defpath, "LANG": "C.UTF-8"})
    if process.returncode:
        raise RuntimeError("built_bridge_execution_failed")
    return json.loads(process.stdout) if process.stdout else None


async def checkpoint(root):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    if not P.is_pg() and not database.is_file():
        raise AssertionError("adapter_sqlite_checkpoint_missing")
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        return None if saved is None else saved.checkpoint["channel_values"]


async def native_oracle(database):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt
    calls = []
    for value in (S.INPUT, Command(resume=ANSWER)):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = StateGraph(S.OracleState)
            def before(state):
                calls.append("before")
                return {"total": 1, "steps": ["before"]}
            graph.add_node("before", before)
            graph.add_node("ask", lambda state: {"steps": [interrupt(PROMPT)]})
            graph.add_edge(START, "before")
            graph.add_edge("before", "ask")
            graph.add_edge("ask", END)
            result = await graph.compile(checkpointer=saver).ainvoke(
                value, {"configurable": {"thread_id": "oracle"}}, durability="sync")
            if value is S.INPUT and result["__interrupt__"][0].value != PROMPT:
                raise RuntimeError("native_interrupt_unavailable")
    if result != OUTPUT or calls != ["before"]:
        raise RuntimeError("native_resume_unavailable")


def cases():
    class Interrupts(S.Assertions):
        def wait(self, runtime):
            status, frames = S.request(runtime, "chosen")
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": PROMPT})
            self.assertTrue(any(f.get("node") == "before" for f in frames))

        def finish(self, runtime, root):
            status, frames = S.request(runtime, "chosen", resume=ANSWER)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
            self.assertFalse(any(f.get("node") == "before" for f in frames))
            self.assertEqual((root / "before-count").read_text(), "x")
            saved = asyncio.run(checkpoint(root))
            self.assertEqual({key: saved[key] for key in OUTPUT}, OUTPUT)

        def test_advertises_interrupts(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                status, description = runtime.get("describe")
                self.assertEqual(status, 200)
                self.assertEqual([e["id"] for e in description["entries"]], ["chosen"])
                entry = description["entries"][0]
                self.assertNotIn("loadError", entry)
                self.assertEqual(entry["state"], "native")
                self.assertIs(entry["interrupts"], True)

        def test_interrupt_frame_not_error(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.wait(runtime)
                saved = asyncio.run(checkpoint(root))
                self.assertEqual(saved["steps"], ["input", "before"])

        def test_same_child_resume_from_owned_sqlite(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.wait(runtime)
                self.finish(runtime, root)

        def test_child_restart_resume_does_not_repeat_completed_node(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root:
                with S.child(root) as first:
                    self.wait(first)
                    pid = first.process.pid
                self.assertIsNotNone(first.process.poll())
                self.assertEqual(asyncio.run(checkpoint(root))["steps"], ["input", "before"])
                with S.child(root) as second:
                    self.assertNotEqual(second.process.pid, pid)
                    self.finish(second, root)

        def test_real_bridge_run_ends_waiting(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                result = bridge({"root": str(S.CONTEXT.root), "data": str(root / ".mirror"),
                                 "port": runtime.port, "token": runtime.token, "input": S.INPUT})
                self.assertEqual(result["status"], "waiting")
                self.assertEqual(result["phase"], "waiting")
                self.assertEqual(result["step"], "waiting")
                self.assertEqual(result["output"], {"waiting": {"kind": "interrupt", "value": PROMPT}})
                self.assertIn("workflow.step.waiting", result["events"])
                self.assertEqual(result["events"][-1], "workflow.waiting")
                self.assertNotIn("workflow.failed", result["events"])

    class Controls(S.Assertions):
        def test_no_interrupt_graph_unchanged(self):
            source = SOURCE.replace('interrupt({"question": "Approve?"})', repr(ANSWER))
            with S.project(source, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                status, frames = S.request(runtime, "chosen")
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                self.assertEqual((root / "before-count").read_text(), "x")

        def unsupported(self, source):
            with S.project(source, {"chosen": "./selected.py:agent"}) as root:
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    if frames[-1]["kind"] == "interrupt":
                        self.assertEqual(self.terminal(frames, "interrupt")["value"], PROMPT)
                        status, frames = S.request(runtime, "chosen", resume=ANSWER)
                        self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                    self.refused_again(runtime)
                with S.child(root) as restarted:  # a refusal holds across a child restart
                    self.refused_again(restarted)

        def refused_again(self, runtime):
            status, frames = S.request(runtime, "chosen", resume=ANSWER)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")

        def test_nested_subgraph_interrupt_resumes_after_restart(self):
            nested = SOURCE + '''
inner = agent
outer = StateGraph(State)
outer.add_node("nested", inner)
outer.add_edge(START, "nested")
outer.add_edge("nested", END)
agent = outer.compile()
'''
            # Parent reducers merge the child's full state, including its input.
            output = {"total": 5, "steps": ["input", "input", "before", ANSWER]}
            with S.project(nested, {"chosen": "./selected.py:agent"}) as root:
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": PROMPT})
                with S.child(root) as restarted:
                    status, frames = S.request(restarted, "chosen", resume=ANSWER)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": output})
                    self.assertEqual((root / "before-count").read_text(), "x")
                    saved = asyncio.run(checkpoint(root))
                    self.assertEqual({key: saved[key] for key in output}, output)

        def resume_twice(self, source, second_prompt):
            second_answer = "second-human-answer"
            output = {"total": 3, "steps": ["input", "before", ANSWER, second_answer]}
            with S.project(source, {"chosen": "./selected.py:agent"}) as root:
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": PROMPT})
                    status, frames = S.request(runtime, "chosen", resume=ANSWER)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": second_prompt})
                with S.child(root) as restarted:
                    status, frames = S.request(restarted, "chosen", resume=second_answer)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": output})
                    self.assertEqual((root / "before-count").read_text(), "x")
                    saved = asyncio.run(checkpoint(root))
                    self.assertEqual({key: saved[key] for key in output}, output)

        def test_multiple_interrupts_per_node_resume_to_completion(self):
            source = SOURCE.replace('return {"steps": [answer]}',
                                    'return {"steps": [answer, interrupt("second")]}')
            self.resume_twice(source, "second")

        def test_consecutive_interrupt_nodes_resume_to_completion(self):
            source = SOURCE.replace('builder.add_edge("ask", END)',
                                    'builder.add_node("ask2", ask)\nbuilder.add_edge("ask", "ask2")\n'
                                    'builder.add_edge("ask2", END)')
            self.resume_twice(source, PROMPT)

    return Interrupts, Controls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_interrupt_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            bridge({"root": str(S.CONTEXT.root), "preflight": True})
            with S.project() as root:
                asyncio.run(native_oracle(root / "oracle.sqlite3"))
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_bridge_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [r["id"] for r in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-interrupt-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(r["status"] == "SETUP_ERROR" for r in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR interrupt_fixture", flush=True)
        raise SystemExit(2)
