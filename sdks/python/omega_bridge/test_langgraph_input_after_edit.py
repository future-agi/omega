"""The run after a state edit: on a finished thread its input is the next one, as in LangGraph; where a step is left, the edit goes on."""
import asyncio
import operator
import os
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Annotated, TypedDict

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from omega_bridge.adapters import langgraph as adapter


class State(TypedDict, total=False):
    said: Annotated[list, operator.add]


def build():
    from langgraph.graph import END, START, StateGraph

    builder = StateGraph(State)
    builder.add_node("one", lambda state: {"said": ["one"]})
    builder.add_node("two", lambda state: {"said": ["two"]})
    builder.add_edge(START, "one")
    builder.add_edge("one", "two")
    builder.add_edge("two", END)
    return builder


async def last(frames):
    frame = None
    async for frame in frames:
        pass
    return frame


class InputAfterEdit(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="lg-after-edit-")
        self.addCleanup(folder.cleanup)
        self.root, self.runs = folder.name, 0
        os.chmod(self.root, 0o700)
        self.graph = build().compile()

    def run_one(self, said, **extra):
        self.runs += 1
        state = {"threadId": "t", "runId": f"run-{self.runs}", "dataDir": self.root, "contentLane": True, **extra}
        frame = asyncio.run(last(adapter.run(self.graph, {"said": said} if said else {}, state)))
        self.assertEqual(frame["kind"], "final", frame)
        return frame["output"]["said"]

    def edit(self, said, **fields):
        return self.run_one(["not used"], resume={"__omega_command__": {"update": {"said": said}, **fields}})

    async def alone(self, saver_values):
        from langgraph.checkpoint.memory import InMemorySaver

        graph, config = build().compile(checkpointer=InMemorySaver()), {"configurable": {"thread_id": "t"}}
        for kind, said in saver_values:
            if kind == "run":
                await graph.ainvoke({"said": said}, config)
            else:
                await graph.aupdate_state(config, {"said": said})
        return (await graph.aget_state(config)).values["said"]

    def test_the_next_input_of_a_finished_thread_is_run_as_langgraph_does(self):
        self.run_one(["first"])
        self.assertEqual(self.edit(["noted"]), ["first", "one", "two", "noted"])
        self.assertEqual(self.run_one(["second"]), ["first", "one", "two", "noted", "second", "one", "two"])
        self.assertEqual(self.run_one(["third"])[-3:], ["third", "one", "two"])
        self.assertEqual(self.run_one([])[-1], "two")
        want = asyncio.run(self.alone([("run", ["first"]), ("edit", ["noted"]), ("run", ["second"])]))
        self.assertEqual(want, ["first", "one", "two", "noted", "second", "one", "two"])

    def test_two_edits_and_one_from_an_earlier_checkpoint_lose_no_input_either(self):
        self.run_one(["first"])
        rows = asyncio.run(adapter.native_history(self.graph, {"threadId": "t", "runId": "read", "dataDir": self.root, "contentLane": True}, limit=20))
        done = next(row["checkpoint_id"] for row in rows if not row["next"])
        self.run_one(["second"])
        self.edit(["a"])
        self.edit(["b"], checkpoint_id=done)
        self.assertEqual(self.run_one(["third"]), ["first", "one", "two", "b", "third", "one", "two"])

    def test_an_empty_run_after_an_edit_of_a_finished_thread_changes_nothing(self):
        self.run_one(["first"])
        edited = self.edit(["noted"])
        self.assertEqual(self.run_one([]), edited)
        self.assertEqual(self.run_one(["second"]), [*edited, "second", "one", "two"])

    def test_an_edit_that_leaves_a_step_is_continued_once_without_the_input(self):
        self.run_one(["first"])
        self.edit(["noted"], as_node="one")
        self.assertEqual(self.run_one(["second"]), ["first", "one", "two", "noted", "two"])
        self.assertEqual(self.run_one(["third"])[-3:], ["third", "one", "two"])


if __name__ == "__main__":
    unittest.main()
