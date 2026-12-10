import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { verifyOmegaEvidenceIntegrity } from "@omega/core";
import {
  createTerminalBenchOfficialRunManifestForPolicyPreset,
  createTerminalBenchOfficialRunExecutionReceipt,
  createTerminalBenchOfficialRunManifest,
  FileTerminalBenchRepairRunStore,
  importTerminalBenchOfficialRunEvidence,
  terminalBenchBridgeVerificationCommandSha256
} from "@omega/bench";
import type { TerminalBenchOfficialRunManifest, TerminalBenchRepairRunResult } from "@omega/bench";
import { OmegaConnectStore } from "./connect/store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import {
  benchBridgeVerifyCommand,
  benchHarborRepairProofCommand,
  benchOfficialGateCommand,
  benchOfficialImportCommand,
  benchOfficialPlanCommand,
  benchOfficialResumeCommand,
  benchOfficialRunCommand,
  terminalBenchOfficialRunOptionsFromArgs
} from "./bench-official-command.js";

describe("bench official CLI commands", () => {
  it("prints the Omega Harbor adapter manifest as a dry official plan", async () => {
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      await expect(benchOfficialPlanCommand([
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-base-url",
        "https://gateway.test/v1",
        "--omega-api-key-env",
        "OPENROUTER_API_KEY",
        "--omega-code-worker-out",
        ".omega/tbench/code-worker.json",
        "--omega-code-worker-trace-out",
        ".omega/tbench/code-worker.trace.json",
        "--omega-code-worker-attempt-timeout-ms",
        "300000",
        "--omega-code-worker-process-retry-count",
        "2",
        "--agent-kwarg",
        "omega_timeout_recovery_max_turns=2",
        "--agent-kwarg",
        "omega_timeout_recovery_attempt_timeout_ms=90000",
        "--agent-kwarg",
        "omega_verification_retry_attempt_timeout_ms=80000",
        "--omega-delegated-work-store",
        ".omega/tbench/delegated-work.json",
        "--omega-mailbox-store",
        ".omega/tbench/agent-mailboxes.json",
        "--omega-max-turns",
        "6",
        "--omega-bridge-timeout-sec",
        "240",
        "--omega-verification-retry-count",
        "1",
        "--omega-verification-retry-max-turns",
        "3",
        "--run-id",
        "omega-official-cli",
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output.manifest).toMatchObject({
        runner: "harbor",
        dataset: "terminal-bench@2.0",
        agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
        model: "futureagi/omega-terminal",
        nAttempts: 5,
        integrity: {
          usesOfficialHarness: true,
          runKind: "leaderboard",
          leaderboardCompatible: true,
          datasetPinned: true
        }
      });
      expect(output.manifest.command).toEqual(expect.arrayContaining([
        "harbor",
        "run",
        "-d",
        "terminal-bench@2.0",
        "--agent-import-path",
        "omega_tb_agent:OmegaTerminalBenchAgent"
      ]));
      expect(output.manifest.agentKwargs).toEqual(expect.arrayContaining([
        expect.stringMatching(/^omega_attempt_strategies=/),
        "omega_base_url=https://gateway.test/v1",
        "omega_api_key_env=OPENROUTER_API_KEY",
        "omega_code_worker_out=.omega/tbench/code-worker.json",
        "omega_code_worker_trace_out=.omega/tbench/code-worker.trace.json",
        "omega_code_worker_attempt_timeout_ms=300000",
        "omega_code_worker_process_retry_count=2",
        "omega_timeout_recovery_max_turns=2",
        "omega_timeout_recovery_attempt_timeout_ms=90000",
        "omega_verification_retry_attempt_timeout_ms=80000",
        "omega_delegated_work_store=.omega/tbench/delegated-work.json",
        "omega_mailbox_store=.omega/tbench/agent-mailboxes.json",
        "omega_max_turns=6",
        "omega_bridge_timeout_sec=240",
        "omega_verification_retry_count=1",
        "omega_verification_retry_max_turns=3"
      ]));
      expect(JSON.stringify(output)).not.toContain("secret-bridge-key");
      expect(output.manifest.runnerEnv).toEqual(expect.arrayContaining([
        expect.stringMatching(/^PYTHONPATH=/)
      ]));
      const pythonPath = output.manifest.runnerEnv
        .find((entry: string) => entry.startsWith("PYTHONPATH="))
        ?.slice("PYTHONPATH=".length);
      expect(pythonPath).toContain(`${path.sep}examples${path.sep}terminal-bench`);
      expect(pythonPath).not.toContain(`${path.sep}packages${path.sep}cli${path.sep}examples${path.sep}terminal-bench`);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it("applies attempt feedback when building an Omega official plan", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-plan-feedback-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const feedbackPath = path.join(tmp, "attempt-feedback.json");
      await writeFile(feedbackPath, `${JSON.stringify({
        protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
        feedbackId: "tb-attempt-feedback-test",
        fingerprint: "feedback-fingerprint",
        createdAt: "2026-06-05T12:00:00.000Z",
        recommendedStrategyIds: ["spec-audit", "adversarial-verifier", "test-first"],
        metrics: {
          unresolvedOfficialTrials: 1,
          officialBridgePrivateProbeVerificationGaps: 1
        },
        findings: [
          {
            findingId: "tb-attempt-feedback-finding-private-probe-gap",
            kind: "official_bridge_verification_gap",
            summary: "redacted verifier gap",
            strategyIds: ["spec-audit", "adversarial-verifier", "test-first"],
            evidenceRefs: []
          }
        ],
        sourceOfficialFailureFeedbackIds: [],
        sourceRepairRunIds: [],
        sourcePatchCaptureIds: [],
        sourcePatchPolicyEvalIds: [],
        summary: "test feedback"
      }, null, 2)}\n`, "utf8");

      await expect(benchOfficialPlanCommand([
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-attempt-feedback",
        feedbackPath,
        "--run-id",
        "omega-feedback-plan",
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output.manifest.agentKwargs).toEqual(expect.arrayContaining([
        "omega_attempt_strategies=spec-audit,adversarial-verifier,test-first",
        "omega_attempt_feedback_hint=strategies=spec-audit,adversarial-verifier,test-first;findings=official_bridge_verification_gap;metrics=unresolved=1,private_probe_gap=1"
      ]));
      expect(output.manifest.command).toEqual(expect.arrayContaining([
        "--agent-kwarg",
        "omega_attempt_strategies=spec-audit,adversarial-verifier,test-first",
        "--agent-kwarg",
        "omega_attempt_feedback_hint=strategies=spec-audit,adversarial-verifier,test-first;findings=official_bridge_verification_gap;metrics=unresolved=1,private_probe_gap=1"
      ]));
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("converts imported public-subset evidence into a JSON official gate", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-gate-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
        agent: "omega-terminal-agent",
        model: "futureagi/omega-terminal",
        taskIds: ["task-a", "task-b"],
        outputPath: tmp,
        runId: "omega-cli-gate"
      });
      await writeFile(
        path.join(tmp, "run_metadata.json"),
        JSON.stringify(
          {
            run_id: "omega-cli-gate",
            dataset_name: "terminal-bench",
            dataset_version: "2.0"
          },
          null,
          2
        ),
        "utf8"
      );
      await writeFile(
        path.join(tmp, "results.json"),
        JSON.stringify(
          {
            results: [
              {
                task_id: "task-a",
                trial_name: "a",
                instruction: "private a",
                is_resolved: true,
                failure_mode: "none",
                agent_result: {
                  tool_results: [capturedHarborTerminalExec(
                    "bash run-tests.sh",
                    "bash run-tests.sh exit code 0 with verifier output result=accepted for task-a"
                  )]
                },
                bridge_verification: {
                  protocol: "omega-terminal-bench-bridge-verification/v0",
                  status: "passed",
                  passed: true,
                  missingFields: [],
                  verificationCommand: "bash run-tests.sh",
                  observedOutput: "bash run-tests.sh exit code 0 with verifier output result=accepted for task-a",
                  assetGrounding: "run-tests.sh and tests/test_expected.py public verifier files were inspected",
                  notStubReason: "actual implementation reads supplied inputs and verifies concrete output behavior",
                  executedCommand: {
                    commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
                    commandPreview: "bash run-tests.sh",
                    exitCode: 0,
                    timedOut: false,
                    outputPreview: "bash run-tests.sh exit code 0 with verifier output result=accepted for task-a"
                  }
                }
              },
              {
                task_id: "task-b",
                trial_name: "b",
                instruction: "private b",
                is_resolved: false,
                failure_mode: "test_assertion",
                agent_result: {
                  tool_results: [capturedHarborTerminalExec(
                    "pytest -q",
                    "pytest -q exit code 0 with public verifier output result=accepted before the official grader rejected task-b"
                  )]
                },
                bridge_verification: {
                  protocol: "omega-terminal-bench-bridge-verification/v0",
                  status: "passed",
                  passed: true,
                  missingFields: [],
                  verificationCommand: "pytest -q",
                  observedOutput: "pytest -q exit code 0 with public verifier output result=accepted before the official grader rejected task-b",
                  assetGrounding: "run-tests.sh and tests/test_expected.py public verifier files were inspected",
                  notStubReason: "actual implementation reads supplied inputs and verifies concrete output behavior",
                  executedCommand: {
                    commandSha256: terminalBenchBridgeVerificationCommandSha256("pytest -q"),
                    commandPreview: "pytest -q",
                    exitCode: 0,
                    timedOut: false,
                    outputPreview: "pytest -q exit code 0 with public verifier output result=accepted before the official grader rejected task-b"
                  }
                }
              }
            ]
          },
          null,
          2
        ),
        "utf8"
      );
      const evidence = await importTerminalBenchOfficialRunEvidence({ runDir: tmp, manifest });
      const evidencePath = path.join(tmp, "evidence.json");
      await writeFile(evidencePath, `${JSON.stringify({ evidence }, null, 2)}\n`, "utf8");

      await expect(benchOfficialGateCommand([
        evidencePath,
        "--min-accuracy",
        "0.5",
        "--min-resolved-trials",
        "1",
        "--max-unresolved-trials",
        "1",
        "--allowed-run-kind",
        "public-subset",
        "--require-dataset-pinned",
        "--require-bridge-verification",
        "--max-integrity-violations",
        "0",
        "--out",
        path.join(tmp, "official-gate.json"),
        "--json"
      ])).resolves.toBe(0);
      // Known issue #80: the --out eval result is release evidence, so it records a sha256 digest of its content.
      expect(verifyOmegaEvidenceIntegrity(JSON.parse(await readFile(path.join(tmp, "official-gate.json"), "utf8"))).state).toBe("verified");

      const output = JSON.parse(writes.join("")) as any;
      expect(output.gate).toMatchObject({
        passed: true,
        evidenceId: evidence.id,
        thresholds: {
          minAccuracy: 0.5,
          minResolvedTrials: 1,
          maxUnresolvedTrials: 1,
          requireBridgeVerification: true,
          requireBridgeExecutedCommand: false,
          allowedRunKinds: ["public-subset"],
          maxIntegrityViolations: 0
        },
        evalResult: {
          passed: true,
          score: 0.5,
          metadata: expect.objectContaining({
            bridgeVerification: expect.objectContaining({
              passed: 2,
              failed: 0,
              missing: 0,
              executedCommandMatched: 2,
              executedCommandMissing: 0,
              executedCommandFailed: 0
            })
          })
        }
      });
      expect(JSON.stringify(output)).not.toContain("private a");
      expect(JSON.stringify(output)).not.toContain("private b");

      writes.length = 0;
      await expect(benchOfficialGateCommand([
        evidencePath,
        "--min-accuracy",
        "0.5",
        "--min-resolved-trials",
        "1",
        "--max-unresolved-trials",
        "1",
        "--allowed-run-kind",
        "public-subset",
        "--require-dataset-pinned",
        "--require-bridge-verification",
        "--require-bridge-executed-command",
        "--max-integrity-violations",
        "0",
        "--json"
      ])).resolves.toBe(0);
      const executedGate = JSON.parse(writes.join("")) as any;
      expect(executedGate.gate).toMatchObject({
        passed: true,
        thresholds: {
          requireBridgeExecutedCommand: true
        }
      });

      writes.length = 0;
      await expect(benchOfficialGateCommand([
        evidencePath,
        "--min-accuracy",
        "0.5",
        "--min-resolved-trials",
        "1",
        "--max-unresolved-trials",
        "1",
        "--allowed-run-kind",
        "public-subset",
        "--require-dataset-pinned",
        "--require-bridge-verification",
        "--max-integrity-violations",
        "0"
      ])).resolves.toBe(0);
      expect(writes.join("")).toContain("Bridge retry policy: trials=0 plans=0 retries_used=0 exhausted=0 integrity_blocked=0 zero_budget=0");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes official failure feedback during official result import", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-failure-feedback-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      await writeFile(path.join(tmp, "run_metadata.json"), JSON.stringify({
        run_id: "omega-feedback-import",
        dataset_name: "terminal-bench",
        dataset_version: "2.0",
        model_name: "futureagi/omega-terminal"
      }, null, 2), "utf8");
      await writeFile(path.join(tmp, "results.json"), JSON.stringify({
        results: [
          {
            task_id: "task-hidden",
            trial_name: "attempt-1",
            instruction: "private hidden instruction",
            is_resolved: false,
            failure_mode: "reward_0",
            verification_retry_policy: retryPolicy("retry count exhausted", "verification")
          }
        ]
      }, null, 2), "utf8");
      const evidenceOut = path.join(tmp, "evidence.json");
      const feedbackOut = path.join(tmp, "official-failure-feedback.json");

      await expect(benchOfficialImportCommand([
        tmp,
        "--out",
        evidenceOut,
        "--feedback-out",
        feedbackOut,
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output).toMatchObject({
        out: evidenceOut,
        feedbackOut,
        evidence: {
          summary: {
            bridgeVerificationGeneratedArtifactStubs: 0,
            bridgeVerificationGeneratedArtifactStubTrials: 0,
            bridgeVerificationRetryPolicyTrials: 1,
            bridgeVerificationRetryPolicyExhausted: 1
          }
        },
        officialFailureFeedback: {
          protocol: "omega-terminal-bench-official-failure-feedback/v0",
          summary: {
            unresolvedOfficialTrials: 1,
            bridgeVerificationMissing: 1
          }
        },
        officialFailureFeedbackSummary: {
          unresolvedOfficialTrials: 1,
          bridgeVerificationMissing: 1
        }
      });
      expect(JSON.parse(await readFile(feedbackOut, "utf8"))).toMatchObject({
        protocol: "omega-terminal-bench-official-failure-feedback/v0",
        evidenceId: output.evidence.id,
        commands: {
          attemptFeedback: expect.arrayContaining(["attempt-feedback", "--official-evidence", evidenceOut]),
          repairs: [
            expect.objectContaining({
              taskId: "task-hidden",
              repair: expect.arrayContaining(["repair", "<task-dir-for-task-hidden>", "--safe-integrity"])
            })
          ]
        }
      });
      expect(JSON.stringify(output)).not.toContain("private hidden instruction");
      expect(await readFile(feedbackOut, "utf8")).not.toContain("private hidden instruction");

      writes.length = 0;
      await expect(benchOfficialImportCommand([tmp])).resolves.toBe(0);
      expect(writes.join("")).toContain("Bridge retry policy: trials=1 plans=2 retries_used=1 exhausted=1 integrity_blocked=0 zero_budget=0");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("verifies bridge proof against executed code-worker terminal commands", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-bridge-verify-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const command = "bash run-tests.sh";
      const bridgeResultPath = path.join(tmp, "bridge-result.json");
      const codeWorkerRunPath = path.join(tmp, "code-worker-run.json");
      const outPath = path.join(tmp, "bridge-verification.json");
      await writeFile(bridgeResultPath, `${JSON.stringify({
        ok: true,
        content: bridgeVerificationContent(command)
      }, null, 2)}\n`, "utf8");
      await writeFile(codeWorkerRunPath, `${JSON.stringify({
        protocol: "omega-code-worker-chat-run/v0",
        toolResults: [
          {
            name: "terminal.exec",
            ok: true,
            contentPreview: JSON.stringify({
              exitCode: 0,
              timedOut: false,
              stdout: `${command} exit code 0 with verifier output result=accepted and 12 lines checked`,
              stderr: ""
            }),
            terminalExec: {
              commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
              commandPreview: command,
              cwd: ".",
              exitCode: 0,
              timedOut: false
            }
          }
        ]
      }, null, 2)}\n`, "utf8");

      await expect(benchBridgeVerifyCommand([
        "--bridge-result",
        bridgeResultPath,
        "--code-worker-run",
        codeWorkerRunPath,
        "--out",
        outPath,
        "--check",
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output.receipt).toMatchObject({
        protocol: "omega-terminal-bench-bridge-verification-check/v0",
        status: "passed",
        passed: true,
        verification: {
          status: "passed",
          passed: true,
          verificationCommand: command,
          executedCommand: {
            commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
            commandPreview: command,
            cwd: ".",
            exitCode: 0,
            timedOut: false
          }
        },
        input: {
          contentSource: bridgeResultPath,
          terminalExecCommandSources: [codeWorkerRunPath],
          terminalExecCommands: 1
        }
      });
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        status: "passed",
        verification: {
          executedCommand: expect.objectContaining({ commandSha256: terminalBenchBridgeVerificationCommandSha256(command) })
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails bridge verification check when proof command was not executed", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-bridge-verify-fail-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const bridgeResultPath = path.join(tmp, "bridge-result.json");
      const codeWorkerRunPath = path.join(tmp, "code-worker-run.json");
      await writeFile(bridgeResultPath, `${JSON.stringify({
        ok: true,
        content: bridgeVerificationContent("pytest -q")
      }, null, 2)}\n`, "utf8");
      await writeFile(codeWorkerRunPath, `${JSON.stringify({
        protocol: "omega-code-worker-chat-run/v0",
        toolResults: [
          {
            name: "terminal.exec",
            ok: true,
            terminalExec: {
              commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
              commandPreview: "bash run-tests.sh",
              exitCode: 0,
              timedOut: false
            }
          }
        ]
      }, null, 2)}\n`, "utf8");

      await expect(benchBridgeVerifyCommand([
        "--bridge-result",
        bridgeResultPath,
        "--code-worker-run",
        codeWorkerRunPath,
        "--check",
        "--json"
      ])).resolves.toBe(1);

      expect(JSON.parse(writes.join(""))).toMatchObject({
        receipt: {
          status: "failed",
          passed: false,
          verification: {
            status: "missing",
            passed: false,
            missingFields: expect.arrayContaining(["verificationCommandExecuted"]),
            failureReason: expect.stringContaining("verificationCommandExecuted")
          }
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not add preset n-tasks when public-subset task ids are explicit", async () => {
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      await expect(benchOfficialPlanCommand([
        "--omega-agent",
        "--runner-launcher",
        "uvx",
        "--preset",
        "public-subset",
        "--model",
        "gpt-4o-mini",
        "--task-id",
        "hello-world",
        "--n-attempts",
        "1",
        "--n-concurrent",
        "1",
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output.manifest.taskIds).toEqual(["hello-world"]);
      expect(output.manifest.nTasks).toBeUndefined();
      expect(output.manifest.command).toEqual(expect.arrayContaining(["--include-task-name", "hello-world"]));
      expect(output.manifest.command).not.toContain("--n-tasks");
    } finally {
      writeSpy.mockRestore();
    }
  });

  it("builds and gates a Harbor repair proof from official evidence and repair records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-harbor-repair-proof-"));
    try {
      const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
        runner: "harbor",
        launcher: "uvx",
        agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
        model: "gpt-4o-mini",
        outputPath: tmp,
        jobName: "omega-harbor-proof"
      });
      const runDir = path.join(tmp, "omega-harbor-proof");
      await mkdir(runDir, { recursive: true });
      await writeFile(path.join(runDir, "config.json"), JSON.stringify({
        job_name: "omega-harbor-proof",
        jobs_dir: tmp,
        n_attempts: 1,
        agents: [{ import_path: "omega_tb_agent:OmegaTerminalBenchAgent", model_name: "gpt-4o-mini" }],
        datasets: [{ name: "terminal-bench", version: "2.0", n_tasks: 1 }]
      }, null, 2), "utf8");
      await writeFile(path.join(runDir, "result.json"), JSON.stringify({
        id: "harbor-proof-job",
        n_total_trials: 1,
        stats: {
          evals: {
            "omega__gpt-4o-mini__terminal-bench": {
              pass_at_k: {}
            }
          }
        }
      }, null, 2), "utf8");
      const trialDir = path.join(runDir, "asset-task__attempt-1");
      const agentDir = path.join(trialDir, "agent");
      await mkdir(agentDir, { recursive: true });
      await writeFile(path.join(trialDir, "result.json"), JSON.stringify({
        id: "trial-proof-id",
        task_name: "asset-task",
        trial_name: "asset-task__attempt-1",
        agent_result: {
          n_input_tokens: 100,
          n_output_tokens: 20,
          metadata: {
            omega_bridge: {
              ok: true,
              integrity_violations: [],
              code_worker: {
                protocol: "omega-code-worker-chat-run/v0",
                runId: "bridge-run",
                delegatedWorkRecordId: "odw-bridge"
              }
            }
          }
        },
        verifier_result: {
          rewards: { reward: 0 }
        }
      }, null, 2), "utf8");
      await writeFile(path.join(agentDir, "omega-bridge.meta.json"), JSON.stringify({
        runner: "harbor",
        ok: true,
        integrity_violations: [],
        code_worker: { runId: "sidecar-run" }
      }, null, 2), "utf8");

      const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
      const evidencePath = path.join(tmp, "evidence.json");
      await writeFile(evidencePath, `${JSON.stringify({ evidence }, null, 2)}\n`, "utf8");

      const ready = await captureRunJson(() => benchHarborRepairProofCommand([
        evidencePath,
        "--task-id",
        "asset-task",
        "--task-dir",
        "/bench/tasks/asset-task",
        "--out",
        path.join(tmp, "ready-proof.json"),
        "--check",
        "--json"
      ]));
      expect(ready.code).toBe(1);
      expect(ready.output.proof).toMatchObject({
        protocol: "omega-terminal-bench-harbor-repair-proof/v0",
        status: "ready",
        trial: {
          taskId: "asset-task",
          isResolved: false,
          codeWorker: expect.objectContaining({
            runId: "bridge-run"
          })
        },
        gates: {
          passed: false,
          reasons: ["repair run evidence not provided"]
        }
      });

      const repairStorePath = path.join(tmp, "repairs.json");
      await new FileTerminalBenchRepairRunStore(repairStorePath).save({
        result: harborProofRepairResult(),
        providerId: "gpt-4o-mini",
        sandboxMode: "local-safe-integrity",
        metadata: { source: "test", safeIntegrity: true }
      });
      const passed = await captureRunJson(() => benchHarborRepairProofCommand([
        evidencePath,
        "--task-id",
        "asset-task",
        "--repair-store",
        repairStorePath,
        "--repair-run-id",
        "tb_repair_asset_task",
        "--out",
        path.join(tmp, "passed-proof.json"),
        "--check",
        "--json"
      ]));

      expect(passed.code).toBe(0);
      expect(passed.output.proof).toMatchObject({
        status: "passed",
        repair: {
          runId: "tb_repair_asset_task",
          status: "passed",
          providerId: "gpt-4o-mini",
          sandboxMode: "local-safe-integrity",
          safeIntegrity: true,
          finalValidationPassed: true,
          pristineGraded: true,
          antiLeakChecksPassed: true,
          integrityViolations: 0
        },
        gates: {
          passed: true,
          reasons: []
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a direct official-run execution receipt with imported evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-"));
    try {
      const envSecret = "super-secret-file-value";
      const runner = await createFakeOfficialRunner(tmp, 0, { TEST_RUNNER_TOKEN: envSecret });
      const envFile = path.join(tmp, ".env");
      await writeFile(envFile, `TEST_RUNNER_TOKEN="${envSecret}" # loaded only at execution time\n`, "utf8");
      const outputPath = path.join(tmp, "runs");
      const evidenceOut = path.join(tmp, "evidence.json");
      const receiptOut = path.join(tmp, "receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "tb",
        "--tb",
        runner,
        "--agent",
        "oracle",
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--output-path",
        outputPath,
        "--run-id",
        "omega-direct-run",
        "--runner-env",
        "OMEGA_RUNNER_MODE=fixture",
        "--runner-env-file",
        envFile,
        "--import",
        "--evidence-out",
        evidenceOut,
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(0);
      expect(output).toMatchObject({
        out: evidenceOut,
        receiptOut,
        evidence: {
          summary: {
            totalTrials: 1,
            resolvedTrials: 1
          }
        },
        receipt: {
          protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
          status: "succeeded",
          exitCode: 0,
          expectedRunDir: path.join(outputPath, "omega-direct-run"),
          evidencePath: evidenceOut,
          integrity: {
            officialHarness: true,
            commandEnvRedacted: true,
            importAttempted: true,
            imported: true
          }
        }
      });
      expect(output.receipt.runnerEnvKeys).toEqual(["OMEGA_RUNNER_MODE"]);
      expect(output.receipt.metadata.envFileKeys).toEqual(["TEST_RUNNER_TOKEN"]);
      expect(JSON.stringify(output)).not.toContain(envSecret);
      expect(await readFile(evidenceOut, "utf8")).not.toContain(envSecret);
      expect(await readFile(receiptOut, "utf8")).not.toContain(envSecret);
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        id: output.receipt.id,
        evidenceId: output.evidence.id,
        runnerEnvKeys: ["OMEGA_RUNNER_MODE"]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("loads imported Codex OAuth only into the Omega official runner environment", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-codex-oauth-"));
    const previousOmegaHome = process.env.OMEGA_HOME;
    const oauthToken = "codex-oauth-secret-must-not-survive";
    const refreshToken = "codex-refresh-secret-must-not-survive";
    const accountId = "chatgpt-account-binding";
    try {
      process.env.OMEGA_HOME = path.join(tmp, "omega-home");
      const store = new OmegaConnectStore({ env: process.env });
      await store.acknowledgeTos("2026-07-16T00:00:00.000Z");
      await store.setCredential({
        vendor: "openai",
        authMode: "oauth",
        secret: new RedactedSecret(oauthToken, "openai-oauth"),
        refreshToken: new RedactedSecret(refreshToken, "openai-refresh"),
        source: "reuse",
        meta: { chatgptAccountId: accountId }
      });
      const requiredEnv = {
        OMEGA_TB_AUTH_MODE: "oauth",
        OMEGA_TB_OAUTH_TOKEN: oauthToken,
        OMEGA_TB_OAUTH_REFRESH: refreshToken,
        OMEGA_TB_OAUTH_ACCOUNT_ID: accountId
      };
      const runner = await createFakeOfficialRunner(tmp, 0, requiredEnv);
      const outputPath = path.join(tmp, "jobs");
      const evidenceOut = path.join(tmp, "evidence.json");
      const receiptOut = path.join(tmp, "receipt.json");

      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "harbor",
        "--harbor",
        runner,
        "--agent-import-path",
        "omega_tb_agent:OmegaTerminalBenchAgent",
        "--model",
        "gpt-5",
        "--dataset",
        "terminal-bench@2.0",
        "--output-path",
        outputPath,
        "--job-name",
        "omega-codex-oauth-run",
        "--omega-codex-oauth",
        "--import",
        "--evidence-out",
        evidenceOut,
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(0);
      expect(output.receipt).toMatchObject({
        status: "succeeded",
        metadata: {
          credentialEnvKeys: Object.keys(requiredEnv).sort(),
          credentialSource: "omega-connect:openai:oauth:reuse"
        }
      });
      expect(output.receipt.command).not.toContain("--omega-codex-oauth");
      const serialized = [
        JSON.stringify(output),
        await readFile(evidenceOut, "utf8"),
        await readFile(receiptOut, "utf8")
      ].join("\n");
      expect(serialized).not.toContain(oauthToken);
      expect(serialized).not.toContain(refreshToken);
      expect(serialized).not.toContain(accountId);
    } finally {
      if (previousOmegaHome === undefined) {
        delete process.env.OMEGA_HOME;
      } else {
        process.env.OMEGA_HOME = previousOmegaHome;
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("waits for a detached Harbor launch before importing one completed trial", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-detached-harbor-"));
    try {
      const { runner, completionMarker } = await createDetachedHarborRunner(tmp);
      const outputPath = path.join(tmp, "jobs");
      const jobName = "omega-detached-harbor";
      const runDir = path.join(outputPath, jobName);
      const evidenceOut = path.join(tmp, "evidence.json");
      const receiptOut = path.join(tmp, "receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "harbor",
        "--harbor",
        runner,
        "--agent-import-path",
        "omega_tb_agent:OmegaTerminalBenchAgent",
        "--model",
        "gpt-5.6-terra",
        "--dataset",
        "terminal-bench@2.0",
        "--output-path",
        outputPath,
        "--job-name",
        jobName,
        "--n-attempts",
        "1",
        "--import",
        "--evidence-out",
        evidenceOut,
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(0);
      expect(JSON.parse(await readFile(completionMarker, "utf8"))).toMatchObject({
        jobName,
        trialName: "task-a__detached",
        completed: true
      });
      expect(output).toMatchObject({
        evidence: {
          runDir,
          summary: {
            totalTrials: 1,
            resolvedTrials: 1,
            unresolvedTrials: 0
          }
        },
        receipt: {
          status: "succeeded",
          exitCode: 0,
          expectedRunDir: runDir,
          integrity: {
            imported: true
          }
        }
      });
      expect(existsSync(path.join(runDir, "task-a__detached", "result.json"))).toBe(true);
      expect(existsSync(path.join(runDir, "task-a__resume", "result.json"))).toBe(false);
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        id: output.receipt.id,
        evidenceId: output.evidence.id
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("aligns Harbor execution and import directories when --run-dir overrides the manifest jobs dir", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-harbor-run-dir-"));
    try {
      const runner = await createFakeOfficialRunner(tmp, 0);
      const staleJobsDir = path.join(tmp, "stale-jobs");
      const explicitRunDir = path.join(tmp, "actual-jobs", "omega-explicit-run");
      const evidenceOut = path.join(tmp, "evidence.json");
      const receiptOut = path.join(tmp, "receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "harbor",
        "--harbor",
        runner,
        "--agent-import-path",
        "omega_tb_agent:OmegaTerminalBenchAgent",
        "--model",
        "openai/gpt-5",
        "--dataset",
        "terminal-bench@2.0",
        "--output-path",
        staleJobsDir,
        "--run-id",
        "omega-stale-run",
        "--run-dir",
        explicitRunDir,
        "--import",
        "--evidence-out",
        evidenceOut,
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(0);
      expect(output).toMatchObject({
        out: evidenceOut,
        evidence: {
          runDir: explicitRunDir,
          summary: {
            totalTrials: 1,
            resolvedTrials: 1
          },
          manifest: {
            outputPath: path.dirname(explicitRunDir),
            jobName: path.basename(explicitRunDir)
          }
        },
        receipt: {
          status: "succeeded",
          exitCode: 0,
          expectedRunDir: explicitRunDir,
          evidencePath: evidenceOut,
          command: expect.arrayContaining(["--jobs-dir", path.dirname(explicitRunDir), "--job-name", path.basename(explicitRunDir)]),
          displayCommand: expect.stringContaining(path.basename(explicitRunDir)),
          integrity: {
            importAttempted: true,
            imported: true
          }
        }
      });
      expect(existsSync(path.join(explicitRunDir, "results.json"))).toBe(true);
      expect(existsSync(path.join(staleJobsDir, "omega-stale-run", "results.json"))).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps successful official-run imports nonzero-score agnostic so score-loop artifacts can continue", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-unresolved-"));
    try {
      const runner = await createFakeOfficialRunner(tmp, 0, {}, false);
      const evidenceOut = path.join(tmp, "evidence.json");
      const feedbackOut = path.join(tmp, "feedback.json");
      const receiptOut = path.join(tmp, "receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "tb",
        "--tb",
        runner,
        "--agent",
        "oracle",
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--output-path",
        path.join(tmp, "runs"),
        "--run-id",
        "omega-unresolved-run",
        "--import",
        "--evidence-out",
        evidenceOut,
        "--feedback-out",
        feedbackOut,
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(0);
      expect(output).toMatchObject({
        evidence: {
          summary: {
            totalTrials: 1,
            resolvedTrials: 0,
            unresolvedTrials: 1
          }
        },
        officialFailureFeedback: {
          summary: {
            unresolvedOfficialTrials: 1
          }
        },
        receipt: {
          status: "succeeded",
          exitCode: 0,
          integrity: {
            importAttempted: true,
            imported: true
          }
        }
      });
      expect(JSON.parse(await readFile(feedbackOut, "utf8"))).toMatchObject({
        summary: {
          unresolvedOfficialTrials: 1
        }
      });
      expect(await readFile(evidenceOut, "utf8")).not.toContain("PRIVATE TASK TEXT");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("records a completed runner when requested official evidence import fails", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-import-fail-"));
    try {
      const runner = await createFakeOfficialRunner(tmp, 0, {}, true, false);
      const receiptOut = path.join(tmp, "receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "tb",
        "--tb",
        runner,
        "--agent",
        "oracle",
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--output-path",
        path.join(tmp, "runs"),
        "--run-id",
        "omega-import-fail-run",
        "--import",
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(1);
      expect(output).toMatchObject({
        importError: expect.stringMatching(/run_metadata\.json|results\.json/i),
        receipt: {
          status: "succeeded",
          exitCode: 0,
          integrity: {
            importAttempted: true,
            imported: false
          },
          metadata: {
            execution: { status: "completed" },
            grading: { status: "not_imported" },
            commandExitCode: 1
          }
        }
      });
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        id: output.receipt.id,
        status: "succeeded",
        exitCode: 0,
        metadata: { commandExitCode: 1 }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a direct official-run execution receipt when the runner fails", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-fail-"));
    try {
      const runner = await createFakeOfficialRunner(tmp, 7);
      const receiptOut = path.join(tmp, "failed-receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "tb",
        "--tb",
        runner,
        "--agent",
        "oracle",
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--output-path",
        path.join(tmp, "runs"),
        "--run-id",
        "omega-failed-run",
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(7);
      expect(output).toMatchObject({
        receiptOut,
        receipt: {
          protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
          status: "failed",
          exitCode: 7,
          integrity: {
            importAttempted: false,
            imported: false
          }
        }
      });
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        id: output.receipt.id,
        status: "failed",
        exitCode: 7
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a failed official-run receipt when setup fails before spawning", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-setup-fail-"));
    try {
      const runner = await createFakeOfficialRunner(tmp, 0);
      const missingEnvFile = path.join(tmp, "missing.env");
      const receiptOut = path.join(tmp, "setup-failed-receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "tb",
        "--tb",
        runner,
        "--agent",
        "oracle",
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--output-path",
        path.join(tmp, "runs"),
        "--run-id",
        "omega-setup-failed-run",
        "--runner-env-file",
        missingEnvFile,
        "--import",
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(1);
      expect(output).toMatchObject({
        receiptOut,
        runnerSetupError: expect.stringContaining("missing.env"),
        receipt: {
          protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
          status: "failed",
          exitCode: 1,
          expectedRunDir: path.join(tmp, "runs", "omega-setup-failed-run"),
          integrity: {
            importAttempted: false,
            imported: false
          },
          metadata: {
            importRequested: true,
            envFileLoaded: true,
            envFilePath: missingEnvFile,
            runnerSetupError: expect.stringContaining("missing.env")
          }
        }
      });
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        id: output.receipt.id,
        status: "failed",
        integrity: {
          importAttempted: false,
          imported: false
        },
        metadata: {
          importRequested: true,
          runnerSetupError: expect.stringContaining("missing.env")
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("salvages imported evidence and feedback when a failed runner leaves results", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-fail-import-"));
    try {
      const runner = await createFakeOfficialRunner(tmp, 7, {}, false);
      const evidenceOut = path.join(tmp, "failed-evidence.json");
      const feedbackOut = path.join(tmp, "failed-feedback.json");
      const receiptOut = path.join(tmp, "failed-import-receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner",
        "tb",
        "--tb",
        runner,
        "--agent",
        "oracle",
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--output-path",
        path.join(tmp, "runs"),
        "--run-id",
        "omega-failed-import-run",
        "--import",
        "--evidence-out",
        evidenceOut,
        "--feedback-out",
        feedbackOut,
        "--receipt-out",
        receiptOut,
        "--json"
      ]));

      expect(code).toBe(7);
      expect(output).toMatchObject({
        out: evidenceOut,
        feedbackOut,
        receiptOut,
        evidence: {
          summary: {
            totalTrials: 1,
            resolvedTrials: 0,
            unresolvedTrials: 1
          }
        },
        officialFailureFeedback: {
          summary: {
            unresolvedOfficialTrials: 1
          },
          metadata: {
            runnerExitCode: 7,
            runnerStatus: "failed"
          }
        },
        receipt: {
          protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
          status: "failed",
          exitCode: 7,
          evidencePath: evidenceOut,
          integrity: {
            importAttempted: true,
            imported: true
          }
        }
      });
      expect(JSON.parse(await readFile(feedbackOut, "utf8"))).toMatchObject({
        summary: {
          unresolvedOfficialTrials: 1
        }
      });
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        id: output.receipt.id,
        status: "failed",
        exitCode: 7,
        evidenceId: output.evidence.id,
        integrity: {
          imported: true
        }
      });
      expect(await readFile(evidenceOut, "utf8")).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(output)).not.toContain("PRIVATE TASK TEXT");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("resumes a matching Harbor job, refreshes evidence, and preserves an overwritten receipt's lineage", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-resume-"));
    const providerSecret = "resume-provider-secret";
    try {
      const { runner, marker } = await createFakeHarborResumeRunner(tmp, 0, true, providerSecret);
      const outputPath = path.join(tmp, "jobs");
      const jobName = "omega-resume-success";
      const jobPath = path.join(outputPath, jobName);
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: runner,
        agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
        model: "openai/gpt-5",
        dataset: "terminal-bench@2.0",
        outputPath,
        jobName,
        nAttempts: 5,
        runnerEnv: ["OMEGA_RESUME_MODE=fixture"]
      });
      await writeHarborResumeJob(jobPath, manifest, false);
      const manifestPath = path.join(tmp, "manifest.json");
      const receiptOut = path.join(tmp, "receipt.json");
      const evidenceOut = path.join(tmp, "evidence.json");
      const feedbackOut = path.join(tmp, "feedback.json");
      const envFile = path.join(tmp, "resume.env");
      const previousReceipt = createTerminalBenchOfficialRunExecutionReceipt({
        manifest,
        startedAt: "2026-07-16T00:00:00.000Z",
        endedAt: "2026-07-16T00:00:02.000Z",
        exitCode: 7,
        expectedRunDir: jobPath,
        importAttempted: true
      });
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      await writeFile(receiptOut, `${JSON.stringify(previousReceipt, null, 2)}\n`, "utf8");
      await writeFile(envFile, `OPENAI_API_KEY=${providerSecret}\n`, "utf8");

      const { code, output } = await captureRunJson(() => benchOfficialResumeCommand([
        jobPath,
        "--manifest",
        manifestPath,
        "--receipt-out",
        receiptOut,
        "--runner-env-file",
        envFile,
        "--evidence-out",
        evidenceOut,
        "--feedback-out",
        feedbackOut,
        "--json"
      ]));

      expect(code).toBe(0);
      expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({
        args: ["job", "resume", "--job-path", jobPath],
        providerSecretLoaded: true
      });
      expect(output).toMatchObject({
        out: evidenceOut,
        feedbackOut,
        receiptOut,
        evidence: {
          runDir: jobPath,
          summary: {
            totalTrials: 1,
            resolvedTrials: 1,
            unresolvedTrials: 0
          }
        },
        receipt: {
          status: "succeeded",
          exitCode: 0,
          command: [runner, "job", "resume", "--job-path", jobPath],
          expectedRunDir: jobPath,
          evidencePath: evidenceOut,
          runnerEnvKeys: ["OMEGA_RESUME_MODE"],
          lineage: {
            rootReceiptId: previousReceipt.id,
            parentReceiptId: previousReceipt.id,
            ancestorReceiptIds: [previousReceipt.id],
            resumeDepth: 1
          },
          integrity: {
            importAttempted: true,
            imported: true
          },
          metadata: {
            command: "bench official-resume",
            envFileKeys: ["OPENAI_API_KEY"],
            resumedFromReceiptId: previousReceipt.id,
            previousReceiptPath: receiptOut,
            runnerExitCode: 0
          }
        }
      });
      expect(output.receipt.id).not.toBe(previousReceipt.id);
      expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({
        id: output.receipt.id,
        lineage: {
          ancestorReceiptIds: [previousReceipt.id]
        }
      });
      expect(JSON.parse(await readFile(feedbackOut, "utf8"))).toMatchObject({
        summary: {
          unresolvedOfficialTrials: 0
        }
      });
      expect(JSON.stringify(output)).not.toContain(providerSecret);
      expect(await readFile(receiptOut, "utf8")).not.toContain(providerSecret);
      expect(await readFile(evidenceOut, "utf8")).not.toContain(providerSecret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("re-imports failure feedback and advances receipt lineage after Harbor resume exits nonzero", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-resume-failed-"));
    const providerSecret = "failed-resume-provider-secret";
    try {
      const { runner } = await createFakeHarborResumeRunner(tmp, 7, false, providerSecret);
      const outputPath = path.join(tmp, "jobs");
      const jobName = "omega-resume-failed";
      const jobPath = path.join(outputPath, jobName);
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: runner,
        agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
        model: "openai/gpt-5",
        dataset: "terminal-bench@2.0",
        outputPath,
        jobName,
        nAttempts: 5
      });
      await writeHarborResumeJob(jobPath, manifest, false);
      const manifestPath = path.join(tmp, "manifest.json");
      const previousReceiptPath = path.join(tmp, "previous-receipt.json");
      const receiptOut = path.join(tmp, "resumed-receipt.json");
      const evidenceOut = path.join(tmp, "evidence.json");
      const feedbackOut = path.join(tmp, "feedback.json");
      const envFile = path.join(tmp, "resume.env");
      const previousReceipt = createTerminalBenchOfficialRunExecutionReceipt({
        manifest,
        startedAt: "2026-07-16T00:00:00.000Z",
        endedAt: "2026-07-16T00:00:02.000Z",
        exitCode: 7,
        expectedRunDir: jobPath
      });
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
      await writeFile(previousReceiptPath, JSON.stringify(previousReceipt), "utf8");
      await writeFile(envFile, `OPENAI_API_KEY=${providerSecret}\n`, "utf8");

      const { code, output } = await captureRunJson(() => benchOfficialResumeCommand([
        "--job-path",
        jobPath,
        "--manifest",
        manifestPath,
        "--previous-receipt",
        previousReceiptPath,
        "--receipt-out",
        receiptOut,
        "--runner-env-file",
        envFile,
        "--evidence-out",
        evidenceOut,
        "--feedback-out",
        feedbackOut,
        "--json"
      ]));

      expect(code).toBe(7);
      expect(output).toMatchObject({
        evidence: {
          summary: {
            resolvedTrials: 0,
            unresolvedTrials: 1
          }
        },
        officialFailureFeedback: {
          summary: {
            unresolvedOfficialTrials: 1
          },
          metadata: {
            command: "bench official-resume",
            runnerExitCode: 7,
            runnerStatus: "failed"
          }
        },
        receipt: {
          status: "failed",
          exitCode: 7,
          evidencePath: evidenceOut,
          lineage: {
            parentReceiptId: previousReceipt.id,
            ancestorReceiptIds: [previousReceipt.id]
          },
          integrity: {
            importAttempted: true,
            imported: true
          }
        }
      });
      expect(JSON.stringify(output)).not.toContain(providerSecret);
      expect(await readFile(receiptOut, "utf8")).not.toContain(providerSecret);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to resume a Harbor job that is already running", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-resume-running-"));
    try {
      const { runner, marker } = await createFakeHarborResumeRunner(tmp, 0, true, "unused-secret");
      const outputPath = path.join(tmp, "jobs");
      const jobName = "omega-resume-running";
      const jobPath = path.join(outputPath, jobName);
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: runner,
        agent: "oracle",
        dataset: "terminal-bench@2.0",
        outputPath,
        jobName,
        nAttempts: 1
      });
      await writeHarborResumeJob(jobPath, manifest, false, false);
      const manifestPath = path.join(tmp, "manifest.json");
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

      await expect(benchOfficialResumeCommand([
        jobPath,
        "--manifest",
        manifestPath,
        "--receipt-out",
        path.join(tmp, "receipt.json"),
        "--json"
      ])).rejects.toThrow(/already running/i);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed before spawning when the Harbor job config does not match the manifest", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-resume-mismatch-"));
    try {
      const { runner, marker } = await createFakeHarborResumeRunner(tmp, 0, true, "unused-secret");
      const outputPath = path.join(tmp, "jobs");
      const jobName = "omega-resume-mismatch";
      const jobPath = path.join(outputPath, jobName);
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: runner,
        agent: "oracle",
        dataset: "terminal-bench@2.0",
        outputPath,
        jobName,
        nAttempts: 5
      });
      await writeHarborResumeJob(jobPath, manifest, false);
      const configPath = path.join(jobPath, "config.json");
      const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      await writeFile(configPath, JSON.stringify({ ...config, job_name: "different-job" }), "utf8");
      const manifestPath = path.join(tmp, "manifest.json");
      const receiptOut = path.join(tmp, "receipt.json");
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

      await expect(benchOfficialResumeCommand([
        jobPath,
        "--manifest",
        manifestPath,
        "--receipt-out",
        receiptOut,
        "--json"
      ])).rejects.toThrow(/manifest\/job mismatch.*config\.job_name/i);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(receiptOut)).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps schedule planning on the shared official option parser", () => {
    expect(terminalBenchOfficialRunOptionsFromArgs([
      "--runner",
      "harbor",
      "--runner-launcher",
      "uvx",
      "--harbor-package",
      "harbor",
      "--dataset",
      "terminal-bench@2.0",
      "--agent",
      "omega-terminal-agent",
      "--model",
      "futureagi/omega-terminal",
      "--include-task-name",
      "task-a",
      "--n-attempts",
      "5"
    ])).toMatchObject({
      runner: "harbor",
      launcher: "uvx",
      harborPackage: "harbor",
      dataset: "terminal-bench@2.0",
      taskIds: ["task-a"],
      nAttempts: 5
    });
  });

  it("resolves the default Omega adapter path for shared official options from package cwd", () => {
    const options = terminalBenchOfficialRunOptionsFromArgs([
      "--runner",
      "harbor",
      "--runner-launcher",
      "uvx",
      "--omega-agent",
      "--model",
      "gpt-4o-mini",
      "--omega-code-worker-attempt-timeout-ms",
      "300000"
    ]);

    const pythonPath = options.runnerEnv
      ?.find((entry) => entry.startsWith("PYTHONPATH="))
      ?.slice("PYTHONPATH=".length);
    expect(pythonPath).toContain(`${path.sep}examples${path.sep}terminal-bench`);
    expect(pythonPath).not.toContain(`${path.sep}packages${path.sep}cli${path.sep}examples${path.sep}terminal-bench`);
    expect(options.agentKwargs).toEqual(expect.arrayContaining([
      "omega_code_worker_attempt_timeout_ms=300000"
    ]));
  });
});

describe("a stored key in a setup error", () => {
  it("is masked in the saved receipt and on stdout, and the printed receipt stays an object", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-official-run-stored-key-"));
    const key = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b";
    const savedHome = process.env.OMEGA_HOME;
    try {
      await writeFile(path.join(tmp, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: key } } }), { mode: 0o600 });
      process.env.OMEGA_HOME = tmp;
      const runner = await createFakeOfficialRunner(tmp, 0);
      // The key typed where the env file's name belongs: the setup error (ENOENT) quotes it.
      const missingEnvFile = path.join(tmp, `${key}.env`);
      const receiptOut = path.join(tmp, "setup-failed-receipt.json");
      const { code, output } = await captureRunJson(() => benchOfficialRunCommand([
        "--runner", "tb", "--tb", runner, "--agent", "oracle", "--dataset", "terminal-bench-core==0.1.1",
        "--output-path", path.join(tmp, "runs"), "--run-id", "omega-setup-failed-stored-key",
        "--runner-env-file", missingEnvFile, "--receipt-out", receiptOut, "--json"
      ]));
      expect(code).toBe(1);
      expect(output.receipt).toMatchObject({ protocol: "omega-terminal-bench-official-run-execution-receipt/v0", status: "failed" });
      expect(typeof output.runnerSetupError).toBe("string");
      // The whole printed answer and the whole saved receipt: the error, and the env file's path in metadata (r7 review).
      expect(JSON.stringify(output)).not.toContain(key);
      expect(output.receipt.metadata.envFilePath).toEqual(expect.any(String));
      expect(await readFile(receiptOut, "utf8")).not.toContain(key);
    } finally {
      if (savedHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = savedHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function captureRunJson(run: () => Promise<number>): Promise<{ readonly code: number; readonly output: any }> {
  const writes: string[] = [];
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  try {
    const code = await run();
    return { code, output: JSON.parse(writes.join("")) as any };
  } finally {
    writeSpy.mockRestore();
  }
}

async function writeHarborResumeJob(
  jobPath: string,
  manifest: TerminalBenchOfficialRunManifest,
  resolved: boolean,
  finished = true
): Promise<void> {
  const trialDir = path.join(jobPath, "task-a__trial");
  await mkdir(trialDir, { recursive: true });
  await writeFile(path.join(jobPath, "config.json"), JSON.stringify({
    job_name: manifest.jobName ?? manifest.runId,
    jobs_dir: manifest.outputPath,
    ...(manifest.nAttempts !== undefined ? { n_attempts: manifest.nAttempts } : {}),
    ...(manifest.nConcurrent !== undefined ? { n_concurrent_trials: manifest.nConcurrent } : {}),
    agents: [{
      ...(manifest.agent !== undefined ? { name: manifest.agent } : {}),
      ...(manifest.agentImportPath !== undefined ? { import_path: manifest.agentImportPath } : {}),
      ...(manifest.model !== undefined ? { model_name: manifest.model } : {})
    }],
    datasets: [{
      ...(manifest.datasetPath !== undefined ? { path: manifest.datasetPath } : {}),
      ...(manifest.datasetName !== undefined ? { name: manifest.datasetName } : {}),
      ...(manifest.datasetVersion !== undefined ? { version: manifest.datasetVersion } : {}),
      ...(manifest.taskIds.length > 0 ? { task_names: manifest.taskIds } : {}),
      ...(manifest.excludeTaskIds.length > 0 ? { exclude_task_names: manifest.excludeTaskIds } : {}),
      ...(manifest.nTasks !== undefined ? { n_tasks: manifest.nTasks } : {})
    }]
  }, null, 2), "utf8");
  await writeFile(path.join(jobPath, "result.json"), JSON.stringify({
    id: "harbor-resume-job-id",
    started_at: "2026-07-16T00:00:00.000Z",
    finished_at: finished ? "2026-07-16T00:01:00.000Z" : null,
    n_total_trials: 1,
    stats: {
      n_running_trials: finished ? 0 : 1,
      evals: {
        "omega__openai-gpt-5__terminal-bench": {
          pass_at_k: {}
        }
      }
    }
  }, null, 2), "utf8");
  await writeFile(path.join(trialDir, "result.json"), JSON.stringify({
    id: "harbor-resume-trial-id",
    task_name: "task-a",
    trial_name: "task-a__trial",
    verifier_result: { rewards: { reward: resolved ? 1 : 0 } },
    started_at: "2026-07-16T00:00:00.000Z",
    finished_at: "2026-07-16T00:01:00.000Z"
  }, null, 2), "utf8");
}

async function createFakeHarborResumeRunner(
  root: string,
  exitCode: number,
  resolvedAfterResume: boolean,
  providerSecret: string
): Promise<{ readonly runner: string; readonly marker: string }> {
  const runner = path.join(root, `fake-harbor-resume-${exitCode}.mjs`);
  const marker = path.join(root, `fake-harbor-resume-${exitCode}.marker.json`);
  await writeFile(
    runner,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const providerSecretLoaded = process.env.OPENAI_API_KEY === ${JSON.stringify(providerSecret)};
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ args, providerSecretLoaded }));
if (args[0] !== "job" || args[1] !== "resume" || valueAfter("--job-path") === undefined) {
  process.exit(97);
}

if (!providerSecretLoaded) {
  process.exit(98);
}
const jobPath = valueAfter("--job-path");
const trialDir = path.join(jobPath, "task-a__trial");
mkdirSync(trialDir, { recursive: true });
writeFileSync(path.join(trialDir, "result.json"), JSON.stringify({
  id: "harbor-resume-trial-id",
  task_name: "task-a",
  trial_name: "task-a__trial",
  verifier_result: { rewards: { reward: ${resolvedAfterResume ? 1 : 0} } },
  started_at: "2026-07-16T00:00:00.000Z",
  finished_at: "2026-07-16T00:02:00.000Z"
}, null, 2));
process.stdout.write(process.env.OPENAI_API_KEY ?? "");
process.stderr.write(process.env.OPENAI_API_KEY ?? "");
process.exit(${exitCode});
`,
    "utf8"
  );
  await chmod(runner, 0o755);
  return { runner, marker };
}

async function createDetachedHarborRunner(
  root: string
): Promise<{ readonly runner: string; readonly completionMarker: string }> {
  const runner = path.join(root, "fake-detached-harbor-runner.mjs");
  const worker = path.join(root, "fake-detached-harbor-worker.mjs");
  const completionMarker = path.join(root, "fake-detached-harbor.completed.json");
  await writeFile(
    worker,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const outputPath = valueAfter("--jobs-dir");
const jobName = valueAfter("--job-name");
if (!outputPath || !jobName) process.exit(97);
setTimeout(() => {
  const jobPath = path.join(outputPath, jobName);
  const trialName = "task-a__detached";
  const trialPath = path.join(jobPath, trialName);
  mkdirSync(trialPath, { recursive: true });
  writeFileSync(path.join(jobPath, "config.json"), JSON.stringify({
    job_name: jobName,
    jobs_dir: outputPath,
    n_attempts: 1,
    n_concurrent_trials: 1,
    agents: [{ import_path: "omega_tb_agent:OmegaTerminalBenchAgent", model_name: "gpt-5.6-terra" }],
    datasets: [{ name: "terminal-bench", version: "2.0", task_names: ["task-a"] }]
  }));
  writeFileSync(path.join(trialPath, "result.json"), JSON.stringify({
    id: "detached-trial-id",
    task_name: "task-a",
    trial_name: trialName,
    verifier_result: { rewards: { reward: 1 } },
    started_at: "2026-07-16T00:00:00.000Z",
    finished_at: "2026-07-16T00:00:01.000Z"
  }));
  writeFileSync(path.join(jobPath, "result.json"), JSON.stringify({
    id: "detached-job-id",
    started_at: "2026-07-16T00:00:00.000Z",
    finished_at: "2026-07-16T00:00:01.000Z",
    n_total_trials: 1,
    stats: { n_running_trials: 0, evals: { "omega__gpt-5.6-terra__terminal-bench": { pass_at_k: {} } } }
  }));
  writeFileSync(${JSON.stringify(completionMarker)}, JSON.stringify({ jobName, trialName, completed: true }));
}, 150);
`,
    "utf8"
  );
  await writeFile(
    runner,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(worker)}, ...process.argv.slice(2)], {
  detached: true,
  stdio: "ignore"
});
child.unref();
process.exit(0);
`,
    "utf8"
  );
  await chmod(worker, 0o755);
  await chmod(runner, 0o755);
  return { runner, completionMarker };
}

async function createFakeOfficialRunner(
  root: string,
  exitCode: number,
  requiredEnv: Record<string, string> = {},
  resolved = true,
  writeResults = true
): Promise<string> {
  const runner = path.join(root, `fake-official-runner-${exitCode}.mjs`);
  await writeFile(
    runner,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const requiredEnv = ${JSON.stringify(requiredEnv)};
for (const [name, value] of Object.entries(requiredEnv)) {
  if (process.env[name] !== value) {
    process.exit(98);
  }
}
const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const outputPath = valueAfter("--output-path") ?? valueAfter("--jobs-dir") ?? "runs";
const runId = valueAfter("--run-id") ?? valueAfter("--job-name") ?? "fake-run";
const runDir = path.join(outputPath, runId);
mkdirSync(runDir, { recursive: true });
if (${JSON.stringify(writeResults)}) {
writeFileSync(path.join(runDir, "run_metadata.json"), JSON.stringify({
  run_id: runId,
  dataset_name: "terminal-bench-core",
  dataset_version: "0.1.1",
  agent_name: "oracle"
}, null, 2));
writeFileSync(path.join(runDir, "results.json"), JSON.stringify({
  results: [
    { task_id: "task-a", trial_name: "trial-a", instruction: "PRIVATE TASK TEXT", is_resolved: ${JSON.stringify(resolved)}, failure_mode: ${JSON.stringify(resolved ? "none" : "test_assertion")} }
  ]
}, null, 2));
if (valueAfter("--jobs-dir") !== undefined) {
  const trialName = "task-a__fixture";
  const trialDir = path.join(runDir, trialName);
  mkdirSync(trialDir, { recursive: true });
  writeFileSync(path.join(trialDir, "result.json"), JSON.stringify({
    id: "fake-harbor-trial-id",
    task_name: "task-a",
    trial_name: trialName,
    verifier_result: { rewards: { reward: ${JSON.stringify(resolved ? 1 : 0)} } },
    started_at: "2026-07-16T00:00:00.000Z",
    finished_at: "2026-07-16T00:00:01.000Z"
  }, null, 2));
  writeFileSync(path.join(runDir, "result.json"), JSON.stringify({
    id: "fake-harbor-job-id",
    started_at: "2026-07-16T00:00:00.000Z",
    finished_at: "2026-07-16T00:00:01.000Z",
    n_total_trials: 1,
    stats: { n_running_trials: 0, evals: {} }
  }, null, 2));
}
}
process.exit(${exitCode});
`,
    "utf8"
  );
  await chmod(runner, 0o755);
  return runner;
}

function bridgeVerificationContent(verificationCommand: string): string {
  return `OMEGA_TB_VERIFICATION ${JSON.stringify({
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "verified",
    verificationCommand,
    verificationCommandExecuted: true,
    observedOutput: `${verificationCommand} exit code 0 with verifier output result=accepted and 12 lines checked`,
    assetGrounding: "README.md and tests/test_expected.py public verifier files were inspected",
    notStubReason: "actual implementation reads supplied fixtures and verifies concrete output behavior"
  })}\nDONE`;
}

function capturedHarborTerminalExec(command: string, observedOutput: string): Record<string, unknown> {
  return {
    name: "terminal.exec",
    ok: true,
    contentPreview: JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout: observedOutput,
      stderr: ""
    }),
    terminalExec: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
      commandPreview: command,
      exitCode: 0,
      timedOut: false
    }
  };
}

function retryPolicy(stoppedReason: string, focus: string): Record<string, unknown> {
  return {
    max_retries: 1,
    retry_max_turns: 12,
    retries_used: 1,
    plans: [
      {
        protocol: "omega-terminal-bench-bridge-retry-plan/v0",
        should_retry: true,
        attempt_ordinal: 0,
        next_attempt_ordinal: 1,
        max_retries: 1,
        max_turns: 12,
        focus
      },
      {
        protocol: "omega-terminal-bench-bridge-retry-plan/v0",
        should_retry: false,
        attempt_ordinal: 1,
        max_retries: 1,
        max_turns: 12,
        focus,
        stopped_reason: stoppedReason
      }
    ]
  };
}

function harborProofRepairResult(): TerminalBenchRepairRunResult {
  return {
    id: "tb_repair_asset_task",
    taskId: "asset-task",
    status: "passed",
    inheritedSteps: 0,
    startedAt: "2026-06-04T15:00:00.000Z",
    endedAt: "2026-06-04T15:01:00.000Z",
    durationMs: 60000,
    iterationsCompleted: 1,
    steps: [
      harborProofRepairStep("inspect-workspace", "inspect"),
      harborProofRepairStep("hypothesize-failure", "hypothesize"),
      harborProofRepairStep("minimal-edit", "edit"),
      harborProofRepairStep("narrow-test", "narrow-test"),
      harborProofRepairStep("full-validation", "full-test", "validation-passed")
    ],
    finalValidation: {
      taskId: "asset-task",
      passed: true,
      durationMs: 1000,
      command: "bash run-tests.sh",
      result: {
        exitCode: 0,
        stdout: "passed",
        stderr: "",
        timedOut: false
      },
      pristineGraded: true
    },
    integrity: {
      antiLeakChecksPassed: true,
      integrityFailed: false,
      pristineGraded: true,
      violations: []
    }
  };
}

function harborProofRepairStep(
  stepId: string,
  phase: TerminalBenchRepairRunResult["steps"][number]["phase"],
  status: TerminalBenchRepairRunResult["steps"][number]["status"] = "completed"
): TerminalBenchRepairRunResult["steps"][number] {
  return {
    iteration: 1,
    stepId,
    phase,
    title: stepId,
    status,
    durationMs: 10,
    outputPreview: `${phase} completed`,
    toolResults: [],
    runId: `run-${stepId}`,
    traceId: `trace-${stepId}`
  };
}
