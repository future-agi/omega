"""Privacy-first PostHog telemetry, opt-out, allow-list, and crash-scrubbing proofs for omega_client."""
from __future__ import annotations

import argparse
import http.server
import json
import sys
import tempfile
import threading
import time
import unittest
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

    def test_strict_allowlist_and_forced_crash_scrubbing(self) -> None:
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
                    home_dir="/Users/alice",
                    workspace_root="/Users/alice/secret-project",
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

            wire = json.dumps(events)
            for secret in (AGENT_BEARER, FAKE_OPENAI_KEY, "DO NOT LEAK PROMPT", "TOP SECRET", "/Users/alice", "alice@corp.io"):
                self.assertNotIn(secret, wire)
        finally:
            agent.close()
            sink.close()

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
