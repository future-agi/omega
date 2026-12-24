"""Live task status (omega-bridge/1 `taskStatus`, capability `task-status-v1`): real pinned SDK, SQLite and child.

A run or replay request with `"taskStatus": true` asks the LangGraph adapter to also send `task` frames, one
`start` and one `result` per SDK task, built from the SDK's own `tasks` stream: names, ids, a per-namespace
tick (`step`), a status, whether the task wrote, and, for a Send fan-out, the task's Send index (`index`). Only
the root and DRAWN subgraph groups (the described topology, at most 8 deep) send frames. No task input or
result ever crosses; the error text only on the content lane. A request without the key keeps today's frames
exactly. No model or external network. No Studio or deployment claim.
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
import http.client
import re
import secrets
import sys

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
import _pg_reads as P  # noqa: E402

S = None
GRAPHS = {"chosen": "./selected.py:agent"}
SECRET = "task-input-marker-7f3a"
HEADER = '''import asyncio
import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import Send, interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def step(name):
    def node(state):
        return {"total": 1, "steps": [name]}
    return node
'''
NESTED_SOURCE = HEADER + '''
inner = StateGraph(State)
inner.add_node("work", step("work"))
inner.add_edge(START, "work")
inner.add_edge("work", END)
middle = StateGraph(State)
middle.add_node("prep", step("prep"))
middle.add_node("mid", inner.compile())
middle.add_edge(START, "prep")
middle.add_edge("prep", "mid")
middle.add_edge("mid", END)
outer = StateGraph(State)
outer.add_node("outer", middle.compile())
outer.add_edge(START, "outer")
outer.add_edge("outer", END)
agent = outer.compile()
'''
# Send fan-out: three review tasks that FINISH in reverse order of their Send index.
FANOUT_SOURCE = HEADER + '''
class Item(TypedDict):
    n: int
    total: Annotated[int, operator.add]

async def slow(state):
    await asyncio.sleep(0.6 - 0.2 * state["n"])
    return {"total": 1}

review = StateGraph(Item)
review.add_node("slow", slow)
review.add_edge(START, "slow")
review.add_edge("slow", END)
root = StateGraph(State)
root.add_node("review", review.compile())
root.add_node("fan", step("fan"))
root.add_node("plain", step("plain"))
root.add_edge(START, "fan")
def route(state):
    return [Send("review", {"n": 0, "total": 0}), Send("plain", state), Send("review", {"n": 1, "total": 0}), Send("review", {"n": 2, "total": 0})]
root.add_conditional_edges("fan", route, ["review", "plain"])
agent = root.compile()
'''
# One node that runs in the SAME tick as a plain call (a branch names it) and as a Send: their `index` must differ.
SAME_NODE_SOURCE = HEADER + '''
class Item(TypedDict, total=False):
    n: int
    total: Annotated[int, operator.add]

def work(state):
    return {"total": 1}

review = StateGraph(Item)
review.add_node("work", work)
review.add_edge(START, "work")
review.add_edge("work", END)
root = StateGraph(State)
root.add_node("review", review.compile())
root.add_node("fan", step("fan"))
root.add_edge(START, "fan")
def route(state):
    return ["review", Send("review", {"n": 0, "total": 0}), Send("review", {"n": 1, "total": 0})]
root.add_conditional_edges("fan", route, ["review"])
agent = root.compile()
'''
LOOP_SOURCE = HEADER + '''
class Counted(TypedDict):
    n: int

def work(state):
    return {"n": state.get("n", 0) + 1}

sub = StateGraph(Counted)
sub.add_node("work", work)
sub.add_edge(START, "work")
sub.add_edge("work", END)
root = StateGraph(Counted)
root.add_node("review", sub.compile())
root.add_edge(START, "review")
root.add_conditional_edges("review", lambda state: "review" if state["n"] < 3 else END, ["review", END])
agent = root.compile()
'''
PAUSE_SOURCE = HEADER + '''
from pathlib import Path

def ask(state):
    answer = interrupt({"question": "Go?"}) if not Path(__file__).with_name("answered").exists() else "ok"
    return {"total": 1, "steps": [str(answer)]}

sub = StateGraph(State)
sub.add_node("plan", step("plan"))
sub.add_node("ask", ask)
sub.add_edge(START, "plan")
sub.add_edge("plan", "ask")
sub.add_edge("ask", END)
root = StateGraph(State)
root.add_node("review", sub.compile())
root.add_edge(START, "review")
root.add_edge("review", END)
agent = root.compile()
'''
# Two parallel tasks in a subgraph: `left` finishes, `right` pauses; a resume re-applies `left`'s saved write.
PARALLEL_SOURCE = HEADER + '''
def left(state):
    return {"total": 1, "steps": ["left"]}

def right(state):
    answer = interrupt({"question": "Go?"})
    return {"total": 1, "steps": [str(answer)]}

sub = StateGraph(State)
sub.add_node("left", left)
sub.add_node("right", right)
sub.add_edge(START, "left")
sub.add_edge(START, "right")
sub.add_edge("left", END)
sub.add_edge("right", END)
root = StateGraph(State)
root.add_node("review", sub.compile())
root.add_edge(START, "review")
root.add_edge("review", END)
agent = root.compile()
'''
# Three Send instances of one node; instance 1 pauses, the other two finish. A resume re-applies their saved writes.
SEND_PAUSE_SOURCE = HEADER + '''
class Item(TypedDict):
    n: int
    total: Annotated[int, operator.add]

def work(state):
    if state["n"] == 1:
        answer = interrupt({"question": "Go?"})
    return {"total": 1}

root = StateGraph(State)
root.add_node("fan", step("fan"))
root.add_node("work", work)
root.add_edge(START, "fan")
root.add_conditional_edges("fan", lambda state: [Send("work", {"n": n, "total": 0}) for n in range(3)], ["work"])
root.add_edge("work", END)
agent = root.compile()
'''
# Resume (a real `Command(resume=...)`): the same graph, answered through the interrupt itself.
RESUME_SOURCE = PAUSE_SOURCE.replace('answer = interrupt({"question": "Go?"}) if not Path(__file__).with_name("answered").exists() else "ok"',
                                     'answer = interrupt({"question": "Go?"})')
# A subgraph a node builds itself, per call, is runtime-created: undrawn, so it sends no namespaced frame.
FILTERED_SOURCE = HEADER + '''
async def wrap(state):
    sub = StateGraph(State)
    sub.add_node("work", step("work"))
    sub.add_edge(START, "work")
    sub.add_edge("work", END)
    return await sub.compile().ainvoke(state)

root = StateGraph(State)
root.add_node("wrap", wrap)
root.add_edge(START, "wrap")
root.add_edge("wrap", END)
agent = root.compile()
'''
DEEP_SOURCE = HEADER + '''
graph = None
for level in range(10, 0, -1):
    builder = StateGraph(State)
    if graph is None:
        builder.add_node("leaf", step("leaf"))
        builder.add_edge(START, "leaf")
        builder.add_edge("leaf", END)
    else:
        builder.add_node("level%d" % (level + 1), graph)
        builder.add_edge(START, "level%d" % (level + 1))
        builder.add_edge("level%d" % (level + 1), END)
    graph = builder.compile()
agent = graph
'''
OVERFLOW_SOURCE = HEADER + '''
big = StateGraph(State)
previous = START
for index in range(260):
    big.add_node("n%d" % index, step("n"))
    big.add_edge(previous, "n%d" % index)
    previous = "n%d" % index
big.add_edge(previous, END)
root = StateGraph(State)
root.add_node("big", big.compile())
root.add_edge(START, "big")
root.add_edge("big", END)
agent = root.compile()
'''
PRIVATE_SOURCE = HEADER + '''
def quiet(state):
    return None

def boom(state):
    raise ValueError("secret text " + state["steps"][0])

sub = StateGraph(State)
sub.add_node("quiet", quiet)
sub.add_node("boom", boom)
sub.add_edge(START, "quiet")
sub.add_edge("quiet", "boom")
sub.add_edge("boom", END)
root = StateGraph(State)
root.add_node("quiet", quiet)
root.add_node("review", sub.compile())
root.add_edge(START, "quiet")
root.add_edge("quiet", "review")
root.add_edge("review", END)
agent = root.compile()
'''
CANCEL_SOURCE = HEADER + '''
def cancelled(state):
    raise asyncio.CancelledError()

sub = StateGraph(State)
sub.add_node("stop", cancelled)
sub.add_edge(START, "stop")
sub.add_edge("stop", END)
root = StateGraph(State)
root.add_node("review", sub.compile())
root.add_edge(START, "review")
root.add_edge("review", END)
agent = root.compile()
'''
REPLAY_SOURCE = HEADER + '''
sub = StateGraph(State)
sub.add_node("work", step("work"))
sub.add_edge(START, "work")
sub.add_edge("work", END)
root = StateGraph(State)
root.add_node("before", step("before"))
root.add_node("review", sub.compile())
root.add_edge(START, "before")
root.add_edge("before", "review")
root.add_edge("review", END)
agent = root.compile()
'''


FRAME_KINDS = {"message", "update", "custom", "native", "task", "interrupt", "final", "error", "cancelled", "checkpoint"}


def post(runtime, endpoint, body):
    """POST and read every SSE frame to EOF: the shared harness reader, with `task` frames admitted."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(body, allow_nan=False).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            return response.status, json.loads(response.read(1048577))
        if not response.getheader("Content-Type", "").startswith("text/event-stream"):
            raise AssertionError("not an event stream")
        frames, event, data = [], None, []
        while True:
            raw = response.readline(1048577)
            if not raw:
                break
            line = raw.decode("utf-8").rstrip("\r\n")
            if not line:
                if data:
                    payload = json.loads("\n".join(data))
                    if not isinstance(payload, dict) or "kind" in payload or event not in FRAME_KINDS:
                        raise AssertionError("unexpected frame " + repr(event))
                    frames.append({"kind": event, **payload})
                event, data = None, []
            elif line.startswith("event:"):
                event = line[6:].lstrip()
            elif line.startswith("data:"):
                data.append(line[5:].lstrip())
            elif not line.startswith(":"):
                raise AssertionError("unexpected SSE field")
        if data or event is not None:
            raise AssertionError("truncated frame")
        return 200, frames
    finally:
        connection.close()


def request(runtime, resume=None, **fields):
    return post(runtime, "runs", {
        "runId": "task-status-" + secrets.token_hex(12), "entryId": "chosen",
        "threadId": "stable", "input": S.INPUT, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True, **fields,
    })


def replay(runtime, checkpoint, **fields):
    return post(runtime, "threads/stable/replay", {
        "entryId": "chosen", "runId": "task-status-replay-" + secrets.token_hex(6), "checkpointId": checkpoint,
        "traceparent": "", "contentLane": True, **fields,
    })


def database(root):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    return root.joinpath(".data", *parts, "checkpoints.sqlite3")


async def checkpoint_before(root, node):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    graph = importlib.import_module("selected").agent
    async with P.checkpoint_saver(database(root)) as saver:
        live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        history = live.aget_state_history({"configurable": {"thread_id": "stable"}})
        try:
            rows = [row.config["configurable"]["checkpoint_id"] async for row in history if row.next == (node,)]
        finally:
            await history.aclose()
    if len(rows) != 1:
        raise AssertionError("adapter_replay_checkpoint_missing")
    return rows[0]


def cases():
    class Helpers(S.Assertions):
        def turn(self, runtime, resume=None, kind="final", **fields):
            status, frames = request(runtime, resume, **fields)
            self.assertEqual(status, 200)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return self.terminal(frames, kind), frames

        @staticmethod
        def same(frames):
            # Task ids, the hash in a nested step's id and the run id the platform identity puts in a task's metadata
            # (`"run_id": "..."`, one per run) change per execution; nothing else may differ.
            return [json.loads(re.sub(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?<=\.)[0-9a-f]{12}(?=")|(?<="run_id": ")[^"]+(?=")', "ID", json.dumps(frame)))
                    for frame in frames]

        @staticmethod
        def tasks(frames, phase=None):
            return [frame for frame in frames if frame["kind"] == "task" and (phase is None or frame["phase"] == phase)]

        @staticmethod
        def shape(frames):
            return [(tuple(frame["ns"]) and tuple(part.partition(":")[0] for part in frame["ns"]), frame["phase"], frame["name"])
                    for frame in frames if frame["kind"] == "task"]

        def run_tasks(self, source, kind="final", **fields):
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal, frames = self.turn(runtime, kind=kind, taskStatus=True, **fields)
                return terminal, frames

    class TaskStatus(Helpers):
        def test_describe_lists_the_task_status_capability(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, description = runtime.get("describe")
                self.assertEqual(status, 200)
                self.assertEqual([entry.get("taskStatus") for entry in description["entries"]], ["task-status-v1"])

        def test_task_frames_nested_two_levels(self):
            _, frames = self.run_tasks(NESTED_SOURCE)
            self.assertEqual(self.shape(frames), [
                ((), "start", "outer"),
                (("outer",), "start", "prep"), (("outer",), "result", "prep"),
                (("outer",), "start", "mid"),
                (("outer", "mid"), "start", "work"), (("outer", "mid"), "result", "work"),
                (("outer",), "result", "mid"),
                ((), "result", "outer")])
            starts = {frame["name"]: frame for frame in self.tasks(frames, "start")}
            # A task starts before every frame of its own child namespace; the namespace names its parent task id.
            self.assertEqual(starts["prep"]["ns"], ["outer:" + starts["outer"]["id"]])
            self.assertEqual(starts["work"]["ns"], ["outer:" + starts["outer"]["id"], "mid:" + starts["mid"]["id"]])
            self.assertTrue(all(frame["status"] == "succeeded" and frame["wrote"] is True for frame in self.tasks(frames, "result")))
            self.assertTrue(all(frame["index"] == 0 and frame["step"] == 0 for frame in starts.values()
                                if frame["name"] in ("outer", "work")))

        def test_task_frames_a_plain_call_and_a_send_of_one_node_never_share_an_index(self):
            _, frames = self.run_tasks(SAME_NODE_SOURCE)
            reviews = [frame for frame in self.tasks(frames, "start") if frame["ns"] == [] and frame["name"] == "review"]
            self.assertEqual(len(reviews), 3)
            self.assertEqual(len({frame["index"] for frame in reviews}), 3, [frame["index"] for frame in reviews])
            self.assertEqual(len({frame["step"] for frame in reviews}), 1)
            # Stable: the same graph run again numbers its tasks the same way.
            _, again = self.run_tasks(SAME_NODE_SOURCE)
            self.assertEqual([frame["index"] for frame in reviews],
                             [frame["index"] for frame in self.tasks(again, "start") if frame["ns"] == [] and frame["name"] == "review"])

        def test_task_frames_send_fanout_three_in_send_order_when_finishing_in_reverse(self):
            _, frames = self.run_tasks(FANOUT_SOURCE)
            root = [frame for frame in self.tasks(frames, "start") if frame["ns"] == []]
            reviews = [frame for frame in root if frame["name"] == "review"]
            self.assertEqual(len(reviews), 3)
            self.assertEqual(len({frame["id"] for frame in reviews}), 3)
            # The Send index counts every Send of the tick (the plain one is index 1): stable, not arrival order.
            self.assertEqual([frame["index"] for frame in root if frame["name"] in ("review", "plain")], [0, 1, 2, 3])
            self.assertEqual(len({frame["step"] for frame in root if frame["name"] in ("review", "plain")}), 1)
            finished = [frame["id"] for frame in self.tasks(frames, "result") if frame["ns"] == [] and frame["name"] == "review"]
            self.assertEqual(finished, [reviews[2]["id"], reviews[1]["id"], reviews[0]["id"]])

        def test_task_frames_loop_advances_step(self):
            _, frames = self.run_tasks(LOOP_SOURCE)
            steps = [frame["step"] for frame in self.tasks(frames, "start") if frame["ns"] == [] and frame["name"] == "review"]
            self.assertEqual(steps, [0, 1, 2])
            inner = [frame["step"] for frame in self.tasks(frames, "start") if frame["ns"] != [] and frame["name"] == "work"]
            self.assertEqual(inner, [0, 0, 0])

        def test_task_frames_interrupt_then_resume(self):
            with S.project(RESUME_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                _, first = self.turn(runtime, kind="interrupt", taskStatus=True)
                results = {(frame["name"], tuple(part.partition(":")[0] for part in frame["ns"])): frame
                           for frame in self.tasks(first, "result")}
                self.assertEqual(results[("ask", ("review",))]["status"], "waiting")
                self.assertEqual(results[("review", ())]["status"], "waiting")
                self.assertEqual(results[("plan", ("review",))]["status"], "succeeded")
                _, second = self.turn(runtime, "ok", taskStatus=True)
                starts = self.tasks(second, "start")
                self.assertEqual([(frame["name"], frame["index"], frame["step"]) for frame in starts if frame["ns"] == []],
                                 [("review", 0, 0)])
                after = {(frame["name"], len(frame["ns"])): frame for frame in self.tasks(second, "result")}
                self.assertEqual(after[("ask", 1)]["status"], "succeeded")
                self.assertEqual(after[("review", 0)]["status"], "succeeded")
                # The SDK resumes only the pending task of the subgraph: `plan` is not run or re-applied.
                self.assertNotIn(("plan", 1), after)
                self.assertTrue(all(frame["step"] == 0 for frame in self.tasks(second)))

        def test_task_frames_cached_results_close_without_advancing_the_tick(self):
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, kind="interrupt", taskStatus=True)
                _, second = self.turn(runtime, "ok", taskStatus=True)
                inner = [frame for frame in self.tasks(second) if frame["ns"] != []]
                self.assertEqual([(frame["phase"], frame["name"], frame.get("cached"), frame["step"]) for frame in inner],
                                 [("start", "left", None, 0), ("start", "right", None, 0),
                                  ("result", "left", True, 0), ("result", "right", None, 0)])
                # The re-applied write is a cached success; the task that ran now is a plain one.
                self.assertEqual([frame["status"] for frame in inner if frame["phase"] == "result"], ["succeeded", "succeeded"])

        def test_task_frames_cached_send_instances_are_the_finished_ones(self):
            with S.project(SEND_PAUSE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal, _ = self.turn(runtime, kind="interrupt", taskStatus=True, pauseMarker=True)
                pending = terminal["value"][0]["id"]
                _, second = self.turn(runtime, {"__omega_command__": {"resume_map": {pending: "go"}}}, taskStatus=True)
                starts = [frame for frame in self.tasks(second, "start") if frame["name"] == "work"]
                self.assertEqual([frame["index"] for frame in starts], [0, 1, 2])
                results = {frame["id"]: frame for frame in self.tasks(second, "result") if frame["name"] == "work"}
                self.assertEqual(set(results), {frame["id"] for frame in starts})
                # Instance 1 ran now; instances 0 and 2 are their saved writes, whichever order the SDK reports them in.
                self.assertIsNone(results[starts[1]["id"]].get("cached"))
                self.assertIs(results[starts[0]["id"]].get("cached"), True)
                self.assertIs(results[starts[2]["id"]].get("cached"), True)

        def test_task_frames_filtered(self):
            _, frames = self.run_tasks(FILTERED_SOURCE)
            self.assertEqual({tuple(frame["ns"]) for frame in self.tasks(frames)}, {()})  # runtime-created: undrawn
            _, frames = self.run_tasks(DEEP_SOURCE)
            depths = {len(frame["ns"]) for frame in self.tasks(frames)}
            self.assertEqual(max(depths), 8)
            self.assertEqual(depths, set(range(9)))
            _, frames = self.run_tasks(OVERFLOW_SOURCE)  # the whole picture is over its budget: no groups at all
            self.assertEqual({tuple(frame["ns"]) for frame in self.tasks(frames)}, {()})

        def test_task_frames_no_content_off_lane(self):
            with S.project(PRIVATE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal, frames = self.turn(runtime, kind="error", taskStatus=True, contentLane=False)
                text = json.dumps(self.tasks(frames))
                self.assertNotIn("secret text", text)
                self.assertNotIn('"input"', text)
                self.assertNotIn('"error"', text)
                failed = [frame for frame in self.tasks(frames, "result") if frame["status"] == "failed"]
                self.assertEqual([frame["name"] for frame in failed], ["boom", "review"])
            with S.project(PRIVATE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                _, frames = self.turn(runtime, kind="error", taskStatus=True)
                failed = [frame for frame in self.tasks(frames, "result") if frame["status"] == "failed"]
                # The node quotes the word the run was given ("input"); the text stays, the word does not.
                self.assertEqual(failed[0]["error"], "secret text [REDACTED]")
                # `wrote` follows the updates parts: a node that returns nothing wrote nothing.
                wrote = {(frame["name"], len(frame["ns"])): frame["wrote"] for frame in self.tasks(frames, "result")}
                self.assertIs(wrote[("quiet", 0)], True)  # an `updates` part is seen even for a node that returns None
                self.assertIs(wrote[("quiet", 1)], True)
                self.assertIs(wrote[("boom", 1)], False)  # a failed task wrote nothing
                self.assertIs(wrote[("review", 0)], False)

        def test_task_frames_replay_site(self):
            with S.project(REPLAY_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                _, plain = self.turn(runtime)
                self.assertEqual(self.tasks(plain), [])
                checkpoint = asyncio.run(checkpoint_before(root, "review"))
                status, off = replay(runtime, checkpoint)
                self.assertEqual(status, 200)
                self.assertEqual(self.tasks(off), [])
                status, on = replay(runtime, checkpoint, taskStatus=True)
                self.assertEqual(status, 200)
                for frame in on:
                    S.REGISTRY.validate_frame(frame)
                self.assertEqual(self.shape(on), [((), "start", "review"), (("review",), "start", "work"),
                                                 (("review",), "result", "work"), ((), "result", "review")])
                # Without the key the replay stream is byte-identical to the same stream with the task frames removed.
                self.assertEqual(self.same([frame for frame in on if frame["kind"] != "task"]), self.same(off))

        def test_task_status_key_other_than_true_is_refused(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value in (False, "true", 1, None):
                    status, _ = request(runtime, taskStatus=value)
                    self.assertEqual(status, 400)
                    status, _ = replay(runtime, "any-checkpoint", taskStatus=value)
                    self.assertEqual(status, 400)

        def test_task_frames_cancel(self):
            _, frames = self.run_tasks(CANCEL_SOURCE, kind="error")
            statuses = {(frame["name"], len(frame["ns"])): frame["status"] for frame in self.tasks(frames, "result")}
            self.assertEqual(statuses[("stop", 1)], "cancelled")

        def test_tasks_payload_keys_pinned(self):
            # The SDK payloads the adapter reads (a pinned-version tripwire).
            async def collect():
                graph = importlib.import_module("selected").agent
                seen = []
                async for namespace, mode, value in graph.astream(S.INPUT, stream_mode=["tasks"], subgraphs=True, version="v1"):
                    seen.append(value)
                return seen
            with S.project(NESTED_SOURCE, GRAPHS) as root:
                sys.path.insert(0, str(root))
                try:
                    sys.modules.pop("selected", None)
                    seen = asyncio.run(collect())
                finally:
                    sys.path.remove(str(root))
                    sys.modules.pop("selected", None)
            self.assertEqual({tuple(sorted(item)) for item in seen}, {
                ("id", "input", "name", "triggers"), ("error", "id", "interrupts", "name", "result")})

    class TaskStatusControls(Helpers):
        def test_requests_without_the_key_carry_no_task_frames(self):
            for source in (NESTED_SOURCE, FANOUT_SOURCE):
                with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    _, frames = self.turn(runtime)
                    self.assertEqual(self.tasks(frames), [])

        def test_the_key_adds_task_frames_and_changes_no_other_frame(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                _, off = self.turn(runtime, threadId="off")
                _, on = self.turn(runtime, taskStatus=True, threadId="on")
                self.assertEqual(self.same([frame for frame in on if frame["kind"] != "task"]), self.same(off))

        def test_requested_tasks_stream_still_gives_its_own_update_frames(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                _, off = self.turn(runtime, streamModes=["tasks"], threadId="off")
                _, on = self.turn(runtime, streamModes=["tasks"], taskStatus=True, threadId="on")
                self.assertTrue(any(frame["kind"] == "update" and frame["data"].get("event") == "graph_task" for frame in off))
                self.assertEqual(self.same([frame for frame in on if frame["kind"] != "task"]), self.same(off))
                self.assertTrue(self.tasks(on))

        def test_validate_frame_refuses_a_task_frame_outside_its_shape(self):
            good = {"kind": "task", "ns": ["a:1"], "phase": "start", "id": "x", "name": "n", "step": 0, "index": 0}
            S.REGISTRY.validate_frame(good)
            for change in ({"phase": "middle"}, {"name": "a:b"}, {"name": "a|b"}, {"id": ""}, {"step": -1}, {"step": True},
                           {"ns": ["a|b"]}, {"ns": ["a:1"] * 9}, {"input": {}}, {"index": -1}, {"status": "succeeded"},
                           {"phase": "result", "status": "done", "wrote": True},
                           {"phase": "result", "status": "succeeded", "wrote": 1},
                           {"phase": "result", "status": "succeeded", "wrote": True, "error": "x"},
                           {"phase": "result", "status": "failed", "wrote": False, "error": "x" * 241},
                           {"phase": "result", "status": "succeeded", "wrote": True, "cached": False}):
                frame = {**good, **change}
                if frame["phase"] == "result":
                    frame.pop("index", None)
                with self.assertRaises(ValueError, msg=json.dumps(change)):
                    S.REGISTRY.validate_frame(frame)

    return TaskStatus, TaskStatusControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_task_status_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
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
    record = {"schema": "langgraph-task-status-tests/1", "cases": result.rows,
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
        print("SETUP_ERROR task_status_fixture", flush=True)
        raise SystemExit(2)
