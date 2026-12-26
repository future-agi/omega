"""The run after a state edit: an input is always run, as in LangGraph; an empty one, or None, goes on with the edit."""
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


def build(asks=False):
    from langgraph.graph import END, START, StateGraph
    from langgraph.types import interrupt

    builder = StateGraph(State)
    builder.add_node("one", lambda state: {"said": ["one"]})
    builder.add_node("two", (lambda state: {"said": ["two:" + interrupt("go on?")]}) if asks else (lambda state: {"said": ["two"]}))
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
        self.graph, self.waits, self.thread = build().compile(), False, "t"

    def run_one(self, said, **extra):
        self.runs += 1
        state = {"threadId": self.thread, "runId": f"run-{self.runs}", "dataDir": self.root, "contentLane": True, **extra}
        frame = asyncio.run(last(adapter.run(self.graph, {"said": said} if said else said if said is None else {}, state)))
        self.assertEqual(frame["kind"], "interrupt" if self.waits else "final", frame)
        return self.said() if self.waits else frame["output"]["said"]

    def said(self):
        [head] = asyncio.run(adapter.native_thread_states(self.graph, {"threadId": self.thread, "runId": "read", "dataDir": self.root, "contentLane": True}, limit=1))
        return head["values"]["said"]

    def edit(self, said, **fields):
        waits, self.waits = self.waits, False
        try:
            return self.run_one(["not used"], resume={"__omega_command__": {"update": {"said": said}, **fields}})
        finally:
            self.waits = waits

    async def alone(self, saver_values, asks=False):
        from langgraph.checkpoint.memory import InMemorySaver

        graph, config = build(asks).compile(checkpointer=InMemorySaver()), {"configurable": {"thread_id": "t"}}
        for kind, said, *node in saver_values:
            if kind == "run":
                await graph.ainvoke(None if said is None else {"said": said}, config)
            elif kind == "back":
                rows = [row async for row in graph.aget_state_history(config)]
                await graph.aupdate_state(next(row.config for row in rows if row.next == ("two",)), {"said": said})
            else:
                await graph.aupdate_state(config, {"said": said}, as_node=node[0] if node else None)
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

    def same_as_alone(self, steps, asks=False):
        """The steps through the bridge and through LangGraph alone end in the same state; answers that state."""
        self.runs += 100
        with tempfile.TemporaryDirectory(prefix="lg-after-edit-") as folder:
            os.chmod(folder, 0o700)
            self.root, self.graph, self.waits = folder, build(asks).compile(), asks
            for kind, said, *node in steps:
                if kind == "run":
                    self.run_one(said)
                elif kind == "back":
                    rows = asyncio.run(adapter.native_history(self.graph, {"threadId": "t", "runId": "read", "dataDir": folder, "contentLane": True}, limit=20))
                    self.edit(said, checkpoint_id=next(row["checkpoint_id"] for row in rows if list(row["next"]) == ["two"]))
                else:
                    self.edit(said, **({"as_node": node[0]} if node else {}))
            got = self.said()
        self.assertEqual(got, asyncio.run(self.alone(steps, asks)), steps)
        return got

    def test_a_message_is_run_whatever_the_edit_left(self):
        first, message = ("run", ["first"]), ("run", ["second"])
        self.assertEqual(self.same_as_alone([first, ("edit", ["noted"], "one"), message])[-3:], ["second", "one", "two"])
        self.assertEqual(self.same_as_alone([first, ("back", ["noted"]), message]), ["first", "one", "noted", "second", "one", "two"])
        self.assertEqual(self.same_as_alone([first, ("edit", ["noted"], "one"), message, ("run", ["third"])])[-3:], ["third", "one", "two"])

    def test_a_message_is_run_after_an_edit_at_a_waiting_question(self):
        first, message = ("run", ["first"]), ("run", ["second"])
        for edit in (("edit", ["noted"], "one"), ("edit", ["noted"], "two")):
            self.assertEqual(self.same_as_alone([first, edit, message], asks=True), ["first", "one", "noted", "second", "one"])

    def test_a_message_is_run_on_a_copy_of_an_edited_thread_too(self):
        for node, end in (("one", ["noted", "second", "one", "two"]), (None, ["noted", "second", "one", "two"])):
            self.root, self.graph, self.waits, target = self.root_of("source"), build().compile(), False, self.root_of("target")
            self.runs += 100
            self.run_one(["first"])
            self.edit(["noted"], **({"as_node": node} if node else {}))
            before = self.said()
            adapter.copy_thread(self.graph, source_thread_id="t", target_thread_id="copy", source_data_dir=self.root, target_data_dir=target)
            source, self.root, self.thread = self.root, target, "copy"
            self.assertEqual(self.run_one(["second"])[-4:], end)
            self.root, self.thread = source, "t"
            self.assertEqual(self.said(), before)

    def test_none_goes_on_from_the_thread_and_needs_a_state(self):
        first = ("run", ["first"])
        self.assertEqual(self.same_as_alone([first, ("edit", ["noted"], "one"), ("run", None)])[-2:], ["noted", "two"])
        self.assertEqual(self.same_as_alone([first, ("run", None)]), ["first", "one", "two"])
        self.assertEqual(self.same_as_alone([first, ("edit", ["noted"]), ("run", None), ("run", ["second"])])[-4:], ["noted", "second", "one", "two"])
        frame = asyncio.run(last(adapter.run(self.graph, None, {"threadId": "new", "runId": "n", "dataDir": self.root_of("new"), "contentLane": True})))
        self.assertEqual((frame["kind"], frame["code"]), ("error", "nothing_to_continue"))
        with self.assertRaises(TypeError):
            asyncio.run(last(adapter.run(self.graph, None, {"threadId": None, "runId": "n", "dataDir": self.root_of("none"), "contentLane": True})))

    def test_an_answer_after_a_run_without_an_input_is_taken(self):
        # None asks again; an empty input starts the graph over, as any other.
        for nothing, asked in ((None, ["first", "one"]), ([], ["first", "one", "one"])):
            with self.subTest(nothing=nothing):
                self.root = self.root_of("answer")
                self.graph, self.waits = build(asks=True).compile(), True
                self.run_one(["first"])
                self.assertEqual(self.run_one(nothing), asked)
                self.waits = False
                self.assertEqual(self.run_one(nothing, resume="yes"), [*asked, "two:yes"])

    def root_of(self, name):
        folder = tempfile.mkdtemp(prefix="lg-after-edit-" + name)
        self.addCleanup(lambda: __import__("shutil").rmtree(folder, ignore_errors=True))
        os.chmod(folder, 0o700)
        return folder

    def test_an_empty_input_goes_on_with_the_edit_once(self):
        self.run_one(["first"])
        self.edit(["noted"], as_node="one")
        self.assertEqual(self.run_one([]), ["first", "one", "two", "noted", "two"])
        self.assertEqual(self.run_one(["second"])[-3:], ["second", "one", "two"])


if __name__ == "__main__":
    unittest.main()
