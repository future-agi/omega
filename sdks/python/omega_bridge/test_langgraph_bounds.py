"""Bridge bounds: large schemas, large nested graph pictures and large thread seeds, against the pinned SDK.

Schemas up to SCHEMA_BYTES_MAX (1 MiB compact JSON) are advertised and equal the SDK's own; a larger one is still
omitted by name. A nested picture counts against a 2048-node / 8192-edge whole picture (the root graph alone keeps
its 256 / 1024 bound). A thread seed takes up to 256 supersteps of up to 128 updates each, equal to a native
abulk_update_state, atomically; one over those bounds is refused as before. Real SDK, SQLite and child; no model.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import importlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import _pg_reads as P  # noqa: E402
S = E = T = None
GRAPHS = {"chosen": "./selected.py:agent"}


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def big_schema_source(fields):
    body = "\n".join("    field_%d_%s: int" % (index, "x" * 40) for index in range(fields))
    return ('from typing import TypedDict\nfrom langgraph.graph import StateGraph, START, END\n\n'
            'class State(TypedDict):\n    total: int\n' + body + '\n\n'
            'def step(state):\n    return {"total": 1}\n\n'
            'builder = StateGraph(State)\nbuilder.add_node("step", step)\nbuilder.add_edge(START, "step")\n'
            'builder.add_edge("step", END)\nagent = builder.compile()\n')


def deep_fan_source(width):
    """outer -> middle -> inner, each also a fan of `width` nodes: three levels of pictures, well over 256 nodes in all."""
    def fan(name):
        return ('%s = StateGraph(State)\nfor i in range(%d):\n    %s.add_node("f" + str(i), work)\n'
                '    %s.add_edge(START, "f" + str(i))\n    %s.add_edge("f" + str(i), END)\n' % (name, width, name, name, name))
    return ('from typing import TypedDict\nfrom langgraph.graph import StateGraph, START, END\n\n'
            'class State(TypedDict):\n    total: int\n\n'
            'def work(state):\n    return state\n\n' + fan("inner") +
            fan("middle") +
            'middle.add_node("inner", inner.compile())\nmiddle.add_edge(START, "inner")\nmiddle.add_edge("inner", END)\n' + fan("outer") +
            'outer.add_node("middle", middle.compile())\nouter.add_edge(START, "middle")\nouter.add_edge("middle", END)\n'
            'agent = outer.compile()\n')


def group_ids(groups):
    return [(group["id"], len(group["nodes"]), group_ids(group.get("groups", []))) for group in groups]


def cases():
    class Bounds(S.Assertions):
        def test_a_200_kib_schema_is_advertised_and_equals_the_sdk_schema(self):
            with S.project(big_schema_source(1100), GRAPHS):
                module = importlib.import_module("selected")
                native = module.agent.get_output_jsonschema()
                size = len(json.dumps(native, separators=(",", ":"), ensure_ascii=False).encode())
                self.assertTrue(150_000 < size < 400_000, size)
                schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertIsNotNone(schemas)
                self.assertEqual(schemas["output"], native)
                self.assertEqual(schemas["state"]["properties"].keys(), module.agent.get_input_jsonschema()["properties"].keys())

        def test_a_schema_over_the_new_bound_is_still_omitted_by_name(self):
            with S.project(big_schema_source(14000), GRAPHS):
                module = importlib.import_module("selected")
                self.assertGreater(len(json.dumps(module.agent.get_output_jsonschema(), separators=(",", ":")).encode()), 1_048_576)
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertIsNotNone(schemas)
                self.assertNotIn("output", schemas)
                self.assertIn("output schema not advertised", stderr.getvalue())

        def test_a_three_level_nested_picture_over_256_nodes_is_present(self):
            with S.project(deep_fan_source(200), GRAPHS):
                module = importlib.import_module("selected")
                graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                self.assertIsNotNone(graph)
                self.assertIn("groups", graph)
                self.assertEqual(group_ids(graph["groups"]), [("middle", 203, [("middle:inner", 202, [])])])

    class Seeds(S.Assertions):
        def check_seed(self, supersteps, oracle_name):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, reply = T.seed(runtime, supersteps)
                self.assertEqual(status, 200, reply)
                oracle = asyncio.run(T.native_seed_oracle(root / (oracle_name + ".sqlite3"), supersteps))
                seeded = asyncio.run(E.history(root))
                self.assertEqual(E.history_shape(seeded), E.history_shape(oracle["history"]))
                self.assertEqual(len(seeded), len(supersteps))
                self.assertEqual(reply["checkpointId"], seeded[0]["checkpoint_id"])
                self.assertEqual(E.counts(root), {name: 0 for name in E.NODES})

        def test_seed_of_100_supersteps_matches_native(self):
            steps = [{"updates": [{"values": {"total": 1, "steps": ["s%d" % index]}, "as_node": "first"}]} for index in range(100)]
            self.check_seed(steps, "hundred")

        def test_seed_of_a_superstep_with_50_updates_matches_native(self):
            names = ("first", "middle", "last")
            steps = [{"updates": [{"values": {"total": 1}, "as_node": names[index % 3]} for index in range(50)]}]
            self.check_seed(steps, "fifty")

        def test_seed_of_128_updates_over_1_mib_matches_native(self):
            # Past the old 1 MiB body refusal, within the sized cap: the 128-update bound is reachable.
            steps = [{"updates": [{"values": {"total": 1, "steps": ["u%d-" % index + "x" * 12000]}, "as_node": "first"} for index in range(128)]}]
            self.assertGreater(len(json.dumps({"entryId": "chosen", "supersteps": steps})), 1048576)
            self.check_seed(steps, "bigbody")

        def test_seed_body_over_the_cap_is_413_and_writes_nothing(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
                try:
                    # Declares a body over the 64 MiB cap and sends none: the refusal must come before any read.
                    connection.putrequest("POST", "/omega-bridge/v1/threads/stable/seed")
                    for name, value in (("Authorization", "Bearer " + runtime.token), ("Content-Type", "application/json"),
                                        ("Content-Length", str(64 * 1048576 + 1))):
                        connection.putheader(name, value)
                    connection.endheaders()
                    response = connection.getresponse()
                    self.assertEqual((response.status, json.loads(response.read())), (413, {"error": "thread_seed_too_large"}))
                finally:
                    connection.close()
                self.assertEqual(asyncio.run(E.history(root)), [])

        def test_failure_after_100_supersteps_writes_nothing(self):
            steps = [{"updates": [{"values": {"total": 1}, "as_node": "first"}]} for _ in range(100)]
            steps.append({"updates": [{"values": {"total": "not-a-number"}, "as_node": "middle"}]})
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(T.seed(runtime, steps), (422, {"error": "invalid_thread_seed"}))
                self.assertEqual(asyncio.run(E.history(root)), [])
                rows, markers = asyncio.run(E.persisted(root, "stable"))
                self.assertEqual(rows, [])

        def test_seed_over_the_new_bounds_is_refused_as_before(self):
            one = {"updates": [{"values": {"total": 1}, "as_node": "first"}]}
            many = {"updates": [{"values": {"total": 1}, "as_node": "first"}] * 129}
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for refused in ([one] * 257, [many]):
                    self.assertEqual(T.seed(runtime, refused), (400, {"error": "invalid_thread_seed_request"}))
                self.assertEqual(asyncio.run(E.history(root)), [])

    return Bounds, Seeds


def main():
    global S, E, T
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    S = load("_bounds_selection", HERE / "test_langgraph_selection.py")
    E = load("_bounds_state_edit", HERE / "test_langgraph_state_edit.py")
    E.S = S
    T = load("_bounds_thread_seed", HERE / "test_langgraph_thread_seed.py")
    T.E, T.S = E, S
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
    record = {"schema": "langgraph-bounds-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
