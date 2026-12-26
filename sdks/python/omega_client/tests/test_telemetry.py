"""Privacy-first PostHog telemetry, opt-out, allow-list, and crash report proofs for omega_client."""
from __future__ import annotations

import argparse
import errno
import http.server
import importlib
import json
import random
import re
import shutil
import string
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.error
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

import omega_client  # noqa: E402
from omega_client import _telemetry  # noqa: E402

FIXTURE_KEY = "_".join(["phc", "pythontestkey0123456789abcdef01"])
FAKE_OPENAI_KEY = "-".join(["sk", "proj", "pythonfixture0123456789abcdef"])
FAKE_GH_TOKEN = "_".join(["ghp", "pyfixture0123456789abcdef0123456789ab"])
FAKE_AWS_KEY = "".join(["AKIA", "0123456789ABCDEF"])
FAKE_JWT = ".".join(["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "pySigFixture01234567"])
AGENT_BEARER = "_".join(["omega", "pybearer", "0123456789abcdef0123"])


class _LoopbackSink:
    def __init__(self, delay_s: float = 0.0) -> None:
        self.batches: list[dict] = []
        self._delay_s = delay_s
        sink = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length).decode("utf-8", "replace")
                try:
                    sink.batches.append(json.loads(raw))
                except Exception:
                    pass
                if sink._delay_s > 0:
                    time.sleep(sink._delay_s)
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"status":1}')

            def log_message(self, *_args) -> None:
                pass

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class _FakeAgentServer:
    def __init__(self) -> None:
        self.calls = 0
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length") or 0)
                _ = self.rfile.read(length)
                owner.calls += 1
                if owner.calls == 1:
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"id": "run_py_1", "status": "succeeded", "output": {"answer": "TOP SECRET"}}).encode())
                else:
                    self.send_response(500)
                    self.send_header("content-type", "application/json")
                    self.end_headers()
                    body = {
                        "error": {
                            "code": "model_error",
                            "message": f"Failed at /Users/alice/private-repo/main.py using {FAKE_OPENAI_KEY} alice@corp.io",
                        }
                    }
                    self.wfile.write(json.dumps(body).encode())

            def log_message(self, *_args) -> None:
                pass

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class TestPythonTelemetry(unittest.TestCase):
    def tearDown(self) -> None:
        _telemetry.set_default_client_for_tests(None)

    def test_zero_network_requests_on_all_opt_outs(self) -> None:
        sink = _LoopbackSink()
        try:
            scenarios = [
                ("OMEGA_TELEMETRY=0", {"OMEGA_TELEMETRY": "0"}, FIXTURE_KEY, True, False),
                ("OMEGA_TELEMETRY=false", {"OMEGA_TELEMETRY": "false"}, FIXTURE_KEY, True, False),
                ("DO_NOT_TRACK=1", {"DO_NOT_TRACK": "1"}, FIXTURE_KEY, True, False),
                ("CI=true", {"CI": "true"}, FIXTURE_KEY, True, False),
                ("PYTEST_CURRENT_TEST", {"PYTEST_CURRENT_TEST": "tests/test_x.py::test_y"}, FIXTURE_KEY, False, False),
                ("NODE_ENV=test", {"NODE_ENV": "test"}, FIXTURE_KEY, False, False),
                ("VITEST", {"VITEST": "true"}, FIXTURE_KEY, False, False),
                ("JEST_WORKER_ID", {"JEST_WORKER_ID": "1"}, FIXTURE_KEY, False, False),
                ("config telemetry: false", {}, FIXTURE_KEY, True, True),
                ("unset OMEGA_POSTHOG_KEY", {}, "", True, False),
            ]
            for name, env, key, allow_in_test, write_disabled in scenarios:
                with tempfile.TemporaryDirectory(prefix="omega-py-tel-") as tmp:
                    if write_disabled:
                        (Path(tmp) / "telemetry.json").write_text(json.dumps({"telemetry": False}), encoding="utf-8")
                    client = _telemetry.PythonTelemetryClient(
                        env=env,
                        config_dir=tmp,
                        api_key=key,
                        host=sink.url,
                        allow_in_test=allow_in_test,
                    )
                    self.assertFalse(client.capture("sdk_initialized", {"sdk_client": "sync"}), name)
                    self.assertFalse(client.capture_exception(RuntimeError("boom")), name)
                    client.shutdown(0.2)
            self.assertEqual(len(sink.batches), 0)
        finally:
            sink.close()

    def test_strict_allowlist_and_a_forced_crash(self) -> None:
        forbidden = {
            "prompt", "prompts", "input", "output", "messages", "content", "trace",
            "body", "headers", "token", "secret", "password", "apiKey", "api_key",
            "email", "username", "hostname", "path", "filePath", "cwd", "url",
            "repo", "projectName", "threadId", "runId",
        }
        for event_name, allowed in _telemetry.EVENT_ALLOWLIST.items():
            for key in allowed:
                self.assertNotIn(key, forbidden, f"Forbidden key {key!r} in {event_name!r}")
        for key in _telemetry.COMMON_ENVELOPE_PROPERTIES:
            self.assertNotIn(key, forbidden)

        sink = _LoopbackSink()
        try:
            with tempfile.TemporaryDirectory(prefix="omega-py-tel-") as tmp:
                client = _telemetry.PythonTelemetryClient(
                    env={},
                    config_dir=tmp,
                    api_key=FIXTURE_KEY,
                    host=sink.url,
                    allow_in_test=True,
                )
                # Unknown event dropped
                self.assertFalse(client.capture("custom_unlisted_event", {"prompt": "nope"}))
                # Non-allow-listed keys stripped
                self.assertTrue(
                    client.capture(
                        "sdk_initialized",
                        {
                            "sdk_client": "sync",
                            "prompt": "SECRET PROMPT DATA",
                            "email": "alice@corp.io",
                            "nested": {"x": 1},
                        },
                    )
                )
                # Forced crash with paths, URLs, emails, and secrets
                try:
                    raise ValueError(
                        f"Failed connecting to https://admin:pw@db.secret.corp/v1?token=abc "
                        f"at /Users/alice/secret-project/app.py Bearer {FAKE_JWT} {FAKE_OPENAI_KEY} "
                        f"{FAKE_GH_TOKEN} {FAKE_AWS_KEY} alice@corp.io"
                    )
                except ValueError as exc:
                    self.assertTrue(client.capture_exception(exc, component="sdk.run", handled=True, operation="create"))

                client.shutdown(0.4)

            events = [ev for batch in sink.batches for ev in batch.get("batch", [])]
            self.assertEqual(len(events), 2)
            init_ev, exc_ev = events
            self.assertEqual(init_ev["event"], "sdk_initialized")
            allowed_init = _telemetry.COMMON_ENVELOPE_PROPERTIES | _telemetry.EVENT_ALLOWLIST["sdk_initialized"]
            for key in init_ev["properties"]:
                self.assertIn(key, allowed_init)

            self.assertEqual(exc_ev["event"], "$exception")
            self.assertEqual(exc_ev["properties"]["$exception_type"], "ValueError")
            self.assertRegex(exc_ev["properties"]["$exception_fingerprint"], r"^[0-9a-f]{16}$")
            self.assertEqual(exc_ev["properties"]["$exception_message"], "message not sent")
            self.assertEqual(exc_ev["properties"]["$exception_stack_trace_raw"], "ValueError\n    (1 other frame)")

            wire = json.dumps(events)
            for leaked in (
                "SECRET PROMPT DATA",
                "/Users/alice",
                "secret-project",
                "db.secret.corp",
                "alice@corp.io",
                FAKE_JWT,
                FAKE_OPENAI_KEY,
                FAKE_GH_TOKEN,
                FAKE_AWS_KEY,
            ):
                self.assertNotIn(leaked, wire, f"Sensitive value leaked: {leaked}")
        finally:
            sink.close()

    def test_client_lifecycle_and_error_capture_end_to_end(self) -> None:
        sink = _LoopbackSink()
        agent = _FakeAgentServer()
        try:
            with tempfile.TemporaryDirectory(prefix="omega-py-e2e-") as tmp:
                tel = _telemetry.PythonTelemetryClient(
                    env={},
                    config_dir=tmp,
                    api_key=FIXTURE_KEY,
                    host=sink.url,
                    allow_in_test=True,
                )
                _telemetry.set_default_client_for_tests(tel)

                client = omega_client.connect(agent.url, AGENT_BEARER)
                client.runs.create({"input": {"prompt": "DO NOT LEAK PROMPT"}})
                with self.assertRaises(omega_client.RemoteAgentError):
                    client.runs.create({"input": {"prompt": "DO NOT LEAK PROMPT 2"}})
                tel.shutdown(0.4)

            events = [ev for batch in sink.batches for ev in batch.get("batch", [])]
            names = [ev["event"] for ev in events]
            self.assertIn("sdk_initialized", names)
            self.assertIn("sdk_run_completed", names)
            self.assertIn("$exception", names)

            crash = next(ev["properties"] for ev in events if ev["event"] == "$exception")
            self.assertEqual(crash["$exception_type"], "InternalServerError")
            self.assertEqual((crash["component"], crash["operation"]), ("sdk.create", "create"))
            self.assertRegex(crash["$exception_stack_trace_raw"], r"^InternalServerError(?:\n    at omega_client/\w+\.py:\d+)+$")

            wire = json.dumps(events)
            for secret in (AGENT_BEARER, FAKE_OPENAI_KEY, "DO NOT LEAK PROMPT", "TOP SECRET", "/Users/alice", "alice@corp.io"):
                self.assertNotIn(secret, wire)
        finally:
            agent.close()
            sink.close()

    def _reported(self, *crashes: tuple[BaseException, dict]) -> list[dict]:
        """What is sent for each of them, read from the wire."""
        sink = _LoopbackSink()
        try:
            with tempfile.TemporaryDirectory(prefix="omega-py-crash-") as tmp:
                client = _telemetry.PythonTelemetryClient(env={}, config_dir=tmp, api_key=FIXTURE_KEY, host=sink.url, allow_in_test=True)
                for exc, more in crashes:
                    self.assertTrue(client.capture_exception(exc, **more))
                    self.assertTrue(client.flush(0.5))
                client.shutdown(0.2)
            events = [ev["properties"] for batch in sink.batches for ev in batch["batch"]]
            self.assertEqual(len(events), len(crashes))
            return events
        finally:
            sink.close()

    def test_nothing_that_a_person_wrote_is_in_a_crash_report(self) -> None:
        # A cell of a notebook and a script, each with names, a comment and values of the person's own, that fail inside of this client.
        source = '''
class AcmeMergerFailed(ValueError):
    pass

def ask_about_the_acme_merger(client, private_prompt):
    api_key = private_prompt  # do not tell Bob
    try:
        return client.runs.create({"input": private_prompt})
    except Exception as error:
        raise AcmeMergerFailed(f"the merger of {private_prompt}") from error
'''
        typed = "Zebra merges with Walrus on Friday"
        crashes = []
        for place in ("/Users/alice/acme-merger/plan.py", r"C:\Users\alice\merger\plan.py", "<ipython-input-7-acme>", "/tmp/ipykernel_41/acme.py", "relative/acme.py"):
            space: dict = {"__name__": "acme_plan"}
            exec(compile(source, place, "exec"), space)
            try:
                space["ask_about_the_acme_merger"](omega_client.connect("http://127.0.0.1:9", AGENT_BEARER), typed)
            except ValueError as exc:
                crashes.append((exc, {"component": f"sdk.{typed}", "operation": typed, "error_code": typed}))
        self.assertEqual(len(crashes), 5)
        for sent in self._reported(*crashes):
            wire = json.dumps(sent)
            for word in ("cme", "erger", "Zebra", "Walrus", "alice", "Bob", "Users", "ipykernel", "ipython", "plan.py", "private_prompt", "api_key", "127.0.0.1", AGENT_BEARER):
                self.assertNotIn(word, wire)
            self.assertEqual((sent["$exception_type"], sent["$exception_message"], sent["component"]), ("ValueError", "message not sent", "sdk"))
            self.assertEqual(sent["$exception_stack_trace_raw"], "ValueError\n    (2 other frames)")
            self.assertFalse({"operation", "error_code"} & sent.keys())

    def test_no_key_of_any_provider_is_in_a_crash_report(self) -> None:
        def some(length: int, signs: str = string.ascii_letters + string.digits) -> str:
            return "".join(random.choice(signs) for _ in range(length))
        made_up = ["AIza" + some(35), "AQ." + "Ab8RN6" + some(44), "sk-" + "svcacct-" + some(60), "sk-" + "ant-oat01-" + some(80), "github" + "_pat_" + some(59),
                   "xapp" + "-1-A" + some(10, string.ascii_uppercase), "hf" + "_" + some(34), "ASIA" + some(16, string.ascii_uppercase), "gsk" + "_" + some(52),
                   "xai" + "-" + some(80), some(40)]
        crashes = []
        for key in made_up:
            for exc in (RuntimeError(f"refused {key}"), KeyError(key), RuntimeError({"key": key}), urllib.error.URLError(key),
                        omega_client.RemoteAgentError(401, key, f"refused {key}", {"key": key})):
                exc.__cause__ = ValueError(key)
                crashes.append((exc, {"error_code": key, "operation": key}))
        wire = json.dumps(self._reported(*crashes))
        for key in made_up:
            self.assertNotIn(key[4:24], wire)

    def test_a_crash_report_names_only_known_classes_and_codes(self) -> None:
        cases = [
            (ValueError("x"), "ValueError", None),
            (ConnectionRefusedError(errno.ECONNREFUSED, "x"), "ConnectionRefusedError", errno.errorcode[errno.ECONNREFUSED]),
            (urllib.error.URLError("x"), "URLError", None),
            (json.JSONDecodeError("x", "{", 0), "JSONDecodeError", None),
            (omega_client.RemoteAgentError(409, "thread_busy", "x"), "RemoteAgentError", "thread_busy"),
            (omega_client.RemoteAgentError(409, "alice_is_busy", "x"), "RemoteAgentError", None),
            (type("SecretPlan", (omega_client.NotFoundError,), {})(404, "not_found", "x"), "NotFoundError", "not_found"),
            (type("SecretPlan", (Exception,), {"__module__": "builtins"})("x"), "Exception", None),
        ]
        # A file of the person's own that has the name of one of Python's.
        theirs = types.ModuleType("queue")
        theirs.__file__ = "/Users/alice/queue.py"
        theirs.SecretPlan = type("SecretPlan", (LookupError,), {"__module__": "queue"})
        for sent, (_, name, code) in zip(self._reported(*((exc, {}) for exc, _, _ in cases)), cases):
            self.assertEqual((sent["$exception_type"], sent.get("error_code")), (name, code))
            self.assertEqual(sent["$exception_message"], "message not sent" + (f" ({code})" if code else ""))
            self.assertEqual(sent["$exception_stack_trace_raw"], name + (f" [{code}]" if code else ""))
        with mock.patch.dict(sys.modules, {"queue": theirs}):
            self.assertEqual(_telemetry.error_class(theirs.SecretPlan("x")), "LookupError")

    def test_a_copy_inside_of_somebodys_package_names_nothing_of_theirs(self) -> None:
        theirs = """
class ZebraMergerError({base}):
    pass

def ask_about_the_merger(client):
    try:
        client.runs.create({{"input": "x"}})
    except Exception as error:
        raise ZebraMergerError(*error.args) from error
"""
        client_files = Path(_telemetry.__file__).parent
        # A copy with its folder, below another package, and its files alone beside those of the person.
        for place, copied in (("zebra_app", "zebra_app.vendor.omega_client"), ("zebra_flat", "zebra_flat")):
            with self.subTest(copied), tempfile.TemporaryDirectory(prefix="omega-py-copy-") as tmp, mock.patch.object(sys, "path", [tmp, *sys.path]), mock.patch.dict(sys.modules):
                shutil.copytree(client_files, Path(tmp, *copied.split(".")), ignore=shutil.ignore_patterns("__pycache__"))
                Path(tmp, place, "zebra_plan.py").write_text(theirs.format(base="ConnectionError"), encoding="utf-8")
                copy, plan = importlib.import_module(copied), importlib.import_module(f"{place}.zebra_plan")
                own = importlib.import_module(f"{copied}._telemetry")
                try:
                    plan.ask_about_the_merger(copy.connect("http://127.0.0.1:9", AGENT_BEARER))
                    self.fail("nobody answers there")
                except ConnectionError as error:
                    crashes = (error, error.__cause__)
                sink = _LoopbackSink()
                try:
                    reporter = own.PythonTelemetryClient(env={}, config_dir=tmp, api_key=FIXTURE_KEY, host=sink.url, allow_in_test=True)
                    for crash in crashes:
                        self.assertTrue(reporter.capture_exception(crash))
                    self.assertTrue(reporter.flush(0.5))
                    reporter.shutdown(0.2)
                finally:
                    sink.close()
                self.assertNotIn("zebra", json.dumps(sink.batches).lower())
                first, cause = [event["properties"] for batch in sink.batches for event in batch["batch"]]
                self.assertEqual(first["$exception_type"], "ConnectionError")
                frames = [line for line in cause["$exception_stack_trace_raw"].split("\n") if line.startswith("    at ")]
                self.assertEqual(any(line.startswith("    at omega_client/") for line in frames), copied != place)

    def test_each_value_of_an_event_has_a_known_form(self) -> None:
        for event, allowed in _telemetry.EVENT_ALLOWLIST.items():
            keys = allowed | _telemetry.COMMON_ENVELOPE_PROPERTIES
            self.assertLessEqual(keys, _telemetry._ACCEPTS.keys())
            for typed in ("my plan", "alice@corp.io", "/Users/alice/x.py", "message not sent (alice)", "ValueError\n    at /Users/alice/x.py:1", ["x"], {"a": 1}, 1.5, None):
                given = dict.fromkeys(keys, typed)
                self.assertEqual(_telemetry.sanitize_event(event, given, given), {}, repr(typed))

    def test_the_codes_are_those_of_the_protocol(self) -> None:
        source = ROOT.parents[2] / "packages/studio-protocol/src/errors.ts"
        if not source.exists():
            self.skipTest("the protocol is not beside the client here")
        union = source.read_text(encoding="utf-8").split("export interface StudioErrorBody")[0]
        codes = set(re.findall(r'^\s*\| "([a-z_]+)"', union, re.MULTILINE))
        self.assertGreater(len(codes), 100)
        self.assertEqual(codes - _telemetry.KNOWN_ERROR_CODES, set())

    def test_on_by_default_with_the_release_build_key(self) -> None:
        sink = _LoopbackSink()
        try:
            # No key anywhere (the source default): a no-op.
            with tempfile.TemporaryDirectory(prefix="omega-py-nokey-") as tmp:
                client = _telemetry.PythonTelemetryClient(env={}, config_dir=tmp, host=sink.url, allow_in_test=True)
                self.assertFalse(client.capture("sdk_initialized", {"sdk_client": "sync"}))
                client.shutdown(0.2)
            self.assertEqual(len(sink.batches), 0)

            # The key a release build writes to _build_config.py: on by default, one capture gives one request.
            build_key = "_".join(["phc", "buildconfigkey0123456789abcdef"])
            with mock.patch.object(_telemetry, "_BUILD_POSTHOG_KEY", build_key), tempfile.TemporaryDirectory(prefix="omega-py-build-") as tmp:
                client = _telemetry.PythonTelemetryClient(env={}, config_dir=tmp, host=sink.url, allow_in_test=True)
                self.assertTrue(client.capture("sdk_initialized", {"sdk_client": "sync"}))
                self.assertTrue(client.flush(1.0))
                client.shutdown(0.2)
                self.assertEqual(len(sink.batches), 1)
                self.assertEqual(sink.batches[0].get("api_key"), build_key)

                # OMEGA_POSTHOG_KEY at run time overrides the baked-in key.
                client = _telemetry.PythonTelemetryClient(env={"OMEGA_POSTHOG_KEY": FIXTURE_KEY}, config_dir=tmp, host=sink.url, allow_in_test=True)
                self.assertTrue(client.capture("sdk_initialized", {"sdk_client": "sync"}))
                self.assertTrue(client.flush(1.0))
                client.shutdown(0.2)
                self.assertEqual(sink.batches[-1].get("api_key"), FIXTURE_KEY)
        finally:
            sink.close()

    def test_offline_flush_bounded_under_500ms(self) -> None:
        slow_sink = _LoopbackSink(delay_s=2.0)
        try:
            with tempfile.TemporaryDirectory(prefix="omega-py-slow-") as tmp:
                tel = _telemetry.PythonTelemetryClient(
                    env={},
                    config_dir=tmp,
                    api_key=FIXTURE_KEY,
                    host=slow_sink.url,
                    allow_in_test=True,
                    flush_timeout_s=0.2,
                )
                tel.capture("sdk_initialized", {"sdk_client": "sync"})
                started = time.monotonic()
                tel.shutdown(0.2)
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 0.8)
        finally:
            slow_sink.close()

    def test_event_names_the_installed_version_not_a_number_in_the_source(self) -> None:
        with mock.patch.object(_telemetry.metadata, "version", return_value="9.8.7") as version:
            self.assertEqual(_telemetry._installed_version(), "9.8.7")
        version.assert_called_once_with("omega-client")
        missing = _telemetry.metadata.PackageNotFoundError("omega-client")
        with mock.patch.object(_telemetry.metadata, "version", side_effect=missing):
            self.assertEqual(_telemetry._installed_version(), "0.0.0-dev")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--report", default=None)
    args, remaining = parser.parse_known_args()
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(TestPythonTelemetry)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if args.report:
        Path(args.report).write_text(
            json.dumps({"passed": result.wasSuccessful(), "tests": result.testsRun, "failures": len(result.failures), "errors": len(result.errors)}),
            encoding="utf-8",
        )
    sys.exit(0 if result.wasSuccessful() else 1)
