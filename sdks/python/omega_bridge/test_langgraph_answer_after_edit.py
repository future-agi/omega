"""An answer to a question whose state was edited while it waited: it reaches the same question, and never another one."""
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


class State(TypedDict, total=False):
    said: Annotated[list, operator.add]


def step(name, *questions):
    def node(state):
        from langgraph.types import interrupt

        return {"said": [name, *([question, interrupt(question)] for question in questions)]}

    return node


def chain(*nodes):
    """A graph of its nodes one after the other: `(name, function or compiled graph)`."""
    from langgraph.graph import END, START, StateGraph

    builder = StateGraph(State)
    for name, node in nodes:
        builder.add_node(name, node)
    for before, after in zip([START, *(name for name, _ in nodes)], [*(name for name, _ in nodes), END]):
        builder.add_edge(before, after)
    return builder


def asking(*questions, then=()):
    return chain(("ask", step("ask", *questions)), ("after", step("after", *then))).compile()


async def last(frames):
    frame = None
    async for frame in frames:
        pass
    return frame


class AnswerAfterEdit(unittest.TestCase):
    def start(self, builder):
        folder = tempfile.TemporaryDirectory(prefix="lg-answer-")
        self.addCleanup(folder.cleanup)
        os.chmod(folder.name, 0o700)
        self.graph, self.root, self.runs = builder.compile(), folder.name, 0
        return self.run_one()

    def state(self, **extra):
        self.runs += 1
        return {"threadId": "t", "runId": f"run-{self.runs}", "dataDir": self.root, "contentLane": True, "pauseMarker": True, **extra}

    def run_one(self, **extra):
        """What the run ends with: the questions it waits at, by their ID, or what the graph has said."""
        frame = asyncio.run(last(adapter.run(self.graph, {"said": ["first"]}, self.state(**extra))))
        self.assertIn(frame["kind"], ("interrupt", "final"), frame)
        self.asked = {pause["value"]: pause["id"] for pause in frame["value"]} if frame["kind"] == "interrupt" else {}
        return sorted(self.asked) if self.asked else frame["output"]["said"]

    def edit(self, *path, **fields):
        """Edits the state of the subgraph at `path`, a node name for each level."""
        [head] = asyncio.run(adapter.native_thread_states(self.graph, self.state(), limit=1))
        found = asyncio.run(adapter.native_subgraph_state(self.graph, self.state(), checkpoint_id=head["checkpoint"]["checkpoint_id"], depth=8))
        for name in path:
            [child] = [child for child in found if child["node"] == name]
            namespace, found = child["namespace"], child["subgraphs"]
        asked, frame = self.asked, asyncio.run(last(adapter.run(self.graph, {}, self.state(resume={"__omega_command__": {
            "update": {"said": ["noted"]}, "checkpoint_ns": namespace, **fields}}))))
        self.assertEqual(frame["kind"], "final", frame)
        self.asked = asked

    def answer(self, answers):
        return self.run_one(resume={"__omega_command__": {"resume_map": {self.asked[question]: value for question, value in answers.items()}}})

    def alone(self, builder, path, answer, **fields):
        """The same with LangGraph alone, whose own answer names no ID."""
        async def run():
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.types import Command

            graph, config = builder.compile(checkpointer=InMemorySaver()), {"configurable": {"thread_id": "t"}}
            await graph.ainvoke({"said": ["first"]}, config)
            state = await graph.aget_state(config, subgraphs=True)
            for name in path:
                state = next(task for task in state.tasks if task.name == name).state
            await graph.aupdate_state(state.config, {"said": ["noted"]}, as_node=fields.get("as_node"))
            return (await graph.ainvoke(Command(resume=answer), config))["said"]

        return asyncio.run(run())

    def test_an_answer_reaches_the_step_that_asked(self):
        def build():
            return chain(("one", step("one")), ("sub", asking("go on?")), ("last", step("last")))

        for answer in ("yes", "", False, 0, ["a"], {"ok": True}, None, {}, {"0" * 32: "x"}):
            with self.subTest(answer=answer):
                self.assertEqual(self.start(build()), ["go on?"])
                self.edit("sub")
                said = self.answer({"go on?": answer})
                if answer is not None and answer != {} and answer != {"0" * 32: "x"}:  # LangGraph's own answer takes these for none.
                    self.assertEqual(said, self.alone(build(), ["sub"], answer))
                self.assertEqual(said[-5:], ["noted", "ask", ["go on?", answer], "after", "last"])

    def test_after_an_edit_as_the_step_that_asked_the_graph_goes_on(self):
        def build():
            return chain(("sub", asking("go on?")), ("last", step("last")))

        self.start(build())
        self.edit("sub", as_node="ask")
        said = self.answer({"go on?": "yes"})
        self.assertEqual(said, self.alone(build(), ["sub"], "yes", as_node="ask"))
        self.assertEqual(said[-3:], ["noted", "after", "last"])

    def test_a_question_that_the_edit_changes_waits_for_an_answer_of_its_own(self):
        def names_what_is_said(state):
            from langgraph.types import interrupt

            return {"said": ["ask", interrupt("send " + ", ".join(state["said"]) + "?")]}

        def asks_once(state):
            from langgraph.types import interrupt

            return {"said": ["not asked"]} if "noted" in state["said"] else {"said": [interrupt("is the text fine?")]}

        self.assertEqual(self.start(chain(("sub", chain(("ask", names_what_is_said)).compile()), ("last", step("last")))), ["send first?"])
        self.edit("sub")
        self.assertEqual(self.answer({"send first?": "yes"}), ["send first, noted?"])
        self.assertEqual(self.answer({"send first, noted?": "no"})[-3:], ["ask", "no", "last"])
        # The step asks nothing now, and the next one does.
        self.start(chain(("sub", chain(("ask", asks_once), ("pay", step("pay", "pay now?"))).compile()), ("last", step("last"))))
        self.edit("sub")
        self.assertEqual(self.answer({"is the text fine?": "yes"}), ["pay now?"])
        self.assertEqual(self.answer({"pay now?": "no"})[-4:], ["not asked", "pay", ["pay now?", "no"], "last"])

    def test_what_the_step_streams_before_its_question_comes_once(self):
        def telling(state):
            from langgraph.config import get_stream_writer
            from langgraph.types import interrupt

            get_stream_writer()({"looks": "up"})
            return {"said": [interrupt("go on?")]}

        self.start(chain(("sub", chain(("ask", telling)).compile()), ("last", step("last"))))
        self.edit("sub")

        async def kinds():
            resume = {"__omega_command__": {"resume_map": {self.asked["go on?"]: "yes"}}}
            return [(frame["kind"], frame.get("node") or frame.get("data")) async for frame in adapter.run(self.graph, {}, self.state(resume=resume))]

        frames = asyncio.run(kinds())
        self.assertEqual([kind for kind, _ in frames if kind in ("custom", "interrupt", "final")], ["custom", "final"], frames)

    def test_an_answer_is_never_given_to_another_question(self):
        self.start(chain(("sub", asking("one?", then=["two?"])), ("last", step("last"))))
        self.edit("sub", as_node="ask")
        self.assertEqual(self.answer({"one?": "yes to one"}), ["two?"])
        self.assertEqual(self.answer({"two?": "yes to two"})[-3:], ["after", ["two?", "yes to two"], "last"])
        # A step starts over after an edit, so its first question comes again.
        self.start(chain(("sub", asking("one?", "two?")), ("last", step("last"))))
        self.assertEqual(self.answer({"one?": "yes to one"}), ["two?"])
        self.edit("sub")
        self.assertEqual(self.answer({"two?": "yes to two"}), ["one?"])
        self.assertEqual(self.answer({"one?": "yes to one"}), ["two?"])
        self.assertEqual(self.answer({"two?": "yes to two"})[-5:], ["ask", ["one?", "yes to one"], ["two?", "yes to two"], "after", "last"])

    def test_two_edits_and_a_new_question_after_the_answer(self):
        self.start(chain(("sub", asking("one?", then=["two?"])), ("last", step("last"))))
        self.edit("sub")
        self.edit("sub")
        self.assertEqual(self.answer({"one?": "yes"}), ["two?"])
        self.edit("sub")
        self.assertEqual(self.answer({"two?": "no"})[-4:], ["noted", "after", ["two?", "no"], "last"])

    def test_a_question_two_levels_down(self):
        def build():
            return chain(("sub", chain(("mid", asking("go on?")), ("then", step("then"))).compile()), ("last", step("last")))

        self.start(build())
        self.edit("sub", "mid")
        said = self.answer({"go on?": "yes"})
        self.assertEqual(said, self.alone(build(), ["sub", "mid"], "yes"))
        self.assertEqual(said[-6:], ["noted", "ask", ["go on?", "yes"], "after", "then", "last"])
        # An edit of the level between starts the asking graph over: its question comes again, and no other step gets the answer.
        self.start(build())
        self.edit("sub")
        self.assertEqual(self.answer({"go on?": "early"}), ["go on?"])
        self.assertEqual(self.answer({"go on?": "yes"})[-5:], ["ask", ["go on?", "yes"], "after", "then", "last"])

    def test_two_subgraphs_that_wait_together(self):
        from langgraph.graph import END, START, StateGraph

        builder = StateGraph(State)
        for name in ("left", "right"):
            builder.add_node(name, asking(name + "?"))
            builder.add_edge(START, name)
        builder.add_node("last", step("last"))
        builder.add_edge(["left", "right"], "last")
        builder.add_edge("last", END)
        self.assertEqual(self.start(builder), ["left?", "right?"])
        self.edit("left")
        self.assertEqual(self.answer({"right?": "yes"}), ["left?"])
        said = self.answer({"left?": "yes"})
        self.assertIn(["left?", "yes"], said)
        self.assertIn(["right?", "yes"], said)
        self.start(builder)
        self.edit("left")
        said = self.answer({"left?": "no", "right?": "yes"})
        self.assertIn(["left?", "no"], said)
        self.assertIn(["right?", "yes"], said)


    def edit_root(self, **fields):
        """Edits the state of the thread itself."""
        asked, frame = self.asked, asyncio.run(last(adapter.run(self.graph, {}, self.state(resume={"__omega_command__": {
            "update": {"said": ["noted"]}, **({"as_node": self.before} if not fields else {}), **fields}}))))
        self.assertEqual(frame["kind"], "final", frame)
        self.asked = asked

    def open_now(self):
        """What the thread shows as open, and whether it is the checkpoint of the question."""
        shown = asyncio.run(adapter.native_pending_interrupts(self.graph, self.state()))
        return shown["checkpoint_id"], [item["id"] for item in shown["interrupts"]]

    def start_root(self, *nodes):
        self.before = nodes[0][0]
        questions = self.start(chain(*nodes))
        self.asked_at = self.open_now()
        return questions

    def test_after_an_edit_an_answer_that_the_step_has_used_leaves_nothing_open(self):
        for behind in ((), ("go on?",)):
            with self.subTest(behind=behind):
                self.start_root(("one", step("one")), ("ask", step("ask", "go on?")), ("last", step("last", *behind)))
                self.edit_root()
                self.answer({"go on?": "yes"})
                # The process was gone when the step had ended and its superstep was still open: nothing newer than the edit is there.
                [store] = Path(self.root).rglob("checkpoints.sqlite3")
                with closing(sqlite3.connect(store)) as database, database:
                    [(edit,)] = database.execute("SELECT checkpoint_id FROM checkpoints WHERE json_extract(metadata, '$.source') = 'update'").fetchall()
                    for table in ("writes", "checkpoints"):
                        database.execute(f"DELETE FROM {table} WHERE checkpoint_id > ?", (edit,))
                self.assertEqual(self.open_now(), (edit, []))
                self.assertTrue(asyncio.run(adapter.native_pending_interrupts(self.graph, self.state()))["under_way"])
                frame = asyncio.run(last(adapter.run(self.graph, None, self.state())))
                said = [pause["value"] for pause in frame["value"]] if frame["kind"] == "interrupt" else frame["output"]["said"]
                self.assertEqual(said, ["go on?"] if behind else ["first", "one", "noted", "ask", ["go on?", "yes"], "last"])

    def test_after_an_edit_an_update_beside_the_answer_is_kept_and_counts_once(self):
        self.start_root(("one", step("one")), ("ask", step("ask", "go on?")), ("last", step("last")))
        self.edit_root()
        yes = {"resume_map": {self.asked["go on?"]: "yes"}}
        self.run_one(resume={"__omega_command__": {**yes, "update": {"said": ["beside"]}}})
        # The process was gone before the step had reached its question again: the thread holds the update, and nothing of the step.
        [store] = Path(self.root).rglob("checkpoints.sqlite3")
        with closing(sqlite3.connect(store)) as database, database:
            [(edit,)] = database.execute("SELECT checkpoint_id FROM checkpoints WHERE json_extract(metadata, '$.source') = 'update'").fetchall()
            database.execute("DELETE FROM checkpoints WHERE checkpoint_id > ?", (edit,))
            database.execute("DELETE FROM writes WHERE checkpoint_id > ? OR checkpoint_id = ? AND task_id NOT LIKE '00000000%'", (edit, edit))
        shown = asyncio.run(adapter.native_pending_interrupts(self.graph, self.state()))
        self.assertEqual((shown["checkpoint_id"], shown["edited_head"], shown.get("command_kept")), (self.asked_at[0], edit, True))
        said = self.run_one(resume={"__omega_command__": yes})
        self.assertEqual(sorted(said, key=str), sorted(["first", "one", "noted", "beside", "ask", ["go on?", "yes"], "last"], key=str))

    def alone_root(self, nodes, answer, **fields):
        async def run():
            from langgraph.checkpoint.memory import InMemorySaver
            from langgraph.types import Command

            graph, config = chain(*nodes).compile(checkpointer=InMemorySaver()), {"configurable": {"thread_id": "t"}}
            await graph.ainvoke({"said": ["first"]}, config)
            await graph.aupdate_state(config, {"said": ["noted"]}, **fields)
            return (await graph.ainvoke(Command(resume=answer), config))["said"]

        return asyncio.run(run())

    def test_after_an_edit_of_the_root_an_answer_reaches_the_step_that_asked(self):
        nodes = [("one", step("one")), ("ask", step("ask", "go on?")), ("last", step("last"))]
        for answer in ("yes", "", False, 0, ["a"], {"ok": True}):
            for edits in (1, 3):
                with self.subTest(answer=answer, edits=edits):
                    self.assertEqual(self.start_root(*nodes), ["go on?"])
                    for _ in range(edits):
                        self.edit_root()
                    self.assertEqual(self.open_now(), self.asked_at)
                    said = self.answer({"go on?": answer})
                    if edits == 1:
                        self.assertEqual(said, self.alone_root(nodes, answer, as_node="one"))
                    self.assertEqual(said, ["first", "one", *["noted"] * edits, "ask", ["go on?", answer], "last"])
                    self.assertEqual(self.open_now()[1], [])
        # An answer that names no ID, as LangGraph's own Command does, goes the same way.
        for resume in ("yes", {"__omega_command__": {"resume": "yes"}}):
            self.start_root(*nodes)
            self.edit_root()
            self.assertEqual(self.run_one(resume=resume)[-3:], ["ask", ["go on?", "yes"], "last"])

    def test_after_an_edit_of_the_root_a_changed_question_waits_for_an_answer_of_its_own(self):
        def names_what_is_said(state):
            from langgraph.types import interrupt

            return {"said": ["ask", interrupt("send " + ", ".join(state["said"]) + "?")]}

        def asks_once(state):
            from langgraph.types import interrupt

            return {"said": ["not asked"]} if "noted" in state["said"] else {"said": [interrupt("is the text fine?")]}

        for resume in (None, "yes", {"__omega_command__": {"resume": "yes"}}):
            with self.subTest(resume=resume):
                self.assertEqual(self.start_root(("one", step("one")), ("ask", names_what_is_said), ("last", step("last"))), ["send first, one?"])
                self.edit_root()
                asked_again = self.answer({"send first, one?": "yes"}) if resume is None else self.run_one(resume=resume)
                self.assertEqual(asked_again, ["send first, one, noted?"])
                self.assertEqual(self.answer({"send first, one, noted?": "no"})[-3:], ["ask", "no", "last"])
                # The step asks nothing now, and the next one does: nobody has answered that one.
                self.start_root(("one", step("one")), ("ask", asks_once), ("pay", step("pay", "pay now?")))
                self.edit_root()
                self.assertEqual(self.answer({"is the text fine?": "yes"}) if resume is None else self.run_one(resume=resume), ["pay now?"])
                self.assertEqual(self.answer({"pay now?": "no"})[-3:], ["not asked", "pay", ["pay now?", "no"]])

    def test_every_other_edit_of_the_root_leaves_the_question_closed(self):
        def closed():
            checkpoint, shown = self.open_now()
            self.assertEqual(shown, [])
            self.assertNotEqual(checkpoint, self.asked_at[0])
            for resume in ("yes", {"__omega_command__": {"resume": "yes"}}, {"__omega_command__": {"resume_map": {next(iter(self.asked.values())): "yes"}}}):
                frame = asyncio.run(last(adapter.run(self.graph, {}, self.state(resume=resume))))
                self.assertEqual((frame["kind"], frame["code"] in ("unsupported_resume", "invalid_resume_command")), ("error", True), frame)
            self.assertEqual(self.open_now()[0], checkpoint)

        ask_and_pay = [("one", step("one")), ("ask", step("ask", "go on?")), ("pay", step("pay", "pay now?"))]
        self.start_root(*ask_and_pay)  # As the step that asked: the next one would take the answer.
        self.edit_root(as_node="ask")
        closed()
        self.start_root(*ask_and_pay)  # As the last step: nothing is left to run.
        self.edit_root(as_node="pay")
        closed()
        self.start_root(("one", step("one")), ("ask", step("ask", "first?", "second?")), ("last", step("last")))
        self.assertEqual(self.answer({"first?": "yes"}), ["second?"])
        self.asked_at = self.open_now()
        self.edit_root()  # The step starts over: its first question comes again, which was answered with other words.
        closed()
        self.start_root(("one", step("one")), ("sub", asking("go on?")), ("last", step("last")))
        self.edit_root()  # The subgraph starts over, and its steps before the question with it.
        closed()

    def test_a_run_after_the_edit_closes_the_question(self):
        self.start_root(("one", step("one")), ("ask", step("ask", "go on?")), ("last", step("last")))
        asked = dict(self.asked)
        self.edit_root()
        self.assertEqual(asyncio.run(last(adapter.run(self.graph, None, self.state())))["kind"], "interrupt")
        self.assertNotEqual(self.open_now(), self.asked_at)
        self.asked = asked
        frame = asyncio.run(last(adapter.run(self.graph, {}, self.state(resume={"__omega_command__": {"resume_map": {asked["go on?"]: "yes"}}}))))
        self.assertEqual((frame["kind"], frame["code"]), ("error", "invalid_resume_command"), frame)


if __name__ == "__main__":
    unittest.main()
