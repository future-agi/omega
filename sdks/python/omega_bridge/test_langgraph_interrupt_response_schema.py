"""Interrupt `response_schema` reaches a marked bridge frame: real pinned SDK, SQLite and child.

A native `interrupt(value, response_schema=...)` keeps its JSON Schema on the pending `Interrupt`. A marked run
(`pauseMarker: true`) lists it as a top-level `responseSchemas: {<interrupt id>: <schema>}` sibling of `pause`
and `value`, only for ids that have one; the `{id, value}` entries stay byte-identical. The oracle is the SDK's
own pending `Interrupt.response_schema` read from the SQLite checkpoint (not adapter code) and, for a typed
schema, `pydantic.TypeAdapter(...).json_schema()`. No model or external network; no Studio claim.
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

HERE = Path(__file__).resolve().parent
import _pg_reads as PG

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None  # test_langgraph_selection helper
P = None  # test_langgraph_pause_marker helpers (sources, request, replay, database)
GRAPHS = {"chosen": "./selected.py:agent"}
DICT_SCHEMA = {"type": "object", "properties": {"approved": {"type": "boolean"}}, "required": ["approved"]}
SCHEMA_BYTES_MAX = 1048576  # Raised from 65536 by compose-3 slice 4 (1 MiB schemas).

MODEL_DEFS = '''from typing import Optional
from pydantic import BaseModel

class Address(BaseModel):
    city: str

class Answer(BaseModel):
    """A typed answer."""
    count: int
    note: Optional[str] = None
    address: Address
'''


def sources():
    header = P.HEADER
    single = lambda schema: header + f'''
SCHEMA = {schema}

def single(state):
    answer = interrupt({{"question": "Approve?"}}, response_schema=SCHEMA)
    return {{"total": 1, "steps": [answer]}}

builder.add_node("single", single)
builder.add_edge(START, "single")
builder.add_edge("single", END)
agent = builder.compile()
'''
    typed = header + MODEL_DEFS + '''
def single(state):
    answer = interrupt({"question": "Typed?"}, response_schema=Answer)
    return {"total": 1, "steps": [answer["count"] if isinstance(answer, dict) else answer.count]}

builder.add_node("single", single)
builder.add_edge(START, "single")
builder.add_edge("single", END)
agent = builder.compile()
'''
    parallel = header + '''
def ask(branch, schema):
    def node(state):
        answer = interrupt({"branch": branch}, response_schema=schema)
        return {"total": 1, "steps": [answer]}
    return node

builder.add_node("left", ask("left", {"type": "string"}))
builder.add_node("right", ask("right", None))
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
'''
    plain = header + '''
def single(state):
    answer = interrupt({"question": "Plain?"})
    return {"total": 1, "steps": [answer]}

builder.add_node("single", single)
builder.add_edge(START, "single")
builder.add_edge("single", END)
agent = builder.compile()
'''
    nested = header + '''
inner = StateGraph(State)

def inner_ask(state):
    answer = interrupt({"question": "Inner?"}, response_schema={"type": "integer"})
    return {"total": 1, "steps": [answer]}

inner.add_node("ask", inner_ask)
inner.add_edge(START, "ask")
inner.add_edge("ask", END)
builder.add_node("nested", inner.compile())
builder.add_edge(START, "nested")
builder.add_edge("nested", END)
agent = builder.compile()
'''
    replay = header + '''
def enabled():
    return Path(__file__).with_name("enable-pause").exists()

def before(state):
    return {"total": 1, "steps": ["before"]}

def gate(state):
    answer = interrupt({"question": "Replay approval?"}, response_schema={"type": "string"}) if enabled() else "seed"
    return {"total": 1, "steps": [answer]}

builder.add_node("before", before)
builder.add_node("gate", gate)
builder.add_edge(START, "before")
builder.add_edge("before", "gate")
builder.add_edge("gate", END)
agent = builder.compile()
'''
    return single, typed, parallel, plain, nested, replay


async def native_schemas(root):
    """{interrupt id: response_schema} for every pending interrupt, from the SDK's own SQLite pending writes."""
    async with P.opened(root) as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        if saved is None:
            raise AssertionError("adapter_checkpoint_missing")
        return {pause.id: pause.response_schema for _, channel, pauses in saved.pending_writes
                if channel == "__interrupt__" for pause in pauses}


def typed_schema():
    from pydantic import TypeAdapter

    import types

    module = types.ModuleType("_response_schema_oracle")
    sys.modules[module.__name__] = module
    exec(MODEL_DEFS, module.__dict__)
    return TypeAdapter(module.Answer).json_schema()


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def cases():
    single, typed, parallel, plain, nested, replay = sources()

    class Helpers(S.Assertions):
        def turn(self, runtime, resume=None, kind="interrupt", **fields):
            status, frames = P.request(runtime, resume, **fields)
            self.assertEqual(status, 200)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return self.terminal(frames, kind)

    class ResponseSchema(Helpers):
        def test_dict_schema_reaches_marked_frame_as_the_sdk_has_it(self):
            with S.project(single(repr(DICT_SCHEMA)), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime, pauseMarker=True)
                native = asyncio.run(native_schemas(root))
                self.assertEqual(native, {terminal["value"][0]["id"]: DICT_SCHEMA})
                self.assertEqual(terminal.get("responseSchemas"), native)
                self.assertEqual(set(terminal), {"kind", "pause", "value", "responseSchemas"})
                self.assertEqual(set(terminal["value"][0]), {"id", "value"})

        def test_typed_schema_equals_the_sdk_json_schema(self):
            expected = typed_schema()
            self.assertIn("$defs", expected)
            with S.project(typed, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime, pauseMarker=True)
                native = asyncio.run(native_schemas(root))
                self.assertEqual(native, {terminal["value"][0]["id"]: expected})
                self.assertEqual(terminal.get("responseSchemas"), native)

        def test_parallel_interrupts_list_only_ids_that_have_a_schema(self):
            with S.project(parallel, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime, pauseMarker=True)
                ids = {item["value"]["branch"]: item["id"] for item in terminal["value"]}
                self.assertEqual(terminal.get("responseSchemas"), {ids["left"]: {"type": "string"}})

        def test_oversize_or_non_json_schema_is_omitted_and_the_pause_works(self):
            big = {"type": "string", "description": "x" * (SCHEMA_BYTES_MAX + 10)}
            for schema in (repr(big), '{"type": "string", "enum": {1, 2}}'):
                with S.project(single(schema), GRAPHS) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    terminal = self.turn(runtime, pauseMarker=True)
                    self.assertEqual(set(terminal), {"kind", "pause", "value"})
                    self.assertEqual(terminal["value"][0]["value"], {"question": "Approve?"})
                    final = self.turn(runtime, "yes", "final", pauseMarker=True)
                    self.assertEqual(final["output"], {"total": 3, "steps": ["input", "yes"]})

        def test_invalid_typed_resume_errors_then_the_same_interrupt_resumes(self):
            with S.project(typed, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, pauseMarker=True)
                status, frames = P.request(runtime, {"count": "not-a-number", "address": {"city": "A"}}, pauseMarker=True)
                self.assertEqual(status, 200)
                self.assertEqual(frames[-1]["kind"], "error")
                self.assertFalse(list(root.rglob("interrupt-refused.json")), "an invalid answer must not refuse the interrupt")
                final = self.turn(runtime, {"count": 7, "address": {"city": "A"}}, "final", pauseMarker=True)
                self.assertEqual(final["output"], {"total": 3, "steps": ["input", 7]})

        def test_declared_subgraph_pause_carries_the_schema(self):
            with S.project(nested, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime, pauseMarker=True)
                native = asyncio.run(native_schemas(root))
                self.assertEqual(list(native.values()), [{"type": "integer"}])
                self.assertEqual(terminal.get("responseSchemas"), {terminal["value"][0]["id"]: {"type": "integer"}})

        def test_replayed_pause_carries_the_schema(self):
            with S.project(replay, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, kind="final")
                checkpoint = asyncio.run(P.checkpoint_before(root, "gate"))
                (root / "enable-pause").touch()
                status, frames = P.replay(runtime, checkpoint, pauseMarker=True)
                self.assertEqual(status, 200)
                terminal = self.terminal(frames, "interrupt")
                self.assertEqual(terminal.get("responseSchemas"), {terminal["value"][0]["id"]: {"type": "string"}})

    class ResponseSchemaControls(Helpers):
        def test_no_schema_means_no_key_and_todays_marked_frame(self):
            with S.project(plain, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime, pauseMarker=True)
                self.assertEqual(set(terminal), {"kind", "pause", "value"})
                self.assertEqual(terminal["value"], [{"id": terminal["value"][0]["id"], "value": {"question": "Plain?"}}])

        def test_unmarked_request_keeps_todays_frame_even_with_a_schema(self):
            with S.project(single(repr(DICT_SCHEMA)), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime), {"kind": "interrupt", "value": {"question": "Approve?"}})

    return ResponseSchema, ResponseSchemaControls


def main():
    global S, P
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    S = load("_response_schema_selection", selection)
    P = load("_response_schema_pause_marker", HERE / "test_langgraph_pause_marker.py")
    P.S = S
    PG.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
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
    record = {"schema": "langgraph-interrupt-response-schema-tests/1", "cases": result.rows,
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
        print("SETUP_ERROR response_schema_fixture", flush=True)
        raise SystemExit(2)
