"""The run of an agent on a server through FleetClient and AsyncFleetClient: its answer, its events and its wait.

A loopback server answers as the Console and Workspace server does: a run is read as ``{conversation, messages,
receipts}`` (under ``/os/agents`` as ``{agent, run, messages, receipts}``), and a message holds its text as ``text``.
Protocol simulation only; no model or external API is used.
"""

import argparse
import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib
import importlib.util
import json
from pathlib import Path
import socket
import struct
import sys
import threading
import time
import types
import unittest
from unittest import mock


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
RUN = "conv_1"
AT = "2026-12-24T00:00:00Z"


class Connection:
    """One connection to the live events. Text has no event id, as on the real server."""

    def __init__(self, handler):
        self.handler = handler

    def send(self, kind, event_id=None, **data):
        event = json.dumps({"seq": event_id or 0, "conversationId": RUN, "at": AT, "type": kind, **data})
        self.write(("" if event_id is None else f"id: {event_id}\n") + f"event: {kind}\ndata: {event}\n\n")

    def write(self, text):
        self.handler.wfile.write(text.encode())
        self.handler.wfile.flush()

    def quiet(self, seconds):
        """Only the sign of life that the real server sends now and then, for as long as the client listens."""
        end = time.monotonic() + seconds
        try:
            while time.monotonic() < end:
                self.write(": still here\n\n")
                time.sleep(0.05)
        except OSError:
            pass

    def text(self, *parts, message="live-1"):
        for part in parts:
            self.send("message_delta", messageId=message, role="agent", delta=part)

    def complete(self, whole, event_id, message="m1"):
        self.send("message_complete", event_id, message={"id": message, "conversationId": RUN, "role": "agent", "text": whole, "at": AT})

    def end(self, status, event_id):
        self.send("status", event_id, status=status)
        self.send("done", event_id + 1)

    def cut_hard(self):
        """Resets the connection instead of closing it."""
        time.sleep(0.05)
        self.handler.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        self.handler.server.shutdown_request = self.handler.server.close_request


class Chunks:
    """The answer in chunks, as Node sends it. One that is torn has no last chunk, and its connection still closes in order."""

    def __init__(self, stream):
        self.stream = stream

    def write(self, data):
        self.stream.write(b"%x\r\n%s\r\n" % (len(data), data))

    def flush(self):
        self.stream.flush()


class StandIn:
    """statuses: what each read of the run says, the last one stays. started_as: the status in the reply that starts it.
    on_read is called at each read of the run. events: what each connection to the live events does, the last one stays;
    None does not answer for a second, a number refuses it with that HTTP status, "torn" breaks off without an event.
    studio gives the body of a start on Studio that waits for its run, and may take its time. reads_refused: nobody may
    read a run. output: the run tells this, and no messages."""

    def __init__(self, statuses=("done",), started_as="active", answers=(), output=None, on_read=lambda: None, events=(),
                 studio=lambda: {"id": RUN, "workflowId": "helper", "status": "succeeded", "output": "Hello!"}, reads_refused=False):
        self.events = list(events)
        self.studio, self.reads_refused = studio, reads_refused
        self.on_read = on_read
        self.statuses, self.started_as, self.answers, self.output = list(statuses), started_as, answers, output
        self.requests = []
        self.chunked = False
        stand_in = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_GET(self):
                stand_in.answer(self)

            def do_POST(self):
                self.rfile.read(int(self.headers.get("content-length") or 0))
                stand_in.answer(self)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def paths(self):
        return [f"{method} {path}" for method, path, _headers in self.requests]

    def answer(self, handler):
        path = handler.path.split("?")[0]
        self.requests.append((handler.command, path, dict(handler.headers.items())))
        if path.endswith("/events") and self.events:
            act = self.events.pop(0) if len(self.events) > 1 else self.events[0]
            if act is None:
                handler.close_connection = True
                return time.sleep(1)
            if isinstance(act, int):
                return self.send(handler, act, {"error": {"message": "Not now."}})
            handler.send_response(200)
            if act == "torn" or self.chunked:
                handler.send_header("transfer-encoding", "chunked")
            if act == "torn":
                act = lambda connection: Chunks(connection.handler.wfile).write(b": hello\n\n")
            handler.send_header("content-type", "text/event-stream")
            handler.end_headers()
            handler.close_connection = True
            return act(Connection(handler))
        if handler.command == "GET":
            self.on_read()
            if self.reads_refused:
                return self.send(handler, 403, {"error": {"code": "forbidden", "message": "Not permitted."}})
        prefer = handler.headers.get("prefer")
        if path == "/studio/v1/runs" and prefer != "respond-async":
            # As Studio does: the head at once, naming the run, when the caller asks for it; the run when it stops.
            handler.send_response(200)
            handler.send_header("content-type", "application/json")
            if prefer == "respond-early":
                handler.send_header("content-location", f"/studio/v1/runs/{RUN}")
            handler.end_headers()
            handler.close_connection = True
            body = self.studio()
            return None if body is None else handler.wfile.write(json.dumps(body).encode())
        if path.startswith("/studio/v1/runs"):
            started = handler.command == "POST"
            status = "running" if started else self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
            output = {"output": "Hello!"} if status == "succeeded" else {}
            return self.send(handler, 202 if started else 200, {"id": RUN, "workflowId": "helper", "status": status, **output})
        agents = path.startswith("/os/agents/helper/runs")
        if not agents and not path.startswith("/workspace/conversations"):
            return self.send(handler, 404, {"error": {"code": "not_found", "message": "No such route."}})
        if handler.command == "POST":
            return self.send(handler, 201, {**self.run(agents, self.started_as), "firstMessage": self.message("user", "Say hello", 0)})
        status = self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
        messages = [self.message("user", "Say hello", 0)] + [self.message("agent", text, i + 1) for i, text in enumerate(self.answers)]
        reply = {**self.run(agents, status), "messages": messages, "receipts": [{"id": "r1"}]}
        if self.output is not None:
            del reply["messages"]
            reply["run" if agents else "conversation"]["output"] = self.output
        return self.send(handler, 200, reply)

    @staticmethod
    def run(agents, status):
        conversation = {"id": RUN, "title": "Greeting", "status": status, "createdAt": AT}
        return {"agent": {"name": "helper"}, "run": conversation} if agents else {"conversation": conversation}

    @staticmethod
    def message(role, text, index):
        return {"id": f"m{index}", "conversationId": RUN, "role": role, "text": text, "at": AT}

    @staticmethod
    def send(handler, status, body):
        data = json.dumps(body).encode()
        handler.send_response(status)
        handler.send_header("content-type", "application/json")
        handler.send_header("content-length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)


class FleetRuns(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(HERE.parent / "src"))
        cls.module = importlib.import_module("omega_client")
        cls.fleet = importlib.import_module("omega_client.fleet")

    def stand_in(self, **options):
        server = StandIn(**options)
        self.addCleanup(server.close)
        return server

    def client(self, server, **options):
        return self.module.FleetClient(server.url, **options)

    def test_the_answer_comes_back_from_invoke_and_get_run(self):
        for surface in ("os", "workspace"):
            with self.subTest(surface=surface):
                server = self.stand_in(statuses=("active", "done"), answers=("Let me think.", "Hello!"))
                fleet = self.client(server)
                invoked = fleet.invoke("helper", "Say hello", surface=surface, poll_interval=0.005)
                read = fleet.get_run(RUN, agent="helper", surface=surface)
                for run in (invoked, read):
                    self.assertEqual((run.id, run.status, run.output, run.surface), (RUN, "done", "Hello!", surface))
                    self.assertEqual([(m.role, m.content, m.created_at) for m in run.messages],
                                     [("user", "Say hello", AT), ("agent", "Let me think.", AT), ("agent", "Hello!", AT)])
                    self.assertEqual(run.raw, {"id": RUN, "title": "Greeting", "status": "done", "createdAt": AT})
                    self.assertEqual(run.to_dict()["output"], "Hello!")

    def test_the_async_client_brings_the_answer_too(self):
        server = self.stand_in(statuses=("active", "done"), answers=("Hello!",))

        async def main():
            return await self.module.AsyncFleetClient(server.url).invoke("helper", "Say hello", poll_interval=0.005)

        self.assertEqual(asyncio.run(main()).output, "Hello!")

    def test_the_answer_is_read_once_more_when_the_run_is_over_as_soon_as_it_is_started(self):
        server = self.stand_in(started_as="done", answers=("Hello!",))
        self.assertEqual(self.client(server).invoke("helper", "Say hello").output, "Hello!")
        self.assertEqual(server.paths(), ["POST /os/agents/helper/runs", f"GET /os/agents/helper/runs/{RUN}"])

    def test_the_output_is_none_when_the_agent_wrote_nothing(self):
        run = self.client(self.stand_in(statuses=("error",))).invoke("helper", "Say hello", poll_interval=0.005)
        self.assertEqual((run.status, run.output, len(run.messages)), ("error", None, 1))

    def test_a_run_started_without_waiting_is_one_request(self):
        server = self.stand_in(answers=("Hello!",))
        run = self.client(server).invoke("helper", "Say hello", async_run=True)
        self.assertEqual((run.status, run.output, len(server.requests)), ("active", None, 1))

    def clock(self, seconds):
        """Lets the clock of the client run ahead: each call of the returned function adds seconds."""
        ahead = [0.0]
        clock = types.SimpleNamespace(monotonic=lambda: time.monotonic() + ahead[0], sleep=lambda _seconds: None)
        patch = mock.patch.object(self.fleet, "time", clock)
        patch.start()
        self.addCleanup(patch.stop)
        return lambda: ahead.__setitem__(0, ahead[0] + seconds)

    def failure(self, call):
        with self.assertRaises(self.module.FleetError) as caught:
            call()
        return caught.exception

    def test_the_wait_goes_on_for_ten_minutes_and_its_error_names_the_run(self):
        server = self.stand_in(statuses=("active", "active", "active", "done"), answers=("Hello!",), on_read=self.clock(150))
        self.assertEqual(self.client(server).invoke("helper", "Say hello").output, "Hello!")
        slow = self.stand_in(statuses=("active",), on_read=self.clock(150))
        error = self.failure(lambda: self.client(slow).invoke("helper", "Say hello"))
        self.assertEqual((type(error), error.code, error.status), (self.module.FleetError, "timeout", None))
        self.assertEqual(str(error), f"Timed out waiting for run {RUN} to settle (status=active). The run goes on: "
                                     f"read it with get_run('{RUN}'). Calling again starts the work a second time, unless both calls have the same idempotency_key. Set timeout to wait longer.")
        self.assertEqual(len(slow.requests), 5)

    def test_a_timeout_that_the_caller_set_is_kept(self):
        server = self.stand_in(statuses=("active",), on_read=self.clock(20))
        changed = self.client(server)
        changed.timeout = 30.0
        remote = self.module.connect(server.url, "token", timeout=45).fleet
        for call in (lambda: self.client(server).invoke("helper", "Say hello", timeout=45),
                     lambda: self.client(server, timeout=45).invoke("helper", "Say hello"),
                     lambda: remote.invoke("helper", "Say hello"),
                     lambda: changed.invoke("helper", "Say hello")):
            before = len(server.requests)
            self.assertEqual(self.failure(call).code, "timeout")
            self.assertLess(len(server.requests) - before, 6)

    def test_a_start_without_an_answer_says_that_the_run_may_have_been_started(self):
        again = "The run may have been started: look with runs('helper'). Calling again starts the work a second time, unless both calls have the same idempotency_key."
        for close in (False, True):
            with socket.create_server(("127.0.0.1", 0)) as listener:
                def serve():
                    while True:
                        try:
                            connection, _address = listener.accept()
                        except OSError:
                            return
                        held.append(connection)
                        if close:
                            connection.recv(65536)
                            connection.close()
                held = []
                threading.Thread(target=serve, daemon=True).start()
                url = f"http://127.0.0.1:{listener.getsockname()[1]}"
                for surface in ("os", "workspace", "studio"):
                    with self.subTest(close=close, surface=surface):
                        error = self.failure(lambda: self.module.FleetClient(url, timeout=0.3).invoke("helper", "Say hello", surface=surface))
                        self.assertEqual((error.code, error.status), ("network_error", None))
                        self.assertTrue(str(error).endswith(f". {again}"), str(error))
                for connection in held:
                    connection.close()
        # Nobody listens on port 1, so nothing was sent.
        refused = self.failure(lambda: self.module.FleetClient("http://127.0.0.1:1").invoke("helper", "Say hello"))
        self.assertNotIn("may have been started", str(refused))

    def test_the_deployment_clients_give_their_fleet_the_long_wait_too(self):
        aio = importlib.import_module("omega_client.aio")
        for fleet in (self.module.connect("http://127.0.0.1:1", "token").fleet, self.module.connect("http://127.0.0.1:1", "token", timeout=None).fleet,
                      aio.async_connect("http://127.0.0.1:1", "token").fleet._sync):
            self.assertEqual((fleet.timeout, fleet._wait_limit(None)), (45.0, 600.0))

    def test_a_refused_or_interrupted_run_ends_the_wait(self):
        for status in ("refused", "interrupted"):
            with self.subTest(status=status):
                server = self.stand_in(statuses=(status,), studio=lambda: {"id": RUN, "workflowId": "helper", "status": status})
                fleet = self.client(server, mode="studio", timeout=1)
                self.assertEqual(fleet.invoke("helper", "Say hello").status, status)

    def test_a_cancelled_async_wait_ends_at_once(self):
        server = self.stand_in(statuses=("active",))

        async def main():
            async with self.module.AsyncFleetClient(server.url) as fleet:
                await asyncio.wait_for(fleet.invoke("helper", "Say hello"), 0.4)

        started = time.monotonic()
        with self.assertRaises(asyncio.TimeoutError):
            asyncio.run(main())
        self.assertLess(time.monotonic() - started, 5)

    def test_studio_answers_the_start_itself_so_nobody_needs_the_right_to_read_runs(self):
        server = self.stand_in(reads_refused=True)
        for options in ({}, {"timeout": 45}):
            run = self.client(server, **options).invoke("helper", "Say hello", surface="studio")
            self.assertEqual((run.id, run.status, run.output), (RUN, "succeeded", "Hello!"))
        self.assertEqual(server.paths(), ["POST /studio/v1/runs"] * 2)
        prefer = [{k.lower(): v for k, v in headers.items()}.get("prefer") for _method, _path, headers in server.requests]
        self.assertEqual(prefer, ["respond-early"] * 2)

    def test_a_studio_run_that_outlasts_its_request_is_read_by_its_id(self):
        for name, studio in (("outlasts", lambda: time.sleep(2)), ("torn", lambda: None)):
            with self.subTest(name):
                server = self.stand_in(statuses=("running", "succeeded"), studio=studio)
                fleet = self.client(server)
                fleet.timeout = 0.3
                run = fleet.invoke("helper", "Say hello", surface="studio", timeout=20, poll_interval=0.005)
                self.assertEqual((run.status, run.output), ("succeeded", "Hello!"))
                self.assertEqual(server.paths(), ["POST /studio/v1/runs", *[f"GET /studio/v1/runs/{RUN}"] * 2])

    def test_an_error_after_studio_named_the_run_names_it_too(self):
        slow = self.stand_in(studio=lambda: time.sleep(2))
        late = self.failure(lambda: self.client(slow, timeout=0.3).invoke("helper", "Say hello", surface="studio"))
        self.assertEqual((late.code, late.status), ("network_error", None))
        self.assertRegex(str(late), r"^Network request to /studio/v1/runs failed: .*timed out\. The run may still go on: "
                                    rf"read it with get_run\('{RUN}'\)\. Calling again starts the work a second time, unless both calls have the same idempotency_key\.$")
        self.assertEqual(len(slow.requests), 1)

        refused = self.failure(lambda: self.client(self.stand_in(studio=lambda: None, reads_refused=True)).invoke("helper", "Hi", surface="studio"))
        # It may start runs and not read them: the error tells how its own request ended.
        self.assertEqual((type(refused), refused.code, refused.status), (self.module.FleetError, "network_error", None))
        self.assertIn(f"The run may still go on: read it with get_run('{RUN}').", str(refused))

        error = {"code": "run_failed", "message": "The run could not be saved."}
        failed = self.failure(lambda: self.client(self.stand_in(studio=lambda: {"status": 500, "error": error})).invoke("helper", "Hi", surface="studio"))
        self.assertEqual((type(failed), failed.status, failed.code, failed.message, failed.details),
                         (self.module.FleetServerError, 500, *error.values(), error))

    def test_a_cancelled_async_wait_ends_the_request_that_studio_holds(self):
        server = self.stand_in(studio=lambda: time.sleep(8))

        async def main():
            async with self.module.AsyncFleetClient(server.url) as fleet:
                await asyncio.wait_for(fleet.invoke("helper", "Say hello", surface="studio", idempotency_key="greeting-1"), 0.4)

        started = time.monotonic()
        with self.assertRaises(asyncio.TimeoutError):
            asyncio.run(main())
        self.assertLess(time.monotonic() - started, 4)
        self.assertEqual(server.paths(), ["POST /studio/v1/runs"])

    def test_the_idempotency_key_is_the_callers_and_never_our_own(self):
        server = self.stand_in()
        self.client(server).invoke("helper", "Say hello", idempotency_key="greeting-1", poll_interval=0.005)
        self.client(server).invoke("helper", "Say hello", poll_interval=0.005)
        keys = [{k.lower(): v for k, v in headers.items()}.get("idempotency-key") for method, _path, headers in server.requests if method == "POST"]
        self.assertEqual(keys, ["greeting-1", None])

    def follow(self, server, client=None, **options):
        """The events of one stream, their text together, and the error that ended it."""
        events, error = [], None
        try:
            for event in (client or self.client(server)).stream("helper", "Say hello", **{"reconnect_delay": 0.001, **options}):
                events.append(event)
        except self.module.FleetError as caught:
            error = caught
        return events, "".join(event.text or "" for event in events), error

    @staticmethod
    def steps(*steps):
        """One connection that does these steps and then ends."""
        def run(connection):
            for step in steps:
                step(connection)
        return run

    started = staticmethod(lambda c: c.send("status", 1, status="active"))
    hard = staticmethod(lambda c: c.cut_hard())

    @staticmethod
    def says(*parts, **options):
        return lambda c: c.text(*parts, **options)

    @staticmethod
    def completes(whole, event_id, *message):
        return lambda c: c.complete(whole, event_id, *message)

    @staticmethod
    def ends(status, event_id):
        return lambda c: c.end(status, event_id)

    def live(self, *steps, **options):
        events, _text, error = self.follow(self.stand_in(events=(self.steps(*steps, self.ends("done", 9)),)), **options)
        self.assertIsNone(error)
        return [event.text or event.type for event in events[:-1]]

    def test_text_that_the_server_does_not_send_live_comes_before_the_whole_message(self):
        server = self.stand_in(events=(self.steps(self.says("Two "), self.completes("Two are left.", 1), self.ends("done", 2)),))
        events, text, _error = self.follow(server)
        self.assertEqual((text, [event.type for event in events]), ("Two are left.", ["message_delta", "message_delta", "message_complete", "status"]))
        self.assertEqual({key: events[1].data[key] for key in ("messageId", "role", "delta")}, {"messageId": "live-1", "role": "agent", "delta": "are left."})
        self.assertEqual(self.live(self.completes("I check the stock.", 1), self.completes("Two are left.", 2, "m2")),
                         ["I check the stock.", "message_complete", "Two are left.", "message_complete"])

    def test_a_whole_message_and_its_live_text_that_differ(self):
        self.assertEqual(self.live(self.says("Perhaps "), self.completes("Two are left.", 1), self.says("\nI set one aside.\n"), self.completes("I set one aside.", 2, "m2")),
                         ["Perhaps ", "Two are left.", "message_complete", "\nI set one aside.\n", "message_complete"])
        # A text that the agent took back stands in the middle of the message.
        self.assertEqual(self.live(self.says("Two"), self.completes("I count: Two are left.", 1)), ["Two", "I count: Two are left.", "message_complete"])
        # Console's event writer leaves out what repeats the end of the text before.
        server = self.stand_in(statuses=("active",), events=(
            self.steps(self.says("Two of **A4**"), self.completes("Two of **A4**", 1), self.says("Set one "), self.hard),
            self.steps(self.says("**Set one ", "aside"), self.completes("**Set one aside.**", 2, "m2"), self.ends("done", 3))))
        events, _text, error = self.follow(server)
        self.assertEqual(([event.text for event in events if event.type == "message_delta"], error), (["Two of **A4**", "Set one ", "aside", ".**"], None))
        self.assertEqual(self.live(self.says("Two of **A4**"), self.completes("Two of **A4**", 1), self.says("Set one "), self.completes("**Set one aside.**", 2, "m2")),
                         ["Two of **A4**", "message_complete", "Set one ", "aside.**", "message_complete"])

    def test_a_message_that_comes_again_or_that_the_caller_may_have_in_part_adds_no_text(self):
        self.assertEqual(self.live(self.completes("Two are left.", 1), self.completes("Two are left.", 1), self.says("I set "),
                                   self.completes("Two are left.", 1), self.completes("I set one aside.", 2, "m2")),
                         ["Two are left.", "message_complete", "message_complete", "I set ", "message_complete", "one aside.", "message_complete"])
        self.assertEqual(self.live(self.completes("I check the stock.", 5), self.completes("Two are left.", 6, "m2"), run_id=RUN, last_event_id="4"),
                         ["message_complete", "Two are left.", "message_complete"])

    def step(self, kind, message="", words=""):
        if kind == "text":
            return self.says(words, message=message)
        if kind == "whole":
            return self.completes(words, int(message[1:]), message)
        return self.hard if kind == "cut" else self.ends("done", 8)

    def test_every_word_of_the_agent_comes_once(self):
        """What the server sends, and what becomes of it. The TypeScript client and the command run the same cases."""
        for case in json.loads((HERE / "fleet-text-cases.json").read_text(encoding="utf-8")):
            with self.subTest(case["name"]):
                events = [steps if isinstance(steps, int) else self.steps(*(self.step(*step) for step in steps)) for steps in case["connections"]]
                server = self.stand_in(statuses=("done" if "answers" in case else "active",), answers=case.get("answers", ()), output=case.get("output"), events=events)
                events, _text, error = self.follow(server, **({"run_id": RUN, "last_event_id": "1"} if case.get("resumed") else {}))
                if case.get("error"):
                    self.assertEqual(error.code, "server_error")
                else:
                    self.assertEqual((error, events[-1].type, events[-1].status), (None, "status", "done"))
                self.assertEqual(["|" if event.type == "message_complete" else event.text for event in events if event.type.startswith("message_")], case["events"])

    AWAY = {"refused with 503": 503, "refused with 403": 403, "torn": "torn", "silent": lambda c: c.quiet(1), "unanswered": None}
    ANSWERS = ("I check the stock.", "Two are left.", "I set one aside.")

    def test_all_messages_of_a_run_come_when_its_events_stay_away(self):
        for name, away in self.AWAY.items():
            for case, before in (("in the first", (self.started, self.says("I check "))),
                                 ("after the first", (self.says("I check "), self.completes("I check the stock.", 1)))):
                with self.subTest(events=name, cut=case):
                    server = self.stand_in(answers=self.ANSWERS, events=(self.steps(*before, self.hard), away))
                    events, text, error = self.follow(server, self.client(server, timeout=0.2))
                    self.assertEqual((text, error), ("".join(self.ANSWERS), None))
                    self.assertEqual((events[-1].type, events[-1].status), ("status", "done"))
                    self.assertEqual([event.text for event in events if event.text][-2:], list(self.ANSWERS[1:]))
                    self.assertEqual([event.data["messageId"] for event in events if event.text], ["live-1", "live-1", "m2", "m3"])

    def test_an_error_names_the_run_when_nobody_can_know_what_is_missing(self):
        resumed = {"run_id": RUN, "last_event_id": "4"}
        codes = {503: "server_error", 403: "forbidden"}
        for name, away in self.AWAY.items():
            for case, options, begun in (("resumed", resumed, None), ("another text", {}, "Perhaps "), ("resumed, begins two of them", resumed, "I ")):
                with self.subTest(events=name, case=case):
                    events = (away,) if begun is None else (self.steps(self.says(begun), self.hard), away)
                    server = self.stand_in(answers=self.ANSWERS, events=events)
                    _events, text, error = self.follow(server, self.client(server, timeout=0.2), **options)
                    self.assertEqual(text, begun or "")
                    self.assertIsNotNone(error)
                    self.assertEqual(error.code, codes.get(away, "network_error"))
                    if away == 403 and begun is None:
                        # A first connection that is refused for good ends the stream as before, with the server's own words.
                        self.assertEqual(str(error), "Not now.")
                    else:
                        self.assertTrue(str(error).endswith(f". The run is over (done), but its last events could not be read, so part of its text may be missing: read it with get_run('{RUN}')."), str(error))

    def test_two_messages_of_the_same_words_and_a_cut_text_that_begins_no_message(self):
        server = self.stand_in(answers=("Checked.", "Checked."), events=(self.steps(self.completes("Checked.", 1), self.hard), 503))
        self.assertEqual(self.follow(server)[1:], ("Checked.Checked.", None))
        server = self.stand_in(answers=self.ANSWERS, events=(self.steps(self.started, self.says("Perhaps "), self.hard), self.steps()))
        _events, text, error = self.follow(server)
        self.assertEqual((text, error and error.code), ("Perhaps ", "network_error"))

    def test_what_can_be_known_after_a_resume_and_without_event_ids(self):
        server = self.stand_in(answers=self.ANSWERS, events=(self.steps(self.says("Two "), self.hard), 503))
        self.assertEqual(self.follow(server, run_id=RUN, last_event_id="4")[1:], ("Two are left.I set one aside.", None))
        server = self.stand_in(answers=("Two are left.",), events=(
            self.steps(self.says("Perhaps "), self.hard), self.steps(self.says("Perhaps two are left."), lambda c: c.send("done"))))
        self.assertEqual(self.follow(server)[1:], ("Perhaps two are left.", None))
        server = self.stand_in(answers=("Two are left.",), events=(self.steps(self.started, self.says("Perhaps ")), self.steps()))
        self.assertEqual(self.follow(server)[1:], ("Perhaps ", None))

    def test_a_lost_connection_is_opened_again_and_the_text_comes_once(self):
        for cut in ((), (self.hard,)):
            with self.subTest(cut="hard" if cut else "clean"):
                server = self.stand_in(statuses=("active",), events=(
                    self.steps(self.started, self.says("Hello", ", wor"), *cut),
                    self.steps(self.says("Hello, world", "!"), self.completes("Hello, world!", 2), self.ends("done", 3))))
                events, text, error = self.follow(server)
                self.assertIsNone(error)
                self.assertEqual(text, "Hello, world!")
                self.assertEqual([event.type for event in events], ["status", *["message_delta"] * 4, "message_complete", "status"])
                self.assertEqual((events[3].text, events[3].data["delta"]), ("ld", "ld"))
                self.assertEqual(self.resumed_after(server), [None, "1"])
                self.assertEqual(sum(path.startswith("POST") for path in server.paths()), 1)

    def test_the_async_stream_does_the_same(self):
        server = self.stand_in(statuses=("active",), events=(
            self.steps(self.started, self.says("Hel")), self.steps(self.says("Hello!"), self.completes("Hello!", 2), self.ends("done", 3))))

        async def main():
            return [event.text async for event in self.module.AsyncFleetClient(server.url).stream("helper", "Say hello", reconnect_delay=0.001) if event.text]

        self.assertEqual(asyncio.run(main()), ["Hel", "lo!"])

    def test_text_that_comes_again_in_other_pieces_is_left_out(self):
        server = self.stand_in(statuses=("active",), events=(
            self.steps(self.started, self.says("One two")), self.steps(self.says("One")), self.steps(self.says("One", " two", " three")),
            self.steps(self.says("One two three", " four"), self.completes("One two three four", 2), self.ends("done", 3))))
        self.assertEqual(self.follow(server)[1:], ("One two three four", None))

    def test_another_text_after_the_cut_is_handed_on_as_it_comes(self):
        server = self.stand_in(statuses=("active",), events=(
            self.steps(self.started, self.says("Hello")), self.steps(self.says("Good evening"), self.completes("Good evening", 2), self.ends("done", 3))))
        self.assertEqual([event.text for event in self.follow(server)[0] if event.text], ["Hello", "Good evening"])

    def test_the_end_of_a_message_that_was_finished_during_the_cut_is_not_lost(self):
        server = self.stand_in(statuses=("active",), events=(
            self.steps(self.started, self.says("First, I re")),
            self.steps(self.completes("First, I read it.", 2), self.says(" Then I answer.", message="live-2"), self.completes(" Then I answer.", 3), self.ends("done", 4))))
        self.assertEqual(self.follow(server)[1:], ("First, I read it. Then I answer.", None))

    def test_half_an_event_at_the_cut_is_not_handed_on(self):
        for half in ("data", "data:", "data: ", "data:\n", 'data: {"type":"message_complete","mess'):
            with self.subTest(half=half):
                server = self.stand_in(statuses=("active",), events=(
                    self.steps(self.started, self.says("Hel"), lambda c: c.write(f"id: 2\nevent: message_complete\n{half}")),
                    self.steps(self.says("Hello!"), self.completes("Hello!", 2), self.ends("done", 3))))
                events, text, error = self.follow(server)
                self.assertEqual((text, error), ("Hello!", None))
                self.assertEqual([event.type for event in events], ["status", "message_delta", "message_delta", "message_complete", "status"])
                self.assertEqual(self.resumed_after(server), [None, "1"])

    def resumed_after(self, server):
        """The last event id that each connection to the live events asked for."""
        return [{k.lower(): v for k, v in headers.items()}.get("last-event-id") for _method, path, headers in server.requests if path.endswith("/events")]

    def test_a_run_that_asked_for_an_approval_during_the_cut_goes_on(self):
        for cut in ((), (self.hard,)):
            for status in ("done", "error"):
                with self.subTest(cut="hard" if cut else "clean", status=status):
                    server = self.stand_in(statuses=("waiting_approval",), events=(
                        self.steps(self.started, self.says("May I?"), *cut),
                        self.steps(lambda c: c.quiet(0.6), self.completes("May I? Sent.", 2), self.ends(status, 3))))
                    events, text, error = self.follow(server, self.client(server, timeout=0.2))
                    self.assertEqual((text, error), ("May I? Sent.", None))
                    self.assertEqual((events[-1].type, events[-1].status), ("status", status))

    def test_a_run_that_still_waits_when_the_server_ends_its_events_each_time(self):
        server = self.stand_in(statuses=("waiting_approval",), events=(self.steps(self.started),))
        events, _text, error = self.follow(server)
        self.assertEqual((events[-1].type, events[-1].status, error), ("status", "waiting_approval", None))
        self.assertEqual(len(self.resumed_after(server)), 6)

    def test_the_missed_events_of_a_run_that_is_over_are_asked_for_again(self):
        server = self.stand_in(events=(
            self.steps(self.started, self.hard), self.steps(self.hard), self.steps(self.hard),
            self.steps(lambda c: c.send("tool_finished", 2), self.completes("Hello!", 3), self.ends("done", 4))))
        events, _text, error = self.follow(server)
        self.assertIsNone(error)
        self.assertEqual([event.type for event in events], ["status", "tool_finished", "message_delta", "message_complete", "status"])

    def test_missed_events_are_asked_for_on_after_those_that_came(self):
        server = self.stand_in(events=(
            self.steps(self.started), self.steps(lambda c: c.send("tool_started", 2), lambda c: c.quiet(1)),
            self.steps(lambda c: c.send("tool_output", 3)), self.steps(lambda c: c.send("tool_finished", 4), self.ends("done", 5))))
        events, _text, error = self.follow(server, self.client(server, timeout=0.2))
        self.assertIsNone(error)
        self.assertEqual([event.type for event in events], ["status", "tool_started", "tool_output", "tool_finished", "status"])

    def test_events_without_ids_are_not_asked_for_twice_when_the_run_is_over(self):
        server = self.stand_in(answers=("Hello!",), events=(self.steps(lambda c: c.send("tool_started"), self.says("Hel")),))
        events, text, _error = self.follow(server)
        self.assertEqual(([event.type for event in events], text), (["tool_started", "message_delta", "message_delta", "status"], "Hello!"))
        self.assertEqual(len(self.resumed_after(server)), 1)

    def test_no_text_is_made_up_for_a_caller_who_resumes_after_an_event(self):
        resumed = {"run_id": RUN, "last_event_id": "9"}
        silent = self.stand_in(answers=("Hello!",), events=(self.steps(),))
        self.assertEqual([event.type for event in self.follow(silent, **resumed)[0]], ["status"])
        cut = self.stand_in(answers=("Hello!",), events=(self.steps(self.says("Hel")), self.steps()))
        self.assertEqual(self.follow(cut, **resumed)[1:], ("Hello!", None))

    def test_the_events_of_a_finished_run_are_not_waited_for_when_the_server_is_silent(self):
        for name, act in (("holds the connection open", self.steps(lambda c: c.quiet(3))), ("does not answer", None)):
            with self.subTest(server=name):
                server = self.stand_in(answers=("Hello!",), events=(self.steps(self.started), act))
                started = time.monotonic()
                events, text, error = self.follow(server, self.client(server, timeout=0.2))
                self.assertLess(time.monotonic() - started, 2)
                self.assertEqual((text, events[-1].status, error), ("Hello!", "done", None))
                self.assertEqual(len(self.resumed_after(server)), 2)

    def test_a_run_that_is_over_at_its_start_keeps_what_the_start_said(self):
        client = self.client(self.stand_in())
        replies = [{"conversation": {"id": RUN, "status": "waiting_approval", "agent": "starter"}},
                   {"conversation": {"id": RUN, "status": "active"}, "messages": [{"id": "m1", "role": "agent", "text": "May I?"}]}]
        with mock.patch.object(client, "_request_json", lambda *_args, **_options: replies.pop(0)):
            run = client.invoke("helper", "Say hello", surface="workspace")
        self.assertEqual((run.agent, run.status, run.output, len(run.messages)), ("starter", "waiting_approval", "May I?", 1))

    def test_the_status_of_the_run_ends_the_stream(self):
        for status in ("done", "error", "canceled"):
            closing = self.steps(self.completes("Hello!", 2), self.ends(status, 3))
            for name, again in (("run ended during the cut", closing), ("server sends no closing event", self.steps())):
                with self.subTest(status=status, case=name):
                    server = self.stand_in(statuses=(status,), answers=("Hello!",), events=(self.steps(self.started, self.says("Hel")), again))
                    events, text, error = self.follow(server)
                    self.assertIsNone(error)
                    self.assertEqual(text, "Hello!")
                    self.assertEqual((events[-1].type, events[-1].status, events[-1].terminal, events[-1].run_id), ("status", status, True, RUN))
                    self.assertEqual(len(server.requests), 4)

    def test_a_server_that_cannot_tell_the_status_ends_the_stream_as_before(self):
        class Old(StandIn):
            def answer(self, handler):
                if handler.path.endswith("/events"):
                    return super().answer(handler)
                self.requests.append((handler.command, handler.path, {}))
                return self.send(handler, refusal, {})

        for refusal in (401, 403, 404):
            with self.subTest(refusal=refusal):
                server = Old(events=(self.steps(self.says("Hello!")),))
                self.addCleanup(server.close)
                self.assertEqual(self.follow(server, run_id=RUN)[1:], ("Hello!", None))
                self.assertEqual(len(server.paths()), 2)

    def test_the_stream_gives_up_after_five_attempts_and_names_the_run(self):
        server = self.stand_in(statuses=("active",), events=(self.steps(self.started, self.says("Hel")), self.steps(self.says("Hel"))))
        waits = []
        with mock.patch.object(threading.Event, "wait", lambda _event, timeout=None: waits.append(timeout)):
            stream = self.client(server).stream("helper", run_id=RUN, reconnect_delay=0.007)
            events = iter(stream)
            self.assertEqual([next(events).text, next(events).text], [None, "Hel"])
            error = self.failure(lambda: next(events))
        self.assertEqual((type(error), error.code), (self.module.FleetError, "stream_error"))
        self.assertEqual(str(error), f"The events of run {RUN} ended before the run did. 5 new attempts brought nothing new. "
                                     f"The run may still go on: read it with get_run('{RUN}').")
        self.assertEqual([round(wait, 3) for wait in waits if wait is not None and wait < 0.1], [0.007, 0.014, 0.021, 0.028, 0.035])
        self.assertEqual(sum(path.endswith("/events") for path in server.paths()), 6)
        self.assertFalse([path for path in server.paths() if path.startswith("POST")])

    def test_only_attempts_in_a_row_that_bring_nothing_new_count(self):
        parts = "abcdefgh"
        server = self.stand_in(statuses=("active",), events=(
            *(self.steps(self.says(parts[:end + 1])) for end in range(len(parts))), self.steps(self.completes(parts, 2), self.ends("done", 3))))
        self.assertEqual(self.follow(server)[1:], (parts, None))

    def test_the_attempts_count_anew_once_the_run_is_known_to_be_over(self):
        server = self.stand_in(statuses=("active", "active", "active", "done"), events=(
            self.steps(self.says("Hel"), self.hard), *["torn"] * 7, self.steps(self.completes("Hello!", 1), self.ends("done", 2))))
        self.assertEqual(self.follow(server, surface="os")[1:], ("Hello!", None))

    def test_a_stream_closed_in_another_thread_ends_without_an_error(self):
        def chunked(connection):
            Chunks(connection.handler.wfile).write(b": hello\n\n")
            time.sleep(2)

        server = self.stand_in(statuses=("active",), events=(chunked,))
        server.chunked = True
        stream = self.client(server).stream("helper", "Say hello")
        threading.Timer(0.3, stream.close).start()
        started = time.monotonic()
        self.assertEqual(list(stream), [])
        self.assertLess(time.monotonic() - started, 1.5)

    def test_a_long_silent_connection_was_a_working_one(self):
        later = self.clock(6)
        server = self.stand_in(statuses=("active",), events=(
            *[self.steps(lambda _c: later())] * 8, self.steps(self.completes("Hello!", 2), self.ends("done", 3))))
        events, _text, error = self.follow(server)
        self.assertEqual((events[-1].status, error), ("done", None))

    def test_a_closed_stream_ends_at_once_and_leaves_the_run_alone(self):
        waiting = self.stand_in(statuses=("active",), events=(self.steps(),))
        silent = self.stand_in(statuses=("active",), events=(self.steps(self.started, lambda _c: time.sleep(8)),))
        for server, options in ((waiting, {"reconnect_delay": 30}), (silent, {})):
            async def main():
                async def read():
                    async for _event in self.module.AsyncFleetClient(server.url).stream("helper", "Say hello", **options):
                        pass
                await asyncio.wait_for(read(), 0.4)

            started = time.monotonic()
            with self.assertRaises(asyncio.TimeoutError):
                asyncio.run(main())
            self.assertLess(time.monotonic() - started, 4)
            self.assertEqual(server.paths()[:2], ["POST /os/agents/helper/runs", f"GET /os/agents/helper/runs/{RUN}/events"])
            self.assertLessEqual(len(server.requests), 3)

    def test_a_long_message_does_not_take_longer_with_every_word(self):
        text = self.fleet._StreamText(resumed=False)
        piece = lambda index: self.fleet._parse_stream_frame("message_delta", None, json.dumps({"type": "message_delta", "messageId": "live-1", "role": "agent", "delta": f"word{index} "}), RUN, "helper")
        pieces = [piece(index) for index in range(60_000)]
        started = time.process_time()
        for each in pieces:
            self.assertEqual(text.take(each), [each])
        self.assertLess(time.process_time() - started, 5)
        self.assertEqual(text._handed_on, "".join(f"word{index} " for index in range(60_000)))
        self.assertTrue(text.open)

    def test_no_new_attempt_when_the_caller_switched_that_off(self):
        server = self.stand_in(statuses=("active",), events=(self.steps(self.says("Hel")),))
        self.assertEqual(self.follow(server, max_reconnects=0)[1:], ("Hel", None))
        self.assertEqual(sum(path.endswith("/events") for path in server.paths()), 1)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(FleetRuns(name) for name in sorted(FleetRuns.__dict__) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
            "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
