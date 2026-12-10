from __future__ import annotations

import os
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from drive import (  # noqa: E402
    DUMMY_BEARER,
    FixtureDaemon,
    InputAction,
    PtyRun,
    cli_command,
    committed_terminal_contains,
    host_platform,
    local_narrow_actions,
    local_narrow_args,
    managed_actions,
    managed_narrow_actions,
    managed_resume_actions,
    narrow_result,
    managed_environment,
    process_group_is_empty,
    reset_journey_output,
    run_under_script,
    real_provider_actions,
    real_provider_args,
    resolve_node_executable,
    signal_probe_command,
    script_argv,
    terminal_snapshot,
    terminate_process_group,
)


class ScriptAdapterTests(unittest.TestCase):
    def test_output_wait_requires_a_committed_ink_frame(self) -> None:
        captured = bytearray(b"\x1b[?1049h\x1b[?2026hmanaged streamed response")
        self.assertFalse(committed_terminal_contains(captured, b"managed streamed response", 5, 40))
        captured.extend(b"\x1b[?2026l")
        self.assertTrue(committed_terminal_contains(captured, b"managed streamed response", 5, 40))

    @unittest.skipUnless(os.name == "posix", "PTY resize semantics are POSIX-only")
    def test_output_wait_uses_the_latest_terminal_size_after_resize(self) -> None:
        observed_sizes: list[tuple[int, int]] = []

        def reached(_captured: bytearray, _marker: bytes, rows: int, columns: int) -> bool:
            observed_sizes.append((rows, columns))
            return (rows, columns) == (24, 88)

        with tempfile.TemporaryDirectory() as temp, patch(
            "drive.committed_terminal_contains",
            side_effect=reached,
        ):
            run = run_under_script(
                platform=host_platform(),
                recording=Path(temp) / "resize.raw",
                command=["/bin/sh", "-c", "sleep 0.2"],
                actions=[
                    InputAction(0.0, "resize", rows=24, columns=88),
                    InputAction(0.0, "wait_for", b"ready", timeout=1.0),
                ],
                timeout=2.0,
                rows=30,
                columns=110,
            )

        self.assertEqual(run.exit_code, 0)
        self.assertTrue(observed_sizes)
        self.assertEqual(set(observed_sizes), {(24, 88)})

    def test_repeated_journey_resets_only_harness_owned_state(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "receipt-output"
            state = output / "workspace" / ".omega" / "managed-tui.json"
            state.parent.mkdir(parents=True)
            state.write_text('{"sequence":8}\n', encoding="utf-8")
            local_home = output / "omega-home-local-narrow"
            local_home.mkdir(parents=True)
            (local_home / "history").write_text("stale", encoding="utf-8")
            (output / "managed.raw").write_text("stale", encoding="utf-8")
            unrelated = output / "operator-note.txt"
            unrelated.write_text("keep", encoding="utf-8")

            reset_journey_output(output)

            self.assertFalse((output / "workspace").exists())
            self.assertFalse(local_home.exists())
            self.assertFalse((output / "managed.raw").exists())
            self.assertEqual(unrelated.read_text(encoding="utf-8"), "keep")

    def test_darwin_shape_keeps_command_as_argv(self) -> None:
        command = ["/opt/node/bin/node", "/tmp/a space/index.js", "chat", "--tui"]
        self.assertEqual(
            script_argv("darwin", Path("/tmp/capture.raw"), command),
            ["script", "-q", "-e", "/tmp/capture.raw", *command],
        )

    def test_linux_shape_round_trips_shell_quoting(self) -> None:
        command = ["/opt/node/bin/node", "/tmp/a space/index.js", "chat", "--tui"]
        argv = script_argv("linux", Path("/tmp/capture.raw"), command)
        self.assertEqual(argv[:4], ["script", "-q", "-e", "-c"])
        self.assertEqual(shlex.split(argv[4]), command)
        self.assertEqual(argv[5], "/tmp/capture.raw")

    def test_resolves_and_preserves_the_invoking_node_path(self) -> None:
        with patch("drive.shutil.which", return_value="/custom/node 26/bin/node") as which:
            node = resolve_node_executable()
        self.assertEqual(node, "/custom/node 26/bin/node")
        which.assert_called_once_with("node")
        self.assertEqual(
            cli_command(node, Path("/repo with spaces"), "chat", "--tui"),
            ["/custom/node 26/bin/node", "/repo with spaces/packages/cli/dist/index.js", "chat", "--tui"],
        )

    def test_demo_and_real_provider_commands_have_no_login_shell_indirection(self) -> None:
        node = "/custom/node/bin/node"
        demo = cli_command(node, Path("/repo"), "chat", "--tui", "--demo", "--fullscreen")
        self.assertEqual(demo[0], node)
        self.assertNotIn("/bin/sh", demo)
        self.assertNotIn("-l", demo)
        env = {
            "TUI_E2E_REAL_PROVIDER": "1",
            "TUI_E2E_REAL_PROVIDER_BACKEND": "openai",
            "TUI_E2E_REAL_PROVIDER_MODEL": "gpt-5.6-terra",
        }
        with patch.dict(os.environ, env, clear=True):
            real_provider = real_provider_args(Path("/repo"), node)
        self.assertIsNotNone(real_provider)
        self.assertEqual(real_provider[0], node)
        self.assertNotIn("/bin/sh", real_provider)
        self.assertNotIn("-l", real_provider)

    def test_lean_mode_is_isolated_to_the_synthetic_local_narrow_fixture(self) -> None:
        node = "/custom/node/bin/node"
        local_narrow = local_narrow_args(Path("/repo"), node, "/tmp/workspace")
        self.assertIn("--lean", local_narrow)
        env = {
            "TUI_E2E_REAL_PROVIDER": "1",
            "TUI_E2E_REAL_PROVIDER_BACKEND": "openai",
            "TUI_E2E_REAL_PROVIDER_MODEL": "gpt-5.6-terra",
        }
        with patch.dict(os.environ, env, clear=True):
            real_provider = real_provider_args(Path("/repo"), node)
        self.assertIsNotNone(real_provider)
        self.assertNotIn("--lean", real_provider)

    def test_managed_fixture_environment_uses_only_the_explicit_bearer(self) -> None:
        with patch.dict(os.environ, {
            "OMEGA_DAEMON_API_KEY": "operator-key",
            "OMEGA_MANAGED_API_KEY": "managed-key",
            "OMEGA_API_KEY": "broad-key",
            "OMEGA_SERVER_API_KEY": "server-key",
        }, clear=True):
            with FixtureDaemon() as daemon:
                environment = managed_environment(daemon, Path("/tmp/omega-tui-home"))
        self.assertEqual(environment["OMEGA_DAEMON_URL"], daemon.url)
        self.assertEqual(environment["OMEGA_MANAGED_BEARER"], DUMMY_BEARER)
        self.assertEqual(environment["OMEGA_HOME"], str(Path("/tmp/omega-tui-home").resolve()))
        self.assertNotIn("OMEGA_MANAGED_ACCOUNT_BEARER", environment)
        for name in ("OMEGA_DAEMON_API_KEY", "OMEGA_MANAGED_API_KEY", "OMEGA_API_KEY", "OMEGA_SERVER_API_KEY"):
            self.assertNotIn(name, environment)

    def test_signal_probe_reports_the_direct_child_then_execs_it(self) -> None:
        command = ["/custom/node/bin/node", "/repo/dist/index.js", "chat", "--tui"]
        argv = signal_probe_command(Path("/tmp/tui-child.pid"), command)
        self.assertEqual(argv[:3], ["/bin/sh", "-c", 'printf "%s\\n" "$$" > "$1"; shift; exec "$@"'])
        self.assertEqual(argv[4], "/tmp/tui-child.pid")
        self.assertEqual(argv[5:], command)

    def test_terminal_snapshot_preserves_final_alternate_screen(self) -> None:
        raw = "\x1b[?1049h\x1b[2J\x1b[Hprompt\r\nmanaged cancel confirmed\x1b[?1049l"
        snapshot = terminal_snapshot(raw, rows=4, columns=32)
        self.assertIn("prompt", snapshot[0])
        self.assertIn("managed cancel confirmed", snapshot[1])
        self.assertTrue(all(len(line) <= 32 for line in snapshot))

    def test_narrow_result_requires_overlay_prompt_controls_and_status(self) -> None:
        raw = (
            "\x1b[?1049h\x1b[2J\x1b[Hrun reduced esc reduced\r\n/help commands\r\ntype a task, or /help\r\nmanaged cancel confirmed\r\nmanaged\x1b[?1049l"
        )
        run = PtyRun(0, "/tmp/narrow.raw", raw, False, True)
        result = narrow_result(
            "narrow.managed-40", run, 5, 40, "type a task, or /help", "run reduced", ("esc reduced",), ("managed", "managed cancel confirmed")
        )
        self.assertEqual(result.status, "pass")
        missing_status = narrow_result(
            "narrow.missing", run, 5, 40, "type a task, or /help", "run reduced", ("esc reduced",), ("absent",)
        )
        self.assertEqual(missing_status.status, "fail")

    def test_trust_journeys_send_esc_not_bare_letters(self) -> None:
        journeys = (
            managed_actions(),
            managed_resume_actions(),
            managed_narrow_actions(),
            local_narrow_actions(),
            real_provider_actions(),
        )
        for actions in journeys:
            first = next(action.data for action in actions if action.kind == "write")
            payloads = [action.data for action in actions if action.kind == "write"]
            self.assertEqual(first, b"\x1b")
            self.assertNotIn(b"r", payloads)
            self.assertNotIn(b"t", payloads)
            self.assertNotIn(b"R", payloads)
            self.assertNotIn(b"T", payloads)

    def test_managed_journeys_wait_for_artifact_and_cancel_confirmation_before_exit(self) -> None:
        for actions in (managed_actions(), managed_narrow_actions()):
            artifact_index = next(
                index for index, action in enumerate(actions)
                if action.kind == "wait_for" and action.data == b"fixture-report.txt"
            )
            cancel_index = next(
                index for index, action in enumerate(actions)
                if action.kind == "write" and action.data == b"\x03"
            )
            wait_index = next(
                index for index, action in enumerate(actions)
                if action.kind == "wait_for" and action.data == b"managed cancel confirmed"
            )
            exit_index = next(
                index for index, action in enumerate(actions)
                if action.kind == "write" and action.data == b"/exit"
            )
            self.assertLess(artifact_index, cancel_index)
            self.assertLess(cancel_index, wait_index)
            self.assertLess(wait_index, exit_index)

    def test_local_narrow_waits_for_overlay_and_reply_before_exit(self) -> None:
        actions = local_narrow_actions()
        overlay_index = next(
            index for index, action in enumerate(actions)
            if action.kind == "wait_for" and action.data == b"nothing running right now"
        )
        reply_index = next(
            index for index, action in enumerate(actions)
            if action.kind == "wait_for" and action.data == b"Echo: local narrow prompt"
        )
        exit_index = next(
            index for index, action in enumerate(actions)
            if action.kind == "write" and action.data == b"/exit"
        )
        self.assertLess(overlay_index, reply_index)
        self.assertLess(reply_index, exit_index)

    @unittest.skipUnless(os.name == "posix", "process-group semantics are POSIX-only")
    def test_cleanup_targets_only_owned_process_group(self) -> None:
        process = subprocess.Popen(["/bin/sh", "-c", "sleep 60"], start_new_session=True)
        try:
            self.assertFalse(process_group_is_empty(process.pid, timeout=0.05))
            terminate_process_group(process, timeout=0.2)
            deadline = time.monotonic() + 2
            while process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertIsNotNone(process.poll())
            self.assertTrue(process_group_is_empty(process.pid, timeout=0.2))
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
