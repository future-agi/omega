import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from omega_bridge.adapters.langgraph import _caller_strings, _format_langgraph_error, _is_model_call_exception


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
        caller = _caller_strings({"changeme": "hi"}, None, {"token": planted, "limit": planted}, {"nested": [planted]})
        self.assertEqual(caller, [planted])  # strings under 4 characters are kept as they are
        err = ValueError(f"limit: input should be a valid integer, got {planted!r}")
        detail = _format_langgraph_error(err, ({"token": planted, "limit": planted},), contents=False)
        self.assertNotIn(planted, detail)
        self.assertEqual(detail, "ValueError: limit: input should be a valid integer, got '[REDACTED]'")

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
