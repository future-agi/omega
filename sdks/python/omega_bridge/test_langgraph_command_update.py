"""Cloud-only LangGraph Command(resume=..., update=...) parity.

The adapter-local wire form is resume={"__omega_command__": {"resume": value,
"update": {...} or [[key, value], ...]}}. The marker reserves the whole outer
object; resume must be non-null, and update keys must name declared state
channels. Pairs become native (key, value) tuples, so a reducer channel may
appear twice; a channel without a reducer named twice is refused before any
write (native raises InvalidUpdateError and the thread stays unreadable). An
empty pair list is native's no-op update. Pairs are for resumes only: an
update-only envelope on an idle thread (native update_state) stays dict-only.
Unknown command fields are refused, not ignored.
Plain non-envelope resumes retain native SDK semantics. Real pinned SDK, SQLite,
and the existing loopback child transport only; no models or external network.
This is not built TypeScript/Studio activation, concurrency, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
PROMPT = {"question": "Edit state?"}
ANSWER_ONE = "approved"
ANSWER_TWO = "confirmed"
UPDATE = {"total": 7, "steps": ["human-edit"], "note": "edited"}
OUTPUT = {"total": 11, "steps": ["input", "human-edit", ANSWER_ONE, ANSWER_TWO], "note": "edited"}
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]
    note: str

def count(name):
    with Path(__file__).with_name(name).open("a") as counter:
        counter.write("x")

def ask1(state):
    answer = interrupt({"question": "Edit state?"})
    count("ask1-after")
    return {"total": 1, "steps": [answer]}

def ask2(state):
    answer = interrupt({"question": "Confirm edit?", "note": state.get("note")})
    count("ask2-after")
    return {"total": 1, "steps": [answer]}

builder = StateGraph(State)
builder.add_node("ask1", ask1)
builder.add_node("ask2", ask2)
builder.add_edge(START, "ask1")
builder.add_edge("ask1", "ask2")
builder.add_edge("ask2", END)
agent = builder.compile()
'''


def envelope(value=ANSWER_ONE, update=None):
    # A dict update is copied; a list of [key, value] pairs is sent as that list, never folded into a dict.
    return {"__omega_command__": {"resume": value, "update": dict(UPDATE) if update is None
                                  else dict(update) if isinstance(update, dict) else update}}


def counts(root):
    return {name: len((root / name).read_text()) if (root / name).is_file() else 0
            for name in ("ask1-after", "ask2-after")}


async def checkpoint(root):
    """Inspect the SDK checkpoint AND pending writes, without mutating either."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    if not P.is_pg() and not database.is_file():
        raise AssertionError("adapter_sqlite_checkpoint_missing")
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        if saved is None:
            raise AssertionError("adapter_thread_checkpoint_missing")
        return saved.config, saved.checkpoint, saved.metadata, saved.pending_writes


async def native_oracle(database, *, update=None, first=ANSWER_ONE):
    """Independent native graph/saver, reopened between every invocation.

    No project module, adapter, registry, or graph-copy helper is imported here.
    Additive reducers make accidental double application observable in the output.
    """
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    class State(S.OracleState):
        note: str

    rows = []
    values = (S.INPUT, Command(resume=first, update=update), Command(resume=ANSWER_TWO))
    for value in values:
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            def ask1(state):
                answer = interrupt(PROMPT)
                return {"total": 1, "steps": [answer]}

            def ask2(state):
                answer = interrupt({"question": "Confirm edit?", "note": state.get("note")})
                return {"total": 1, "steps": [answer]}

            builder = StateGraph(State)
            builder.add_node("ask1", ask1)
            builder.add_node("ask2", ask2)
            builder.add_edge(START, "ask1")
            builder.add_edge("ask1", "ask2")
            builder.add_edge("ask2", END)
            graph = builder.compile(checkpointer=saver)
            config = {"configurable": {"thread_id": "native-command"}}
            output = await graph.ainvoke(value, config, durability="sync")
            pending = output.get("__interrupt__", ())
            if pending:
                if len(pending) != 1:
                    raise RuntimeError("native_oracle_interrupt_shape")
                terminal = {"kind": "interrupt", "value": pending[0].value}
            else:
                terminal = {"kind": "final", "output": output}
            snapshot = await graph.aget_state(config)
            rows.append({"terminal": terminal, "values": snapshot.values})
    return rows


def cases():
    class CommandUpdate(S.Assertions):
        def stage(self, runtime, root, resume, expected, index):
            status, frames = S.request(runtime, "chosen", resume=resume)
            self.assertEqual(status, 200)
            terminal = expected["terminal"]
            self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
            saved = asyncio.run(checkpoint(root))[1]["channel_values"]
            self.assertEqual({key: saved[key] for key in expected["values"]}, expected["values"])
            self.assertEqual(counts(root), {"ask1-after": int(index >= 1), "ask2-after": int(index == 2)})
            self.assertEqual([frame["node"] for frame in frames if frame["kind"] == "update"],
                             ([], ["ask1"], ["ask2"])[index])

        def refused(self, runtime, root, value, code="invalid_resume_command"):
            before = asyncio.run(checkpoint(root))
            before_counts = counts(root)
            status, frames = S.request(runtime, "chosen", resume=value)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], code)
            self.assertEqual([frame["kind"] for frame in frames], ["error"])
            self.assertEqual(asyncio.run(checkpoint(root)), before)
            self.assertEqual(counts(root), before_counts)

        def recover(self, runtime, root):
            expected = asyncio.run(native_oracle(root / "native-recovery.sqlite3"))
            self.stage(runtime, root, ANSWER_ONE, expected[1], 1)
            self.stage(runtime, root, ANSWER_TWO, expected[2], 2)
            self.assertNotIn("note", expected[2]["values"])

        def pending(self, runtime):
            self.ready(runtime, ["chosen"])
            status, frames = S.request(runtime, "chosen")
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": PROMPT})

        def test_update_applied_once_matches_native_and_final_output(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", update=UPDATE))
                self.assertEqual(oracle[-1]["terminal"], {"kind": "final", "output": OUTPUT})
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for index, value in enumerate((None, envelope(), ANSWER_TWO)):
                        self.stage(runtime, root, value, oracle[index], index)
                    self.refused(runtime, root, envelope(), "unsupported_resume")

        def test_update_survives_restart_before_and_after_command(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", update=UPDATE))
                self.assertEqual(oracle[-1]["terminal"], {"kind": "final", "output": OUTPUT})
                pids = set()
                for index, value in enumerate((None, envelope(), ANSWER_TWO)):
                    with S.child(root) as runtime:
                        self.assertNotIn(runtime.process.pid, pids)
                        pids.add(runtime.process.pid)
                        self.ready(runtime, ["chosen"])
                        self.stage(runtime, root, value, oracle[index], index)
                    self.assertIsNotNone(runtime.process.poll())
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.refused(restarted, root, envelope(), "unsupported_resume")

        def test_unknown_update_keys_rejected_atomically_then_plain_resume(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.pending(runtime)
                    # A valid reducer edit next to the invalid key must not partially apply.
                    self.refused(runtime, root, envelope(update={**UPDATE, "not_a_state_key": 1}))
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.recover(restarted, root)

        def test_internal_channel_update_keys_rejected_without_writes(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.pending(runtime)
                for key in ("__start__", "__interrupt__", "__resume__", "branch:to:ask1", "ask1"):
                    self.refused(runtime, root, envelope(update={"total": 7, key: "blocked"}))
                self.recover(runtime, root)

        def test_malformed_envelopes_rejected_without_checkpoint_change(self):
            bad = (
                {"__omega_command__": None},
                {"__omega_command__": []},
                {"__omega_command__": {}},
                {"__omega_command__": {"update": UPDATE, "unknown": True}},
                {"__omega_command__": {"resume": ANSWER_ONE, "update": None}},
                {"__omega_command__": {"resume": None, "update": UPDATE}},
                {"__omega_command__": {"resume": ANSWER_ONE, "update": UPDATE, "goto": "missing"}},
                {**envelope(), "unexpected": True},
            )
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.pending(runtime)
                for value in bad:
                    self.refused(runtime, root, value)
                self.recover(runtime, root)

        def test_pair_update_matches_native_dict_update(self):
            pairs = [["total", 7], ["steps", ["human-edit"]], ["note", "edited"]]
            with S.project(SOURCE, GRAPHS) as root:
                native = [("total", 7), ("steps", ["human-edit"]), ("note", "edited")]
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", update=native))
                self.assertEqual(oracle[-1]["terminal"], {"kind": "final", "output": OUTPUT})
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for index, value in enumerate((None, envelope(update=pairs), ANSWER_TWO)):
                        self.stage(runtime, root, value, oracle[index], index)

        def test_reducer_duplicate_pairs_apply_in_order(self):
            pairs = [["steps", ["a"]], ["steps", ["b"]], ["total", 2], ["total", 3]]
            with S.project(SOURCE, GRAPHS) as root:
                native = [("steps", ["a"]), ("steps", ["b"]), ("total", 2), ("total", 3)]
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", update=native))
                self.assertEqual(oracle[-1]["terminal"]["output"]["steps"][:3], ["input", "a", "b"])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for index, value in enumerate((None, envelope(update=pairs), ANSWER_TWO)):
                        self.stage(runtime, root, value, oracle[index], index)

        def test_empty_pair_update_follows_native_plain_resume(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", update=[]))
                self.assertNotIn("note", oracle[-1]["values"])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for index, value in enumerate((None, envelope(update=[]), ANSWER_TWO)):
                        self.stage(runtime, root, value, oracle[index], index)

        def test_non_reducer_duplicate_pairs_refused_atomically_then_valid_resume(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.pending(runtime)
                    for update in ([["note", "a"], ["note", "b"]], [["total", 7], ["note", "a"], ["steps", ["x"]], ["note", "b"]]):
                        self.refused(runtime, root, envelope(update=update))
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.recover(restarted, root)

        def test_malformed_pairs_rejected_without_checkpoint_change(self):
            bad = ([["total", 7, 8]], [[7, "total"]], [["not_a_state_key", 1]], [["total", 7], ["__interrupt__", 1]],
                   ["total"], [{"total": 7}])
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.pending(runtime)
                for update in bad:
                    self.refused(runtime, root, envelope(update=update))
                self.refused(runtime, root, {"__omega_command__": {"update": []}})
                self.recover(runtime, root)

        def test_idle_thread_pair_update_only_envelope_stays_dict_only(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.pending(runtime)
                self.recover(runtime, root)
                self.refused(runtime, root, {"__omega_command__": {"update": [["note", "idle"]]}}, "invalid_state_update")

    class CommandControls(S.Assertions):
        def test_plain_resume_values_match_native_without_state_edits(self):
            for value in (ANSWER_ONE, False, 0, ["answer"], {"approved": True, "update": {"total": 100}}):
                with S.project(SOURCE, GRAPHS) as root:
                    oracle = asyncio.run(native_oracle(root / "native.sqlite3", first=value))
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        for index, answer in enumerate((None, value, ANSWER_TWO)):
                            status, frames = S.request(runtime, "chosen", resume=answer)
                            self.assertEqual(status, 200)
                            terminal = oracle[index]["terminal"]
                            self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
                        self.assertEqual(oracle[-1]["terminal"]["output"],
                                         {"total": 4, "steps": ["input", value, ANSWER_TWO]})
                        self.assertEqual(counts(root), {"ask1-after": 1, "ask2-after": 1})

        def test_noninterrupted_envelope_is_unsupported_on_fresh_and_completed_thread(self):
            with S.project(S.GRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = S.request(runtime, "chosen", resume=envelope())
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    expected = asyncio.run(S.native_turn(root / "native.sqlite3"))
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": expected})
                    completed = asyncio.run(checkpoint(root))
                    status, frames = S.request(runtime, "chosen", resume=envelope())
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                    self.assertEqual(asyncio.run(checkpoint(root)), completed)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = S.request(restarted, "chosen", resume=envelope())
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                    self.assertEqual(asyncio.run(checkpoint(root)), completed)

    return CommandUpdate, CommandControls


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
    spec = importlib.util.spec_from_file_location("_command_update_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native_rows = S.Result(), {}, {}, []
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                native_rows = asyncio.run(native_oracle(root / "native-preflight.sqlite3", update=UPDATE))
            if [row["terminal"] for row in native_rows] != [
                {"kind": "interrupt", "value": PROMPT},
                {"kind": "interrupt", "value": {"question": "Confirm edit?", "note": "edited"}},
                {"kind": "final", "output": OUTPUT},
            ]:
                raise RuntimeError("native_command_update_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-command-update-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_command_oracle": native_rows,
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
        print("SETUP_ERROR command_update_fixture", flush=True)
        raise SystemExit(2)
