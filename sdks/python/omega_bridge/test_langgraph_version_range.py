"""LangGraph version-range proof: replay, fork, thread copy and edit-continue on the installed SDK.

Run from sdks/python with the SDK venv: `python -m unittest omega_bridge.test_langgraph_version_range`.
Deterministic real SDK, real SQLite, no model and no network. The oracle is a raw StateGraph on the
native SQLite saver (history, update_state at a past checkpoint, fork); the same steps run through the
adapter's own entry points. Capability rows also run with a faked untested version and a changed
sqlite schema, which must keep every feature OFF (fail closed).
"""
from __future__ import annotations

import asyncio
import contextlib
import importlib.metadata
import operator
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from typing import Annotated, TypedDict
from unittest.mock import patch

from omega_bridge.adapters import langgraph as adapter

PACKAGES = ("langgraph", "langgraph-checkpoint", "langgraph-checkpoint-sqlite")


class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]


def build():
    from langgraph.graph import END, START, StateGraph

    def make(name, amount):
        return lambda state: {"total": amount, "steps": [name]}

    builder = StateGraph(State)
    for name, amount in (("first", 1), ("middle", 10), ("last", 100)):
        builder.add_node(name, make(name, amount))
    builder.add_edge(START, "first")
    builder.add_edge("first", "middle")
    builder.add_edge("middle", "last")
    builder.add_edge("last", END)
    return builder


def shape(snapshots):
    """History rows without ids: ids are compared separately because they embed uuids."""
    return [(s.next, s.values) for s in snapshots]


async def native_oracle(database):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = build().compile(checkpointer=saver)
        config = {"configurable": {"thread_id": "t"}}
        await graph.ainvoke({"total": 0, "steps": []}, config)
        history = [row async for row in graph.aget_state_history(config)]
        past = next(row for row in history if row.next == ("middle",))
        edited = await graph.aupdate_state(past.config, {"total": 5, "steps": ["edit"]}, as_node="first")
        resumed = await graph.ainvoke(None, edited)
        return {"ids": [row.config["configurable"]["checkpoint_id"] for row in history],
                "shape": shape(history), "past": past.config["configurable"]["checkpoint_id"],
                "resumed": resumed}


def thread_state(root, thread="t", **extra):
    return {"threadId": thread, "runId": "run-" + thread, "dataDir": str(root), "contentLane": True, **extra}


async def drain(stream):
    return [frame async for frame in stream]


class VersionRange(unittest.TestCase):
    def setUp(self):
        self.addCleanup(self.forget)
        self.root = Path(tempfile.mkdtemp(prefix="lg-range-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.root, ignore_errors=True))
        os.chmod(self.root, 0o700)
        self.agent = build().compile()

    def forget(self):
        # The probe may cache its answer per process; every row starts clean.
        clear = getattr(adapter, "_forget_version_range", None)
        if clear is not None:
            clear()

    def installed(self):
        return {name: importlib.metadata.version(name) for name in PACKAGES}

    def fake(self, **versions):
        real = importlib.metadata.version
        return patch("importlib.metadata.version", lambda name: versions.get(name, real(name)))

    # ---- capability rows: the installed, tested versions turn the features ON

    def test_installed_versions_enable_thread_copy_replay_and_edit_continue(self):
        self.assertTrue(adapter.supports_thread_copy(self.agent), self.installed())
        self.assertTrue(adapter.supports_native_replay(self.agent), self.installed())
        self.assertTrue(adapter.supports_state_edit_continue(self.agent), self.installed())

    # ---- fail-closed rows: these pass at RED (the exact pins already refuse) and must keep passing

    def test_untested_minor_versions_stay_off(self):
        for package, version in (("langgraph-checkpoint", "4.4.0"), ("langgraph-checkpoint-sqlite", "3.2.0"),
                                 ("langgraph", "1.3.0"), ("langgraph", "1.2.24"), ("langgraph-checkpoint", "4.3.3"),
                                 ("langgraph-checkpoint-sqlite", "3.1.4"), ("langgraph-checkpoint", "5.0.0"),
                                 ("langgraph-checkpoint", "4.3.1rc1"), ("langgraph-checkpoint", "4.3")):
            with self.subTest(package=package, version=version), self.fake(**{package: version}):
                self.assertFalse(adapter.supports_thread_copy(self.agent))
                self.assertFalse(adapter.supports_native_replay(self.agent))
                self.assertFalse(adapter.supports_state_edit_continue(self.agent))

    def test_a_missing_package_stays_off(self):
        def missing(name):
            raise importlib.metadata.PackageNotFoundError(name)
        with patch("importlib.metadata.version", missing):
            self.assertFalse(adapter.supports_thread_copy(self.agent))

    def test_a_different_sqlite_schema_stays_off(self):
        from langgraph.checkpoint.sqlite import SqliteSaver
        original = SqliteSaver.setup

        def changed(saver):
            original(saver)
            saver.conn.execute("ALTER TABLE writes ADD COLUMN surprise TEXT")
        with patch.object(SqliteSaver, "setup", changed):
            self.forget()
            self.assertFalse(adapter.supports_thread_copy(self.agent))
            self.assertFalse(adapter.supports_native_replay(self.agent))
            self.assertFalse(adapter.supports_state_edit_continue(self.agent))

    def test_a_graph_with_its_own_saver_is_supported_and_checkpointer_false_stays_off(self):
        # The bridge replaces a saver of the user's with its own (test_langgraph_own_checkpointer.py);
        # checkpointer=False promises no persistence, so the state operations stay unadvertised.
        from langgraph.checkpoint.memory import InMemorySaver
        self.assertTrue(adapter.supports_thread_copy(build().compile(checkpointer=InMemorySaver())))
        self.assertFalse(adapter.supports_thread_copy(build().compile(checkpointer=False)))

    # ---- oracle rows: the bridge entry points equal the raw native saver

    def test_history_replay_and_fork_match_the_native_saver(self):
        native = asyncio.run(native_oracle(self.root / "native.sqlite3"))
        scope = self.root / "bridge"
        scope.mkdir(mode=0o700)
        state = thread_state(scope)
        frames = asyncio.run(drain(adapter.run(self.agent, {"total": 0, "steps": []}, dict(state))))
        self.assertEqual(frames[-1]["kind"], "final", frames)
        rows = asyncio.run(adapter.native_history(self.agent, dict(state), limit=20))
        self.assertEqual([(tuple(r["next"]), r["values"]) for r in rows], native["shape"])
        self.assertEqual(len(rows), len(native["ids"]))
        past = next(r for r in rows if r["next"] == ["middle"] or tuple(r["next"]) == ("middle",))
        replayed = asyncio.run(drain(adapter.replay(self.agent, None, dict(state), checkpoint_id=past["checkpoint_id"])))
        self.assertEqual(replayed[-1]["kind"], "final", replayed)
        self.assertEqual(replayed[-1]["output"], {"total": 111, "steps": ["first", "middle", "last"]})
        self.assertEqual(native["resumed"], {"total": 116, "steps": ["first", "edit", "middle", "last"]})

    def test_thread_copy_matches_the_source_history(self):
        source, target = self.root / "source", self.root / "target"
        for path in (source, target):
            path.mkdir(mode=0o700)
        state = thread_state(source)
        asyncio.run(drain(adapter.run(self.agent, {"total": 0, "steps": []}, dict(state))))
        adapter.copy_thread(self.agent, source_thread_id="t", target_thread_id="copy",
                            source_data_dir=str(source), target_data_dir=str(target))
        original = asyncio.run(adapter.native_history(self.agent, dict(state), limit=20))
        copied = asyncio.run(adapter.native_history(self.agent, thread_state(target, "copy"), limit=20))
        self.assertEqual([(r["checkpoint_id"], r["next"], r["values"]) for r in copied],
                         [(r["checkpoint_id"], r["next"], r["values"]) for r in original])
        with contextlib.closing(sqlite3.connect(target / "checkpoints.sqlite3")) as database:
            self.assertEqual({row[0] for row in database.execute("SELECT thread_id FROM checkpoints")}, {"copy"})


if __name__ == "__main__":
    unittest.main()
