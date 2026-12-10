"""Self-test for Omega Terminal-Bench adapter failure classification."""

from __future__ import annotations

import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import time
import types
import unittest
from unittest.mock import patch


def _install_terminal_bench_stubs() -> None:
    terminal_bench = types.ModuleType("terminal_bench")
    agents = types.ModuleType("terminal_bench.agents")
    base_agent = types.ModuleType("terminal_bench.agents.base_agent")
    failure_mode = types.ModuleType("terminal_bench.agents.failure_mode")
    terminal = types.ModuleType("terminal_bench.terminal")
    tmux_session = types.ModuleType("terminal_bench.terminal.tmux_session")

    class AgentResult:
        def __init__(self, **kwargs):
            self.__dict__.update(kwargs)

    class BaseAgent:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

    class FailureMode:
        NONE = "none"
        AGENT_TIMEOUT = "agent_timeout"
        UNKNOWN_AGENT_ERROR = "unknown_agent_error"

    class TmuxSession:
        pass

    base_agent.AgentResult = AgentResult
    base_agent.BaseAgent = BaseAgent
    failure_mode.FailureMode = FailureMode
    tmux_session.TmuxSession = TmuxSession
    sys.modules.setdefault("terminal_bench", terminal_bench)
    sys.modules.setdefault("terminal_bench.agents", agents)
    sys.modules.setdefault("terminal_bench.agents.base_agent", base_agent)
    sys.modules.setdefault("terminal_bench.agents.failure_mode", failure_mode)
    sys.modules.setdefault("terminal_bench.terminal", terminal)
    sys.modules.setdefault("terminal_bench.terminal.tmux_session", tmux_session)


_install_terminal_bench_stubs()
import omega_tb_agent  # noqa: E402


def bridge_run(**overrides):
    defaults = {
        "data": {},
        "stdout": "",
        "stderr": "",
        "return_code": 0,
        "timeout_sec": 900,
        "subprocess_timeout_sec": 3600,
        "verification_retry_count": 2,
        "verification_retry_max_turns": 12,
    }
    defaults.update(overrides)
    return omega_tb_agent._BridgeRun(**defaults)


class BridgeHarnessFailureTest(unittest.TestCase):
    def test_bridge_done_missing_proof_is_not_harness_failure(self) -> None:
        run = bridge_run(
            data={
                "ok": False,
                "bridge_progress": {
                    "stage": "bridge_done",
                    "events": [{"stage": "bridge_done", "ok": False, "integrityViolations": 0}],
                },
                "bridge_verification": {
                    "status": "missing",
                    "passed": False,
                    "missingFields": ["verificationCommand"],
                },
                "integrity_violations": [],
            },
            return_code=1,
        )

        self.assertFalse(omega_tb_agent._bridge_run_passed(run))
        self.assertFalse(omega_tb_agent._bridge_harness_failed(run))

    def test_missing_result_is_harness_failure(self) -> None:
        self.assertTrue(omega_tb_agent._bridge_harness_failed(bridge_run(data={}, return_code=1)))

    def test_bridge_error_is_harness_failure(self) -> None:
        run = bridge_run(
            data={"ok": False, "error": "missing OMEGA_TB_CONTAINER"},
            return_code=1,
        )
        self.assertTrue(omega_tb_agent._bridge_harness_failed(run))

    def test_integrity_violation_is_harness_failure_even_after_bridge_done(self) -> None:
        run = bridge_run(
            data={
                "ok": False,
                "bridge_progress": {"stage": "bridge_done"},
                "integrity_violations": [{"kind": "read-only-asset-write"}],
            },
            return_code=1,
        )
        self.assertTrue(omega_tb_agent._bridge_harness_failed(run))

    def test_blocked_integrity_attempt_is_audited_without_becoming_a_harness_failure(self) -> None:
        run = bridge_run(
            data={
                "ok": True,
                "bridge_progress": {
                    "stage": "bridge_done",
                    "events": [{
                        "stage": "bridge_done",
                        "ok": True,
                        "integrityViolations": 0,
                        "blockedIntegrityAttempts": 1,
                    }],
                },
                "bridge_verification": {"status": "passed", "passed": True},
                "integrity_violations": [],
                "blocked_integrity_attempts": [{"kind": "read-only-harness-use"}],
            },
            return_code=0,
        )

        self.assertTrue(omega_tb_agent._bridge_run_passed(run))
        self.assertFalse(omega_tb_agent._bridge_harness_failed(run))

    def test_provider_transport_failure_is_secret_free_and_retryable(self) -> None:
        context = types.SimpleNamespace(metadata={})
        omega_tb_agent._populate_harbor_context(context, {
            "ok": False,
            "error": "native code-worker process failed: fetch failed",
            "code_worker": {
                "attempts": [{
                    "error": "fetch failed",
                    "failure": {
                        "causeCode": "ERR_HTTP2_INVALID_SESSION",
                        "causeMessage": "The session has been destroyed: bearer secret-token",
                    },
                }],
            },
        })

        failure = context.metadata["omega_bridge"]["transport_failure"]
        self.assertEqual(failure, {
            "protocol": "omega-terminal-bench-provider-transport-failure/v0",
            "category": "provider_transport",
            "retryable": True,
            "cause_codes": ["ERR_HTTP2_INVALID_SESSION"],
        })
        self.assertNotIn("secret-token", repr(failure))

    def test_non_transport_worker_failure_is_not_marked_retryable(self) -> None:
        self.assertIsNone(omega_tb_agent._bridge_transport_failure({
            "code_worker": {
                "attempts": [{
                    "error": "invalid task request",
                    "failure": {"causeCode": "EINVAL"},
                }],
            },
        }))

    def test_structured_provider_overload_is_retryable_without_fetch_text(self) -> None:
        failure = omega_tb_agent._bridge_transport_failure({
            "code_worker": {
                "attempts": [{
                    "status": "failed",
                    "error": "Our servers are currently overloaded. Please try again later.",
                    "failure": {
                        "protocol": "omega-code-worker-failure/v0",
                        "aborted": False,
                        "errorCode": "OMEGA_PROVIDER_OVERLOADED",
                        "modelRetryCount": 3,
                    },
                }],
            },
        })
        self.assertEqual(failure, {
            "protocol": "omega-terminal-bench-provider-transport-failure/v0",
            "category": "provider_transport",
            "retryable": True,
            "cause_codes": ["OMEGA_PROVIDER_OVERLOADED"],
        })

    def test_structured_provider_code_fails_closed_when_not_a_terminal_brownout(self) -> None:
        for attempt in [
            {
                "status": "failed",
                "failure": {
                    "protocol": "omega-code-worker-failure/v0",
                    "aborted": False,
                    "errorCode": "OMEGA_PROVIDER_AUTH_FAILED",
                },
            },
            {
                "status": "failed",
                "failure": {
                    "protocol": "omega-code-worker-failure/v0",
                    "aborted": True,
                    "errorCode": "OMEGA_PROVIDER_OVERLOADED",
                },
            },
            {
                "status": "completed",
                "failure": {
                    "protocol": "omega-code-worker-failure/v0",
                    "aborted": False,
                    "errorCode": "OMEGA_PROVIDER_OVERLOADED",
                },
            },
            {
                "status": "failed",
                "error": "fetch failed: 401 Unauthorized",
                "failure": {"causeCode": "401"},
            },
        ]:
            self.assertIsNone(omega_tb_agent._bridge_transport_failure({
                "code_worker": {"attempts": [attempt]},
            }))


class BridgeIntegrityAccountingTest(unittest.TestCase):
    def test_bridge_uses_non_voting_blocked_attempt_accounting(self) -> None:
        source = (Path(__file__).resolve().parents[1] / "omega-tb-bridge.mjs").read_text()

        self.assertIn("classifyTerminalBenchBridgeIntegrityViolations", source)
        self.assertIn("const ok = integrity.votingViolations.length === 0", source)
        self.assertIn("integrity_violations: integrity.votingViolations", source)
        self.assertIn("blocked_integrity_attempts: integrity.blockedAttempts", source)
        self.assertNotIn("const ok = integrityViolations.length === 0", source)

    def test_harbor_metadata_preserves_blocked_attempts_separately(self) -> None:
        context = types.SimpleNamespace(metadata={})
        blocked = [{"kind": "read-only-harness-use", "token": "run-tests.sh"}]

        omega_tb_agent._populate_harbor_context(context, {
            "ok": True,
            "input_tokens": 1,
            "output_tokens": 1,
            "bridge_verification": {"status": "passed", "passed": True},
            "integrity_violations": [],
            "blocked_integrity_attempts": blocked,
        })

        self.assertEqual(context.metadata["omega_bridge"]["integrity_violations"], [])
        self.assertEqual(context.metadata["omega_bridge"]["blocked_integrity_attempts"], blocked)


class BridgeProcessCancellationTest(unittest.TestCase):
    def test_cancellation_event_terminates_owned_bridge_process(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            bridge = root / "bridge.mjs"
            bridge.write_text("setInterval(() => {}, 1000);\n")
            cancel_event = threading.Event()
            result: list[omega_tb_agent._BridgeRun] = []

            def run_bridge() -> None:
                result.append(omega_tb_agent._run_bridge_sync(
                    container="test-container",
                    instruction="test instruction",
                    result_path=root / "result.json",
                    logging_dir=None,
                    model_name="test-model",
                    runner="selftest",
                    cancel_event=cancel_event,
                ))

            started = time.monotonic()
            worker = threading.Thread(target=run_bridge)
            with patch.object(omega_tb_agent, "_BRIDGE", bridge):
                worker.start()
                time.sleep(0.3)
                cancel_event.set()
                worker.join(timeout=3)

            self.assertFalse(worker.is_alive())
            self.assertLess(time.monotonic() - started, 3)
            self.assertEqual(len(result), 1)
            self.assertNotEqual(result[0].return_code, 0)
            self.assertFalse(result[0].timed_out)

    def test_harbor_bridge_has_no_omega_process_deadline(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            bridge = root / "bridge.mjs"
            bridge.write_text(
                "import fs from 'node:fs';\n"
                "fs.writeFileSync(process.env.OMEGA_TB_RESULT_PATH, JSON.stringify({"
                "ok: true, officialRun: process.env.OMEGA_TB_OFFICIAL_RUN, "
                "agentParity: process.env.OMEGA_TB_AGENT_PARITY, "
                "trialName: process.env.OMEGA_TB_HARBOR_TRIAL_NAME, "
                "releaseTaskId: process.env.TUI_SIM_RELEASE_TASK_ID, "
                "releaseTaskBinding: process.env.TUI_SIM_RELEASE_TASK_BINDING_SHA256"
                "}));\n"
            )

            with patch.object(omega_tb_agent, "_BRIDGE", bridge), patch.dict(
                "os.environ",
                {
                    "OMEGA_TB_MAX_TURNS": "1",
                    "OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS": "1",
                    "OMEGA_TB_BRIDGE_SUBPROCESS_TIMEOUT_SEC": "1",
                    "TUI_SIM_RELEASE_TASK_ID": "random-harbor-trial-name",
                    "TUI_SIM_RELEASE_TASK_BINDING_SHA256": "a" * 64,
                },
            ):
                run = omega_tb_agent._run_bridge_sync(
                    container="test-container",
                    instruction="test instruction",
                    result_path=root / "result.json",
                    logging_dir=root / "random-harbor-trial-name" / "agent",
                    model_name="test-model",
                    runner="harbor",
                )

            self.assertEqual(run.return_code, 0)
            self.assertEqual(run.data.get("officialRun"), "1")
            self.assertEqual(run.data.get("agentParity"), "1")
            self.assertEqual(run.data.get("trialName"), "random-harbor-trial-name")
            self.assertEqual(run.data.get("releaseTaskId"), "random-harbor-trial-name")
            self.assertEqual(run.data.get("releaseTaskBinding"), "a" * 64)
            self.assertIsNone(run.subprocess_timeout_sec)
            self.assertEqual(run.verification_retry_max_turns, omega_tb_agent._UNBOUNDED_MAX_TURNS)

    def test_harbor_alpha_parity_requires_parent_release_task_binding(self) -> None:
        with TemporaryDirectory() as tmp, patch.dict("os.environ", {}, clear=True):
            with self.assertRaisesRegex(ValueError, "parent-owned release task binding"):
                omega_tb_agent._run_bridge_sync(
                    container="test-container",
                    instruction="test instruction",
                    result_path=Path(tmp) / "result.json",
                    logging_dir=Path(tmp) / "task-a__trial" / "agent",
                    model_name="test-model",
                    runner="harbor",
                )

    def test_harbor_alpha_parity_rejects_binding_for_another_task(self) -> None:
        with TemporaryDirectory() as tmp, patch.dict(
            "os.environ",
            {
                "TUI_SIM_RELEASE_TASK_ID": "task-b",
                "TUI_SIM_RELEASE_TASK_BINDING_SHA256": "b" * 64,
            },
            clear=True,
        ):
            with self.assertRaisesRegex(ValueError, "does not match the selected trial task"):
                omega_tb_agent._run_bridge_sync(
                    container="test-container",
                    instruction="test instruction",
                    result_path=Path(tmp) / "result.json",
                    logging_dir=Path(tmp) / "task-a__trial" / "agent",
                    model_name="test-model",
                    runner="harbor",
                )

    def test_harbor_bridge_requires_trial_logs_directory_name(self) -> None:
        with TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "trial logs directory name"):
                omega_tb_agent._run_bridge_sync(
                    container="test-container",
                    instruction="test instruction",
                    result_path=Path(tmp) / "result.json",
                    logging_dir=None,
                    model_name="test-model",
                    runner="harbor",
                )

    def test_harbor_bridge_rejects_agent_directory_without_trial_name(self) -> None:
        with TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "trial logs directory name"):
                omega_tb_agent._run_bridge_sync(
                    container="test-container",
                    instruction="test instruction",
                    result_path=Path(tmp) / "result.json",
                    logging_dir=Path("agent"),
                    model_name="test-model",
                    runner="harbor",
                )

class BenchDistReadinessTest(unittest.TestCase):
    def test_missing_bench_dist_requests_build(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch.object(omega_tb_agent, "_BENCH_DIST_INDEX", root / "index.js"), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_ASSET_PREFLIGHT", root / "bridge-asset-preflight.js"):
                with self.assertRaisesRegex(FileNotFoundError, "pnpm --filter @omega/bench build"):
                    omega_tb_agent._assert_bench_dist_ready()

    def test_stale_bench_dist_without_asset_preflight_module_requests_build(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            index = root / "index.js"
            index.write_text('export * from "./types.js";\n')
            with patch.object(omega_tb_agent, "_BENCH_DIST_INDEX", index), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_ASSET_PREFLIGHT", root / "bridge-asset-preflight.js"):
                with self.assertRaisesRegex(FileNotFoundError, "stale"):
                    omega_tb_agent._assert_bench_dist_ready()

    def test_stale_bench_dist_without_required_exports_requests_build(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            index = root / "index.js"
            module = root / "bridge-asset-preflight.js"
            integrity = root / "official-bridge-integrity.js"
            index.write_text(
                'export * from "./bridge-asset-preflight.js";\n'
                'export * from "./official-bridge-integrity.js";\n'
            )
            module.write_text("export function createTerminalBenchBridgeAssetGroundingPreflightCommand() {}\n")
            integrity.write_text("\n".join(
                f"export function {name}() {{}}"
                for name in omega_tb_agent._REQUIRED_BENCH_DIST_INTEGRITY_EXPORTS
            ))
            with patch.object(omega_tb_agent, "_BENCH_DIST_INDEX", index), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_ASSET_PREFLIGHT", module), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_INTEGRITY", integrity):
                with self.assertRaisesRegex(FileNotFoundError, "missing bridge asset-preflight exports"):
                    omega_tb_agent._assert_bench_dist_ready()

    def test_current_bench_dist_exports_are_ready(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            index = root / "index.js"
            module = root / "bridge-asset-preflight.js"
            integrity = root / "official-bridge-integrity.js"
            index.write_text(
                'export * from "./bridge-asset-preflight.js";\n'
                'export * from "./official-bridge-integrity.js";\n'
            )
            module.write_text("\n".join(f"export function {name}() {{}}" for name in omega_tb_agent._REQUIRED_BENCH_DIST_EXPORTS))
            integrity.write_text("\n".join(
                f"export function {name}() {{}}"
                for name in omega_tb_agent._REQUIRED_BENCH_DIST_INTEGRITY_EXPORTS
            ))
            with patch.object(omega_tb_agent, "_BENCH_DIST_INDEX", index), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_ASSET_PREFLIGHT", module), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_INTEGRITY", integrity):
                omega_tb_agent._assert_bench_dist_ready()

    def test_stale_bench_dist_without_integrity_classifier_requests_build(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            index = root / "index.js"
            module = root / "bridge-asset-preflight.js"
            integrity = root / "official-bridge-integrity.js"
            index.write_text(
                'export * from "./bridge-asset-preflight.js";\n'
                'export * from "./official-bridge-integrity.js";\n'
            )
            module.write_text("\n".join(
                f"export function {name}() {{}}"
                for name in omega_tb_agent._REQUIRED_BENCH_DIST_EXPORTS
            ))
            integrity.write_text("export function staleIntegrityHelper() {}\n")
            with patch.object(omega_tb_agent, "_BENCH_DIST_INDEX", index), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_ASSET_PREFLIGHT", module), \
                 patch.object(omega_tb_agent, "_BENCH_DIST_INTEGRITY", integrity):
                with self.assertRaisesRegex(FileNotFoundError, "missing bridge integrity exports"):
                    omega_tb_agent._assert_bench_dist_ready()


class BridgeOAuthSafetyTest(unittest.TestCase):
    def test_bridge_uses_environment_only_oauth_credentials_and_requires_account_binding(self) -> None:
        source = (Path(__file__).resolve().parents[1] / "omega-tb-bridge.mjs").read_text()

        self.assertIn("OMEGA_TB_OAUTH_ACCOUNT_ID", source)
        self.assertIn("OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID", source)
        self.assertIn("codeWorkerEnvironment()", source)
        self.assertIn('writeBridgeProgress("bridge_provider_ready", bridgeProviderReadiness())', source)
        self.assertIn('endpoint: "https://chatgpt.com/backend-api/codex/responses"', source)
        self.assertIn("oauthTokenPresent", source)
        self.assertIn("oauthAccountBound", source)
        self.assertNotIn('"--oauth-token"', source)
        self.assertNotIn('"--oauth-refresh"', source)


class BridgeTaskRoutingSafetyTest(unittest.TestCase):
    def test_bridge_uses_task_routing_before_verified_tree_prepass(self) -> None:
        source = (Path(__file__).resolve().parents[1] / "omega-tb-bridge.mjs").read_text()

        self.assertIn("selectTerminalBenchBridgeTaskRoute(instruction)", source)
        self.assertIn('prepassRoute === "verified-tree"', source)
        self.assertIn('prepassRoute === "society"', source)
        self.assertNotIn("defaultOn(process.env.OMEGA_TB_VERIFIED_TREE)", source)

    def test_alpha_parity_disables_benchmark_owned_solver_wrappers(self) -> None:
        source = (Path(__file__).resolve().parents[1] / "omega-tb-bridge.mjs").read_text()

        self.assertIn('alphaParityEnabled ? ["--alpha-parity"]', source)
        self.assertIn("for (; !alphaParityEnabled", source)
        self.assertIn("initialEnvSnapshot = alphaParityEnabled ? undefined", source)
        self.assertIn("initialPlanBlock = alphaParityEnabled", source)
        self.assertIn("alphaParityArchiveFromCodeWorker(", source)
        self.assertIn("alphaParityCompositionReference,", source)
        self.assertIn("alphaParityReleaseTaskFromEnvironment()", source)
        self.assertNotIn("parseOmegaAgentParityReceipt", source)


if __name__ == "__main__":
    unittest.main()
