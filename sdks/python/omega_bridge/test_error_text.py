"""An exception's text for a caller or a log line: the class, the field and the expectation, never a value from the run.

The unit rows call the shared masking. The child rows start the real bootstrap.py with its own log captured, once with a
callable and once with a LangGraph graph that has a typed context. No model and no external network.
Run with the langgraph-python fixture's Python: python test_error_text.py
"""
from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import tracemalloc
from typing import Annotated, Literal, Union
import unittest
from unittest import mock
from urllib.parse import quote, quote_plus, urlencode

BRIDGE = Path(__file__).resolve().parent
sys.path.insert(0, str(BRIDGE.parent))
from pydantic import AfterValidator, BaseModel, Field, TypeAdapter, field_validator
from typing_extensions import TypedDict
from omega_bridge._error_text import HIDDEN, caller_strings, error_repr, error_text, one_line, run_strings


class Settings(TypedDict):
    user_id: int
    limit: int


def refusal(schema, value):
    try:
        TypeAdapter(schema).validate_json(json.dumps(value), strict=True)
    except Exception as error:
        return error
    raise AssertionError("the value was accepted")


class ErrorText(unittest.TestCase):
    def setUp(self):
        environment = mock.patch.dict(os.environ, {"PATH": os.defpath}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)

    def text(self, error, **request):
        return error_text(error, run_strings(request))

    def test_a_refused_value_is_hidden_whatever_its_type_and_length(self):
        for value in ("abc", "planted-" + "0123456789" * 9, "it's \"quoted\"\nand a line", 424242.5, [424242, "x"], {"deep": "abc"}, True):
            context = {"user_id": 7, "limit": value}
            text = self.text(refusal(Settings, context), context=context)
            self.assertTrue(text.startswith("1 validation error for Settings limit Input should be a valid integer"), text)
            self.assertTrue(text.endswith(f", input_value={HIDDEN}, input_type={type(value).__name__}]"), text)

    def test_field_and_expectation_stay_readable_when_the_caller_sent_the_same_words(self):
        class Turn(BaseModel):
            user_id: str
            role: Literal["user", "assistant"]
        request = {"input": {"messages": [{"role": "user"}, {"role": "limit"}]}, "context": {"role": "assistant!"}}
        self.assertEqual(self.text(refusal(Turn, {"role": "assistant!"}), **request),
                         "2 validation errors for Turn user_id Field required [type=missing, input_value=[REDACTED], input_type=dict] "
                         "role Input should be 'user' or 'assistant' [type=literal_error, input_value=[REDACTED], input_type=str]")

    def test_a_message_that_repeats_the_value_is_hidden_or_left_out(self):
        class Cat(BaseModel):
            kind: Literal["cat"]

        class Dog(BaseModel):
            kind: Literal["dog"]
        pet = {"kind": "owl"}
        text = self.text(refusal(Annotated[Union[Cat, Dog], Field(discriminator="kind")], pet), input=pet)
        self.assertNotIn("owl", text)
        self.assertIn("[type=union_tag_invalid,", text)

        class Region(BaseModel):
            region: str

            @field_validator("region")
            @classmethod
            def known(cls, value):
                raise ValueError(f"no region {value}, use eu or us")
        region = {"region": "planted-region"}
        self.assertIn("region Value error, no region [REDACTED], use eu or us [type=value_error,", self.text(refusal(Region, region), input=region))

    def test_a_refused_key_is_hidden(self):
        text = self.text(refusal(dict[Literal["eu"], int], {"planted-key": 1}), input={})
        self.assertNotIn("planted-key", text)
        self.assertIn("Input should be 'eu'", text)

    def test_validation_text_inside_another_exception_is_hidden_too(self):
        value = "planted-" + "0123456789" * 9
        context = {"user_id": 424242.5, "limit": value}
        for wrapped in (RuntimeError(f"context refused: {refusal(Settings, context)}"),
                        RuntimeError(" ".join(str(refusal(Settings, context)).split())),
                        RuntimeError("cut: [type=int_type, input_value='planted-01234")):
            text = self.text(wrapped, context=context)
            self.assertNotIn("planted-0", text)
            self.assertNotIn("424242", text)
        self.assertIn("limit\n  Input should be a valid integer", self.text(RuntimeError(str(refusal(Settings, context))), context=context))

    def test_the_cost_grows_with_the_length_of_the_text_only(self):
        for piece in ("input_value=", "input_value=x, input_type=", ", input_type=", "input_value=\n", "Bearer ", "token ", "token=", "sk-", "a", " ", "'"):
            value = piece * (1_000_000 // len(piece))
            for request in ({}, {"input": value}):
                started = time.monotonic()
                self.text(ValueError("cannot read " + value), **request)
                self.assertLess(time.monotonic() - started, 5, piece)  # Far above what it takes; a square of the length takes minutes.

    def test_many_strings_of_the_caller_and_a_long_text_cost_little(self):
        text = "cannot " + "a" * 1_000_000
        for value in (["a" * size for size in range(4, 1400)], [f"planted-{index:05}" * 8 for index in range(9_000)],
                      [f"it's {index:05}\n\"planted\" \u96ea " * 4 for index in range(9_000)]):
            started = time.monotonic()
            masked = self.text(ValueError(text), input=value)
            self.assertLess(time.monotonic() - started, 5)  # Searching the whole text for each takes 20 seconds and 900 MB.
            self.assertLess(len(masked), 5_100)

    def test_the_messages_of_many_refused_values_are_hidden_and_cost_little(self):
        def refuse(value):
            raise ValueError(f"no region {value!r}" + (" token=abcd" if value.startswith("planted-0") else ""))
        values = [f"planted-{index}\n\"it's\"" for index in range(9_000)]
        started = time.monotonic()
        with self.assertRaises(Exception) as caught:
            TypeAdapter(list[Annotated[str, AfterValidator(refuse)]]).validate_python(values)
        text = self.text(caught.exception, input=values)
        self.assertLess(time.monotonic() - started, 5)
        self.assertNotIn("planted", text)
        self.assertIn(" 0 Value error, no region '[REDACTED]' token=[REDACTED] [type=value_error,", text)
        self.assertIn(" 19 Value error, no region '[REDACTED]' [type=value_error,", text)
        with self.assertRaises(Exception) as caught:
            TypeAdapter(Annotated[str, AfterValidator(refuse)]).validate_python("planted\0value")
        self.assertNotIn("planted", self.text(caught.exception, input="planted\0value"))

    def test_a_cut_text_keeps_no_part_of_a_value_or_a_key(self):
        value, key = "planted-" + "0123456789" * 30, "AK" + "IA" + "Q" * 16
        for place in range(4_600, 5_010, 7):
            masked = self.text(ValueError("." * place + value + " " + "." * 5_000), input=[value])
            self.assertNotIn("planted", masked)
            self.assertNotIn("0123", masked)
            self.assertTrue(masked.endswith("..."))
        for gap in range(400, 520):
            masked = self.text(ValueError(value * 20 + "." * gap + key + " " + "." * 5_000), input=[value * 20])
            self.assertNotIn("AKIA", masked)
        for place in range(4_940, 5_010):
            self.assertNotIn("AKIA", self.text(ValueError("." * place + key + " " + "." * 5_000)))

    def test_the_message_around_a_long_value_stays(self):
        for size in (4_900, 4_960, 4_990, 5_000, 6_000, 400_000):
            value = ("planted 'long' \n" * (size // 16 + 1))[:size]
            for printed, shown in ((value, HIDDEN), (repr(value), f'"{HIDDEN}"')):
                for before, after in (("cannot use ", " here"), ("", ": too long for this model"), ("a " * 2_400, " here")):
                    error = ValueError(before + printed + after)
                    text = (before + shown + after).strip()
                    self.assertEqual(self.text(error, input=value), text)
                    self.assertEqual(error_repr(error, caller_strings(value)), f"ValueError({text!r})")

        def refuse(value):
            raise ValueError(f"no {value} here")
        schema = TypedDict("Two", {name: Annotated[str, AfterValidator(refuse)] for name in ("a", "b")})
        fields = {"a": "planted " * 750, "b": "planted-b"}
        text = self.text(refusal(schema, fields), input=fields)
        for name in fields:
            self.assertIn(f" {name} Value error, no {HIDDEN} here [type=value_error,", text)

    def test_a_validator_that_repeats_another_refusal_shows_no_value(self):
        value = {"limit": "planted-" + "0123456789" * 9}

        def refuse(item):
            raise ValueError(str(refusal(Settings, item)))
        text = self.text(refusal(Annotated[dict, AfterValidator(refuse)], value), input=value)
        self.assertNotIn("planted", text)
        self.assertNotIn("6789", text)
        self.assertIn("Input should be a valid integer [type=int_type, input_value=[REDACTED], input_type=str]", text)

    def test_text_kept_after_a_long_value_is_searched_too(self):
        long, second = "planted-long " * 500, "g planted-second " + "x" * 700
        values = [long, second, "planted-third", "planted-fourth"]
        text = "cannot use " + long[:-2] + second + " or planted-third" + "." * 440 + "planted-fourth" + "." * 900 + "planted-third"
        masked = self.text(ValueError(text), input=[*values, long[:-1]])
        self.assertNotIn("planted", masked)
        self.assertTrue(masked.startswith("cannot use [REDACTED] or [REDACTED]..."), masked[:200])
        self.assertTrue(masked.endswith("..."))

    def test_a_long_value_is_not_copied_for_a_short_text(self):
        value = "it's \"long\"\n\u96ea " * 500_000
        tracemalloc.start()
        self.addCleanup(tracemalloc.stop)
        self.assertEqual(self.text(ValueError("boom"), input=value), "boom")
        self.assertLess(tracemalloc.get_traced_memory()[1], 60_000_000)  # The stripped copy; its escaped forms take ten times as much.

    def test_a_value_in_a_url_is_hidden(self):
        value = "planted street 5/7, planted-\u96ea"
        for printed in (quote(value), quote(value, safe=""), quote_plus(value), urlencode({"q": value})):
            self.assertNotIn("planted", self.text(ValueError(f"404 for url 'https://example.test/?q={printed}'"), input=value))
        self.assertIn(HIDDEN, self.text(ValueError("cannot use planted-\ud800"), input="planted-\ud800"))

    def test_the_repr_of_an_error_hides_a_value_that_its_message_quotes(self):
        for value in ("planted-one\nplanted-two", "planted-\"both\" 'quotes'", "planted\\slash", "planted-plain"):
            values = caller_strings(value)
            for message in (f"cannot use {value!r}", f"cannot use {value}", f"cannot use {[value]!r}"):
                for error in (ValueError(message), OSError(2, message), KeyError(message), ValueError(message, 5)):
                    text = error_repr(error, values)
                    self.assertNotIn("planted", text + error_text(error, values))
                    self.assertTrue(text.startswith(type(error).__name__ + "("), text)
                    self.assertIn("cannot use ", text)
        self.assertEqual(error_repr(ValueError("cannot use 'it'")), repr(ValueError("cannot use 'it'")))
        self.assertEqual(error_repr(KeyError("user_id")), "KeyError('user_id')")
        self.assertEqual(error_repr(ValueError()), "ValueError()")

        class Group(Exception):
            exceptions = (ValueError("cannot use 'planted\\nvalue'"),)
        self.assertEqual(error_repr(Group("two steps"), caller_strings("planted\nvalue")), 'Group(\'two steps\', [ValueError("cannot use \'[REDACTED]\'")])')

    def test_several_refusals_on_one_line_leave_no_value(self):
        for text in ("a input_value=one, input_type=int] b input_value=two, input_type=str]", "input_value=one, input_type=int] input_value=two",
                     "input_value=one, input_type=x two, input_type=int]"):
            masked = self.text(ValueError(text))
            self.assertNotIn("one", masked)
            self.assertNotIn("two", masked)

    def test_a_value_is_found_as_an_error_prints_it(self):
        for value in ("planted-line\nplanted-second", "planted-\"both\" 'quotes'", "planted-\u96ea", "planted's", "  planted-spaces\n", "planted\\slash"):
            for printed in (value, repr(value), repr(f"a \"b\" 'c' {value}"), json.dumps(value), json.dumps(value, ensure_ascii=False), value.strip()):
                text = one_line(self.text(ValueError(f"cannot use {printed}"), input={"items": [value]}))
                self.assertNotIn("planted", text)
                self.assertTrue(text.startswith("cannot use "))

    def test_overlapping_values_are_hidden_together(self):
        text = self.text(ValueError("cannot use id-planted-value now"), input=["id-pl", "planted-value"])
        self.assertEqual(text, "cannot use [REDACTED] now")

    def test_every_value_of_a_run_counts_and_its_ids_do_not(self):
        fields = ("history", "previous", "serverAuthUser", "input", "resume", "context", "configurable")
        request = {name: {"nested": ["planted-" + name]} for name in fields}
        text = self.text(ValueError(" ".join("planted-" + name for name in fields) + " in thread-one"), threadId="thread-one", **request)
        self.assertEqual(text, " ".join([HIDDEN] * len(fields)) + " in thread-one")

    def test_the_fixed_words_of_a_chat_message_do_not_spoil_names(self):
        request = {"input": {"messages": [{"role": "user", "content": [{"type": "text", "text": "planted"}]}]}}
        self.assertEqual(self.text(KeyError("user_id"), **request), "'user_id'")
        self.assertEqual(self.text(ValueError("no context for planted"), **request), "no context for [REDACTED]")

    def test_an_error_without_a_text_has_none(self):
        class Silent(Exception):
            def __str__(self):
                raise RuntimeError("no text")
        self.assertEqual(self.text(ValueError()), "")
        self.assertEqual(self.text(Silent()), "")


PROJECT = '''
import typing
from typing_extensions import TypedDict


def refuse(body):
    token = body.pop("context")["token"]
    raise ValueError(f"cannot use {token} here")


def graphs():
    from langgraph.graph import END, START, StateGraph
    from langgraph.runtime import Runtime

    class State(TypedDict, total=False):
        value: object

    class Settings(TypedDict):
        token: str
        limit: int

    def step(state, runtime: Runtime):
        if state.get("value"):
            raise ValueError(f"cannot use {state['value']!r} here")
        if len(runtime.context["token"]) > 1:
            raise ValueError(f"cannot use {runtime.context['token']} " + '"here"')
        return {"value": ""}

    builder = StateGraph(State, context_schema=Settings)
    builder.add_node("step", step)
    builder.add_edge(START, "step")
    builder.add_edge("step", END)
    return builder.compile()


agent = graphs()
'''


class Child(unittest.TestCase):
    """The real child, its log in a file. (The fixtures' shared runtime_child.py sends the child's log to /dev/null.)"""

    def run_child(self, bodies, *arguments, replay=None, state=False):
        with tempfile.TemporaryDirectory(prefix="error-text-") as directory, tempfile.TemporaryFile() as log:
            root = Path(directory).resolve()
            (root / "project").mkdir()
            (root / "data").mkdir(mode=0o700)
            (root / "project/planted_project.py").write_text(PROJECT)
            (root / "project/langgraph.json").write_text(json.dumps({"dependencies": ["."], "graphs": {"typed": "./planted_project.py:agent"}}))
            with socket.socket() as reservation:
                reservation.bind(("127.0.0.1", 0))
                port = reservation.getsockname()[1]
            token = secrets.token_urlsafe(32)
            child = subprocess.Popen([sys.executable, "-I", "-B", str(BRIDGE / "bootstrap.py"), *arguments], cwd=root / "project",
                                     stdin=subprocess.DEVNULL, stdout=log, stderr=log, env={
                                         "PATH": os.defpath, "LANG": "C.UTF-8", "HOME": str(root), "LANGSMITH_TRACING": "false",
                                         "OMEGA_BRIDGE_PORT": str(port), "OMEGA_BRIDGE_TOKEN": token, "OMEGA_BRIDGE_DATA": str(root / "data"),
                                         "OMEGA_BRIDGE_PROTOCOL": "omega-bridge/1", "OMEGA_BRIDGE_SERDE_RESTRICTED": "0"})

            def request(method, path, body=None):
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
                try:
                    connection.request(method, "/omega-bridge/v1/" + path, None if body is None else json.dumps(body),
                                       {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
                    response = connection.getresponse()
                    return response.status, response.read().decode()
                finally:
                    connection.close()
            try:
                deadline = time.monotonic() + 30
                while True:
                    try:
                        if request("GET", "health")[0] == 200:
                            break
                    except OSError:
                        pass
                    if child.poll() is not None or time.monotonic() > deadline:
                        log.seek(0)
                        raise RuntimeError("the child did not start: " + log.read().decode()[-2000:])
                    time.sleep(0.05)
                answers = [request("POST", "runs", {
                    "runId": f"run-{index}", "entryId": "typed" if not arguments else "agent", "threadId": "stable", "input": {}, "previous": None,
                    "history": [], "resume": None, "traceparent": "", "contentLane": True, **body}) for index, body in enumerate(bodies)]
                if state:
                    answers.append(request("POST", "threads/stable/history", {"entryId": "typed", "limit": 10, "snapshot": True}))
                if replay is not None:
                    rows = json.loads(request("POST", "threads/stable/history", {"entryId": "typed", "limit": 10})[1])["checkpoints"]
                    checkpoint = next(row["checkpoint_id"] for row in rows if row["next"] == ["step"])
                    answers.append(request("POST", "threads/stable/replay", {
                        "entryId": "typed", "runId": "replayed", "checkpointId": checkpoint, "traceparent": "", "contentLane": True, **replay}))
            finally:
                child.terminate()
                child.wait(timeout=10)
            log.seek(0)
            return answers, log.read().decode()

    def error(self, answer):
        status, raw = answer
        self.assertEqual(status, 200)
        self.assertIn("event: error\n", raw)
        return json.loads([line[6:] for line in raw.splitlines() if line.startswith("data: ")][-1])

    def test_typed_context_names_the_field_and_not_the_value(self):
        planted = "planted-" + secrets.token_hex(40)
        answers, log = self.run_child([{"context": {"token": planted, "limit": planted}}, {"context": {"token": planted}},
                                       {"context": {"token": planted[:20], "limit": 424242.5}}, {"context": {"token": "t", "limit": 1}, "input": {"value": planted}}])
        errors = [self.error(answer) for answer in answers]
        self.assertEqual([error["code"] for error in errors], ["adapter_failed"] * 4)
        for message, parts in zip([error["message"] for error in errors], (
                ("Adapter execution failed: ValidationError: ", " limit Input should be a valid integer [type=int_type,"),
                ("Adapter execution failed: ValidationError: ", " limit Field required [type=missing,"),
                ("Adapter execution failed: ValidationError: ", " limit Input should be a valid integer"),
                ("Adapter execution failed: ValueError: cannot use '[REDACTED]' here",))):
            for part in parts:
                self.assertIn(part, message)
            self.assertIn(message.split("execution failed: ")[1][:60], log)  # The log says it too, so its check below is not vacuous.
        for text in ("".join(raw for _, raw in answers), log):
            self.assertNotIn("planted-", text)
            self.assertNotIn("424242", text)

    def test_a_replayed_run_masks_its_own_context(self):
        planted = "planted-" + secrets.token_hex(8)
        answers, log = self.run_child([{"context": {"token": "t", "limit": 1}}], replay={"context": {"token": planted, "limit": 1}})
        self.assertIn("event: final\n", answers[0][1])
        self.assertEqual(self.error(answers[1]), {"message": 'Adapter execution failed: ValueError: cannot use [REDACTED] "here"', "code": "adapter_failed"})
        self.assertIn("(replayed) failed: ValueError: cannot use [REDACTED] ", log)
        self.assertNotIn(planted, answers[1][1] + log)

    def test_the_stored_error_of_a_failed_task_is_masked(self):
        planted = "planted's-" + secrets.token_hex(8)
        answers, log = self.run_child([{"context": {"token": planted, "limit": 1}}], state=True)
        self.assertEqual(self.error(answers[0])["code"], "adapter_failed")
        self.assertEqual(answers[1][0], 200)
        self.assertIn("ValueError('cannot use [REDACTED] ", answers[1][1])
        self.assertNotIn(planted[-16:], "".join(raw for _, raw in answers) + log)

    def test_the_stored_error_hides_a_value_that_the_message_quotes(self):
        for planted in ("line one\nplanted-", "it's \"planted\" "):
            planted += secrets.token_hex(8)
            answers, log = self.run_child([{"context": {"token": "t", "limit": 1}, "input": {"value": planted}}], state=True)
            failed = [task["error"] for row in json.loads(answers[1][1])["checkpoints"] for task in row.get("tasks", []) if task.get("error")]
            self.assertEqual(failed, ["ValueError(\"cannot use '[REDACTED]' here\")"])
            self.assertNotIn("planted", self.error(answers[0])["message"] + log)

    def test_callable_error_repeats_no_value_even_when_the_callable_takes_it_out_of_the_request(self):
        answers, log = self.run_child([{"context": {"token": "planted-" + secrets.token_hex(8)}}], "planted_project:refuse")
        self.assertEqual(self.error(answers[0]), {"message": "Callable execution failed: ValueError: cannot use [REDACTED] here", "code": "callable_failed"})
        self.assertIn("failed: ValueError: cannot use [REDACTED] here", log)
        self.assertNotIn("planted-", answers[0][1] + log)


if __name__ == "__main__":
    unittest.main()
