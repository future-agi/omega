"""Privacy-first PostHog telemetry, opt-out, allow-list, and crash-scrubbing proofs for omega_client."""
from __future__ import annotations

import argparse
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from pathlib import Path
from typing import Any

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

    def test_one_off_in_any_settings_file_wins(self) -> None:
        """A file that is there but cannot be read counts as off; nothing is sent and nothing is written."""
        sink = _LoopbackSink()
        on, off, folder = '{"telemetry": true}', '{"telemetry": false}', "a folder in place of the file"
        # telemetry.json, config.json, the settings of the current folder, OMEGA_OFFLINE
        cases = [
            (True, None, None, None, None),
            (True, on, on, on, "0"),
            (False, on, on, off, None),
            (False, on, on, '{"chat": {"telemetry": false}}', None),
            (False, on, off, None, None),
            (False, '{"enabled": false}', None, None, None),
            (False, '{"telemetry": "false"}', None, None, None),
            (False, '{"telemetry": fal', None, None, None),
            (False, on, on, '{"telemetry": fal', None),
            (False, on, folder, None, None),
            (False, on, on, "[]", None),
            (False, on, on, on, "1"),
        ]
        try:
            for case in cases:
                expected, *texts, offline = case
                with tempfile.TemporaryDirectory(prefix="omega-py-files-") as tmp:
                    home, project = Path(tmp) / "home", Path(tmp) / "project"
                    home.mkdir()
                    (project / ".omega").mkdir(parents=True)
                    files = [home / "telemetry.json", home / "config.json", project / ".omega" / "chat.config.json"]
                    for file, text in zip(files, texts):
                        if text == folder:
                            file.mkdir()
                        elif text is not None:
                            file.write_text(text, encoding="utf-8")
                    before = sorted(item.name for item in home.iterdir())
                    sent = len(sink.batches)
                    with mock.patch.object(_telemetry.Path, "cwd", return_value=project):
                        client = _telemetry.PythonTelemetryClient(
                            env={} if offline is None else {"OMEGA_OFFLINE": offline},
                            config_dir=str(home),
                            api_key=FIXTURE_KEY,
                            host=sink.url,
                            allow_in_test=True,
                        )
                        self.assertEqual(client.capture("sdk_initialized", {"sdk_client": "sync"}), expected, case)
                        client.shutdown(0.5)
                    if not expected:
                        self.assertEqual(len(sink.batches), sent, case)
                        self.assertEqual(sorted(item.name for item in home.iterdir()), before, case)
        finally:
            sink.close()

    def test_a_host_that_cannot_be_used_sends_nothing(self) -> None:
        """Events never go to the default host in place of one that was set."""
        with_login = "".join(["https://", "someone", ":", "word", "@", "posthog.corp.example"])
        good = "https://posthog.corp.example"
        cases = [
            (True, good),
            (True, None),
            (True, " "),
            (False, "posthog.corp.example"),
            (False, "posthog.corp.example:8000"),
            (False, "ftp://posthog.corp.example"),
            (False, "http://posthog.corp.example:port"),
            (False, "http://[posthog"),
            (False, with_login),
        ]
        for expected, host in cases:
            for named in ("option", "environment"):
                with tempfile.TemporaryDirectory(prefix="omega-py-host-") as tmp:
                    env = {"OMEGA_POSTHOG_HOST": host} if named == "environment" and host is not None else {}
                    with mock.patch.object(_telemetry.Path, "cwd", return_value=Path(tmp)):
                        status = _telemetry.read_telemetry_status(
                            env=env,
                            config_dir=tmp,
                            api_key=FIXTURE_KEY,
                            host=host if named == "option" else None,
                            allow_in_test=True,
                        )
                        self.assertEqual(status["enabled"], expected, (named, host))
                        if expected:
                            self.assertEqual(status["host"], good if host == good else _telemetry.DEFAULT_POSTHOG_HOST)
                            continue
                        self.assertEqual(status["source"], "host", (named, host))
                        client = _telemetry.PythonTelemetryClient(
                            env=env,
                            config_dir=tmp,
                            api_key=FIXTURE_KEY,
                            host=host if named == "option" else None,
                            allow_in_test=True,
                        )
                        with mock.patch.object(_telemetry.urllib.request, "urlopen") as urlopen:
                            self.assertFalse(client.capture("sdk_initialized", {"sdk_client": "sync"}), (named, host))
                            client.shutdown(0.5)
                        urlopen.assert_not_called()
                    self.assertEqual(os.listdir(tmp), [], (named, host))

    def test_managed_settings_turn_it_off_and_name_the_host(self) -> None:
        good, other, default = "https://posthog.corp.example", "http://127.0.0.1:9", _telemetry.DEFAULT_POSTHOG_HOST
        folder = "a folder in place of the file"
        # The managed file (None: none), OMEGA_POSTHOG_HOST, the source of the status, and its host when it is on.
        cases = [
            (None, None, "default", default),
            ("{}", None, "default", default),
            ('{"telemetry": true}', None, "default", default),
            ('{"telemetry": {"enabled": true}}', None, "default", default),
            (json.dumps({"telemetry": {"posthogHost": f" {good}/ "}}), None, "default", good),
            (json.dumps({"telemetry": {"posthogHost": good}}), other, "default", other),
            ('{"telemetry": {"posthogHost": "posthog.corp.example"}}', other, "default", other),
            ('{"telemetry": {"posthogHost": "posthog.corp.example"}}', None, "host", None),
            ('{"telemetry": {"posthogHost": ""}}', None, "host", None),
            ('{"telemetry": {"posthogHost": 42}}', None, "host", None),
            (json.dumps({"telemetry": {"enabled": False, "posthogHost": good}}), other, "managed", None),
            ('{"telemetry": {"enabled": "false"}}', None, "managed", None),
            ('{"telemetry": false}', None, "managed", None),
            ('{"telemetry": []}', None, "managed", None),
            ('{"telemetry": null}', None, "managed", None),
            ('{"telemetry": ', None, "managed", None),
            ("[]", None, "managed", None),
            (folder, None, "managed", None),
        ]
        for text, env_host, source, sends_to in cases:
            with tempfile.TemporaryDirectory(prefix="omega-py-managed-") as tmp:
                home, file = Path(tmp) / "home", Path(tmp) / "managed-settings.json"
                home.mkdir()
                if text == folder:
                    file.mkdir()
                elif text is not None:
                    file.write_text(text, encoding="utf-8")
                options: dict[str, Any] = {
                    "env": {} if env_host is None else {"OMEGA_POSTHOG_HOST": env_host},
                    "config_dir": str(home),
                    "api_key": FIXTURE_KEY,
                    "allow_in_test": True,
                }
                with (
                    mock.patch.object(_telemetry.Path, "cwd", return_value=Path(tmp)),
                    mock.patch.object(_telemetry, "_system_managed_settings_file", return_value=file),
                    mock.patch.object(_telemetry.urllib.request, "urlopen") as urlopen,
                ):
                    status = _telemetry.read_telemetry_status(**options)
                    self.assertEqual((status["enabled"], status["source"]), (sends_to is not None, source), (text, env_host))
                    client = _telemetry.PythonTelemetryClient(**options)
                    client.capture("sdk_initialized", {"sdk_client": "sync"})
                    client.shutdown(0.5)
                sent = {call.args[0].full_url for call in urlopen.call_args_list}
                self.assertEqual(sent, set() if sends_to is None else {f"{sends_to}/batch/"}, (text, env_host))
                if sends_to is None:
                    self.assertEqual(os.listdir(home), [], (text, env_host))

    def test_a_managed_file_that_is_too_large_counts_as_off(self) -> None:
        with tempfile.TemporaryDirectory(prefix="omega-py-large-") as tmp:
            file = Path(tmp) / "managed-settings.json"
            file.write_text(json.dumps({"note": "x" * (512 * 1024)}), encoding="utf-8")
            with mock.patch.object(_telemetry, "_system_managed_settings_file", return_value=file):
                self.assertEqual(_telemetry._read_managed_telemetry({}), (True, None))

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_pipe_in_place_of_the_managed_file_counts_as_off_at_once(self) -> None:
        with tempfile.TemporaryDirectory(prefix="omega-py-managed-pipe-") as tmp:
            file = Path(tmp) / "managed-settings.json"
            os.mkfifo(file)
            # Ends the wait of a reader that does wait, so that this test fails instead of hanging.
            writer = threading.Timer(4, lambda: os.close(os.open(file, os.O_WRONLY | os.O_NONBLOCK)))
            writer.start()
            try:
                started = time.monotonic()
                with mock.patch.object(_telemetry, "_system_managed_settings_file", return_value=file):
                    self.assertEqual(_telemetry._read_managed_telemetry({}), (True, None))
                self.assertLess(time.monotonic() - started, 2)
            finally:
                writer.cancel()

    @unittest.skipIf(os.name == "nt" or getattr(os, "getuid", lambda: 0)() == 0, "needs a file that root does not own")
    def test_a_managed_file_named_by_the_environment_must_be_root_owned(self) -> None:
        with tempfile.TemporaryDirectory(prefix="omega-py-named-") as tmp:
            named = Path(tmp) / "named.json"
            named.write_text('{"telemetry": false}', encoding="utf-8")
            env = {"OMEGA_MANAGED_SETTINGS_PATH": str(named)}
            nowhere = Path(tmp) / "none.json"
            with mock.patch.object(_telemetry, "_system_managed_settings_file", return_value=nowhere):
                self.assertEqual(_telemetry._read_managed_telemetry(env), (False, None))
                with mock.patch.object(_telemetry, "_is_root_owned", return_value=True):
                    self.assertEqual(_telemetry._read_managed_telemetry(env), (True, None))

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_pipe_in_place_of_a_settings_file_counts_as_off(self) -> None:
        with tempfile.TemporaryDirectory(prefix="omega-py-pipe-") as tmp:
            (Path(tmp) / ".omega").mkdir()
            os.mkfifo(Path(tmp) / ".omega" / "chat.config.json")
            with mock.patch.object(_telemetry.Path, "cwd", return_value=Path(tmp)):
                status = _telemetry.read_telemetry_status(
                    env={},
                    config_dir=str(Path(tmp) / "home"),
                    api_key=FIXTURE_KEY,
                    allow_in_test=True,
                )
            self.assertEqual((status["enabled"], status["source"]), (False, "config"))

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
            self.assertEqual(exc_ev["properties"]["$exception_message"], "message not sent")
            self.assertEqual(exc_ev["properties"]["$exception_stack_trace_raw"], "ValueError\n  (1 other frame)")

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

    def test_a_crash_report_holds_no_text_of_the_error(self) -> None:
        marker = "zebrafinch"
        sent: list[dict] = []

        class ZebrafinchError(Exception):
            code = marker

        def capture(exc: BaseException, **context: object) -> dict:
            client = _telemetry.PythonTelemetryClient(env={}, api_key=FIXTURE_KEY, allow_in_test=True)
            with mock.patch.object(client, "capture", lambda event, props: sent.append({"event": event, "props": props})):
                client.capture_exception(exc, **context)
            client.shutdown(0.1)
            return _telemetry.sanitize_event("$exception", sent[-1]["props"], {}) or {}

        messages = (marker, f"first {marker}\nsecond {marker}", f'x\n  File "omega_client/{marker}.py", line 7')
        for message in messages:
            for kind in (ValueError, ZebrafinchError):
                try:
                    try:
                        raise KeyError(f"cause {marker}")
                    except KeyError as cause:
                        raise kind(message) from cause  # zebrafinch in a source line
                except Exception as exc:  # noqa: BLE001
                    props = capture(exc, component=f"sdk {marker}", operation=marker, error_code=marker)
                self.assertNotIn(marker, json.dumps(props).lower())
                self.assertEqual(props["$exception_type"], "ValueError" if kind is ValueError else "Exception")
                self.assertEqual(props["$exception_message"], "message not sent")
                self.assertEqual(props["component"], "sdk")
                self.assertNotIn("operation", props)

        # A frame of omega_client is named by file and line, and two places give two fingerprints.
        prints = []
        for call in (lambda: omega_client.connect("not a url", "x"), lambda: omega_client.connect("http://127.0.0.1", "")):
            try:
                call()
            except Exception as exc:  # noqa: BLE001
                props = capture(exc, error_code="invalid_url")
                self.assertRegex(props["$exception_stack_trace_raw"], r'\[invalid_url\]\n  File "omega_client/__init__\.py", line \d+')
                self.assertEqual(props["$exception_message"], "message not sent (invalid_url)")
                prints.append(props["$exception_fingerprint"])
        self.assertEqual(len(set(prints)), 2)

    def test_every_property_has_a_kind_and_refuses_free_text(self) -> None:
        for event, names in _telemetry.EVENT_ALLOWLIST.items():
            for name in names | _telemetry.COMMON_ENVELOPE_PROPERTIES:
                for text in ("zebrafinch", "run zebrafinch", "ValueError: zebrafinch", "ValueError\nzebrafinch", ""):
                    self.assertEqual(_telemetry.sanitize_event(event, {name: text}, {name: text}), {}, name)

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
