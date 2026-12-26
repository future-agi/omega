"""A run that is cut off while a step works on its answer: what the thread shows then, and how the graph goes on from there."""
import asyncio
import operator
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Annotated, TypedDict

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from omega_bridge.adapters import langgraph as adapter

ONE_STEP = [("start", "ask"), ("ask", "last"), ("last", "end")]
SIDE_BY_SIDE = [("start", "left"), ("start", "right"), ("left", "last"), ("right", "last"), ("last", "end")]


class State(TypedDict, total=False):
    said: Annotated[list, operator.add]


class CutOffAnswer(unittest.TestCase):
    """A step in `slow` works for a minute once it has its answer number `self.at`, until `self.quick` is set. There a run is cut off."""

    def start(self, edges, slow, questions=1, inside=False):
        from langgraph.graph import END, START, StateGraph
        from langgraph.types import interrupt

        folder = tempfile.TemporaryDirectory(prefix="lg-cut-off-")
        self.addCleanup(folder.cleanup)
        os.chmod(folder.name, 0o700)
        self.root, self.runs, self.quick, self.dies, self.at = folder.name, 0, False, False, 0
        self.notes, self.working = Path(folder.name, "notes"), None
        self.notes.touch()

        async def rest():
            if self.dies:
                await asyncio.sleep(0.3)  # The step beside it ends, and its result is written.
                os._exit(0)
            self.working.set()
            await asyncio.sleep(60)

        async def works(state):
            if "works" in slow and not self.quick:
                await rest()
            return {"said": ["works"]}

        def asks(name):
            async def node(state):
                answers = []
                for number in range(questions):
                    answers.append(interrupt(f"{name}{number or ''}?"))
                    with self.notes.open("a") as notes:
                        notes.write(f"{name}{number or ''} got {answers[-1]}\n")
                    if name in slow and number == self.at and not self.quick:
                        await rest()
                return {"said": [[name, *answers]]}

            return node

        builder = StateGraph(State)
        for name in {name for edge in edges for name in edge} - {"start", "end"}:
            builder.add_node(name, {"works": works, "last": lambda state: {"said": ["last"]}}.get(name) or asks(name))
        for before, after in edges:
            builder.add_edge({"start": START}.get(before, before), {"end": END}.get(after, after))
        self.graph = builder.compile()
        if inside:
            around = StateGraph(State)
            around.add_node("sub", self.graph)
            around.add_edge(START, "sub")
            around.add_edge("sub", END)
            self.graph = around.compile()
        self.asked = {}
        return self.go(value={"said": ["first"]})

    def state(self, **extra):
        self.runs += 1
        return {"threadId": "t", "runId": f"run-{self.runs}", "dataDir": self.root, "contentLane": True, "pauseMarker": True, **extra}

    def answer(self, *questions, **command):
        return {"resume": {"__omega_command__": {"resume_map": {self.asked[question]: "yes" for question in questions}, **command}}}

    def go(self, value=None, **extra):
        """Runs the graph and says what it asks, or what it has said."""
        async def run():
            frame = None
            async for frame in adapter.run(self.graph, value, self.state(**extra)):
                pass
            return frame

        self.quick = True
        frame = asyncio.run(run())
        self.quick = False
        self.assertIn(frame["kind"], ("interrupt", "final"), frame)
        if frame["kind"] == "final":
            return frame["output"]["said"]
        self.asked.update({pause["value"]: pause["id"] for pause in frame["value"]})
        return sorted(pause["value"] for pause in frame["value"])

    def killed(self, *questions, **command):
        """Sends the answers; the process is gone while a slow step works."""
        self.dies = True
        child = os.fork()
        if child == 0:
            try:
                asyncio.run(self.frames(self.answer(*questions, **command)))
            finally:
                os._exit(1)
        self.dies = False
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 0)

    def stopped(self, *questions, **command):
        """Sends the answers; the run is stopped in order while a slow step works."""
        async def run():
            self.working = asyncio.Event()
            task = asyncio.create_task(self.frames(self.answer(*questions, **command)))
            await asyncio.wait_for(self.working.wait(), 20)
            await asyncio.sleep(0.3)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

        asyncio.run(run())

    async def frames(self, extra):
        async for _ in adapter.run(self.graph, {"said": ["first"]}, self.state(**extra)):
            pass

    def shown(self):
        now = asyncio.run(adapter.native_pending_interrupts(self.graph, self.state()))
        names = {asked: question for question, asked in self.asked.items()}
        return sorted(names[item["id"]] for item in now["interrupts"]), now.get("command_kept", False)

    def test_an_answer_that_was_not_used_is_still_asked_for(self):
        self.assertEqual(self.start(ONE_STEP, slow=("ask",)), ["ask?"])
        self.assertEqual(self.shown(), (["ask?"], False))
        self.killed("ask?")
        self.assertEqual(self.shown(), (["ask?"], False))
        self.assertEqual(self.go({"said": ["first"]}, **self.answer("ask?")), ["first", ["ask", "yes"], "last"])

    def test_an_answer_that_the_thread_keeps_is_not_asked_for_and_the_next_question_does_not_get_it(self):
        self.assertEqual(self.start(ONE_STEP, slow=("ask",), questions=2), ["ask?"])
        self.stopped("ask?")
        self.assertEqual(self.shown(), ([], False))
        self.assertEqual(self.go(), ["ask1?"])
        self.assertEqual(self.shown(), (["ask1?"], False))
        self.stopped("ask1?")  # The step begins anew and works on the first answer: the second one has not been used.
        self.assertEqual(self.shown(), (["ask1?"], False))
        self.at = 1
        self.stopped("ask1?")
        self.assertEqual(self.shown(), ([], False))
        self.assertEqual(self.go(), ["first", ["ask", "yes", "yes"], "last"])

    def test_of_two_steps_side_by_side_the_one_that_has_ended_asks_for_nothing(self):
        for cut_off in (self.killed, self.stopped):
            with self.subTest(cut_off=cut_off.__name__):
                self.assertEqual(self.start(SIDE_BY_SIDE, slow=("right",)), ["left?", "right?"])
                cut_off("left?", "right?")
                self.assertEqual(self.shown(), (["right?"] if cut_off == self.killed else [], False))
                said = self.go({"said": ["first"]}, **self.answer("right?")) if cut_off == self.killed else self.go()
                self.assertEqual(sorted(said, key=str), sorted(["first", ["left", "yes"], ["right", "yes"], "last"], key=str))
                self.assertEqual(self.notes.read_text().count("left got yes"), 1)

    def test_beside_a_step_that_holds_its_answer_the_other_question_is_asked_again(self):
        for inside in (False, True):
            with self.subTest(inside=inside):
                self.assertEqual(self.start(SIDE_BY_SIDE, slow=("left",), questions=2, inside=inside), ["left?", "right?"])
                self.assertEqual(self.go({"said": ["first"]}, **self.answer("left?", "right?")), ["left1?", "right1?"])
                self.at = 1
                self.stopped("left1?")
                self.assertEqual(self.shown(), ([], False))
                now = asyncio.run(adapter.native_pending_interrupts(self.graph, self.state()))
                self.assertTrue(now["under_way"])
                self.assertEqual((self.go(), self.shown()), (["right1?"], (["right1?"], False)))
                said = self.go({"said": ["first"]}, **self.answer("right1?"))
                both = [["left", "yes", "yes"], ["right", "yes", "yes"]]
                self.assertEqual(sorted(said, key=str), sorted(["first"] * (2 if inside else 1) + [*both, "last"], key=str))

    def test_a_question_that_a_subgraph_is_done_with_is_not_asked_for(self):
        behind = [("start", "ask"), ("ask", "works"), ("works", "last"), ("last", "end")]
        for cut_off in (self.killed, self.stopped):
            with self.subTest(cut_off=cut_off.__name__):
                self.assertEqual(self.start(behind, slow=("works",), inside=True), ["ask?"])
                self.assertEqual(self.shown(), (["ask?"], False))
                cut_off("ask?")
                self.assertEqual(self.shown(), ([], False))
                self.assertEqual(self.go(), ["first", "first", ["ask", "yes"], "works", "last"])
                self.assertEqual(self.notes.read_text(), "ask got yes\n")
                self.assertEqual(self.start(SIDE_BY_SIDE, slow=("right",), inside=True), ["left?", "right?"])
                cut_off("left?", "right?")
                self.assertEqual(self.shown(), ([], False))  # The step around the subgraph still lists both.
                now = asyncio.run(adapter.native_pending_interrupts(self.graph, self.state()))
                self.assertTrue(now["under_way"])
                said = self.go()
                if cut_off == self.killed:
                    self.assertEqual((said, self.shown()), (["right?"], (["right?"], False)))
                    said = self.go({"said": ["first"]}, **self.answer("right?"))
                self.assertEqual(sorted(said, key=str), sorted(["first", "first", ["left", "yes"], ["right", "yes"], "last"], key=str))
                self.assertEqual(self.notes.read_text().count("left got yes"), 1)

    def test_a_subgraph_that_asks_its_next_question_has_used_the_answer(self):
        def around(statement, *values):
            [store] = Path(self.root).rglob("checkpoints.sqlite3")
            with closing(sqlite3.connect(store)) as database, database:
                return database.execute(f"{statement} WHERE checkpoint_ns = '' AND channel = '__interrupt__'", values).fetchall()

        self.assertEqual(self.start(ONE_STEP, slow=(), questions=2, inside=True), ["ask?"])
        [(first,)] = around("SELECT value FROM writes")
        self.assertEqual(self.go({"said": ["first"]}, **self.answer("ask?")), ["ask1?"])
        around("UPDATE writes SET value = ?", first)  # The process was gone before the step around the subgraph had stored it as well.
        self.assertEqual(self.shown(), ([], False))
        self.assertEqual(self.go(), ["ask1?"])
        self.assertEqual(self.shown(), (["ask1?"], False))
        self.assertEqual(self.go({"said": ["first"]}, **self.answer("ask1?")), ["first", "first", ["ask", "yes", "yes"], "last"])

    def test_an_update_beside_the_answer_is_kept_and_counts_once(self):
        for cut_off in (self.killed, self.stopped):
            with self.subTest(cut_off=cut_off.__name__):
                self.start(ONE_STEP, slow=("ask",))
                cut_off("ask?", update={"said": ["noted"]})
                self.assertEqual(self.shown(), (["ask?"] if cut_off == self.killed else [], True))
                said = self.go({"said": ["first"]}, **self.answer("ask?")) if cut_off == self.killed else self.go()
                self.assertEqual(sorted(said, key=str), sorted(["first", "noted", ["ask", "yes"], "last"], key=str))

    def test_a_run_without_an_input_goes_on_behind_the_step_that_has_ended_and_asks_what_waits(self):
        self.start([("start", "ask"), ("ask", "more"), ("more", "last"), ("last", "end")], slow=())
        self.assertEqual(self.go({"said": ["first"]}, **self.answer("ask?")), ["more?"])
        self.assertEqual(self.go(), ["more?"])
        self.assertEqual(self.notes.read_text(), "ask got yes\n")


if __name__ == "__main__":
    unittest.main()
