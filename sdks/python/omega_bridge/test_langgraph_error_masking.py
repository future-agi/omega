import asyncio
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from omega_bridge.adapters import langgraph as adapter
from omega_bridge.adapters.langgraph import _format_langgraph_error, _is_model_call_exception


class LangGraphErrorMaskingTest(unittest.TestCase):
    def test_includes_class_and_masks_secret_values(self):
        secret = "tok-" + "998877665544332211"
        os.environ["OPENROUTER_API_KEY"] = secret
        try:
            err = ValueError(f"custom boom with {secret} inside")
            detail = _format_langgraph_error(err)
            self.assertIn("ValueError", detail)
            self.assertIn("custom boom", detail)
            self.assertIn("[REDACTED]", detail)
            self.assertNotIn(secret, detail)
        finally:
            os.environ.pop("OPENROUTER_API_KEY", None)

    def test_non_model_runtime_error_surfaces_in_frame(self):
        err = RuntimeError("starter boom")
        self.assertFalse(_is_model_call_exception(err))
        detail = _format_langgraph_error(err)
        self.assertEqual(detail, "RuntimeError: starter boom")

    def test_caller_values_are_redacted_from_the_detail(self):
        planted = "typed-planted-" + "0123456789abcdef"
        err = ValueError(f"limit: input should be a valid integer, got {planted!r}")
        detail = _format_langgraph_error(err, ({"token": planted, "limit": planted},), contents=False)
        self.assertNotIn(planted, detail)
        self.assertEqual(detail, "ValueError: limit: input should be a valid integer, got '[REDACTED]'")

    def test_a_key_that_nobody_sent_is_hidden_by_its_form(self):
        key = "ghp" + "_" + "Ab3dE5gH7jK9mN1pQ3sT" + "5vW7xY9zB2dF4hJ6"
        for text, hidden in ((f"the server refused {key} twice", "the server refused [REDACTED] twice"),
                             (f"401 for\nAPI_TOKEN={key}\nsee the log", "401 for API_TOKEN=[REDACTED] see the log"),
                             ("cannot connect to postgres://ann:" + "s3cretpw" + "@db.test/x, claim C-307", "cannot connect to postgres://[REDACTED]@db.test/x, claim C-307")):
            for contents in (True, False):
                self.assertEqual(_format_langgraph_error(RuntimeError(text), ({"claim": "C-1"},), contents=contents), "RuntimeError: " + hidden)

    def test_a_key_in_an_error_leaves_no_frame_and_no_state_of_the_thread(self):
        from typing import TypedDict

        from langgraph.graph import END, START, StateGraph

        key, sent = "ghp" + "_" + "Ab3dE5gH7jK9mN1pQ3sT" + "5vW7xY9zB2dF4hJ6", "typed-planted-" + "0123456789"

        class State(TypedDict, total=False):
            claim: str
            token: str

        def fails(state):
            raise RuntimeError(f"claim {state['claim']}: the server refused \x1b[32m{key}\x1b[0m for {state['token']}")

        graph = StateGraph(State).add_node("ask", fails).add_edge(START, "ask").add_edge("ask", END).compile()

        async def everything(root):
            state = {"threadId": "t", "runId": "r", "dataDir": root, "contentLane": True}
            asked = {**state, "taskStatus": True, "streamModes": ["tasks", "debug"], "nativeStreams": True, "nativeStreamModes": ["debug"]}
            frames = [frame async for frame in adapter.run(graph, {"claim": "C-307", "token": sent}, asked)]
            return frames, await adapter.native_thread_states(graph, state, limit=5)

        with tempfile.TemporaryDirectory(prefix="lg-error-") as root, contextlib.redirect_stderr(io.StringIO()) as log:
            os.chmod(root, 0o700)
            frames, rows = asyncio.run(everything(root))
        self.assertNotIn(key, json.dumps([frames, rows]) + log.getvalue())
        [failed] = [frame["error"] for frame in frames if frame["kind"] == "task" and frame.get("status") == "failed"]
        self.assertEqual(failed, "claim C-307: the server refused [REDACTED] for [REDACTED]")
        self.assertEqual(frames[-1]["message"], f"Adapter execution failed: RuntimeError: {failed}")
        self.assertTrue(any("the server refused [REDACTED]" in (task["error"] or "") for row in rows for task in row["tasks"]), rows)

    def test_what_the_caller_sent_is_shown_when_it_is_no_secret(self):
        sent = ({"claim": "C-307", "customer": "Ann Example", "auth": {"api_key": "s3cret"}}, None, {"stage": "production"}, None)
        with patch.dict(os.environ, {"STAGE": "production", "HOME_REGION": "eu-central-1"}):
            detail = _format_langgraph_error(LookupError("no policy for claim C-307 of Ann Example in production, eu-central-1; key s3cret"), sent)
        self.assertEqual(detail, "LookupError: no policy for claim C-307 of Ann Example in production, eu-central-1; key [REDACTED]")

    def test_a_secret_is_hidden_by_its_field_its_form_and_where_it_is_cut_short(self):
        key = "Zk8Qw3" + "Rt7Lp2Xv9Bn4Hs6Dj1Fg5Mc0Ya"
        for sent in ({"token": key}, {"note": key}, [key]):
            for text in (f"got {key!r}", f"input_value='{key[:14]}...{key[-13:]}', input_type=str"):
                detail = _format_langgraph_error(ValueError(text), (sent,))
                self.assertFalse(any(key[at:at + 10] in detail for at in range(len(key) - 9)), detail)
                self.assertIn("[REDACTED]", detail)

    def test_without_contents_nothing_that_was_sent_or_configured_comes_back(self):
        sent = ({"claim": "C-307", "changeme": "hi"}, None, {"nested": ["Ann Example"]}, None)
        with patch.dict(os.environ, {"QA_FOO_SETTING": "plain-deployed-value-4242"}):
            detail = _format_langgraph_error(LookupError("no policy for C-307 of Ann Example, hi, plain-deployed-value-4242"), sent, contents=False)
        self.assertEqual(detail, "LookupError: no policy for [REDACTED] of [REDACTED], hi, [REDACTED]")

    def test_a_generated_value_of_the_environment_and_the_password_of_an_address_are_hidden(self):
        value = "Q7" + "xN2vB8mK4tR6wJ1pL9sD3fH5gZ0cA"
        with patch.dict(os.environ, {"QA_FOO_SETTING": value, "DATABASE_URL": "postgres://ann:s3cretpw@db.test/x"}):
            detail = _format_langgraph_error(RuntimeError(f"could not parse {value}; login ann with s3cretpw failed at db.test"))
        self.assertEqual(detail, "RuntimeError: could not parse [REDACTED]; login ann with [REDACTED] failed at db.test")

    def test_the_address_of_a_webhook_keeps_its_host_and_loses_its_key(self):
        key = "xN2vB8" + "mK4tR6" + "wJ1pL9sD3fH5"
        address = "https://hooks.h.test/services/T0123ABCD/B0123ABCD/" + key
        with patch.dict(os.environ, {"SLACK_WEBHOOK_URL": address, "ADMIN_PIN": "4815"}):
            detail = _format_langgraph_error(RuntimeError(f"Client error '404 Not Found' for url '{address}', pin 4815"), ({"db_pass": "swordfish"},))
        self.assertEqual(detail, "RuntimeError: Client error '404 Not Found' for url 'https://hooks.h.test/services/T0123ABCD/B0123ABCD/[REDACTED]', pin [REDACTED]")
        self.assertEqual(_format_langgraph_error(RuntimeError("login failed: swordfish"), ({"db_pass": "swordfish"},)), "RuntimeError: login failed: [REDACTED]")

if __name__ == "__main__":
    unittest.main()
