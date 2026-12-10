"""Source-only stand-in unit checks; not SDK, session, or deployment proof.

Cloud-only invocation: python -I -B /absolute/path/to/test_model_standin.py
No SDK import, transcript access, provider call, or dependency installation.
"""

import contextlib
import http.client
import importlib.util
import io
import json
from pathlib import Path
import threading
import unittest

spec = importlib.util.spec_from_file_location(
    "fixture_model_standin", Path(__file__).with_name("model_standin.py")
)
model = importlib.util.module_from_spec(spec)
spec.loader.exec_module(model)


def user(text):
    return {"role": "user", "content": text}


def payload(*messages, stream=False):
    return {"model": model.MODEL, "max_tokens": 128,
            "messages": list(messages), "stream": stream}


def facts(*messages, **extra):
    return json.loads(model.history_reply({**payload(*messages), **extra}))


class HistoryTests(unittest.TestCase):
    def test_response_ids_are_unique_without_changing_stateless_text(self):
        request = payload(user("[fixture:first=same]"))
        first, second = model.message_response(request), model.message_response(request)
        self.assertNotEqual(first["id"], second["id"])
        self.assertTrue(first["id"].startswith("msg_fixture_"))
        self.assertTrue(second["id"].startswith("msg_fixture_"))
        self.assertEqual(first["content"], second["content"])

    def test_first_marker_and_turn_count_derive_from_history(self):
        for marker in ("case_A", "case-B", "009"):
            with self.subTest(marker=marker):
                first = user(f"Remember [fixture:first={marker}]")
                self.assertEqual(facts(first), {"first_marker": marker, "user_turns": 1})
                self.assertEqual(facts(first, {"role": "assistant", "content": "ack"},
                                       user("What was first?")),
                                 {"first_marker": marker, "user_turns": 2})

    def test_missing_history_is_not_recovered_from_previous_request(self):
        facts(user("[fixture:first=previous]"))
        self.assertEqual(facts(user("What was first?")),
                         {"first_marker": None, "user_turns": 1})

    def test_interleaved_histories_do_not_share_state(self):
        a, b = user("[fixture:first=A]"), user("[fixture:first=B]")
        facts(a)
        facts(b)
        self.assertEqual(facts(a, user("second")), {"first_marker": "A", "user_turns": 2})
        self.assertEqual(facts(b), {"first_marker": "B", "user_turns": 1})

    def test_later_or_assistant_markers_do_not_replace_first_user(self):
        self.assertEqual(facts(user("no marker"),
                               {"role": "assistant", "content": "[fixture:first=assistant]"},
                               user("[fixture:first=later]")),
                         {"first_marker": None, "user_turns": 2})

    def test_system_reminders_are_excluded_deliberately(self):
        reminder = "<system-reminder>\n[fixture:first=unrelated]\n</system-reminder>"
        self.assertEqual(facts(user(reminder),
                               user(reminder + " [fixture:first=actual] " + reminder),
                               user(reminder), user("next"),
                               system="[fixture:first=system]"),
                         {"first_marker": "actual", "user_turns": 2})
        self.assertEqual(facts(user("first <system-reminder>[fixture:first=hidden]")),
                         {"first_marker": None, "user_turns": 1})

    def test_text_blocks_and_strings_have_same_history(self):
        blocks = [{"type": "text", "text": "[fixture:first=blocks]"},
                  {"type": "text", "text": "<system-reminder>ignore</system-reminder>"}]
        self.assertEqual(facts(user(blocks), user("next")),
                         facts(user("[fixture:first=blocks]"), user("next")))

    def test_documented_system_tail_is_not_a_user_turn(self):
        first = user("[fixture:first=actual]")
        instruction = {"role": "system", "content": "[fixture:first=instruction]"}
        self.assertEqual(facts(first, instruction), {"first_marker": "actual", "user_turns": 1})

    def test_system_groups_preserve_user_history_and_api_placement(self):
        first = user("[fixture:first=actual]")
        instruction = {"role": "system", "content": [{"type": "text", "text": "Use brief replies"}]}
        another = {"role": "system", "content": "[fixture:first=not-user]"}
        self.assertEqual(facts(first, instruction, another), {"first_marker": "actual", "user_turns": 1})
        self.assertEqual(facts(first, instruction, {"role": "assistant", "content": "ack"}, user("next")),
                         {"first_marker": "actual", "user_turns": 2})

    def test_invalid_system_positions_and_unknown_roles_still_refuse(self):
        instruction = {"role": "system", "content": "instruction"}
        invalid = ((instruction, user("hello")),
                   (user("hello"), instruction, user("next")),
                   (user("hello"), {"role": "assistant", "content": "ack"}, instruction),
                   ({"role": "developer", "content": "not a Messages role"}, user("hello")),
                   ({"role": "tool", "content": "not a Messages role"}, user("hello")))
        for messages in invalid:
            with self.subTest(messages=messages), self.assertRaises(ValueError):
                model.history_reply(payload(*messages))
        with self.assertRaisesRegex(ValueError, "Missing user text"):
            model.history_reply(payload(instruction))

    def test_non_text_or_invalid_messages_are_refused(self):
        for messages in ([], [None], [{"role": "system", "content": "not a user"}],
                         [user(42)], [user([{"type": "image", "source": {}}])],
                         [user("<system-reminder>only reminder</system-reminder>")]):
            with self.subTest(messages=messages), self.assertRaises(ValueError):
                model.history_reply(payload(*messages))


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = model.make_server()
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def request(self, body=b"", path="/v1/messages", method="POST", headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        try:
            connection.putrequest(method, path)
            if headers is None:
                headers = [("Content-Type", "application/json"), ("Content-Length", str(len(body)))]
            for name, value in headers:
                connection.putheader(name, value)
            connection.endheaders(body)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def post(self, body, **kwargs):
        return self.request(json.dumps(body).encode("utf-8"), **kwargs)

    def assert_refused(self, response, status):
        actual, headers, raw = response
        self.assertEqual(actual, status)
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(int(headers["Content-Length"]), len(raw))
        self.assertEqual(json.loads(raw), {"type": "error", "error": {
            "type": "invalid_request_error", "message": "Stand-in request refused", "status": status}})

    def test_localhost_only_binding(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")

    def test_nonstream_message_and_query_string(self):
        body = payload(user("[fixture:first=http]"))
        status, headers, raw = self.post(body, path="/v1/messages?beta=true")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(int(headers["Content-Length"]), len(raw))
        actual = json.loads(raw)
        self.assertRegex(actual["id"], r"^msg_fixture_[0-9a-f]{32}$")
        expected = model.message_response(body)
        expected["id"] = actual["id"]  # All non-identity fields remain exact.
        self.assertEqual(actual, expected)
        _, _, repeated = self.post(body)
        self.assertNotEqual(actual["id"], json.loads(repeated)["id"])

    def test_sse_event_sequence_and_framing(self):
        body = payload(user("[fixture:first=stream]"), user("next"), stream=True)
        status, headers, raw = self.post(body)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "text/event-stream")
        self.assertEqual(int(headers["Content-Length"]), len(raw))
        self.assertTrue(raw.endswith(b"\n\n"))
        events = []
        for frame in raw.decode("utf-8").split("\n\n")[:-1]:
            event, data = frame.split("\n")
            item = json.loads(data.removeprefix("data: "))
            self.assertEqual(event, "event: " + item["type"])
            events.append(item)
        self.assertEqual([event["type"] for event in events], [
            "message_start", "content_block_start", "content_block_delta",
            "content_block_stop", "message_delta", "message_stop"])
        start = events[0]["message"]
        self.assertEqual((start["role"], start["content"], start["stop_reason"]),
                         ("assistant", [], None))
        self.assertEqual(start["model"], model.MODEL)
        self.assertEqual(start["usage"], {"input_tokens": 1, "output_tokens": 0})
        self.assertEqual(events[1]["content_block"], {"type": "text", "text": ""})
        self.assertEqual([event["index"] for event in events[1:4]], [0, 0, 0])
        self.assertEqual(events[2]["delta"]["type"], "text_delta")
        self.assertEqual(json.loads(events[2]["delta"]["text"]),
                         {"first_marker": "stream", "user_turns": 2})
        self.assertEqual(events[4]["delta"], {"stop_reason": "end_turn", "stop_sequence": None})
        self.assertEqual(events[4]["usage"], {"output_tokens": 1})

    def test_http_documented_system_message_keeps_model_history_stateless(self):
        body = payload(user("[fixture:first=http-system]"),
                       {"role": "system", "content": "[fixture:first=not-user]"})
        status, _, raw = self.post(body)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(json.loads(raw)["content"][0]["text"]),
                         {"first_marker": "http-system", "user_turns": 1})
        status, _, raw = self.post(payload(user("fresh"), {"role": "system", "content": "instruction"}))
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(json.loads(raw)["content"][0]["text"]),
                         {"first_marker": None, "user_turns": 1})

    def test_http_missing_history_stays_missing(self):
        self.post(payload(user("[fixture:first=prior]")))
        _, _, raw = self.post(payload(user("What was first?")))
        self.assertEqual(json.loads(json.loads(raw)["content"][0]["text"]),
                         {"first_marker": None, "user_turns": 1})

    def test_unknown_routes_and_methods_refuse(self):
        for route in ("/", "/v1/messages/count_tokens", "/v1/other?path=/v1/messages"):
            with self.subTest(route=route):
                self.assert_refused(self.post(payload(user("hello")), path=route), 404)
        self.assert_refused(self.request(method="GET"), 405)
        self.assert_refused(self.request(method="PUT"), 501)

    def test_malformed_json_utf8_and_schema_refuse(self):
        for raw in (b"{", b"\xff", b"null", b"[]", b"{}"):
            with self.subTest(raw=raw):
                self.assert_refused(self.request(raw), 400)
        self.assert_refused(self.post({**payload(user("hello")), "stream": "true"}), 400)
        self.assert_refused(self.post({**payload(user("hello")), "model": "unsupported"}), 400)

    def test_oversize_body_refuses_before_reading(self):
        self.assert_refused(self.request(headers=[
            ("Content-Type", "application/json"),
            ("Content-Length", str(model.MAX_BODY_BYTES + 1))]), 413)

    def test_missing_invalid_duplicate_lengths_and_chunked_refuse(self):
        for headers, status in (([], 411), ([("Content-Length", "-1")], 400),
                                ([("Content-Length", "abc")], 400),
                                ([("Content-Length", "0"), ("Content-Length", "0")], 400),
                                ([("Transfer-Encoding", "chunked")], 400)):
            with self.subTest(headers=headers):
                self.assert_refused(self.request(headers=headers), status)
        self.assert_refused(self.request(headers=[("Content-Length", "0")]), 415)

    def test_requests_errors_and_authorization_are_not_logged_or_echoed(self):
        out, err = io.StringIO(), io.StringIO()
        body = b"not-json-fixture-private-body"
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            response = self.request(body, headers=[
                ("Content-Type", "application/json"), ("Content-Length", str(len(body))),
                ("Authorization", "Bearer synthetic-standin-unit-test-only")])
            self.assert_refused(response, 400)
            self.assert_refused(self.request(path="/unknown-fixture-private-route"), 404)
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(err.getvalue(), "")
        self.assertNotIn(body, response[2])
        self.assertNotIn(b"synthetic-standin-unit-test-only", response[2])


if __name__ == "__main__":
    unittest.main()
