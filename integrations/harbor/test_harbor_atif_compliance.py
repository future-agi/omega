"""Deterministic offline compliance tests for Omega Harbor BaseInstalledAgent + ATIF export.

Exercises:
- Real ``node omega-atif.mjs`` export against realistic multi-turn Omega transcripts
- Real Harbor ``Trajectory`` (ATIF-v1.8, ``extra="forbid"``) and ``TrialResult`` validation
- ``OmegaAgent`` published-npm installation (no ``omega_dir``, no private host relay)
- ``OmegaAgent.populate_context_post_run`` exact token/cache/cost/model_usage/trajectory population
- Mock Harbor submission directory checked against official ``static_analysis.py`` rules (0 errors)
"""

from __future__ import annotations

import importlib.util
import json
import shlex
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from harbor.models.agent.context import AgentContext
from harbor.models.task.id import LocalTaskId
from harbor.models.trajectories.trajectory import Trajectory
from harbor.models.trial.config import (
    AgentConfig,
    EnvironmentConfig,
    TrialConfig,
    VerifierConfig,
)
from harbor.models.trial.result import AgentInfo, ModelInfo, TrialResult
from harbor.models.verifier.result import VerifierResult

HARBOR_DIR = Path(__file__).resolve().parent
ATIF_SCRIPT = HARBOR_DIR / "omega-atif.mjs"

REQUIRED_TB_METADATA = (
    "agent_display",
    "agent_org",
    "model_display",
    "model_org",
    "date",
    "display_date",
    "reasoning_effort",
)
FORBIDDEN_MULTIPLIERS = (
    "agent_timeout_multiplier",
    "verifier_timeout_multiplier",
    "agent_setup_timeout_multiplier",
    "environment_build_timeout_multiplier",
)
FORBIDDEN_AGENT_OVERRIDES = (
    "override_timeout_sec",
    "override_setup_timeout_sec",
    "max_timeout_sec",
)
FORBIDDEN_VERIFIER_OVERRIDES = ("override_timeout_sec", "max_timeout_sec")
FORBIDDEN_ENV_OVERRIDES = (
    "override_cpus",
    "override_gpus",
    "override_memory_mb",
    "override_storage_mb",
)


def _load_omega_agent_module() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "omega_agent", HARBOR_DIR / "omega_agent.py"
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("Unable to load integrations/harbor/omega_agent.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _section_overrides(
    section: dict[str, object],
    keys: tuple[str, ...],
    prefix: str = "",
) -> list[str]:
    return [
        f"{prefix}{key}={section.get(key)}"
        for key in keys
        if section.get(key) is not None
    ]


def _validate_mock_submission(
    submission: dict[str, object],
    job_config: dict[str, object],
    trial_records: list[dict[str, object]],
    expected_digests: dict[str, str],
) -> list[str]:
    """Mirror official Harbor terminal-bench ``static_analysis.py`` checks offline."""
    failures: list[str] = []
    source_filter = submission.get("source_filter")
    if not isinstance(source_filter, dict):
        return ["missing source_filter"]

    agents = job_config.get("agents")
    matched_agent: dict[str, object] | None = None
    if isinstance(agents, list):
        for candidate in agents:
            if not isinstance(candidate, dict):
                continue
            kwargs = candidate.get("kwargs")
            effort = (
                kwargs.get("reasoning_effort") if isinstance(kwargs, dict) else None
            )
            if (
                candidate.get("name") == source_filter.get("agent")
                and candidate.get("model_name") == source_filter.get("model_name")
                and effort == source_filter.get("reasoning_effort")
            ):
                matched_agent = candidate
                break
    if matched_agent is None:
        failures.append("Valid source_filter: no matching agent in job config")

    metadata = submission.get("metadata")
    if not isinstance(metadata, dict):
        failures.append("Valid metadata: missing metadata object")
    else:
        missing = [
            key
            for key in REQUIRED_TB_METADATA
            if not metadata.get(key) or str(metadata.get(key)).strip().lower() == "null"
        ]
        if missing:
            failures.append("Valid metadata: missing " + ", ".join(missing))

    timeout_multiplier = job_config.get("timeout_multiplier")
    if timeout_multiplier not in (None, 1.0):
        failures.append(f"timeout_multiplier default: got {timeout_multiplier}")
    failures.extend(_section_overrides(job_config, FORBIDDEN_MULTIPLIERS))
    if matched_agent is not None:
        failures.extend(
            _section_overrides(matched_agent, FORBIDDEN_AGENT_OVERRIDES, "agent.")
        )
    verifier_cfg = job_config.get("verifier")
    if isinstance(verifier_cfg, dict):
        failures.extend(
            _section_overrides(verifier_cfg, FORBIDDEN_VERIFIER_OVERRIDES, "verifier.")
        )
    env_cfg = job_config.get("environment")
    if isinstance(env_cfg, dict):
        failures.extend(
            _section_overrides(env_cfg, FORBIDDEN_ENV_OVERRIDES, "environment.")
        )

    for record in trial_records:
        trial_cfg = record.get("config")
        if not isinstance(trial_cfg, dict):
            failures.append("Valid per-trial records: missing config")
            continue
        trial_tm = trial_cfg.get("timeout_multiplier")
        if trial_tm not in (None, 1.0):
            failures.append(f"Valid per-trial records: timeout_multiplier={trial_tm}")
        failures.extend(_section_overrides(trial_cfg, FORBIDDEN_MULTIPLIERS))
        for section_key, forbidden in (
            ("agent", FORBIDDEN_AGENT_OVERRIDES),
            ("verifier", FORBIDDEN_VERIFIER_OVERRIDES),
            ("environment", FORBIDDEN_ENV_OVERRIDES),
        ):
            section = trial_cfg.get(section_key)
            if isinstance(section, dict):
                failures.extend(
                    _section_overrides(section, forbidden, f"{section_key}.")
                )

        task_name = record.get("task_name")
        task_cfg = trial_cfg.get("task")
        ref = task_cfg.get("ref") if isinstance(task_cfg, dict) else None
        expected = expected_digests.get(str(task_name))
        if expected is None:
            failures.append(f"Valid task digests: {task_name} not in dataset")
        elif ref != expected:
            failures.append(f"Valid task digests: {task_name} ref mismatch")

        verifier_res = record.get("verifier_result")
        rewards = (
            verifier_res.get("rewards") if isinstance(verifier_res, dict) else None
        )
        reward = rewards.get("reward") if isinstance(rewards, dict) else None
        if isinstance(reward, (int, float)) and reward > 0:
            traj_path = record.get("trajectory_path")
            if not isinstance(traj_path, str) or not traj_path.strip():
                failures.append(
                    "Rewarded trials have trajectories: missing trajectory_path"
                )
            elif not Path(traj_path).is_file():
                failures.append(
                    "Rewarded trials have trajectories: trajectory file absent"
                )
            else:
                Trajectory.model_validate_json(
                    Path(traj_path).read_text(encoding="utf-8")
                )

    return failures


class HarborAtifComplianceTests(unittest.IsolatedAsyncioTestCase):
    """Offline compliance tests for Omega's Harbor adapter and native ATIF exporter."""

    def setUp(self) -> None:
        self.module = _load_omega_agent_module()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def _run_atif_cli(
        self,
        records: list[dict[str, object]],
        *,
        model: str = "anthropic/claude-sonnet-4-5",
        effort: str | None = "high",
        agent_version: str = "1.5.0",
        session_id: str = "sess-harbor-001",
    ) -> Path:
        transcript_path = self.root / "transcript.jsonl"
        output_path = self.root / "trajectory.json"
        transcript_path.write_text(
            "\n".join(json.dumps(item) for item in records) + "\n",
            encoding="utf-8",
        )
        cmd = [
            "node",
            str(ATIF_SCRIPT),
            "--input",
            str(transcript_path),
            "--output",
            str(output_path),
            "--agent-version",
            agent_version,
            "--model",
            model,
            "--session-id",
            session_id,
        ]
        if effort is not None:
            cmd += ["--effort", effort]
        proc = subprocess.run(
            cmd, capture_output=True, text=True, check=False, timeout=15
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        return output_path

    def _sample_multiturn_trace(self) -> list[dict[str, object]]:
        return [
            {
                "id": "ev-1",
                "runId": "run-1",
                "kind": "run.started",
                "timestamp": "2026-12-17T12:00:00.000Z",
                "data": {"agentId": "omega", "sessionId": "sess-harbor-001"},
                "detail": {"input": "Fix the broken Makefile target and verify build."},
            },
            {
                "id": "ev-2",
                "runId": "run-1",
                "kind": "model.stream.reasoning",
                "timestamp": "2026-12-17T12:00:01.000Z",
                "data": {"turn": 0},
                "detail": {
                    "content": "Check Makefile first to locate the broken target."
                },
            },
            {
                "id": "ev-3",
                "runId": "run-1",
                "kind": "model.responded",
                "timestamp": "2026-12-17T12:00:02.000Z",
                "data": {
                    "turn": 0,
                    "hasToolCalls": True,
                    "responseModel": "claude-sonnet-4-5-20250929",
                    "providerReportedCost": 0.015,
                    "usage": {
                        "inputTokens": 2400,
                        "outputTokens": 180,
                        "reasoningTokens": 70,
                        "cacheReadInputTokens": 800,
                    },
                },
                "detail": {
                    "response": {
                        "content": "Inspecting Makefile.",
                        "toolCalls": [
                            {
                                "id": "call-read",
                                "name": "file_read",
                                "arguments": {"path": "Makefile"},
                            },
                            {
                                "id": "call-missing",
                                "name": "file_read",
                                "arguments": {"path": "missing.mk"},
                            },
                        ],
                    }
                },
            },
            {
                "id": "ev-4",
                "runId": "run-1",
                "kind": "tool.finished",
                "timestamp": "2026-12-17T12:00:03.000Z",
                "data": {"callId": "call-read", "name": "file_read", "ok": True},
                "detail": {"result": "build:\n\tpython3 build.py\n"},
            },
            {
                "id": "ev-5",
                "runId": "run-1",
                "kind": "tool.finished",
                "timestamp": "2026-12-17T12:00:03.500Z",
                "data": {"callId": "call-missing", "name": "file_read", "ok": False},
                "detail": {"error": "File not found: missing.mk"},
            },
            {
                "id": "ev-6",
                "runId": "run-1",
                "kind": "model.responded",
                "timestamp": "2026-12-17T12:00:05.000Z",
                "data": {
                    "turn": 1,
                    "hasToolCalls": False,
                    "responseModel": "claude-sonnet-4-5-20250929",
                    "providerReportedCost": 0.010,
                    "usage": {
                        "inputTokens": 3100,
                        "outputTokens": 120,
                        "cacheReadInputTokens": 2100,
                    },
                },
                "detail": {
                    "response": {
                        "content": "Updated Makefile and confirmed build succeeds.",
                        "reasoningContent": "Makefile target is now clean and verified.",
                    }
                },
            },
        ]

    def test_atif_exporter_multi_turn_transcript_matches_harbor_schema(self) -> None:
        output_path = self._run_atif_cli(self._sample_multiturn_trace())
        raw_text = output_path.read_text(encoding="utf-8")
        self.assertNotIn('"null"', raw_text)

        trajectory = Trajectory.model_validate_json(raw_text)
        self.assertEqual(trajectory.schema_version, "ATIF-v1.8")
        self.assertEqual(trajectory.session_id, "sess-harbor-001")
        self.assertEqual(trajectory.agent.name, "omega")
        self.assertEqual(trajectory.agent.version, "1.5.0")
        self.assertEqual(trajectory.agent.model_name, "anthropic/claude-sonnet-4-5")
        self.assertEqual(len(trajectory.steps), 3)

        agent_step_1 = trajectory.steps[1]
        self.assertEqual(agent_step_1.source, "agent")
        self.assertEqual(agent_step_1.model_name, "claude-sonnet-4-5-20250929")
        self.assertEqual(agent_step_1.reasoning_effort, "high")
        self.assertEqual(
            agent_step_1.reasoning_content,
            "Check Makefile first to locate the broken target.",
        )
        self.assertIsNotNone(agent_step_1.metrics)
        assert agent_step_1.metrics is not None
        self.assertEqual(agent_step_1.metrics.prompt_tokens, 2400)
        self.assertEqual(agent_step_1.metrics.cached_tokens, 800)
        self.assertEqual(agent_step_1.metrics.completion_tokens, 250)
        self.assertAlmostEqual(agent_step_1.metrics.cost_usd or 0.0, 0.015)
        self.assertIsNotNone(agent_step_1.observation)
        assert agent_step_1.observation is not None
        self.assertEqual(len(agent_step_1.observation.results), 2)
        self.assertEqual(
            agent_step_1.observation.results[1].content,
            "File not found: missing.mk",
        )

        self.assertIsNotNone(trajectory.final_metrics)
        assert trajectory.final_metrics is not None
        self.assertEqual(trajectory.final_metrics.total_prompt_tokens, 5500)
        self.assertEqual(trajectory.final_metrics.total_cached_tokens, 2900)
        self.assertEqual(trajectory.final_metrics.total_completion_tokens, 370)
        self.assertAlmostEqual(trajectory.final_metrics.total_cost_usd or 0.0, 0.025)
        self.assertEqual(trajectory.final_metrics.total_steps, 3)

    def test_atif_exporter_session_jsonl_omits_unknown_counts_never_fabricates(
        self,
    ) -> None:
        records: list[dict[str, object]] = [
            {
                "role": "user",
                "content": "Say hello.",
                "timestamp": "2026-12-17T12:10:00.000Z",
            },
            {
                "role": "assistant",
                "content": "Hello.",
                "timestamp": "2026-12-17T12:10:01.000Z",
            },
        ]
        output_path = self._run_atif_cli(
            records,
            model="openai/gpt-4o",
            effort=None,
            session_id="sess-no-usage",
        )
        trajectory = Trajectory.model_validate_json(
            output_path.read_text(encoding="utf-8")
        )
        self.assertIsNone(trajectory.steps[1].metrics)
        self.assertIsNone(trajectory.final_metrics)

    async def test_omega_agent_published_npm_install_without_omega_dir(self) -> None:
        self.assertTrue(self.module.OmegaAgent.capabilities.atif)
        self.assertTrue(self.module.OmegaAgent.capabilities.reasoning_effort)
        self.assertTrue(self.module.OmegaAgent.capabilities.base_url)

        for model_name in (
            "anthropic/claude-sonnet-4-5",
            "openai/gpt-4o",
            "openrouter/anthropic/claude-sonnet-4-5",
        ):
            with self.subTest(model_name=model_name):
                agent = self.module.OmegaAgent(
                    logs_dir=self.root / "logs",
                    model_name=model_name,
                    reasoning_effort="high",
                )
                self.assertEqual(agent.effort, "high")
                self.assertIsNone(agent.omega_dir)

        with self.assertRaisesRegex(ValueError, "version"):
            self.module.OmegaAgent(
                logs_dir=self.root / "logs",
                model_name="anthropic/claude-sonnet-4-5",
                version="1.5.0; rm -rf /",
            )
        with self.assertRaisesRegex(ValueError, "must match"):
            self.module.OmegaAgent(
                logs_dir=self.root / "logs",
                model_name="anthropic/claude-sonnet-4-5",
                effort="low",
                reasoning_effort="high",
            )

        agent = self.module.OmegaAgent(
            logs_dir=self.root / "logs",
            model_name="openrouter/anthropic/claude-sonnet-4-5",
            reasoning_effort="high",
            version="1.5.0",
        )
        environment = SimpleNamespace(
            default_user="agent",
            upload_dir=AsyncMock(),
            upload_file=AsyncMock(),
        )
        with (
            patch.object(agent, "ensure_system_dependencies", new=AsyncMock()),
            patch.object(agent, "exec_as_agent", new=AsyncMock()) as exec_agent,
            patch.object(agent, "exec_as_root", new=AsyncMock()),
        ):
            await agent.install(environment)

        environment.upload_dir.assert_not_awaited()
        agent_commands = "\n".join(
            call.kwargs["command"] for call in exec_agent.await_args_list
        )
        self.assertIn("@future-agi/omega-agent-harness@1.5.0", agent_commands)
        self.assertIn("@future-agi/omega-core@1.5.0", agent_commands)
        self.assertNotIn("host.docker.internal", agent_commands)
        environment.upload_file.assert_any_await(
            HARBOR_DIR / "omega-atif.mjs",
            "/installed-agent/omega/omega-atif.mjs",
        )
        environment.upload_file.assert_any_await(
            HARBOR_DIR / "omega-entry.mjs",
            "/installed-agent/omega/omega-entry.mjs",
        )

    async def test_omega_agent_run_passes_trajectory_and_populates_context_from_atif(
        self,
    ) -> None:
        logs_dir = self.root / "trial-logs"
        logs_dir.mkdir(parents=True)
        agent = self.module.OmegaAgent(
            logs_dir=logs_dir,
            model_name="anthropic/claude-sonnet-4-5",
            reasoning_effort="high",
            version="1.5.0",
        )
        environment = SimpleNamespace(upload_file=AsyncMock())
        with (
            patch.object(agent, "exec_as_root", new=AsyncMock()),
            patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute,
        ):
            await agent.run("Fix the test.", environment, AgentContext())

        self.assertIsNotNone(execute.await_args)
        assert execute.await_args is not None
        words = shlex.split(execute.await_args.kwargs["command"])
        self.assertIn("--trajectory", words)
        self.assertTrue(
            words[words.index("--trajectory") + 1].endswith("/trajectory.json")
        )
        self.assertEqual(words[words.index("--agent-version") + 1], "1.5.0")
        self.assertEqual(words[words.index("--effort") + 1], "high")

        trajectory_path = self._run_atif_cli(self._sample_multiturn_trace())
        (logs_dir / "trajectory.json").write_text(
            trajectory_path.read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        (logs_dir / "omega-result.json").write_text(
            json.dumps(
                {
                    "status": "completed",
                    "usage": {
                        "inputTokens": 5500,
                        "outputTokens": 370,
                        "cachedInputTokens": 2900,
                        "costUsd": 0.025,
                    },
                }
            ),
            encoding="utf-8",
        )
        context = AgentContext()
        agent.populate_context_post_run(context)
        self.assertEqual(context.n_input_tokens, 5500)
        self.assertEqual(context.n_cache_tokens, 2900)
        self.assertEqual(context.n_output_tokens, 370)
        self.assertAlmostEqual(context.cost_usd or 0.0, 0.025)
        self.assertIsNotNone(context.model_usage)
        assert context.model_usage is not None
        self.assertIn("claude-sonnet-4-5-20250929", context.model_usage)
        usage_entry = context.model_usage["claude-sonnet-4-5-20250929"]
        self.assertEqual(usage_entry.n_input_tokens, 5500)
        self.assertEqual(usage_entry.n_cache_tokens, 2900)
        self.assertEqual(usage_entry.n_output_tokens, 370)
        self.assertAlmostEqual(usage_entry.cost_usd or 0.0, 0.025)
        self.assertIsNotNone(context.metadata)
        assert context.metadata is not None
        self.assertEqual(
            context.metadata["omega"]["trajectory"],
            {
                "path": str(logs_dir / "trajectory.json"),
                "schemaVersion": "ATIF-v1.8",
                "stepCount": 3,
            },
        )

    def test_mock_harbor_submission_passes_static_analysis_checks(self) -> None:
        submission_dir = self.root / "submission"
        trial_dir = submission_dir / "trial-001"
        logs_dir = trial_dir / "agent"
        logs_dir.mkdir(parents=True)

        exported_path = self._run_atif_cli(self._sample_multiturn_trace())
        trajectory_path = logs_dir / "trajectory.json"
        trajectory_path.write_text(
            exported_path.read_text(encoding="utf-8"), encoding="utf-8"
        )

        agent = self.module.OmegaAgent(
            logs_dir=logs_dir,
            model_name="anthropic/claude-sonnet-4-5",
            reasoning_effort="high",
            version="1.5.0",
        )
        context = AgentContext()
        agent.populate_context_post_run(context)

        now = datetime(2026, 12, 17, 12, 0, 5, tzinfo=UTC)
        task_path = self.root / "tasks" / "sample-task"
        task_path.mkdir(parents=True)
        trial_result = TrialResult(
            id=uuid4(),
            task_name="sample-task",
            trial_name="sample-task__trial-001",
            trial_uri=trial_dir.as_uri(),
            task_id=LocalTaskId(path=task_path),
            task_checksum="a" * 64,
            config=TrialConfig(
                task={"path": str(task_path)},
                agent=AgentConfig(
                    name="omega",
                    model_name="anthropic/claude-sonnet-4-5",
                    kwargs={"reasoning_effort": "high"},
                ),
                verifier=VerifierConfig(),
                environment=EnvironmentConfig(),
            ),
            agent_info=AgentInfo(
                name="omega",
                version="1.5.0",
                model_info=ModelInfo(name="claude-sonnet-4-5", provider="anthropic"),
            ),
            agent_result=context,
            verifier_result=VerifierResult(rewards={"reward": 1.0}),
            started_at=now,
            finished_at=now,
        )
        result_path = trial_dir / "result.json"
        result_path.write_text(trial_result.model_dump_json(indent=2), encoding="utf-8")
        reloaded = TrialResult.model_validate_json(
            result_path.read_text(encoding="utf-8")
        )
        self.assertEqual(reloaded.compute_token_cost_totals(), (5500, 2900, 370, 0.025))

        job_config: dict[str, object] = {
            "timeout_multiplier": 1.0,
            "agents": [
                {
                    "name": "omega",
                    "model_name": "anthropic/claude-sonnet-4-5",
                    "kwargs": {"reasoning_effort": "high"},
                }
            ],
            "verifier": {},
            "environment": {},
        }
        submission: dict[str, object] = {
            "source_jobs": [
                "https://hub.harborframework.com/jobs/00000000-0000-0000-0000-000000000001"
            ],
            "source_filter": {
                "agent": "omega",
                "agent_version": "1.5.0",
                "model_name": "anthropic/claude-sonnet-4-5",
                "reasoning_effort": "high",
            },
            "metadata": {
                "agent_display": "Omega",
                "agent_org": "Future AGI",
                "model_display": "Claude Sonnet 4.5",
                "model_org": "Anthropic",
                "date": "2026-12-17",
                "display_date": "Dec 2026",
                "reasoning_effort": "high",
            },
        }
        trial_payload: dict[str, object] = {
            "task_name": "sample-task",
            "trajectory_path": str(trajectory_path),
            "verifier_result": {"rewards": {"reward": 1.0}},
            "config": {
                "timeout_multiplier": 1.0,
                "task": {"name": "sample-task", "ref": "sha256:canonical-digest"},
                "agent": {"name": "omega", "model_name": "anthropic/claude-sonnet-4-5"},
                "verifier": {},
                "environment": {},
            },
        }
        failures = _validate_mock_submission(
            submission,
            job_config,
            [trial_payload],
            {"sample-task": "sha256:canonical-digest"},
        )
        self.assertEqual(failures, [])

    def test_static_analysis_rejects_tampered_config_missing_trajectory_and_null_metadata(
        self,
    ) -> None:
        bad_submission: dict[str, object] = {
            "source_filter": {
                "agent": "omega",
                "model_name": "anthropic/claude-sonnet-4-5",
                "reasoning_effort": "high",
            },
            "metadata": {
                "agent_display": "Omega",
                "agent_org": "null",
                "model_display": None,
                "model_org": "Anthropic",
                "date": "2026-12-17",
                "display_date": "Dec 2026",
                "reasoning_effort": "high",
            },
        }
        bad_job_config: dict[str, object] = {
            "timeout_multiplier": 2.0,
            "agents": [
                {
                    "name": "omega",
                    "model_name": "anthropic/claude-sonnet-4-5",
                    "kwargs": {"reasoning_effort": "high"},
                    "override_timeout_sec": 3600,
                }
            ],
        }
        bad_trial: dict[str, object] = {
            "task_name": "sample-task",
            "trajectory_path": None,
            "verifier_result": {"rewards": {"reward": 1.0}},
            "config": {
                "timeout_multiplier": 2.0,
                "task": {"name": "sample-task", "ref": "sha256:wrong"},
                "agent": {},
                "verifier": {},
                "environment": {"override_cpus": 16},
            },
        }
        failures = _validate_mock_submission(
            bad_submission,
            bad_job_config,
            [bad_trial],
            {"sample-task": "sha256:canonical-digest"},
        )
        joined = "\n".join(failures)
        self.assertIn("Valid metadata", joined)
        self.assertIn("timeout_multiplier", joined)
        self.assertIn("agent.override_timeout_sec", joined)
        self.assertIn("environment.override_cpus", joined)
        self.assertIn("ref mismatch", joined)
        self.assertIn("missing trajectory_path", joined)


if __name__ == "__main__":
    unittest.main()
