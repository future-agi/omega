"""Cloud-only LangGraph thread seeding (threads.create supersteps) with the pinned real SDK.

POST /omega-bridge/v1/threads/{id}/seed applies LangGraph Platform supersteps to an
EMPTY bridge thread inside the bridge's own scoped SQLite checkpointer, the way the
native SDK does: graph.abulk_update_state on an empty root config, each superstep's
updates written as as_node outputs (or a Command update/goto), one checkpoint per
superstep. No node executes. A caught seed failure removes every checkpoint of that thread.
A thread that already has native state is refused untouched. A following plain run
continues from the seeded state exactly like the native SDK.
Real SQLite and the existing loopback child; no model/external network.
Not built TypeScript, Studio activation, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import http.client
import importlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import time
from unittest.mock import patch

import _pg_reads as P

STATE_EDIT_SHA256 = "3743f9c99f1df67dbe6376d37c4a57589dd14dcc9a8d0e0bb12eaa4dd095c09a"
E = S = None


@contextlib.contextmanager
def pg_adapter(root):
    """In Postgres mode the in-process adapter reads the deployment schema (as the child does), not a SQLite file."""
    if not P.is_pg():
        yield
        return
    anchor = E.scope(root) / "checkpoints.sqlite3"

    @contextlib.asynccontextmanager
    async def checkpointer(database, thread_state=None):
        async with P.saver(anchor) as saver:
            yield saver

    with patch.object(S.ADAPTER, "_checkpointer", checkpointer), \
            patch.object(S.ADAPTER, "_checkpoints_exist", lambda database: True):
        yield


async def history(root, thread="stable"):


    with pg_adapter(root):
        return await E.history(root, thread)
SEED = [{"updates": [{"values": {"total": 5, "steps": ["seed-one"]}, "as_node": "first"}]},
        {"updates": [{"values": {"note": "seeded", "steps": ["seed-two"]}, "as_node": "middle"}]}]
# The LangSmith "Use threads -> Prepopulated state" threads.create(supersteps=...) shape: input, start, then a node.
DOCS_SEED = [{"updates": [{"values": {}, "as_node": "__input__"}]},
             {"updates": [{"values": {"total": 5, "steps": ["seed-start"]}, "as_node": "__start__"}]},
             {"updates": [{"values": {"note": "seeded", "steps": ["seed-first"]}, "as_node": "first"}]}]


def json_request(runtime, method, endpoint, body):
    """JSON routes on the child's authenticated loopback, without POST/SSE parsing."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    headers = {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"}
    try:
        connection.request(method, "/omega-bridge/v1/" + endpoint,
                           json.dumps(body, allow_nan=False).encode(), headers)
        response = connection.getresponse()
        payload = response.read(1048577)
        if not response.getheader("Content-Type", "").startswith("application/json"):
            return response.status, {"non_json": payload.decode(errors="replace")[:200]}
        return response.status, json.loads(payload)
    finally:
        connection.close()


def seed(runtime, supersteps, *, thread="stable", entry="chosen"):
    return json_request(runtime, "POST", "threads/" + thread + "/seed", {"entryId": entry, "supersteps": supersteps})


def native_updates(supersteps):
    from langgraph.types import Command, StateUpdate

    return [[StateUpdate(Command(**update["command"]) if "command" in update else update["values"],
                         update["as_node"], None) for update in step["updates"]] for step in supersteps]


async def native_seed_oracle(database, supersteps, *, then_input=False, then_resume=False):
    """Independent native graph: abulk_update_state on an empty thread, optionally then a plain turn."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    config = {"configurable": {"thread_id": "native-seed"}}
    calls = []
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = E.native_graph(saver, calls)
        await graph.abulk_update_state(config, native_updates(supersteps))
        seeded = [S.ADAPTER._native_snapshot(snapshot) async for snapshot in graph.aget_state_history(config)]
        output = None
        if then_input or then_resume:
            output = await graph.ainvoke(S.INPUT if then_input else None, config, durability="sync")
        return {"history": seeded, "calls": list(calls), "output": S.ADAPTER._json_state(output) if output is not None else None}


def cases():
    import unittest

    class Checks(S.Assertions):
        def ready_seed(self, runtime):
            self.ready(runtime, ["chosen"])

        def assert_no_checkpoints(self, root, thread="stable"):
            self.assertEqual(asyncio.run(history(root, thread)), [])
            database = E.scope(root, thread) / "checkpoints.sqlite3"
            if P.is_pg() or database.is_file():
                rows, markers = asyncio.run(E.persisted(root, thread))
                self.assertEqual(rows, [])
                self.assertEqual(markers, {name: None for name in markers})

        def assert_seeded_like_native(self, root, runtime, supersteps, oracle_name):
            status, reply = seed(runtime, supersteps)
            self.assertEqual(status, 200, reply)
            oracle = asyncio.run(native_seed_oracle(root / (oracle_name + ".sqlite3"), supersteps))
            seeded = asyncio.run(history(root))
            self.assertEqual(E.history_shape(seeded), E.history_shape(oracle["history"]))
            self.assertEqual(len(seeded), len(supersteps))
            self.assertEqual(reply, {"status": "seeded", "entryId": "chosen", "threadId": "stable",
                                     "checkpointId": seeded[0]["checkpoint_id"], "next": seeded[0]["next"],
                                     "values": seeded[0]["values"]})
            # Seeding executes no node, as natively.
            self.assertEqual(oracle["calls"], [])
            self.assertEqual(E.counts(root), {name: 0 for name in E.NODES})
            # No bridge state-edit continuation marker: a seed is not an Omega state edit.
            _, markers = asyncio.run(E.persisted(root))
            self.assertEqual(markers, {name: None for name in markers})
            return seeded

    class ThreadSeed(Checks):
        def test_seed_two_supersteps_matches_native(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                seeded = self.assert_seeded_like_native(root, runtime, SEED, "two")
                self.assertEqual(seeded[0]["values"], {"total": 5, "steps": ["seed-one", "seed-two"], "note": "seeded"})
                self.assertEqual(seeded[-1]["parent_checkpoint_id"], None)
                self.assertEqual(seeded[0]["parent_checkpoint_id"], seeded[1]["checkpoint_id"])

        def test_seed_superstep_with_two_updates_matches_native(self):
            supersteps = [{"updates": [{"values": {"total": 5}, "as_node": "first"},
                                       {"values": {"total": 7, "note": "both"}, "as_node": "middle"}]}]
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                self.assert_seeded_like_native(root, runtime, supersteps, "pair")

        def test_seed_command_update_and_goto_matches_native(self):
            supersteps = [SEED[0], {"updates": [{"command": {"update": {"note": "routed"}, "goto": "last"}, "as_node": "first"}]}]
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                seeded = self.assert_seeded_like_native(root, runtime, supersteps, "command")
                self.assertEqual(seeded[0]["next"], ["middle", "last"])

        def test_following_run_continues_from_seeded_state_like_native(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                self.assert_seeded_like_native(root, runtime, SEED, "turn")
                oracle = asyncio.run(native_seed_oracle(root / "turn-native.sqlite3", SEED, then_input=True))
                status, frames = E.request(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle["output"]})
                self.assertEqual(E.counts(root), {name: oracle["calls"].count(name) for name in E.NODES})

        def test_failure_in_second_superstep_leaves_no_checkpoints(self):
            # The reducer refuses at superstep 2, after the SDK committed superstep 1 (natively it keeps it).
            failing = [SEED[0], {"updates": [{"values": {"total": "not-a-number"}, "as_node": "middle"}]}]
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                status, reply = seed(runtime, failing)
                self.assertEqual((status, reply), (422, {"error": "invalid_thread_seed"}))
                self.assert_no_checkpoints(root)
                self.assertEqual(E.counts(root), {name: 0 for name in E.NODES})
                # The thread is still empty, so a valid seed is accepted afterwards.
                self.assert_seeded_like_native(root, runtime, SEED, "after-failure")

        def test_C34_hard_kill_during_seed_can_leave_a_committed_superstep(self):
            source = E.SOURCE.replace('class State(TypedDict):', '''
from threading import Event

def gated_add(left, right):
    if right == 987654321:
        Path(__file__).with_name("second-step-entered").touch()
        Event().wait()
    return operator.add(left, right)

class State(TypedDict):''').replace('total: Annotated[int, operator.add]', 'total: Annotated[int, gated_add]')
            second = {'updates': [{'values': {'total': 987654321}, 'as_node': 'middle'}]}
            with S.project(source, E.GRAPHS) as root:
                with ThreadPoolExecutor(max_workers=1) as executor, S.child(root) as runtime:
                    self.ready_seed(runtime)
                    response = executor.submit(seed, runtime, [SEED[0], second])
                    entered = root / 'second-step-entered'
                    deadline = time.monotonic() + 10
                    while not entered.exists() and not response.done() and time.monotonic() < deadline:
                        time.sleep(0.01)
                    self.assertTrue(entered.exists(), 'the second superstep did not enter its reducer')
                    self.assertFalse(response.done())
                    committed = asyncio.run(history(root))
                    self.assertEqual(len(committed), 1)
                    self.assertEqual(committed[0]['values'], {'total': 5, 'steps': ['seed-one']})

                    # Kill only this fixture's child so the seed exception handler cannot unwind.
                    runtime.process.kill()
                    self.assertEqual(runtime.process.wait(timeout=5), -signal.SIGKILL)
                    with self.assertRaises(http.client.RemoteDisconnected):
                        response.result(timeout=5)

                with S.child(root) as restarted:
                    self.ready_seed(restarted)
                    status, listed = json_request(restarted, 'POST', 'threads/stable/history',
                                                  {'entryId': 'chosen', 'limit': 100})
                    self.assertEqual(status, 200, listed)
                    self.assertEqual(listed['checkpoints'], committed)
                self.assertEqual(E.counts(root), {name: 0 for name in E.NODES})

        def test_update_without_as_node_is_refused_without_writes(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                status, reply = seed(runtime, [{"updates": [{"values": {"total": 5}}]}])
                self.assertEqual((status, reply), (422, {"error": "invalid_thread_seed"}))
                for refused in ([{"updates": [{"values": {"unknown": 1}, "as_node": "first"}]}],
                                [{"updates": [{"values": {"total": 1}, "as_node": "missing"}]}],
                                [{"updates": [{"values": {"total": 1}, "as_node": "__copy__"}]}],
                                [{"updates": [{"values": {"total": 1}, "as_node": "__end__"}]}],
                                [{"updates": [{"command": {"resume": "x"}, "as_node": "first"}]}],
                                [{"updates": [{"command": {"goto": "missing"}, "as_node": "first"}]}],
                                [{"updates": [{"values": {"total": 1}, "command": {"goto": "last"}, "as_node": "first"}]}]):
                    self.assertEqual(seed(runtime, refused), (422, {"error": "invalid_thread_seed"}))
                self.assert_no_checkpoints(root)

        def test_seed_langgraph_docs_payload_matches_native(self):
            # Lens P1-2: LangGraph's documented seed payload (__input__ then __start__ supersteps) is accepted natively.
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                seeded = self.assert_seeded_like_native(root, runtime, DOCS_SEED, "docs")
                self.assertEqual(seeded[0]["values"], {"total": 5, "steps": ["seed-start", "seed-first"], "note": "seeded"})
                self.assertEqual(seeded[0]["next"], ["middle"])
                self.assertEqual(seeded[-1]["next"], ["__start__"])
                # A following plain turn continues from the seeded state exactly as natively.
                oracle = asyncio.run(native_seed_oracle(root / "docs-turn.sqlite3", DOCS_SEED, then_input=True))
                status, frames = E.request(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle["output"]})

        def test_seed_input_update_follows_native_rules(self):
            # Native: __input__ must be the only update of its superstep; its values are the graph INPUT.
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                for refused in ([{"updates": [{"values": {}, "as_node": "__input__"}, {"values": {"total": 1}, "as_node": "first"}]}],
                                [{"updates": [{"values": {"unknown": 1}, "as_node": "__input__"}]}],
                                [{"updates": [{"command": {"update": {"total": 1}}, "as_node": "__input__"}]}],
                                [{"updates": [{"values": {"unknown": 1}, "as_node": "__start__"}]}]):
                    self.assertEqual(seed(runtime, refused), (422, {"error": "invalid_thread_seed"}))
                self.assert_no_checkpoints(root)
                self.assert_seeded_like_native(root, runtime, [{"updates": [{"values": {"total": 3}, "as_node": "__input__"}]}], "input")

        def test_bounds_are_refused_before_any_write(self):
            one = {"values": {"total": 1}, "as_node": "first"}
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                for supersteps in ([], [{"updates": []}], [{"updates": [one]}] * 257, [{"updates": [one] * 129}],
                                   [{"updates": [one], "extra": 1}], "not-a-list"):
                    self.assertEqual(seed(runtime, supersteps), (400, {"error": "invalid_thread_seed_request"}))
                self.assertEqual(seed(runtime, [{"updates": [one]}] * 32)[0], 200)
                self.assertEqual(len(asyncio.run(history(root))), 32)

        def test_deeply_nested_body_is_a_request_error(self):
            # Review repair: RecursionError in body parsing is a 400 like the run route, not a dropped connection.
            # Deeper than the C JSON recursion limit, still well under the 1 MiB body bound.
            nested = '{"n":' * 100000 + '1' + '}' * 100000
            body = ('{"entryId":"chosen","supersteps":[{"updates":[{"as_node":"first","values":' + nested + '}]}]}').encode()
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
                try:
                    connection.request("POST", "/omega-bridge/v1/threads/stable/seed", body,
                                       {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
                    response = connection.getresponse()
                    self.assertEqual((response.status, json.loads(response.read())), (400, {"error": "invalid_thread_seed_request"}))
                finally:
                    connection.close()
                self.assert_no_checkpoints(root)

        def test_thread_with_state_is_refused_untouched(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                status, _ = E.request(runtime)
                self.assertEqual(status, 200)
                before = asyncio.run(E.persisted(root))
                self.assertEqual(seed(runtime, SEED), (409, {"error": "thread_not_empty"}))
                self.assertEqual(asyncio.run(E.persisted(root)), before)

    class ThreadSeedControls(Checks):
        def test_unseeded_plain_run_unchanged(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                status, frames = E.request(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["total"], 113)
                self.assertEqual(E.counts(root), {name: 1 for name in E.NODES})

        def test_unknown_thread_operation_still_refused(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready_seed(runtime)
                self.assertEqual(json_request(runtime, "POST", "threads/stable/unknown", {"entryId": "chosen"}),
                                 (400, {"error": "invalid_thread_operation"}))

    return ThreadSeed, ThreadSeedControls


def main():
    global E, S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    helper = Path(__file__).with_name("test_langgraph_state_edit.py")
    if hashlib.sha256(helper.read_bytes()).hexdigest() != STATE_EDIT_SHA256:
        raise RuntimeError("state_edit_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_seed_state_edit", helper)
    E = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(E)
    selection = helper.with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != E.SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_seed_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    E.S = S
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, oracle = S.Result(), {}, {}, None
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                oracle = asyncio.run(native_seed_oracle(root / "oracle.sqlite3", SEED, then_input=True))
            if (len(oracle["history"]) != 2 or oracle["history"][0]["values"]["total"] != 5
                    or oracle["calls"] != ["first", "middle", "last"] or oracle["output"]["total"] != 118):
                raise RuntimeError("native_seed_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-thread-seed-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "test_sha256": S.digest(__file__), "state_edit_helper_sha256": STATE_EDIT_SHA256,
              "native_seed_oracle": oracle,
              "scope": "installed Python child; deterministic real SDK; no Studio/deployment claim",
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
        print("SETUP_ERROR thread_seed_fixture", flush=True)
        raise SystemExit(2)
