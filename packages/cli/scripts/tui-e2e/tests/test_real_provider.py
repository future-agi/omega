from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parents[3]
NODE = shutil.which("node")
sys.path.insert(0, str(HERE))

from drive import (  # noqa: E402
    REAL_PROVIDER_EXPECTED_RESPONSE,
    REAL_PROVIDER_HARD_ISOLATION_ENV,
    REAL_PROVIDER_ISOLATION_RECEIPT_ENV,
    REAL_PROVIDER_LLM_TIMEOUT_ENV,
    REAL_PROVIDER_MAX_TURNS_ENV,
    REAL_PROVIDER_RELEASE_GATE_ENV,
    REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_ENV,
    REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE,
    REAL_PROVIDER_RUNTIME_EVIDENCE_ENV,
    REAL_PROVIDER_RUNTIME_EVIDENCE_FILE,
    REAL_PROVIDER_SANDBOX_IMAGE_ENV,
    REAL_PROVIDER_TOOL_TIMEOUT_ENV,
    RELEASE_BACKEND,
    RELEASE_MODEL,
    RELEASE_PROVIDER,
    RELEASE_PROVIDER_ID,
    PtyRun,
    read_release_runtime_artifacts,
    real_provider_actions,
    real_provider_args,
    real_provider_isolation_environment,
    run_real_provider_scenario,
)


def canonical_test_artifacts() -> tuple[dict[str, object], dict[str, object]]:
    """Use the checked-in canonical fixture serializer, never a Python receipt copy."""
    result = subprocess.run(
        [
            NODE or "node",
            "--input-type=module",
            "-e",
            (
                'import { createNonPromotableRuntimeConfigFixture, '
                'createNonPromotableRuntimeEvidenceFixture } '
                'from "./bench/harnesses/tui-real-simulation/pty-harness/'
                'terminal-bench-release-runtime-evidence-fixture.mjs"; '
                'const binding = "a".repeat(64); '
                'process.stdout.write(JSON.stringify({ '
                'config: createNonPromotableRuntimeConfigFixture(binding), '
                'evidence: createNonPromotableRuntimeEvidenceFixture({ accountBindingSha256: binding }) '
                '}));'
            ),
        ],
        cwd=ROOT,
        text=True,
        capture_output=True,
        check=True,
    )
    value = json.loads(result.stdout)
    return value["config"], value["evidence"]


def canonical_live_attestation_artifacts() -> tuple[dict[str, object], dict[str, object]]:
    """Build a schema-valid live-origin attestation artifact through the shared JS producer."""
    script = r'''
import { createNonPromotableRuntimeConfigFixture, createNonPromotableRuntimeEvidenceFixture } from
  "./bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-runtime-evidence-fixture.mjs";
import { createTuiReleaseRuntimeEvidence } from
  "./packages/cli/src/chat/tui/release-runtime-evidence.js";
const binding = "a".repeat(64);
const source = createNonPromotableRuntimeEvidenceFixture({
  accountBindingSha256: binding,
  executionAttestation: true,
});
const observations = source.runtime.observations;
const attempts = source.runtime.providerOperations.attempts.map(
  ({ directRuntimeReceiptSha256: _digest, ...attempt }) => ({ ...attempt, testOnly: false }),
);
const operations = source.runtime.terminalToolOperations.operations.map(
  ({ directRuntimeReceiptSha256: _digest, ...operation }) => ({ ...operation, testOnly: false }),
);
const evidence = createTuiReleaseRuntimeEvidence({
  origin: "live-runtime-produced",
  runtime: {
    releaseGate: source.runtime.releaseGate,
    turns: source.runtime.turns,
    controller: source.runtime.controller,
    provider: source.runtime.provider,
    terminalTools: source.runtime.terminalTools,
  },
  observation: {
    executionAttestationBinding: observations.executionAttestationBinding,
    benchmarkTrials: 1,
    completedModelTurns: observations.completedModelTurns,
    maxCompletedModelTurnIndex: observations.maxCompletedModelTurnIndex,
    completedToolOperations: observations.completedToolOperations,
    maxCompletedToolDurationMs: observations.maxCompletedToolDurationMs,
    completedTerminalToolOperations: observations.completedTerminalToolOperations,
    maxCompletedTerminalToolDurationMs: observations.maxCompletedTerminalToolDurationMs,
    providerOperations: { attempts },
    terminalToolOperations: { operations },
  },
  agentExecutionAttestation: source.agentExecutionAttestation,
});
process.stdout.write(JSON.stringify({
  config: createNonPromotableRuntimeConfigFixture(binding),
  evidence,
}));
'''
    result = subprocess.run(
        [NODE or "node", "--input-type=module", "-e", script],
        cwd=ROOT,
        text=True,
        capture_output=True,
        check=True,
    )
    value = json.loads(result.stdout)
    return value["config"], value["evidence"]


def valid_hard_isolation_receipt(image: str) -> dict[str, object]:
    return {
        "kind": "omega-tui-sim-hard-isolation/v1",
        "commandIsolation": "docker",
        "image": image,
        "network": "none",
        "workspaceRoot": "/workspace",
        "inheritedHostEnvironment": False,
        "extraReadRoots": False,
        "mcpServers": False,
        "solo": True,
        "sharedBrain": False,
        "sharedBrainDirectoryAuthorized": False,
        "sessionId": "tui-real-provider-session",
        "projectId": "tui-real-provider-project",
        "browserOrigins": [],
        "toolNames": ["tool_search"],
    }


def real_provider_env() -> dict[str, str]:
    return {
        "TUI_E2E_REAL_PROVIDER": "1",
        "TUI_E2E_REAL_PROVIDER_BACKEND": RELEASE_BACKEND,
        "TUI_E2E_REAL_PROVIDER_MODEL": RELEASE_MODEL,
        REAL_PROVIDER_SANDBOX_IMAGE_ENV: "omega-real-provider-test:latest",
    }


class RealProviderScenarioTests(unittest.TestCase):
    def setUp(self) -> None:
        self.isolation_preflight = patch(
            "drive.real_provider_isolation_preflight", return_value=None
        )
        self.isolation_preflight.start()

    def tearDown(self) -> None:
        self.isolation_preflight.stop()

    def test_driver_uses_the_shared_canonical_contract(self) -> None:
        source = (HERE / "drive.py").read_text(encoding="utf-8")
        contract = (HERE.parents[1] / "src/chat/tui/release-runtime-evidence.js").read_text(
            encoding="utf-8"
        )
        self.assertIn("validateTuiReleaseRuntimeConfigWitness", source)
        self.assertIn("validateTuiReleaseRuntimeEvidence", source)
        self.assertIn("createTuiReleaseRuntimeEvidence", contract)
        self.assertNotIn("sharedFingerprint", source)
        self.assertNotIn("createParityReceipt", source)

    def test_driver_requires_the_exact_terra_openai_oauth_route(self) -> None:
        self.assertEqual(
            (RELEASE_BACKEND, RELEASE_PROVIDER, RELEASE_PROVIDER_ID, RELEASE_MODEL),
            ("openai", "openai", "gpt-5.6-terra", "gpt-5.6-terra"),
        )
        for backend, model in (("anthropic", RELEASE_MODEL), ("openai", "gpt-test"), ("", "")):
            with self.subTest(backend=backend, model=model), patch.dict(
                os.environ,
                {
                    "TUI_E2E_REAL_PROVIDER": "1",
                    "TUI_E2E_REAL_PROVIDER_BACKEND": backend,
                    "TUI_E2E_REAL_PROVIDER_MODEL": model,
                },
                clear=True,
            ):
                with self.assertRaisesRegex(RuntimeError, "requires OpenAI OAuth"):
                    real_provider_args(ROOT)

    def test_is_disabled_without_explicit_opt_in(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(real_provider_args(ROOT))

    def test_has_no_model_budget_caps_or_credential_argv(self) -> None:
        with patch.dict(os.environ, real_provider_env(), clear=True):
            args = real_provider_args(ROOT)
        self.assertIsNotNone(args)
        assert args is not None
        self.assertNotIn("--cost-budget-usd", args)
        self.assertNotIn("--max-tokens", args)
        self.assertNotIn("--max-turns", args)
        self.assertNotIn("--api-key", args)
        self.assertNotIn("--token", args)
        self.assertNotIn("--no-onboarding", args)
        self.assertIn("--solo", args)

    def test_release_environment_separates_pre_and_post_run_artifacts(self) -> None:
        with patch.dict(os.environ, real_provider_env(), clear=True):
            environment = real_provider_isolation_environment(Path("/tmp/omega-real-provider"))
        self.assertEqual(environment[REAL_PROVIDER_HARD_ISOLATION_ENV], "1")
        self.assertEqual(environment[REAL_PROVIDER_RELEASE_GATE_ENV], "1")
        self.assertEqual(environment[REAL_PROVIDER_LLM_TIMEOUT_ENV], "0")
        self.assertEqual(environment[REAL_PROVIDER_MAX_TURNS_ENV], "unbounded")
        self.assertEqual(environment[REAL_PROVIDER_TOOL_TIMEOUT_ENV], "0")
        self.assertEqual(
            environment[REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_ENV],
            str((Path("/tmp/omega-real-provider") / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE).resolve()),
        )
        self.assertNotIn(REAL_PROVIDER_RUNTIME_EVIDENCE_ENV, environment)

    def test_canonical_test_fixture_has_direct_ledgers_but_cannot_promote(self) -> None:
        config, evidence = canonical_test_artifacts()
        runtime = evidence["runtime"]
        assert isinstance(runtime, dict)
        provider_operations = runtime["providerOperations"]
        terminal_operations = runtime["terminalToolOperations"]
        assert isinstance(provider_operations, dict)
        assert isinstance(terminal_operations, dict)
        self.assertEqual(evidence["origin"], "test-fixture")
        self.assertIn("directRuntimeReceiptSha256", provider_operations["attempts"][0])
        self.assertIn("directRuntimeReceiptSha256", terminal_operations["operations"][0])
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            config_path = root / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE
            evidence_path = root / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE
            config_path.write_text(json.dumps(config), encoding="utf-8")
            evidence_path.write_text(json.dumps(evidence), encoding="utf-8")
            config_status, evidence_status = read_release_runtime_artifacts(
                ROOT, config_path, evidence_path
            )
        self.assertTrue(config_status.proof_observed)
        self.assertTrue(evidence_status.proof_observed)
        self.assertFalse(config_status.proof_matched)
        self.assertFalse(evidence_status.proof_matched)
        self.assertFalse(config_path.exists())
        self.assertFalse(evidence_path.exists())

    def test_live_execution_attestation_projects_without_a_parity_receipt(self) -> None:
        config, evidence = canonical_live_attestation_artifacts()
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            config_path = root / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE
            evidence_path = root / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE
            config_path.write_text(json.dumps(config), encoding="utf-8")
            evidence_path.write_text(json.dumps(evidence), encoding="utf-8")
            config_status, evidence_status = read_release_runtime_artifacts(
                ROOT, config_path, evidence_path
            )

        self.assertTrue(config_status.proof_matched)
        self.assertTrue(evidence_status.proof_matched)
        self.assertEqual(evidence_status.execution_kind, "executed-unverified")
        self.assertIsNone(evidence_status.receipt_protocol)
        self.assertIsNone(evidence_status.receipt_fingerprint)
        self.assertEqual(
            evidence_status.attestation_protocol,
            "omega-alpha-parity-execution-attestation/v2",
        )
        self.assertRegex(evidence_status.attestation_fingerprint or "", r"^[a-f0-9]{64}$")
        self.assertRegex(evidence_status.archive_sha256 or "", r"^[a-f0-9]{64}$")

    def test_missing_hard_isolation_prerequisite_fails_before_pty_run(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir, patch.dict(
            os.environ, real_provider_env(), clear=True
        ), patch(
            "drive.real_provider_isolation_preflight",
            return_value=f"{REAL_PROVIDER_SANDBOX_IMAGE_ENV} is required for alpha parity proof",
        ), patch("drive.run_under_script") as run_under_script:
            result = run_real_provider_scenario(ROOT, "darwin", Path(temp_dir), "/usr/bin/node")
        self.assertEqual(result["status"], "fail")
        self.assertFalse(result["hardIsolation"]["proofObserved"])
        self.assertFalse(result["releaseRuntimeEvidence"]["proofObserved"])
        run_under_script.assert_not_called()

    def test_test_fixture_evidence_never_marks_a_real_provider_run_as_passing(self) -> None:
        api_key = "sk-openai-must-not-leak"
        oauth_account_id = "oauth-account-must-not-leak"
        with tempfile.TemporaryDirectory() as temp_dir, patch.dict(
            os.environ,
            {**real_provider_env(), "OPENAI_API_KEY": api_key, "OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID": oauth_account_id},
            clear=True,
        ):
            output_dir = Path(temp_dir)
            config, evidence = canonical_test_artifacts()

            def completed(**kwargs: object) -> PtyRun:
                child_env = kwargs["env"]
                assert isinstance(child_env, dict)
                Path(child_env[REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_ENV]).write_text(
                    json.dumps(config), encoding="utf-8"
                )
                Path(child_env[REAL_PROVIDER_RUNTIME_EVIDENCE_ENV]).write_text(
                    json.dumps(evidence), encoding="utf-8"
                )
                Path(child_env[REAL_PROVIDER_ISOLATION_RECEIPT_ENV]).write_text(
                    json.dumps(valid_hard_isolation_receipt(child_env[REAL_PROVIDER_SANDBOX_IMAGE_ENV])),
                    encoding="utf-8",
                )
                recording = kwargs["recording"]
                assert isinstance(recording, Path)
                recording.write_text("transient provider transcript", encoding="utf-8")
                return PtyRun(0, str(recording), REAL_PROVIDER_EXPECTED_RESPONSE, False, True)

            with patch("drive.run_under_script", side_effect=completed):
                result = run_real_provider_scenario(ROOT, "darwin", output_dir, "/usr/bin/node")

            persisted = json.loads((output_dir / "real-provider.json").read_text(encoding="utf-8"))
            self.assertEqual(result, persisted)
            self.assertEqual(persisted["status"], "fail")
            self.assertTrue(persisted["releaseRuntimeConfig"]["proofObserved"])
            self.assertFalse(persisted["releaseRuntimeConfig"]["proofMatched"])
            self.assertTrue(persisted["releaseRuntimeEvidence"]["proofObserved"])
            self.assertFalse(persisted["releaseRuntimeEvidence"]["proofMatched"])
            self.assertTrue(persisted["hardIsolation"]["proofMatched"])
            serialized = json.dumps(persisted)
            self.assertNotIn(api_key, serialized)
            self.assertNotIn(oauth_account_id, serialized)
            self.assertFalse((output_dir / "real-provider.raw").exists())
            self.assertFalse((output_dir / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE).exists())
            self.assertFalse((output_dir / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE).exists())

    def test_post_run_evidence_cannot_replace_pre_run_config_witness(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            directory = Path(temp_dir)
            _config, evidence = canonical_test_artifacts()
            config_path = directory / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE
            evidence_path = directory / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE
            config_path.write_text(json.dumps(evidence), encoding="utf-8")
            evidence_path.write_text(json.dumps(evidence), encoding="utf-8")
            config_status, evidence_status = read_release_runtime_artifacts(
                ROOT, config_path, evidence_path
            )
        self.assertTrue(config_status.proof_observed)
        self.assertTrue(evidence_status.proof_observed)
        self.assertFalse(config_status.proof_matched)
        self.assertFalse(evidence_status.proof_matched)

    def test_duplicate_or_unknown_evidence_is_deleted_without_leaking_content(self) -> None:
        secret = "oauth-token-must-not-persist"
        with tempfile.TemporaryDirectory() as temp_dir:
            directory = Path(temp_dir)
            config, evidence = canonical_test_artifacts()
            config_path = directory / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE
            evidence_path = directory / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE
            config_path.write_text(json.dumps(config), encoding="utf-8")
            serialized = json.dumps(evidence).replace(
                '"origin": "test-fixture"',
                f'"origin": "{secret}", "origin": "test-fixture"',
                1,
            )
            evidence_path.write_text(serialized, encoding="utf-8")
            _config_status, evidence_status = read_release_runtime_artifacts(
                ROOT, config_path, evidence_path
            )
        self.assertTrue(evidence_status.proof_observed)
        self.assertFalse(evidence_status.proof_matched)
        self.assertFalse(config_path.exists())
        self.assertFalse(evidence_path.exists())
        self.assertNotIn(secret, json.dumps(evidence_status.public_json()))

    def test_stale_artifacts_are_removed_before_the_live_run(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir, patch.dict(
            os.environ, real_provider_env(), clear=True
        ):
            output_dir = Path(temp_dir)
            config, evidence = canonical_test_artifacts()
            (output_dir / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE).write_text(
                json.dumps(config), encoding="utf-8"
            )
            (output_dir / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE).write_text(
                json.dumps(evidence), encoding="utf-8"
            )
            completed = PtyRun(0, str(output_dir / "real-provider.raw"), REAL_PROVIDER_EXPECTED_RESPONSE, False, True)
            with patch("drive.run_under_script", return_value=completed):
                result = run_real_provider_scenario(ROOT, "darwin", output_dir, "/usr/bin/node")
        self.assertEqual(result["status"], "fail")
        self.assertFalse(result["releaseRuntimeEvidence"]["proofObserved"])
        self.assertFalse((output_dir / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE).exists())
        self.assertFalse((output_dir / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE).exists())

    def test_response_marker_is_not_present_in_the_lowercase_prompt(self) -> None:
        prompt = "Return the uppercase form of omega_oauth_tui_ok and no other text."
        self.assertNotIn(REAL_PROVIDER_EXPECTED_RESPONSE, prompt)

    def test_timeout_preserves_response_without_claiming_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir, patch.dict(
            os.environ, real_provider_env(), clear=True
        ):
            output_dir = Path(temp_dir)

            def timed_out(**kwargs: object) -> None:
                recording = kwargs["recording"]
                assert isinstance(recording, Path)
                recording.write_text(f"omega {REAL_PROVIDER_EXPECTED_RESPONSE}\n", encoding="utf-8")
                raise RuntimeError("PTY TUI did not exit")

            with patch("drive.run_under_script", side_effect=timed_out):
                run_real_provider_scenario(ROOT, "darwin", output_dir, "/usr/bin/node")
            result = json.loads((output_dir / "real-provider.json").read_text(encoding="utf-8"))
        self.assertEqual(result["status"], "fail")
        self.assertTrue(result["responseObserved"])
        self.assertTrue(result["onboardingAbsent"])
        self.assertFalse(result["cleanExit"])
        self.assertFalse(result["releaseRuntimeEvidence"]["proofObserved"])

    def test_real_provider_journey_accepts_trust_before_submitting_prompt_and_exit(self) -> None:
        actions = real_provider_actions()
        self.assertEqual([action.data for action in actions], [
            b"\x1b",
            b"Return the uppercase form of omega_oauth_tui_ok and no other text.",
            b"\r",
            b"/exit",
            b"\r",
        ])
        self.assertGreaterEqual(actions[0].delay, 4.0)
        self.assertGreaterEqual(actions[1].delay, 1.0)
        self.assertGreaterEqual(actions[3].delay, 60.0)


if __name__ == "__main__":
    unittest.main()
