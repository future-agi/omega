"""LangGraph twin of a state write that names a subgraph namespace and no checkpoint id.

Runs real LangGraph (the pinned fixture venv: scripts/python-fixtures/setup-venvs.sh <dir> langgraph-python), no model,
no network. A child that finished (no next step) accepts the write, and Continue runs the parent's next node; this is
what the Studio server answers for the same shape. Skipped when langgraph is not importable.
"""
from __future__ import annotations

import asyncio
import importlib.util
import unittest
from typing import Annotated, TypedDict
import operator

HAS_LANGGRAPH = importlib.util.find_spec("langgraph") is not None


class State(TypedDict, total=False):
    note: str
    trace: Annotated[list, operator.add]


def build(child_waits: bool):
    from langgraph.checkpoint.memory import InMemorySaver
    from langgraph.graph import END, START, StateGraph

    child = StateGraph(State)
    child.add_node("in", lambda s: {"trace": ["in"]})
    child.add_node("out", lambda s: {"trace": ["out"]})
    child.add_edge(START, "in")
    child.add_edge("in", "out")
    child.add_edge("out", END)
    parent = StateGraph(State)
    parent.add_node("mid", child.compile(interrupt_before=["out"] if child_waits else None))
    parent.add_node("z", lambda s: {"trace": ["z"]})
    parent.add_edge(START, "mid")
    parent.add_edge("mid", "z")
    parent.add_edge("z", END)
    return parent.compile(checkpointer=InMemorySaver(), interrupt_before=None if child_waits else ["z"])


@unittest.skipUnless(HAS_LANGGRAPH, "langgraph is not installed")
class NamespaceWriteWithoutId(unittest.TestCase):
    def test_finished_child_accepts_the_write_and_continue_runs_the_parents_next_node(self):
        async def run():
            graph = build(child_waits=False)
            root = {"configurable": {"thread_id": "t"}}
            await graph.ainvoke({}, root)
            self.assertEqual((await graph.aget_state(root)).next, ("z",))
            written = await graph.aupdate_state(
                {"configurable": {"thread_id": "t", "checkpoint_ns": "mid"}}, {"note": "edited"}, as_node="out")
            self.assertEqual(written["configurable"]["checkpoint_ns"], "mid")
            self.assertTrue(written["configurable"]["checkpoint_id"])
            await graph.ainvoke(None, root)
            final = await graph.aget_state(root)
            self.assertEqual(final.next, ())
            self.assertEqual(final.values["trace"][-1], "z")
        asyncio.run(run())

    def test_waiting_child_accepts_the_write_at_its_newest_checkpoint(self):
        async def run():
            graph = build(child_waits=True)
            root = {"configurable": {"thread_id": "t"}}
            await graph.ainvoke({}, root)
            written = await graph.aupdate_state(
                {"configurable": {"thread_id": "t", "checkpoint_ns": "mid"}}, {"note": "edited"}, as_node="in")
            self.assertEqual(written["configurable"]["checkpoint_ns"], "mid")
            self.assertTrue(written["configurable"]["checkpoint_id"])
        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
