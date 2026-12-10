"""Cloud-only custom-stream tests; real pinned SDK/SQLite/child, no model.

Use the interrupt suite's CLI and installed-product bindings. Only loopback child
HTTP is used; no provider/network calls. This is not Studio activation proof.
Custom names are contract-validated, not assigned an undocumented adapter name.
The 8 KiB/16-frame bounds apply to these tiny fixtures, not the wire protocol.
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

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
OUTPUT = {"total": 4, "steps": ["input", "step", "finish"]}
TEXT = "deterministic message without a model"
PAYLOAD_LINE = 'PAYLOADS = [{"progress": 1}, {"progress": 1}]'
SOURCE = '''from typing import Annotated, TypedDict
import operator
from langgraph.config import get_stream_writer
from langgraph.graph import StateGraph, START, END

EMIT_CUSTOM = True
PAYLOADS = [{"progress": 1}, {"progress": 1}]

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def step(state):
    if EMIT_CUSTOM:
        writer = get_stream_writer()
        for payload in PAYLOADS:
            writer(payload)
    return {"total": 1, "steps": ["step"]}

def finish(state):
    return {"total": 1, "steps": ["finish"]}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_node("finish", finish)
builder.add_edge(START, "step")
builder.add_edge("step", "finish")
builder.add_edge("finish", END)
agent = builder.compile()
'''
MESSAGE_SOURCE = SOURCE.replace(
    "from langgraph.config import get_stream_writer",
    "from langgraph.config import get_stream_writer\nfrom langchain_core.messages import AIMessage",
).replace(
    "class State(TypedDict):", "class State(TypedDict):\n    messages: list",
).replace(
    'return {"total": 1, "steps": ["step"]}',
    'return {"total": 1, "steps": ["step"], "messages": '
    '[AIMessage(content=' + repr(TEXT) + ', id="custom-stream-message")]}',
)


def without_writer(source):
    return source.replace("EMIT_CUSTOM = True", "EMIT_CUSTOM = False")


async def native_oracle():
    """Independent real-SDK prerequisite: duplicate delivery and observable order."""
    from langgraph.config import get_stream_writer
    from langgraph.graph import StateGraph, START, END

    for payloads in (({"progress": 1}, {"progress": 1}),
                     ({"progress": 1}, {"progress": 2})):
        def step(state):
            writer = get_stream_writer()
            for payload in payloads:
                writer(payload)
            return {"total": 1, "steps": ["step"]}

        graph = StateGraph(S.OracleState)
        graph.add_node("step", step)
        graph.add_node("finish", lambda state: {"total": 1, "steps": ["finish"]})
        graph.add_edge(START, "step")
        graph.add_edge("step", "finish")
        graph.add_edge("finish", END)
        custom, values = [], []
        async for mode, value in graph.compile().astream(
            S.INPUT, stream_mode=["messages", "updates", "values", "custom"], version="v1"
        ):
            if mode == "custom":
                custom.append(value)
            elif mode == "values":
                values.append(value)
        if custom != list(payloads) or not values or values[-1] != OUTPUT:
            raise RuntimeError("native_custom_stream_unavailable")


def cases():
    class Checks(S.Assertions):
        def run_source(self, source):
            with S.project(source, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = S.request(runtime, "chosen")
                self.assertEqual(status, 200)
            self.assertTrue(frames)
            self.assertLessEqual(len(frames), 16, "fixture_frame_count_bound")
            try:
                encoded = json.dumps(frames, allow_nan=False).encode("utf-8")
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)
            except (KeyError, TypeError, ValueError):
                self.fail("bridge_frames_violate_strict_json_or_frame_contract")
            self.assertLessEqual(len(encoded), 8192, "fixture_json_size_bound")
            return frames

        def updates(self, frames):
            self.assertEqual([f for f in frames if f["kind"] == "update"], [
                {"kind": "update", "node": "step", "data": {"event": "graph_update"}},
                {"kind": "update", "node": "finish", "data": {"event": "graph_update"}},
            ])

    class CustomStream(Checks):
        def test_advertises_custom_stream(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                entry = self.ready(runtime, ["chosen"])[0]
                self.assertIn("message", entry["streams"])
                self.assertIn("custom", entry["streams"])

        def test_writer_custom_frames_keep_duplicates_order_and_final(self):
            # Identical payloads detect deduplication; distinct payloads detect reversal.
            for payloads in ([{"progress": 1}, {"progress": 1}],
                             [{"progress": 1}, {"progress": 2}]):
                source = SOURCE.replace(PAYLOAD_LINE, "PAYLOADS = " + repr(payloads))
                frames = self.run_source(source)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                custom = [(index, f) for index, f in enumerate(frames) if f["kind"] == "custom"]
                # Canonical JSON also rejects numeric-to-boolean/string coercion.
                self.assertEqual(json.dumps([f["data"] for _, f in custom], sort_keys=True, allow_nan=False),
                                 json.dumps(payloads, sort_keys=True, allow_nan=False))
                self.assertEqual(len(custom), 2)
                self.assertTrue(all(index < len(frames) - 1 for index, _ in custom))
                # run_source validates each nonblank <=120-character name and its data.

    class Controls(Checks):
        def test_final_output_matches_same_graph_without_writer(self):
            with_writer = self.run_source(SOURCE)
            without = self.run_source(without_writer(SOURCE))
            self.assertEqual(self.terminal(with_writer), self.terminal(without))
            self.assertEqual(self.terminal(with_writer), {"kind": "final", "output": OUTPUT})

        def test_no_writer_has_no_custom_and_keeps_updates_values(self):
            frames = self.run_source(without_writer(SOURCE))
            self.assertFalse(any(f["kind"] == "custom" for f in frames))
            self.updates(frames)
            self.assertEqual([f["kind"] for f in frames], ["update", "update", "final"])
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})

        def test_messages_updates_values_unchanged_with_writer(self):
            with_writer = self.run_source(MESSAGE_SOURCE)
            without = self.run_source(without_writer(MESSAGE_SOURCE))
            self.assertFalse(any(f["kind"] == "custom" for f in without))
            self.assertEqual([f for f in with_writer if f["kind"] != "custom"], without)
            for frames in (with_writer, without):
                self.assertEqual([f for f in frames if f["kind"] == "message"],
                                 [{"kind": "message", "text": TEXT}])
                self.updates(frames)
                final = self.terminal(frames)["output"]
                self.assertEqual({key: final[key] for key in OUTPUT}, OUTPUT)
                self.assertEqual(len(final["messages"]), 1)
                self.assertEqual(final["messages"][0]["content"], TEXT)
                self.assertEqual(final["messages"][0]["id"], "custom-stream-message")
                self.assertTrue(all(f["kind"] in {"message", "update", "custom", "final"}
                                    for f in frames))

        def test_non_json_custom_payload_is_refused_or_dropped(self):
            # Registry forbids NaN/set. Bootstrap maps a rejected frame to adapter_failed;
            # an adapter may instead drop it. Neither path may stringify/coerce it.
            for expression in ("float('nan')", "{1, 2}"):
                source = SOURCE.replace(PAYLOAD_LINE, "PAYLOADS = [" + expression + "]")
                frames = self.run_source(source)
                self.assertFalse(any(f["kind"] == "custom" for f in frames))
                if frames[-1]["kind"] == "error":
                    self.assertEqual(self.terminal(frames, "error")["code"], "adapter_failed")
                else:
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})

        def test_registry_requires_named_strict_json_custom_data(self):
            frame = {"kind": "custom", "name": "progress", "data": {"progress": 1}}
            self.assertEqual(S.REGISTRY.validate_frame(frame),
                             ("custom", {"name": "progress", "data": {"progress": 1}}))
            for invalid in (
                {"kind": "custom", "data": 1},
                {"kind": "custom", "name": "progress"},
                {**frame, "name": " "},
                {**frame, "name": "x" * 121},
                {**frame, "data": float("nan")},
                {**frame, "data": {1, 2}},
            ):
                with self.assertRaises((KeyError, TypeError, ValueError)):
                    S.REGISTRY.validate_frame(invalid)

    return CustomStream, Controls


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
    spec = importlib.util.spec_from_file_location("_custom_stream_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            asyncio.run(native_oracle())
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [r["id"] for r in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-custom-stream-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child only; deterministic real SDK; no Studio or deployment claim",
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
        print("SETUP_ERROR custom_stream_fixture", flush=True)
        raise SystemExit(2)
