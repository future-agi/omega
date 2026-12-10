import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  createDelegatedWorkSession,
  createOmegaCodeWorkerPrototypeProof,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaNoUiPrototypeReadinessFromArtifacts,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterReadiness,
  FileOmegaDelegatedWorkArtifactStore,
  FileOmegaRuntimeAdapterRegistry,
  SqliteAgentReleaseRegistry,
  SqliteOmegaDelegatedWorkArtifactStore,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  omegaNoUiPrototypeReadinessExpectedFingerprint
} from "@omega/core";
import { releaseCommand, type ReleaseCommandIo } from "./release-command.js";

describe("release CLI command", () => {
  it("--help on a subcommand prints help and runs nothing, writes nothing (F-053)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-help-"));
    try {
      const workerRunStore = path.join(tmp, ".omega/release-online-eval-worker-runs.json");
      const releaseStore = path.join(tmp, ".omega/releases.json");
      for (const args of [
        ["online-eval-worker", "--help", "--worker-run-store", workerRunStore, "--store", releaseStore],
        ["online-eval-worker", "-h", "--worker-run-store", workerRunStore, "--store", releaseStore],
        ["online-evals", "--help", "--store", releaseStore],
        ["create", "--help", "--store", releaseStore]
      ]) {
        const chunks: string[] = [];
        const io: ReleaseCommandIo = {
          stdout: {
            write(chunk: string): void {
              chunks.push(chunk);
            }
          },
          stdin: emptyStdin()
        };
        await expect(releaseCommand(args, io)).resolves.toBe(0);
        const output = chunks.join("");
        // The subcommand's own page (its usage and the flags it reads), not a run of it.
        expect(output.split("\n")[0], args.join(" ")).toMatch(new RegExp(`^omega release ${args[0]}(?: \\(also: [a-z, -]+\\))?$`, "u"));
        expect(output).toContain(`Flags ${args[0]} reads (a flag it does not read exits 2):`);
        expect(output).not.toMatch(/worker: completed/);
      }
      await expect(readFile(workerRunStore, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(releaseStore, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("the online-evals and online-eval-worker usage name --include-unpinned and explain pinning (F-053)", async () => {
    const chunks: string[] = [];
    const io: ReleaseCommandIo = {
      stdout: {
        write(chunk: string): void {
          chunks.push(chunk);
        }
      },
      stdin: emptyStdin()
    };
    await expect(releaseCommand(["help"], io)).resolves.toBe(0);
    const help = chunks.join("");
    // The usage lines stay byte-identical to family-inventories/release.ts (family-command-coverage
    // checks that); the flags are named in the note directly under them.
    const lines = help.split("\n");
    const workerIndex = lines.findIndex((line) => line.includes("omega release online-eval-worker ["));
    expect(workerIndex).toBeGreaterThan(0);
    expect(lines[workerIndex - 1]).toContain("omega release online-evals <releaseId>");
    const note = lines.slice(workerIndex + 1, workerIndex + 5).join("\n");
    expect(note).toContain("[--include-unpinned|--include-unpinned-agent-observations]");
    expect(note).toMatch(/online-evals and online-eval-worker also take/);
    expect(help).toMatch(/omega run does not pin runs to a release/);
  });

  // W-057: `release create` evaluates the spec's contract under --contract-policy (default
  // development). `--policy release` makes that result a required gate but does not change which
  // contract policy produced it, and the usage never named the flag.
  it("the create usage names --contract-policy, its values and its default (W-057)", async () => {
    const chunks: string[] = [];
    const io: ReleaseCommandIo = {
      stdout: {
        write(chunk: string): void {
          chunks.push(chunk);
        }
      },
      stdin: emptyStdin()
    };
    await expect(releaseCommand(["create", "--help"], io)).resolves.toBe(0);
    const lines = chunks.join("").split("\n");
    // The usage line itself stays byte-identical to family-inventories/release.ts (family-command-coverage
    // checks that); the flag is named in the indented note directly under it.
    const createIndex = lines.findIndex((line) => line.includes("omega release create --spec omega.agent.json ["));
    expect(createIndex).toBeGreaterThan(0);
    const noteLines: string[] = [];
    for (const line of lines.slice(createIndex + 1)) {
      if (!line.startsWith("      ")) break;
      noteLines.push(line);
    }
    const note = noteLines.join("\n");
    expect(note).toContain("[--contract-policy development|release|enterprise]");
    expect(note).toMatch(/default development/);
    expect(note).toMatch(/--policy/);
  });

  it("--policy release alone evaluates the contract under the development contract policy; --contract-policy release switches it (W-057)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-contract-policy-"));
    const specPath = path.join(tmp, "omega.agent.json");
    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_contract_policy",
        name: "Release CLI Contract Policy Agent",
        instructions: "Show which contract policy a release was evaluated under.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");

      const contractPolicyGate = (release: any): any =>
        (release.gates as any[]).find((gate) => gate.kind === "contract_policy");

      const defaulted = await runReleaseCommand([
        "create", "--spec", specPath, "--store", path.join(tmp, "a.json"), "--policy", "release", "--json"
      ]);
      expect(contractPolicyGate(defaulted.release)).toMatchObject({
        required: true,
        metadata: expect.objectContaining({ policyId: "development" })
      });

      const explicit = await runReleaseCommand([
        "create", "--spec", specPath, "--store", path.join(tmp, "b.json"), "--policy", "release",
        "--contract-policy", "release", "--json"
      ]);
      expect(contractPolicyGate(explicit.release)).toMatchObject({
        required: true,
        metadata: expect.objectContaining({ policyId: "release" })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not expose hosted deployment drift operations", async () => {
    const chunks: string[] = [];
    const io: ReleaseCommandIo = {
      stdout: {
        write(chunk: string): void {
          chunks.push(chunk);
        }
      },
      stdin: emptyStdin()
    };

    await expect(releaseCommand(["help"], io)).resolves.toBe(0);
    expect(chunks.join("")).not.toContain("deployment-drift");
    await expect(releaseCommand(["deployment-drift-worker"], io)).rejects.toThrow(
      "Unknown release command: deployment-drift-worker"
    );
  });

  // OMEGA-QA-055: every trust-repair application and rollback reported
  // status=blocked / passed=false in its payload and still exited 0, including
  // the approved execution, and no --check gate existed.
  it("exits nonzero when a trust-repair policy execution is blocked, and gates previews under --check", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-trust-gate-"));
    const releaseStore = path.join(tmp, "releases.json");
    const planPath = path.join(tmp, "plan.json");
    const applicationPath = path.join(tmp, "applied.json");

    try {
      // No release history at all: the planner honestly recommends nothing, so
      // every application and rollback below is blocked on its own evidence.
      const planExit = await runReleaseCommandExit([
        "a2a-trust-repair-policy-plan",
        "--store",
        releaseStore,
        "--base-policy",
        "release",
        "--min-rollbacks",
        "2",
        "--out",
        planPath,
        "--json"
      ]);
      expect(planExit.code).toBe(0);
      expect(planExit.json.plan.recommendations).toHaveLength(0);

      const preview = await runReleaseCommandExit([
        "a2a-trust-repair-policy-apply",
        "--plan",
        planPath,
        "--out",
        applicationPath,
        "--json"
      ]);
      expect(preview.json.application).toMatchObject({ status: "blocked", passed: false });
      // A preview that says "this would be blocked" did its job: still 0.
      expect(preview.code).toBe(0);

      // ...but --check turns it into a gate.
      const checkedPreview = await runReleaseCommandExit([
        "a2a-trust-repair-policy-apply",
        "--plan",
        planPath,
        "--check",
        "--json"
      ]);
      expect(checkedPreview.code).toBe(1);

      const unapproved = await runReleaseCommandExit([
        "a2a-trust-repair-policy-apply",
        "--plan",
        planPath,
        "--execute",
        "--json"
      ]);
      expect(unapproved.json.application).toMatchObject({ status: "blocked", passed: false });
      expect(unapproved.code).toBe(1);

      // Approval does not make a blocked execution succeed, and must not make it exit 0.
      const approved = await runReleaseCommandExit([
        "a2a-trust-repair-policy-apply",
        "--plan",
        planPath,
        "--execute",
        "--approved",
        "--approval-id",
        "qa-approval",
        "--approved-by",
        "qa-user",
        "--out",
        applicationPath,
        "--json"
      ]);
      expect(approved.json.application.passed).toBe(false);
      expect(approved.code).toBe(1);

      const rollbackPreview = await runReleaseCommandExit([
        "a2a-trust-repair-policy-rollback",
        "--application",
        applicationPath,
        "--json"
      ]);
      expect(rollbackPreview.json.rollback).toMatchObject({ passed: false });
      expect(rollbackPreview.code).toBe(0);
      expect((await runReleaseCommandExit([
        "a2a-trust-repair-policy-rollback",
        "--application",
        applicationPath,
        "--check",
        "--json"
      ])).code).toBe(1);

      const rollbackExecute = await runReleaseCommandExit([
        "a2a-trust-repair-policy-rollback",
        "--application",
        applicationPath,
        "--execute",
        "--approved",
        "--approval-id",
        "qa-approval",
        "--approved-by",
        "qa-user",
        "--json"
      ]);
      expect(rollbackExecute.json.rollback.passed).toBe(false);
      expect(rollbackExecute.code).toBe(1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps eval-result metadata so benchmark gates remain auditable", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-eval-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const evalPath = path.join(tmp, "terminal-bench.eval.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_eval",
        name: "Release CLI Eval Agent",
        instructions: "Solve terminal tasks.",
        model: "echo",
        sandbox: { mode: "local", root: "/workspace", network: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(evalPath, `${JSON.stringify({
        id: "terminal-bench-official-run",
        passed: true,
        score: 1,
        passedCases: 2,
        failedCases: 0,
        caseResults: [],
        metadata: {
          source: "terminal-bench-official",
          evidenceId: "tb_official_evidence_test",
          minAccuracy: 1,
          instructionsRedacted: true
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "release",
        "--contract-policy",
        "release",
        "--environment",
        "production",
        "--capture-prompt",
        "--eval-result",
        evalPath,
        "--json"
      ]);

      expect(created.release.status).toBe("review_required");
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: "eval_suite",
          id: "eval_terminal-bench-official-run",
          metadata: expect.objectContaining({
            source: "terminal-bench-official",
            evidenceId: "tb_official_evidence_test",
            instructionsRedacted: true
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("persists release create/list/get through a SQLite release store", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-sqlite-"));
    const releaseStore = path.join(tmp, "releases.sqlite");
    const specPath = path.join(tmp, "omega.agent.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_sqlite",
        name: "Release CLI SQLite Agent",
        instructions: "Ship release records through the durable registry.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--policy",
        "development",
        "--environment",
        "staging",
        "--json"
      ]);
      expect(created.release).toMatchObject({
        agentId: "agent_release_cli_sqlite",
        environment: "staging",
        status: "ready"
      });

      const listed = await runReleaseCommand(["list", "--store", releaseStore, "--agent-id", "agent_release_cli_sqlite", "--json"]);
      expect(listed).toMatchObject({
        store: releaseStore,
        count: 1
      });
      expect(listed.releases[0]).toMatchObject({ id: created.release.id, status: "ready" });

      const fetched = await runReleaseCommand(["get", created.release.id, "--store", releaseStore, "--json"]);
      expect(fetched.release.id).toBe(created.release.id);

      const registry = await SqliteAgentReleaseRegistry.open(releaseStore);
      try {
        await expect(registry.getRelease(created.release.id)).resolves.toMatchObject({
          id: created.release.id,
          agentId: "agent_release_cli_sqlite"
        });
      } finally {
        registry.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches self-improvement benchmark gate output as required release evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-self-improvement-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const evalPath = path.join(tmp, "agent.eval.json");
    const gatePath = path.join(tmp, "self-improvement.gate.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_self_improvement",
        name: "Release CLI Self Improvement Agent",
        instructions: "Improve on held-out tasks without leaking private data.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(evalPath, `${JSON.stringify({
        id: "ordinary-agent-eval",
        passed: true,
        score: 1,
        passedCases: 1,
        failedCases: 0,
        caseResults: []
      }, null, 2)}\n`, "utf8");
      await writeFile(gatePath, `${JSON.stringify({
        passed: true,
        evidenceId: "self_improvement_evidence_cli",
        reasons: [],
        evalResult: {
          id: "self-improvement-benchmark-cli-gate",
          name: "Self-improvement benchmark gate",
          passed: true,
          score: 1,
          passedCases: 1,
          failedCases: 0,
          caseResults: [],
          metadata: {
            source: "self-improvement-benchmark",
            benchmark: "self-improvement-benchmark",
            benchmarkId: "self-improvement-benchmark",
            evidenceId: "self_improvement_evidence_cli",
            taskId: "cli-self-improvement-smoke",
            datasetName: "cli-self-improvement-smoke",
            runKind: "self-improvement",
            benchmarkPrivate: true,
            instructionsRedacted: true,
            privateInputsRedacted: true,
            taskContentRedacted: true,
            antiLeakChecksPassed: true,
            generationCount: 2,
            resultGenerationCount: 2,
            totalTrials: 2,
            resolvedTrials: 2,
            unresolvedTrials: 0
          }
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--contract-policy",
        "development",
        "--environment",
        "production",
        "--eval-result",
        evalPath,
        "--eval-result",
        gatePath,
        "--require-benchmark-gate-pass",
        "--json"
      ]);

      expect(created.release.policy).toMatchObject({
        requireBenchmarkEvidence: true,
        requireBenchmarkGatePass: true
      });
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "eval", status: "passed" }),
        expect.objectContaining({
          id: "benchmark",
          required: true,
          status: "passed",
          evidenceIds: ["eval_self-improvement-benchmark-cli-gate"],
          metadata: expect.objectContaining({
            primaryLabel: "self-improvement benchmark",
            families: ["self-improvement-benchmark"],
            taskIds: ["cli-self-improvement-smoke"],
            totalTrials: 2,
            resolvedTrials: 2,
            ready: true
          })
        })
      ]));
      expect(created.scorecard).toMatchObject({
        evals: expect.objectContaining({ suites: 1, passed: 1, failed: 0 }),
        benchmark: expect.objectContaining({
          gates: 1,
          primaryLabel: "self-improvement benchmark",
          ready: true
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports runtime-session communication eval responses as release team evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-runtime-session-eval-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const runtimeSessionEvalPath = path.join(tmp, "runtime-session.communication-eval.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_runtime_session_eval",
        name: "Release CLI Runtime Session Eval Agent",
        instructions: "Ship only with runtime-session communication evidence.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(runtimeSessionEvalPath, `${JSON.stringify(runtimeSessionCommunicationEvalResponse("cli-runtime-session-eval"), null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--runtime-session-communication-eval",
        runtimeSessionEvalPath,
        "--json"
      ]);

      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "workflow_eval_cli-runtime-session-eval",
          kind: "workflow_eval_suite",
          passed: true,
          metadata: expect.objectContaining({
            protocol: "omega-runtime-session-communication-eval/v0",
            sessionId: "cli-runtime-session"
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports runtime-session communication proof receipts as release team evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-runtime-session-proof-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const runtimeSessionProofPath = path.join(tmp, "runtime-session.communication-proof.json");
    const workflowEvalResult = runtimeSessionCommunicationEvalResponse("cli-runtime-session-proof").workflowEvalResult;

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_runtime_session_proof",
        name: "Release CLI Runtime Session Proof Agent",
        instructions: "Ship only with runtime-session communication proof receipts.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(runtimeSessionProofPath, `${JSON.stringify(runtimeSessionCommunicationEvalProofReceipt(workflowEvalResult), null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--runtime-session-communication-eval",
        runtimeSessionProofPath,
        "--json"
      ]);

      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "workflow_eval_cli-runtime-session-proof",
          kind: "workflow_eval_suite",
          passed: true,
          metadata: expect.objectContaining({
            protocol: "omega-runtime-session-communication-eval/v0",
            sessionId: "cli-runtime-session"
          })
        })
      ]));

      const fetched = await runReleaseCommand(["get", created.release.id, "--store", releaseStore, "--json"]);
      expect(fetched.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "workflow_eval_cli-runtime-session-proof",
          kind: "workflow_eval_suite",
          metadata: expect.objectContaining({
            protocol: "omega-runtime-session-communication-eval/v0",
            sessionId: "cli-runtime-session",
            profileId: "runtime-session-communication"
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports delegated-work replay comparisons into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-delegated-work-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const comparisonPath = path.join(tmp, "subagent.replay-comparison.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_delegated_work",
        name: "Release CLI Delegated Work Agent",
        instructions: "Ship only when child-agent replay did not regress.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(comparisonPath, `${JSON.stringify(delegatedWorkReplayComparison("cli_subagent_baseline", "cli_subagent_candidate", {
        passed: true,
        regressed: false,
        improved: true,
        score: 1
      }), null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--subagent-replay-comparison",
        comparisonPath,
        "--require-subagent-replay-comparison-no-regression",
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.policy).toMatchObject({
        requireSubagentReplayComparisonEvidence: true,
        requireSubagentReplayComparisonNoRegression: true
      });
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work",
          status: "passed",
          required: true,
          evidenceIds: ["subagent_replay_comparison_cli_subagent_baseline_cli_subagent_candidate"]
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "subagent_replay_comparison_cli_subagent_baseline_cli_subagent_candidate",
          kind: "subagent_replay_comparison",
          passed: true,
          metadata: expect.objectContaining({
            protocol: "omega-subagent-session-replay-comparison/v0",
            baselineSessionId: "cli_subagent_baseline",
            candidateSessionId: "cli_subagent_candidate",
            regressed: false,
            criticalChanges: 0
          })
        })
      ]));
      expect(created.scorecard.delegatedWork).toMatchObject({
        comparisons: 1,
        passed: 1,
        failed: 0,
        regressed: 0,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports delegated-work artifact records from the local ledger into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-delegated-work-artifact-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const delegatedWorkStore = path.join(tmp, "delegated-work.sqlite");
    const specPath = path.join(tmp, "omega.agent.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_delegated_work_artifact",
        name: "Release CLI Delegated Work Artifact Agent",
        instructions: "Ship only when delegated workers left promotion-safe receipts.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      const session = createDelegatedWorkSession({
        sessionId: "cli-delegated-work-session",
        createdAt: "2026-06-01T06:00:00.000Z",
        updatedAt: "2026-06-01T06:03:00.000Z",
        status: "succeeded",
        objective: "Produce terminal-first delegated-work release evidence.",
        planId: "cli-delegated-work-plan",
        workItemId: "cli-delegated-work-item",
        runtime: {
          kind: "terminal_worker",
          profileId: "builder",
          metadata: {
            replayUri: "omega://subagent-sessions/cli-worker/replay"
          }
        },
        transcriptRefs: ["omega://subagent-sessions/cli-worker/replay"],
        proofReceiptRefs: ["proof:cli-delegated-work"],
        evidenceRefs: ["proof:cli-delegated-work"]
      });
      const record = await saveSqliteDelegatedWorkRecord(delegatedWorkStore, {
        id: "cli-delegated-work-record",
        artifact: session,
        source: "release-cli-test",
        tags: ["ship"]
      });

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--delegated-work-record-id",
        record.id,
        "--delegated-work-store",
        delegatedWorkStore,
        "--require-delegated-work-ready",
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.policy).toMatchObject({
        requireDelegatedWorkEvidence: true,
        requireDelegatedWorkReady: true
      });
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work",
          status: "passed",
          required: true,
          evidenceIds: ["delegated_work_artifact_cli-delegated-work-record"],
          metadata: expect.objectContaining({
            artifacts: 1,
            passedArtifacts: 1,
            blockedArtifacts: 0,
            ready: true,
            artifactKinds: ["delegated_work_session"],
            recordIds: ["cli-delegated-work-record"]
          })
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work_artifact_cli-delegated-work-record",
          kind: "delegated_work_artifact",
          passed: true,
          metadata: expect.objectContaining({
            recordId: "cli-delegated-work-record",
            artifactKind: "delegated_work_session",
            artifactId: "cli-delegated-work-session",
            planId: "cli-delegated-work-plan",
            workItemId: "cli-delegated-work-item"
          })
        })
      ]));
      expect(created.scorecard.delegatedWork).toMatchObject({
        artifacts: 1,
        passedArtifacts: 1,
        blockedArtifacts: 0,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports code-worker proof release-evidence wrappers into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-code-worker-proof-wrapper-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const proofReleaseEvidencePath = path.join(tmp, "code-worker-proof.release-evidence.json");
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-code-worker-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-code-worker-proof-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const proofRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "cli-code-worker-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof",
      tags: ["code-worker-proof", "no-ui-prototype"]
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord);

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_code_worker_proof_wrapper",
        name: "Release CLI Code Worker Proof Wrapper Agent",
        instructions: "Ship only when the no-UI code-worker proof wrapper is release-ready.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(proofReleaseEvidencePath, `${JSON.stringify({
        releaseEvidence,
        proofRecord,
        proofReleaseGate: {
          recordId: proofRecord.id,
          evidenceId: releaseEvidence.id,
          passed: true,
          command: `omega release create --spec ${specPath} --delegated-work-release-evidence ${proofReleaseEvidencePath} --require-delegated-work-ready`
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--delegated-work-release-evidence",
        proofReleaseEvidencePath,
        "--require-delegated-work-ready",
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work",
          status: "passed",
          required: true,
          evidenceIds: ["delegated_work_artifact_cli-code-worker-proof-record"],
          metadata: expect.objectContaining({
            artifacts: 1,
            passedArtifacts: 1,
            blockedArtifacts: 0,
            ready: true,
            artifactKinds: ["code_worker_prototype_proof"],
            recordIds: ["cli-code-worker-proof-record"]
          })
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work_artifact_cli-code-worker-proof-record",
          kind: "delegated_work_artifact",
          passed: true,
          metadata: expect.objectContaining({
            recordId: "cli-code-worker-proof-record",
            artifactKind: "code_worker_prototype_proof",
            artifactId: "cli-code-worker-proof",
            status: "passed",
            readinessStatus: "ready"
          })
        })
      ]));
      expect(created.scorecard.delegatedWork).toMatchObject({
        artifacts: 1,
        passedArtifacts: 1,
        blockedArtifacts: 0,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports no-UI prototype readiness packets into delegated-work release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-prototype-readiness-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "no-ui-prototype-readiness.json");
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-prototype-readiness-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const proofRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "cli-prototype-readiness-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof",
      tags: ["code-worker-proof", "no-ui-prototype"]
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord);
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "cli-prototype-readiness",
      generatedAt: "2026-06-04T12:05:00.000Z",
      codeWorkerProof: proof as any,
      proofReleaseEvidence: { releaseEvidence } as any
    });

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_prototype_readiness",
        name: "Release CLI Prototype Readiness Agent",
        instructions: "Ship only when the no-UI prototype readiness packet is ready.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(readiness, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-prototype-ready",
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.policy).toMatchObject({
        requireDelegatedWorkEvidence: true,
        requireDelegatedWorkReady: true
      });
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work",
          status: "passed",
          required: true,
          evidenceIds: ["delegated_work_artifact_cli-prototype-readiness-proof-record"],
          metadata: expect.objectContaining({
            artifacts: 1,
            passedArtifacts: 1,
            blockedArtifacts: 0,
            ready: true,
            artifactKinds: ["code_worker_prototype_proof"],
            recordIds: ["cli-prototype-readiness-proof-record"]
          })
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work_artifact_cli-prototype-readiness-proof-record",
          kind: "delegated_work_artifact",
          passed: true,
          metadata: expect.objectContaining({
            recordId: "cli-prototype-readiness-proof-record",
            artifactKind: "code_worker_prototype_proof",
            readinessStatus: "ready"
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when release creation requires strict no-UI prototype gates from a base-ready packet", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-strict-no-ui-prototype-readiness-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "base-ready-no-ui-prototype-readiness.json");
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-strict-no-ui-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-strict-no-ui-prototype-readiness-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({
      id: "cli-strict-no-ui-prototype-readiness-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof"
    }));
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "cli-strict-no-ui-prototype-readiness",
      generatedAt: "2026-06-04T12:05:00.000Z",
      codeWorkerProof: proof as any,
      proofReleaseEvidence: { releaseEvidence } as any
    });

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_strict_no_ui_prototype_readiness",
        name: "Release CLI Strict No UI Prototype Readiness Agent",
        instructions: "Ship only when the full strict no-UI prototype gate set passes.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(readiness, null, 2)}\n`, "utf8");

      await expect(runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-no-ui-prototype-ready",
        "--json"
      ])).rejects.toThrow("benchmark_readiness: Missing benchmark readiness dashboard.");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("posts no-UI prototype readiness packets to hosted release creation", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-hosted-prototype-readiness-"));
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "no-ui-prototype-readiness.json");
    const apiKeyEnv = "OMEGA_TEST_RELEASE_SERVER_API_KEY";
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-hosted-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: "http://omega.test/delegated-work-artifacts",
      mailboxStorePath: "http://omega.test/agent-mailboxes",
      sessionId: "cli-hosted-prototype-readiness-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const proofRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "cli-hosted-prototype-readiness-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof",
      tags: ["code-worker-proof", "no-ui-prototype"]
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(proofRecord);
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "cli-hosted-prototype-readiness",
      generatedAt: "2026-06-04T12:05:00.000Z",
      codeWorkerProof: proof as any,
      proofReleaseEvidence: { releaseEvidence } as any
    });

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_hosted_prototype_readiness",
        name: "Release CLI Hosted Prototype Readiness Agent",
        instructions: "Create the release through the hosted control plane.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(readiness, null, 2)}\n`, "utf8");

      const requests: Array<{ readonly url: string; readonly body: any; readonly headers: Headers }> = [];
      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--release-server",
        "http://omega.test/",
        "--release-server-api-key-env",
        apiKeyEnv,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-prototype-ready",
        "--json"
      ], {
        env: { [apiKeyEnv]: "hosted-release-token" },
        fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const headers = new Headers(init?.headers);
          requests.push({
            url,
            headers,
            body: JSON.parse(String(init?.body))
          });
          return new Response(JSON.stringify({
            release: {
              id: "hosted-prototype-release",
              status: "ready",
              policy: {
                requireDelegatedWorkEvidence: true,
                requireDelegatedWorkReady: true
              },
              gates: [{
                id: "delegated_work",
                status: "passed",
                required: true,
                evidenceIds: [releaseEvidence.id]
              }]
            },
            summary: {
              id: "hosted-prototype-release",
              status: "ready"
            },
            text: "Hosted prototype release ready."
          }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
      });

      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe("http://omega.test/releases");
      expect(requests[0]!.headers.get("authorization")).toBe("Bearer hosted-release-token");
      expect(requests[0]!.body).toMatchObject({
        agent: {
          id: "agent_release_cli_hosted_prototype_readiness"
        },
        releasePolicy: {
          requireDelegatedWorkEvidence: true,
          requireDelegatedWorkReady: true
        },
        requirePrototypeReady: true,
        prototypeReadiness: {
          protocol: "omega-no-ui-prototype-readiness/v0",
          readinessId: "cli-hosted-prototype-readiness",
          ready: true,
          proofReleaseEvidence: {
            releaseEvidence: expect.objectContaining({
              id: releaseEvidence.id,
              kind: "delegated_work_artifact"
            })
          }
        }
      });
      expect(requests[0]!.body.delegatedWorkArtifactEvidence).toBeUndefined();
      expect(created).toMatchObject({
        server: "http://omega.test",
        release: {
          id: "hosted-prototype-release",
          status: "ready"
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when required no-UI prototype readiness is blocked", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-prototype-readiness-blocked-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "blocked-no-ui-prototype-readiness.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_blocked_prototype_readiness",
        name: "Release CLI Blocked Prototype Readiness Agent",
        instructions: "Do not ship blocked no-UI prototype packets.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(createOmegaNoUiPrototypeReadinessFromArtifacts({
        readinessId: "blocked-prototype-readiness",
        requireBenchmarkReady: true
      }), null, 2)}\n`, "utf8");

      await expect(runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-prototype-ready",
        "--json"
      ])).rejects.toThrow("Prototype readiness is not ready");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when required no-UI prototype readiness release evidence is inconsistent", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-prototype-readiness-inconsistent-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "inconsistent-no-ui-prototype-readiness.json");
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-expected-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-prototype-readiness-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const matchingEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({
      id: "cli-expected-prototype-readiness-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof"
    }));
    const otherProof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-other-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:01:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-prototype-readiness-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const otherEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({
      id: "cli-other-prototype-readiness-proof-record",
      artifact: otherProof,
      source: "omega-cli:code-worker-proof"
    }));
    const readiness = {
      ...createOmegaNoUiPrototypeReadinessFromArtifacts({
        readinessId: "cli-inconsistent-prototype-readiness",
        generatedAt: "2026-06-04T12:05:00.000Z",
        codeWorkerProof: proof as any,
        proofReleaseEvidence: { releaseEvidence: matchingEvidence } as any
      }),
      proofReleaseEvidence: { releaseEvidence: otherEvidence }
    };

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_inconsistent_prototype_readiness",
        name: "Release CLI Inconsistent Prototype Readiness Agent",
        instructions: "Do not ship inconsistent no-UI prototype packets.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(readiness, null, 2)}\n`, "utf8");

      await expect(runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-prototype-ready",
        "--json"
      ])).rejects.toThrow("Prototype readiness evidence is inconsistent");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when required no-UI prototype readiness no longer matches embedded proof semantics", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-prototype-readiness-semantic-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "semantic-no-ui-prototype-readiness.json");
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-semantic-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-prototype-readiness-semantic-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({
      id: "cli-semantic-prototype-readiness-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof"
    }));
    const blockedProof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-semantic-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:01:00.000Z",
      status: "blocked",
      passed: false,
      readinessStatus: "blocked",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-prototype-readiness-semantic-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: false,
        evalPassed: false,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      },
      blockers: ["Missing session eval."]
    });
    const forged = {
      ...createOmegaNoUiPrototypeReadinessFromArtifacts({
        readinessId: "cli-semantic-prototype-readiness",
        generatedAt: "2026-06-04T12:05:00.000Z",
        codeWorkerProof: proof as any,
        proofReleaseEvidence: { releaseEvidence } as any
      }),
      codeWorkerProof: blockedProof as any
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged as any)
    };

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_semantic_prototype_readiness",
        name: "Release CLI Semantic Prototype Readiness Agent",
        instructions: "Do not ship forged no-UI prototype readiness packets.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(fingerprintValid, null, 2)}\n`, "utf8");

      await expect(runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-prototype-ready",
        "--json"
      ])).rejects.toThrow("code_worker_proof: Code-worker proof is present but not passed and ready.");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when required no-UI prototype benchmark readiness omits bridge proof coverage", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-prototype-readiness-benchmark-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "benchmark-no-ui-prototype-readiness.json");
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-benchmark-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-prototype-readiness-benchmark-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({
      id: "cli-benchmark-prototype-readiness-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof"
    }));
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "cli-benchmark-prototype-readiness",
      generatedAt: "2026-06-04T12:05:00.000Z",
      codeWorkerProof: proof as any,
      proofReleaseEvidence: { releaseEvidence } as any,
      benchmarkDashboard: releaseReadyBenchmarkDashboard("cli-benchmark-dashboard", false) as any,
      benchmarkTop5PriorityPlan: releaseReadyBenchmarkTop5PriorityPlan("cli-benchmark-dashboard") as any,
      requireBenchmarkReady: true
    });

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_benchmark_prototype_readiness",
        name: "Release CLI Benchmark Prototype Readiness Agent",
        instructions: "Do not ship no-UI benchmark readiness without bridge proof coverage.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(readiness, null, 2)}\n`, "utf8");

      await expect(runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-prototype-ready",
        "--json"
      ])).rejects.toThrow("missing bridge-verification proof summary");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when a no-UI prototype readiness packet declares the code-worker proof optional", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-prototype-readiness-optional-proof-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const readinessPath = path.join(tmp, "optional-proof-no-ui-prototype-readiness.json");
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "cli-optional-proof-prototype-readiness-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: tmp,
      storePath: path.join(tmp, "delegated-work.json"),
      mailboxStorePath: path.join(tmp, "agent-mailboxes.json"),
      sessionId: "cli-prototype-readiness-optional-proof-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const releaseEvidence = agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({
      id: "cli-optional-proof-prototype-readiness-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof"
    }));
    const readiness = createOmegaNoUiPrototypeReadinessFromArtifacts({
      readinessId: "cli-optional-proof-prototype-readiness",
      generatedAt: "2026-06-04T12:05:00.000Z",
      codeWorkerProof: proof as any,
      proofReleaseEvidence: { releaseEvidence } as any
    });
    const { codeWorkerProof: _omittedCodeWorkerProof, ...readinessWithoutProof } = readiness;
    const forged = {
      ...readinessWithoutProof,
      gates: readiness.gates.map((gate) =>
        gate.id === "code_worker_proof"
          ? { ...gate, required: false, status: "not_required" as const, summary: "Forged optional code-worker proof." }
          : gate
      )
    };
    const fingerprintValid = {
      ...forged,
      fingerprint: omegaNoUiPrototypeReadinessExpectedFingerprint(forged as any)
    };

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_optional_proof_prototype_readiness",
        name: "Release CLI Optional Proof Prototype Readiness Agent",
        instructions: "Do not ship no-UI prototype packets that omit the code-worker proof.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(readinessPath, `${JSON.stringify(fingerprintValid, null, 2)}\n`, "utf8");

      await expect(runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--prototype-readiness",
        readinessPath,
        "--require-prototype-ready",
        "--json"
      ])).rejects.toThrow("code_worker_proof: Missing omega-code-worker-prototype-proof/v0 readiness proof.");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports hosted delegated-work proof records into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-hosted-delegated-work-artifact-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const apiKeyEnv = "OMEGA_TEST_RELEASE_DELEGATED_WORK_API_KEY";
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "hosted-code-worker-release-proof",
      generatedAt: "2026-06-04T12:00:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: "/workspace/omega",
      storePath: "http://omega.test/delegated-work-artifacts",
      mailboxStorePath: "http://omega.test/agent-mailboxes",
      sessionId: "hosted-code-worker-proof-session",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      }
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "hosted-code-worker-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof"
    });

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_hosted_code_worker_proof",
        name: "Release CLI Hosted Code Worker Proof Agent",
        instructions: "Ship only when hosted no-UI code-worker proof is ready.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");

      const requestedUrls: string[] = [];
      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--delegated-work-record-id",
        record.id,
        "--delegated-work-server",
        "http://omega.test/",
        "--delegated-work-server-api-key-env",
        apiKeyEnv,
        "--require-delegated-work-ready",
        "--json"
      ], {
        env: { [apiKeyEnv]: "hosted-release-token" },
        fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          requestedUrls.push(url);
          expect(init?.headers).toMatchObject({
            authorization: "Bearer hosted-release-token"
          });
          if (url === "http://omega.test/delegated-work-artifacts/hosted-code-worker-proof-record") {
            return new Response(JSON.stringify({ delegatedWorkArtifact: record }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response(JSON.stringify({ error: "not_found" }), {
            status: 404,
            headers: { "content-type": "application/json" }
          });
        }
      });

      expect(requestedUrls).toEqual(["http://omega.test/delegated-work-artifacts/hosted-code-worker-proof-record"]);
      expect(created.release.status).toBe("ready");
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work",
          status: "passed",
          required: true,
          evidenceIds: ["delegated_work_artifact_hosted-code-worker-proof-record"],
          metadata: expect.objectContaining({
            artifacts: 1,
            passedArtifacts: 1,
            ready: true,
            artifactKinds: ["code_worker_prototype_proof"],
            recordIds: ["hosted-code-worker-proof-record"]
          })
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "delegated_work_artifact_hosted-code-worker-proof-record",
          kind: "delegated_work_artifact",
          passed: true,
          metadata: expect.objectContaining({
            recordId: "hosted-code-worker-proof-record",
            artifactKind: "code_worker_prototype_proof",
            artifactId: "hosted-code-worker-release-proof",
            readinessStatus: "ready",
            sessionId: "hosted-code-worker-proof-session"
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports agent orchestration receipts into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-orchestration-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const receiptPath = path.join(tmp, "agent-orchestration.receipt.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_orchestration",
        name: "Release CLI Orchestration Agent",
        instructions: "Ship only after native agent orchestration closes.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(receiptPath, `${JSON.stringify(agentOrchestrationReceipt("runtime-session-orchestration-receipt-cli"), null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--agent-orchestration-receipt",
        receiptPath,
        "--require-agent-orchestration-receipt-ready",
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.policy).toMatchObject({
        requireAgentOrchestrationReceiptEvidence: true,
        requireAgentOrchestrationReceiptReady: true
      });
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "agent_orchestration_receipt",
          status: "passed",
          required: true,
          evidenceIds: ["agent_orchestration_receipt_runtime-session-orchestration-receipt-cli"]
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "agent_orchestration_receipt_runtime-session-orchestration-receipt-cli",
          kind: "agent_orchestration_receipt",
          passed: true,
          metadata: expect.objectContaining({
            protocol: "omega-agent-orchestration-receipt/v0",
            receiptId: "runtime-session-orchestration-receipt-cli",
            planId: "agent-orchestration-plan-cli",
            completedWorkItems: 1,
            reviewedWorkItems: 1,
            mergedWorkItems: 1,
            consolidatedWorkItems: 1,
            blockers: 0
          })
        })
      ]));
      expect(created.scorecard.multiAgent).toMatchObject({
        agentOrchestrationReceipts: 1,
        readyAgentOrchestrationReceipts: 1,
        blockedAgentOrchestrationReceipts: 0,
        agentOrchestrationCompletedWorkItems: 1,
        agentOrchestrationReviewedWorkItems: 1,
        agentOrchestrationMergedWorkItems: 1,
        agentOrchestrationConsolidatedWorkItems: 1
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches realtime provider conformance evidence to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-realtime-provider-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const conformancePath = path.join(tmp, "realtime.provider.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_realtime_provider",
        name: "Release CLI Realtime Provider Agent",
        instructions: "Ship only with realtime provider evidence.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(conformancePath, `${JSON.stringify({
        id: "realtime_provider_conformance_cli_web_provider",
        kind: "realtime_provider_conformance",
        status: "passed",
        passed: true,
        score: 1,
        summary: "CLI web provider conformance passed.",
        metadata: {
          adapterId: "omega-web-provider",
          providerId: "omega-web-provider",
          protocols: ["webrtc", "data-channel"],
          runtimes: ["browser", "server"],
          gates: 9,
          passedGates: 9,
          failedGates: 0,
          statsSamples: 2,
          interruptSinks: 1
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--realtime-provider-conformance",
        conformancePath,
        "--require-realtime-provider-ready",
        "--json"
      ]);

      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "realtime_provider",
          status: "passed",
          required: true,
          evidenceIds: ["realtime_provider_conformance_cli_web_provider"]
        })
      ]));
      expect(created.scorecard.realtimeProvider).toMatchObject({
        reports: 1,
        providers: 1,
        failed: 0,
        statsSamples: 2,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports realtime provider proof receipts into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-realtime-provider-proof-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const proofPath = path.join(tmp, "realtime.provider.proof.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_realtime_provider_proof",
        name: "Release CLI Realtime Provider Proof Agent",
        instructions: "Ship only with realtime provider proof.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(proofPath, `${JSON.stringify({
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        generatedAt: "2026-05-31T00:03:00.000Z",
        surface: "realtime-provider-kit",
        subject: {
          kind: "realtime_provider_conformance",
          id: "realtime-web-provider",
          ref: "realtime_provider_conformance_cli_web_proof"
        },
        checks: [{
          id: "stats_and_interrupts",
          status: "passed",
          assertions: ["Realtime provider stats and interrupt sinks are bound."],
          summary: "Realtime provider evidence"
        }],
        metrics: {
          adapterId: "omega-web-provider",
          providerId: "omega-web-provider",
          package: "@omega/realtime-web-provider",
          protocols: ["webrtc", "data-channel"],
          runtimes: ["browser", "server"],
          capabilities: ["audio", "video", "data-channel", "interrupts", "transport-stats"],
          gates: 9,
          passedGates: 9,
          failedGates: 0,
          warningGates: 0,
          skippedGates: 0,
          mediaSources: 2,
          statsPollers: 1,
          interruptSinks: 1,
          statsSamples: 3
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--realtime-provider-conformance",
        proofPath,
        "--require-realtime-provider-ready",
        "--json"
      ]);

      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "realtime_provider",
          status: "passed",
          required: true,
          evidenceIds: ["realtime_provider_conformance_cli_web_proof"]
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "realtime_provider_conformance_cli_web_proof",
          kind: "realtime_provider_conformance",
          metadata: expect.objectContaining({
            proofReceiptProtocol: "omega-evidence-proof/v0",
            statsSamples: 3,
            interruptSinks: 1
          })
        })
      ]));
      expect(created.scorecard.realtimeProvider).toMatchObject({
        reports: 1,
        providers: 1,
        statsSamples: 3,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports robotics provider kit proof receipts into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-robotics-provider-proof-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const proofPath = path.join(tmp, "robotics.provider.kit.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_robotics_provider_proof",
        name: "Release CLI Robotics Provider Proof Agent",
        instructions: "Ship only with robotics provider proof.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(proofPath, `${JSON.stringify({
        protocol: "omega-robotics-adapter-kit/v0",
        adapterId: "warehouse-arm-ros2",
        providerId: "ros2",
        status: "passed",
        ready: true,
        proofReceipt: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          generatedAt: "2026-05-31T00:05:00.000Z",
          surface: "robotics-adapter-conformance",
          subject: {
            kind: "robotics_provider_conformance",
            id: "warehouse-arm-ros2",
            ref: "robotics_provider_conformance_cli_warehouse_arm"
          },
          checks: [{
            id: "emergency_stop_probe",
            status: "passed",
            assertions: ["Robotics provider can execute an emergency-stop probe."],
            summary: "Emergency-stop probe evidence"
          }],
          metrics: {
            adapterId: "warehouse-arm-ros2",
            providerId: "ros2",
            robotId: "warehouse-arm-1",
            package: "@omega/robotics-ros2-provider",
            adapterFamily: "ros2",
            protocols: ["ros2", "dds"],
            gates: 12,
            passedGates: 12,
            failedGates: 0,
            warningGates: 0,
            skippedGates: 0,
            smokeResults: 4,
            sensorProbes: 1,
            serviceProbes: 1,
            actionProbes: 1,
            emergencyStopProbes: 1,
            transportFamily: "continuous_duplex",
            transportProtocol: "ros2"
          }
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--robotics-provider-conformance",
        proofPath,
        "--require-robotics-provider-ready",
        "--json"
      ]);

      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "robotics_provider",
          status: "passed",
          required: true,
          evidenceIds: ["robotics_provider_conformance_cli_warehouse_arm"]
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "robotics_provider_conformance_cli_warehouse_arm",
          kind: "robotics_provider_conformance",
          metadata: expect.objectContaining({
            proofReceiptProtocol: "omega-evidence-proof/v0",
            providerId: "ros2",
            robotId: "warehouse-arm-1",
            smokeResults: 4,
            emergencyStopProbes: 1
          })
        })
      ]));
      expect(created.scorecard.roboticsProvider).toMatchObject({
        reports: 1,
        providers: 1,
        providerIds: ["ros2"],
        robotIds: ["warehouse-arm-1"],
        failed: 0,
        smokeResults: 4,
        emergencyStopProbes: 1,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports model provider smoke proof receipts into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-model-provider-proof-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const proofPath = path.join(tmp, "model.provider.proof.json");
    const generatedAt = new Date(Date.now() - 1000).toISOString();

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_model_provider_proof",
        name: "Release CLI Model Provider Proof Agent",
        instructions: "Ship only with live model provider smoke proof.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(proofPath, `${JSON.stringify({
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        generatedAt,
        surface: "model-provider-smoke",
        subject: {
          kind: "model_provider_smoke",
          id: "gateway.smoke",
          ref: "model_provider_smoke_cli_gateway_live",
          metadata: {
            providerId: "gateway",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-mini",
            live: true
          }
        },
        checks: [{
          id: "model_provider_generate_completed",
          status: "passed",
          assertions: ["Provider gateway returned from generate()."],
          summary: "Model provider generate completed"
        }],
        metrics: {
          durationMs: 1506,
          responseContentLength: 19,
          responsePreview: "omega live smoke ok",
          challengeBound: true,
          challengePassed: true,
          challengeId: "mpsc_cli_gateway_live"
        },
        metadata: {
          providerId: "gateway",
          providerKind: "chat-completions-compatible",
          providerModel: "frontier-mini",
          credentialRef: "OMEGA_MODEL_API_KEY",
          live: true
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--model-provider-smoke",
        proofPath,
        "--require-model-provider-smoke-ready",
        "--require-model-provider-smoke-challenge",
        "--model-provider-smoke-max-age-ms",
        "3600000",
        "--json"
      ]);

      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "model_provider",
          status: "passed",
          required: true,
          evidenceIds: ["model_provider_smoke_cli_gateway_live"]
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "model_provider_smoke_cli_gateway_live",
          kind: "model_provider_smoke",
          metadata: expect.objectContaining({
            proofReceiptProtocol: "omega-evidence-proof/v0",
            providerId: "gateway",
            providerModel: "frontier-mini",
            credentialRef: "OMEGA_MODEL_API_KEY",
            live: true,
            challengeBound: true,
            challengePassed: true,
            durationMs: 1506
          })
        })
      ]));
      expect(created.scorecard.modelProvider).toMatchObject({
        smokes: 1,
        providers: 1,
        passed: 1,
        failed: 0,
        live: 1,
        livePassed: 1,
        challengeBound: 1,
        challengeLivePassed: 1,
        fresh: 1,
        freshLivePassed: 1,
        stale: 0,
        freshnessMaxAgeMs: 3600000,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports live proof suites into release provider gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-live-proof-suite-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const suitePath = path.join(tmp, "live-smoke.suite.json");
    const generatedAt = new Date(Date.now() - 1000).toISOString();

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_live_proof_suite",
        name: "Release CLI Live Proof Suite Agent",
        instructions: "Ship only with aggregate live proof.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(suitePath, `${JSON.stringify({
        suite: {
          protocol: "omega-live-proof-suite/v0",
          id: "cli-live-proof-suite",
          generatedAt,
          status: "passed",
          checks: [{
            id: "primary-model",
            kind: "model_provider_smoke",
            label: "Gateway model route",
            required: true,
            status: "passed",
            credentialRefs: ["OMEGA_MODEL_API_KEY"],
            receipt: {
              protocol: "omega-evidence-proof/v0",
              status: "passed",
              generatedAt,
              surface: "model-provider-smoke",
              subject: {
                kind: "model_provider_smoke",
                id: "gateway.smoke",
                ref: "model_provider_smoke_cli_suite_gateway_live",
                metadata: {
                  providerId: "gateway",
                  providerKind: "chat-completions-compatible",
                  providerModel: "frontier-mini",
                  live: true
                }
              },
              checks: [{
                id: "model_provider_generate_completed",
                status: "passed",
                assertions: ["Provider gateway returned from generate()."],
                summary: "Model provider generate completed"
              }],
              metrics: {
                durationMs: 1300,
                responseContentLength: 41,
                challengeBound: true,
                challengePassed: true,
                challengeId: "mpsc_cli_suite_gateway_live"
              },
              metadata: {
                providerId: "gateway",
                providerKind: "chat-completions-compatible",
                providerModel: "frontier-mini",
                credentialRef: "OMEGA_MODEL_API_KEY",
                live: true
              }
            },
            summary: "Gateway model route produced model-provider-smoke proof with status passed."
          }],
          receipt: {
            protocol: "omega-evidence-proof/v0",
            status: "passed",
            generatedAt,
            surface: "live-proof-suite",
            subject: {
              kind: "live_proof_suite",
              id: "cli-live-proof-suite"
            },
            checks: [{
              id: "live_proof_primary-model",
              status: "passed",
              assertions: ["Gateway model route produced model-provider-smoke proof with status passed."]
            }]
          },
          summary: {
            checks: 1,
            passedChecks: 1,
            skippedRequiredChecks: 0
          }
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--live-proof-suite",
        suitePath,
        "--require-model-provider-smoke-ready",
        "--require-model-provider-smoke-challenge",
        "--model-provider-smoke-max-age-ms",
        "3600000",
        "--json"
      ]);

      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "model_provider",
          status: "passed",
          required: true,
          evidenceIds: ["model_provider_smoke_cli_suite_gateway_live"]
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "model_provider_smoke_cli_suite_gateway_live",
          kind: "model_provider_smoke",
          metadata: expect.objectContaining({
            liveProofSuiteId: "cli-live-proof-suite",
            liveProofSuiteCheckId: "primary-model",
            challengePassed: true,
            live: true
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects malformed model provider freshness window flags", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-model-provider-window-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_model_provider_window",
        name: "Release CLI Model Provider Window Agent",
        instructions: "Reject malformed freshness windows.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");

      await expect(runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--model-provider-smoke-max-age-ms",
        "3600000ms",
        "--json"
      ])).rejects.toThrow(/Expected integer/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports workflow runtime provider proof receipts into release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-workflow-provider-proof-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const proofPath = path.join(tmp, "workflow.provider.proof.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_workflow_provider",
        name: "Release CLI Workflow Provider Agent",
        instructions: "Ship only with workflow runtime provider evidence.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(proofPath, `${JSON.stringify({
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        generatedAt: "2026-05-31T00:02:00.000Z",
        surface: "workflow-runtime-provider-kit",
        subject: {
          kind: "workflow_runtime_provider_conformance",
          id: "workflow-graph-provider",
          ref: "workflow_runtime_provider_conformance_cli_graph"
        },
        checks: [{
          id: "resume_checkpoint_evidence",
          status: "passed",
          assertions: ["Workflow runtime resume will use checkpoint checkpoint_1."],
          summary: "Checkpoint evidence"
        }],
        metrics: {
          adapterId: "omega-graph-runtime",
          providerId: "workflow-graph",
          package: "@omega/workflow-graph-provider",
          protocols: ["omega", "a2a", "webhook"],
          modalities: ["text", "event", "file"],
          capabilities: ["workflow_run", "workflow_resume", "checkpoint"],
          gates: 11,
          passedGates: 11,
          failedGates: 0,
          warningGates: 0,
          skippedGates: 0,
          registryPayloadValidated: true,
          invocationRecords: 4,
          invocationStatus: "waiting",
          pollStatus: "waiting",
          resumeStatus: "succeeded",
          resumePollStatus: "succeeded"
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--workflow-runtime-provider-conformance",
        proofPath,
        "--require-workflow-runtime-provider-ready",
        "--json"
      ]);

      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "workflow_runtime_provider",
          status: "passed",
          required: true,
          evidenceIds: ["workflow_runtime_provider_conformance_cli_graph"]
        })
      ]));
      expect(created.scorecard.workflowRuntimeProvider).toMatchObject({
        reports: 1,
        providers: 1,
        failed: 0,
        registryPayloadValidated: 1,
        invocationRecords: 4,
        ready: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches latest runtime-adapter readiness to deployment target release evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-runtime-adapter-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const runtimeAdapterStore = path.join(tmp, "runtime-adapters.json");
    const specPath = path.join(tmp, "omega.agent.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_runtime_adapter",
        name: "Release CLI Runtime Adapter Agent",
        instructions: "Ship only when runtime bridge evidence is attached.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      const manifest = createOmegaRuntimeAdapterManifest({
        id: "runtime_peer",
        name: "Runtime Peer",
        kind: "workflow_runtime",
        endpoint: "https://runtime.example.invalid/run",
        runtimeProtocols: ["a2a", "mcp"],
        capabilities: ["agent_run", "workflow_run", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding", "rollback"],
        requiredCredentialRefs: ["credential:runtime-peer"],
        requiredSecretRefs: ["secret:runtime-peer-token"],
        policyRefs: ["policy:runtime-adapter-review"]
      });
      const readiness = createOmegaRuntimeAdapterReadiness(manifest, {
        checkedAt: "2026-05-31T00:00:00.000Z",
        resolvedCredentialRefs: ["credential:runtime-peer"],
        resolvedSecretRefs: ["secret:runtime-peer-token"],
        rollbackRef: "rollback:runtime-peer",
        metadata: {
          apiToken: "actual-secret-value",
          credentialRef: "credential:runtime-peer"
        }
      });
      const registry = new FileOmegaRuntimeAdapterRegistry(runtimeAdapterStore);
      await registry.saveManifest({ manifest, source: "cli-test", createdAt: "2026-05-31T00:00:01.000Z" });
      await registry.saveReadiness({ readiness, source: "cli-test", createdAt: "2026-05-31T00:00:02.000Z" });

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--deployment-id",
        "prod-runtime",
        "--deployment-kind",
        "custom",
        "--runtime-adapter",
        "runtime_peer",
        "--runtime-adapter-target",
        "prod-runtime",
        "--runtime-adapter-store",
        runtimeAdapterStore,
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "deployment_prod-runtime",
          kind: "deployment_target",
          status: "ready",
          passed: true,
          metadata: expect.objectContaining({
            id: "prod-runtime",
            adapter: "runtime_peer",
            deploymentAdapterReadiness: expect.objectContaining({
              adapter: "runtime_peer",
              status: "ready",
              ready: true,
              rollbackRef: "rollback:runtime-peer",
              metadata: expect.objectContaining({
                runtimeAdapterBridge: expect.objectContaining({
                  protocol: "omega-runtime-adapter-bridge/v0",
                  adapterId: "runtime_peer",
                  ready: true,
                  metadata: expect.objectContaining({
                    apiToken: "[redacted]",
                    credentialRef: "credential:runtime-peer"
                  })
                })
              })
            })
          })
        })
      ]));
      expect(JSON.stringify(created.release)).not.toContain("actual-secret-value");

    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches app proof evidence to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-proof-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const proofPath = path.join(tmp, "app-proof.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_proof",
        name: "Release CLI Proof Agent",
        instructions: "Prove release readiness.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(proofPath, `${JSON.stringify({
        proof: {
          id: "proof_cli_release",
          kind: "omega_app_proof",
          passed: true,
          stoppedEarly: false,
          summary: {
            requestedEvalSuites: 1,
            requestedWorkflowEvalSuites: 1,
            requestedSimulations: 1,
            evalSuites: 1,
            passedEvalSuites: 1,
            failedEvalSuites: 0,
            evalCases: 1,
            passedEvalCases: 1,
            failedEvalCases: 0,
            workflowEvalSuites: 1,
            passedWorkflowEvalSuites: 1,
            failedWorkflowEvalSuites: 0,
            workflowEvalCases: 1,
            passedWorkflowEvalCases: 1,
            failedWorkflowEvalCases: 0,
            simulations: 1,
            passedSimulations: 1,
            failedSimulations: 0,
            simulationTurns: 1,
            passedSimulationTurns: 1,
            failedSimulationTurns: 0
          },
          evalResults: [{
            id: "cli-proof-eval",
            passed: true,
            score: 1,
            passedCases: 1,
            failedCases: 0,
            runIds: ["cli-proof-run"],
            traceIds: ["cli-proof-trace"]
          }],
          workflowEvalResults: [{
            id: "cli-proof-workflow",
            workflowId: "cli-proof-flow",
            passed: true,
            score: 1,
            passedCases: 1,
            failedCases: 0,
            workflowRunIds: ["cli-proof-workflow-run"],
            traceIds: ["cli-proof-workflow-trace"]
          }],
          simulationResults: [{
            id: "cli-proof-simulation",
            passed: true,
            score: 1,
            sessionId: "cli-proof-session",
            passedTurns: 1,
            failedTurns: 0,
            runIds: ["cli-proof-sim-run"],
            traceIds: ["cli-proof-sim-trace"]
          }]
        },
        artifact: {
          id: "app_proof_cli_release",
          kind: "custom",
          uri: "omega://app-proofs/proof_cli_release.json",
          fingerprint: "fnv1a64:proofcli",
          metadata: { proofKind: "app" }
        },
        evalResults: [{
          id: "cli-proof-eval",
          passed: true,
          score: 1,
          passedCases: 1,
          failedCases: 0,
          caseResults: []
        }],
        workflowEvalResults: [{
          id: "cli-proof-workflow",
          workflowId: "cli-proof-flow",
          passed: true,
          score: 1,
          caseResults: [{
            id: "cli-proof-workflow-case",
            input: "prove workflow",
            passed: true,
            score: 1,
            workflowRunId: "cli-proof-workflow-run",
            traceId: "cli-proof-workflow-trace",
            traceIds: ["cli-proof-workflow-trace"],
            output: {
              id: "cli-proof-workflow-run",
              workflowId: "cli-proof-flow",
              traceId: "cli-proof-workflow-trace",
              status: "succeeded",
              startedAt: "2026-05-29T00:00:00.000Z",
              endedAt: "2026-05-29T00:00:01.000Z",
              supersteps: 1,
              output: "ready",
              steps: [],
              checkpoints: []
            },
            judgeSpecs: [],
            judgeResults: [],
            traceEvents: []
          }]
        }],
        simulationResults: [{
          id: "cli-proof-simulation",
          passed: true,
          score: 1,
          sessionId: "cli-proof-session",
          passedTurns: 1,
          failedTurns: 0,
          turnResults: []
        }]
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        JSON.stringify({ requireContract: false, requireEvalPass: true, requireWorkflowEvalPass: true, requireSimulationPass: true }),
        "--app-proof-evidence",
        proofPath,
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.artifacts).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "app_proof_cli_release", uri: "omega://app-proofs/proof_cli_release.json" })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "app_proof_cli_release", kind: "artifact" }),
        expect.objectContaining({ id: "eval_cli-proof-eval", kind: "eval_suite", passed: true }),
        expect.objectContaining({
          id: "workflow_eval_cli-proof-workflow",
          kind: "workflow_eval_suite",
          passed: true,
          summary: "cli-proof-workflow: 1/1 workflow cases passed for cli-proof-flow"
        }),
        expect.objectContaining({ id: "sim_cli-proof-simulation", kind: "simulation_scenario", passed: true })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches model route policy evidence to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-model-route-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const routePolicyPath = path.join(tmp, "model-route-policy.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_model_route",
        name: "Release CLI Model Route Agent",
        instructions: "Route model calls with evidence.",
        model: "echo"
      }, null, 2)}\n`, "utf8");
      await writeFile(routePolicyPath, `${JSON.stringify({
        id: "mrp_cli_release_route_v1",
        policyId: "cli-release-route",
        version: 1,
        status: "promoted",
        fingerprint: "cli_model_route_policy_fingerprint",
        routerId: "cli-model-router",
        optimizationRecommendationId: "cli-route-opt",
        action: "promote-stable-provider",
        reason: "Repeated route evidence favors the stable route.",
        confidence: 0.93,
        fallbackRate: 0.04,
        routedCalls: 16,
        policy: {
          id: "cli-learned-route",
          priorityWeight: 1,
          costWeight: 0.2,
          latencyWeight: 0.2,
          qualityWeight: 0.4,
          capabilityWeight: 0.2
        },
        routePriorities: [
          { providerId: "stable-route", priority: 10, reason: "Best recent route." }
        ],
        providerStats: [
          {
            providerId: "stable-route",
            selected: 12,
            firstRanked: 11,
            candidateAppearances: 16,
            fallbackRecoveries: 1,
            fallbackFailures: 0
          }
        ],
        evalGate: {
          kind: "model.route",
          params: {
            routerId: "cli-model-router",
            policyId: "cli-learned-route"
          }
        },
        tags: ["release-bound"],
        createdAt: "2026-05-23T00:00:03.000Z",
        updatedAt: "2026-05-23T00:00:03.000Z",
        reviewerId: "release-reviewer",
        reviewedAt: "2026-05-23T00:00:03.000Z"
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--model-route-policy",
        routePolicyPath,
        "--require-model-route-policy",
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.modelRoutePolicySummaries).toEqual([
        expect.objectContaining({
          id: "mrp_cli_release_route_v1",
          policyId: "cli-release-route",
          status: "promoted"
        })
      ]);
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "model_route_policy",
          status: "passed",
          required: true,
          evidenceIds: ["model_route_policy_mrp_cli_release_route_v1"]
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "model_route_policy_mrp_cli_release_route_v1",
          kind: "model_route_policy",
          status: "promoted",
          passed: true,
          metadata: expect.objectContaining({
            routerId: "cli-model-router",
            routedCalls: 16,
            routePriorityCount: 1
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches SDK conformance reports to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-sdk-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const sdkReportPath = path.join(tmp, "sdk-conformance.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_sdk",
        name: "Release CLI SDK Agent",
        instructions: "Ship SDK evidence.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(sdkReportPath, `${JSON.stringify({
        report: {
          id: "omega_sdk_conformance_report_cli",
          generatedAt: "2026-05-25T00:00:05.000Z",
          sourcePlanId: "omega_sdk_codegen_plan_2026_05_25",
          schemaVersion: "2026-05-25",
          status: "passed",
          fixtureCount: 2,
          requiredConformanceFixtures: ["generated-client.operation-method-sync"],
          releaseEvidence: ["generated_typed_client_methods", "sdk_conformance_report"],
          requiredFiles: [
            "omega-sdk-codegen.json",
            "omega-sdk-client-conformance.json",
            "python/pyproject.toml",
            "python/omega_generated_sdk/__init__.py",
            "python/omega_generated_sdk/generated_models.py",
            "python/omega_generated_sdk/generated_client.py",
            "python/tests/test_generated_client_conformance.py",
            "python/examples/quickstart.py",
            "typescript/package.json",
            "typescript/tsconfig.json",
            "typescript/src/omega-sdk-models.ts",
            "typescript/src/omega-sdk-client-routes.ts",
            "typescript/src/omega-sdk-client-conformance.ts",
            "typescript/examples/quickstart.mjs"
          ],
          languageReports: [
            {
              language: "python",
              packagePaths: ["python/pyproject.toml", "python/omega_generated_sdk/__init__.py"],
              packageFilesPresent: true,
              quickstartPaths: ["python/examples/quickstart.py"],
              quickstartFilesPresent: true,
              quickstartExecution: {
                language: "python",
                status: "passed",
                evidenceRef: "python-quickstart"
              },
              modelPath: "python/omega_generated_sdk/generated_models.py",
              modelPresent: true,
              clientPath: "python/omega_generated_sdk/generated_client.py",
              clientPresent: true,
              runnerPath: "python/tests/test_generated_client_conformance.py",
              runnerPresent: true,
              fixtureCount: 2,
              execution: {
                language: "python",
                status: "passed",
                fixtureCount: 2,
                evidenceRef: "python-unittest"
              },
              passed: true
            },
            {
              language: "typescript",
              packagePaths: ["typescript/package.json", "typescript/tsconfig.json"],
              packageFilesPresent: true,
              quickstartPaths: ["typescript/examples/quickstart.mjs"],
              quickstartFilesPresent: true,
              quickstartExecution: {
                language: "typescript",
                status: "passed",
                evidenceRef: "typescript-quickstart"
              },
              modelPath: "typescript/src/omega-sdk-models.ts",
              modelPresent: true,
              clientPath: "typescript/src/omega-sdk-client-routes.ts",
              clientPresent: true,
              runnerPath: "typescript/src/omega-sdk-client-conformance.ts",
              runnerPresent: true,
              fixtureCount: 2,
              execution: {
                language: "typescript",
                status: "passed",
                fixtureCount: 2,
                evidenceRef: "typescript-runner"
              },
              passed: true
            }
          ],
          issues: []
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--require-sdk-conformance",
        "--sdk-conformance-report",
        sdkReportPath,
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "sdk_conformance", status: "passed", required: true })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "sdk_conformance_omega_sdk_conformance_report_cli",
          kind: "sdk_conformance_report",
          passed: true,
          metadata: expect.objectContaining({
            fixtureCount: 2
          })
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches agent-to-agent trust dispatch evidence to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-a2a-trust-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const recoveryStore = path.join(tmp, "trust.recoveries.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const dispatchPath = path.join(tmp, "trust.dispatch.json");
    const recoveryPath = path.join(tmp, "trust.recovery.json");
    const rehearsalPath = path.join(tmp, "trust.rehearsal.json");
    const rollbackRehearsalPath = path.join(tmp, "trust.rollback-rehearsal.json");
    const rollbackPath = path.join(tmp, "trust.rollback.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_a2a_trust",
        name: "Release CLI Trust Agent",
        instructions: "Ship only with peer trust evidence.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(dispatchPath, `${JSON.stringify({
        dispatchResult: {
          id: "cli-a2a-trust-dispatch",
          planId: "cli-a2a-trust-plan",
          dispatchedAt: "2026-05-25T00:00:00.000Z",
          dryRun: false,
          records: [
            {
              id: "cli-a2a-trust-record",
              planId: "cli-a2a-trust-plan",
              deliveryId: "cli-a2a-trust-delivery",
              alertId: "cli-a2a-trust-alert",
              alertCode: "keys_expiring",
              peerId: "cli-trusted-peer",
              releaseId: "cli-release-trust-candidate",
              agentId: "agent_release_cli_a2a_trust",
              environment: "production",
              sinkId: "cli-trust-console",
              sinkKind: "console",
              severity: "warning",
              dedupeKey: "cli-release-trust-candidate:cli-trusted-peer:keys_expiring",
              status: "delivered",
              attemptedAt: "2026-05-25T00:00:00.000Z",
              transport: "console"
            }
          ],
          summary: {
            attempts: 1,
            delivered: 1,
            failed: 0,
            skipped: 0,
            dryRun: 0,
            critical: 0,
            warnings: 1,
            peers: 1,
            releases: 1,
            sinks: 1,
            dryRunMode: false
          }
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--require-a2a-trust-ready",
        "--a2a-trust-dispatch",
        dispatchPath,
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "a2a_trust", status: "passed", required: true })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "a2a_trust_dispatch_cli-a2a-trust-dispatch",
          kind: "a2a_trust_rotation_alert_dispatch",
          passed: true
        })
      ]));
      const report = await runReleaseCommand([
        "report",
        created.release.id,
        "--store",
        releaseStore,
        "--json"
      ]);
      expect(report.a2aTrustPlan).toMatchObject({
        releaseId: created.release.id,
        ready: true,
        nextAction: "ready",
        actions: []
      });
      expect(report.a2aTrustPlanSummary).toMatchObject({
        releaseId: created.release.id,
        ready: true,
        actions: 0,
        blockedActions: 0
      });
      const recovery = await runReleaseCommand([
        "a2a-trust-remediation",
        created.release.id,
        "--store",
        releaseStore,
        "--execute",
        "--approved",
        "--approval-id",
        "cli-trust-recovery-approval",
        "--approved-by",
        "cli-identity-owner",
        "--owner-id",
        "cli-identity-owner",
        "--team-id",
        "release-governance",
        "--priority",
        "urgent",
        "--record",
        "--recovery-store",
        recoveryStore,
        "--recovered-a2a-trust-dispatch",
        dispatchPath,
        "--out",
        recoveryPath,
        "--json"
      ]);
      expect(recovery.recoverySummary).toMatchObject({
        releaseId: created.release.id,
        status: "ready",
        approved: true,
        approvalId: "cli-trust-recovery-approval",
        ownerId: "cli-identity-owner",
        routePriority: "urgent",
        recoveredEvidence: 1
      });
      expect(recovery.recorded).toBe(true);
      const recoveries = await runReleaseCommand([
        "a2a-trust-recoveries",
        "--recovery-store",
        recoveryStore,
        "--release-id",
        created.release.id,
        "--owner-id",
        "cli-identity-owner",
        "--json"
      ]);
      expect(recoveries).toMatchObject({
        count: 1,
        summaries: [
          expect.objectContaining({
            releaseId: created.release.id,
            status: "ready",
            ownerId: "cli-identity-owner"
          })
        ]
      });
      const rehearsal = await runReleaseCommand([
        "a2a-trust-recovery-rehearse",
        recoveries.recoveries[0].id,
        "--recovery-store",
        recoveryStore,
        "--recovered-a2a-trust-dispatch",
        dispatchPath,
        "--out",
        rehearsalPath,
        "--json"
      ]);
      expect(rehearsal.rehearsalSummary).toMatchObject({
        recoveryId: recoveries.recoveries[0].id,
        releaseId: created.release.id,
        status: "restorable",
        restorable: true,
        failedChecks: 0
      });
      const rollbackRehearsal = await runReleaseCommand([
        "a2a-trust-recovery-rollback-rehearse",
        recoveries.recoveries[0].id,
        "--recovery-store",
        recoveryStore,
        "--recovery-rehearsal",
        rehearsalPath,
        "--out",
        rollbackRehearsalPath,
        "--json"
      ]);
      expect(rollbackRehearsal.rollbackRehearsalSummary).toMatchObject({
        recoveryId: recoveries.recoveries[0].id,
        releaseId: created.release.id,
        status: "ready",
        restorable: true,
        failedChecks: 0
      });
      const rollback = await runReleaseCommand([
        "a2a-trust-recovery-rollback",
        recoveries.recoveries[0].id,
        "--recovery-store",
        recoveryStore,
        "--recovery-rehearsal",
        rehearsalPath,
        "--execute",
        "--approved",
        "--approval-id",
        "cli-trust-recovery-rollback-approval",
        "--approved-by",
        "cli-identity-owner",
        "--out",
        rollbackPath,
        "--json"
      ]);
      expect(rollback.rollbackSummary).toMatchObject({
        recoveryId: recoveries.recoveries[0].id,
        status: "ready",
        approved: true,
        blockedEntries: 0
      });
      const rolledBackRecoveries = await runReleaseCommand([
        "a2a-trust-recoveries",
        "--recovery-store",
        recoveryStore,
        "--status",
        "rolled_back",
        "--json"
      ]);
      expect(rolledBackRecoveries).toMatchObject({
        count: 1,
        summaries: [
          expect.objectContaining({
            id: recoveries.recoveries[0].id,
            status: "rolled_back",
            ready: false
          })
        ]
      });
      const releaseWithRecovery = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--require-a2a-trust-ready",
        "--require-a2a-trust-recovery-rehearsal",
        "--require-a2a-trust-recovery-freshness",
        "--require-a2a-trust-recovery-no-drift",
        "--a2a-trust-dispatch",
        dispatchPath,
        "--a2a-trust-recovery",
        recoveryPath,
        "--a2a-trust-recovery-rehearsal",
        rehearsalPath,
        "--json"
      ]);
      expect(releaseWithRecovery.release.status).toBe("ready");
      expect(releaseWithRecovery.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "a2a_trust_recovery",
          status: "passed",
          required: true,
          metadata: expect.objectContaining({
            requireFreshness: true,
            requireNoDrift: true,
            staleRecoveries: 0,
            driftedRecoveries: 0
          })
        })
      ]));
      expect(releaseWithRecovery.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "a2a_trust_remediation_recovery", passed: true }),
        expect.objectContaining({ kind: "a2a_trust_remediation_rehearsal", passed: true })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches workflow-room proof repair execution receipts to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-proof-repair-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const repairReceiptPath = path.join(tmp, "workflow-proof-repair.receipt.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_proof_repair",
        name: "Release CLI Proof Repair Agent",
        instructions: "Ship only after workflow proof repair closes.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(repairReceiptPath, `${JSON.stringify({
        protocol: "omega-evidence-proof/v0",
        status: "passed",
        generatedAt: "2026-05-25T00:00:00.000Z",
        surface: "workflow-room-proof-repair",
        subject: {
          kind: "workflow_room_proof_repair_execution",
          id: "workflow_room_proof_repair_cli",
          ref: "cli-release-proof-repair",
          metadata: {
            releaseId: "cli-release-proof-repair",
            agentId: "agent_release_cli_proof_repair",
            workflowId: "cli-workflow",
            reviewerAgentId: "cli-reviewer",
            queueItemId: "repair-workflow-proof",
            dispatchLane: "agent_to_agent"
          }
        },
        checks: [
          { id: "repair_performed", status: "passed", assertions: ["workflow-room:repaired:workflow"], summary: "Repair performed." },
          { id: "workflow_room_rechecked", status: "passed", assertions: ["workflow_room_proof_cli"], summary: "Room proof rechecked." },
          { id: "release_ready_rechecked", status: "passed", assertions: ["release=cli-release-proof-repair"], summary: "Release ready." }
        ],
        evidenceRefs: {
          release: ["cli-release-proof-repair"],
          workflow: ["cli-workflow"],
          evidence: ["workflow_room_proof_cli"],
          targets: ["workflow-room"]
        },
        metrics: {
          targetCount: 1,
          repairedTargets: 1,
          recheckedTargets: 0,
          blockedTargets: 0,
          skippedTargets: 0,
          blockers: 0
        },
        metadata: {
          protocol: "omega-workflow-room-proof-repair-execution/v0",
          summary: "CLI reviewer closed workflow-room proof repair.",
          targets: [{
            id: "workflow-room",
            label: "Workflow Room",
            status: "repaired",
            route: "workflow",
            evidenceRef: "workflow_room_proof_cli",
            summary: "Workflow-room proof was repaired and rechecked."
          }]
        }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--require-workflow-room-proof-repair-execution",
        "--workflow-room-proof-repair-execution",
        repairReceiptPath,
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "workflow_room_proof_repair_execution",
          status: "passed",
          required: true,
          metadata: expect.objectContaining({ executions: 1, ready: 1, repairedTargets: 1 })
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "workflow_room_proof_repair_cli",
          kind: "workflow_room_proof_repair_execution",
          status: "ready",
          passed: true
        })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches Ship cockpit route dispatch receipts to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-ship-cockpit-dispatch-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const dispatchReceiptPath = path.join(tmp, "ship-cockpit-dispatch.receipt.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_ship_cockpit_dispatch",
        name: "Release CLI Ship Cockpit Dispatch Agent",
        instructions: "Ship only after cockpit route dispatch closes.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(dispatchReceiptPath, `${JSON.stringify(
        shipCockpitRouteDispatchReceipt("agent_release_cli_ship_cockpit_dispatch", "ship_cockpit_route_dispatch_cli"),
        null,
        2
      )}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--require-ship-cockpit-route-dispatch",
        "--ship-cockpit-route-dispatch",
        dispatchReceiptPath,
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "ship_cockpit_route_dispatch",
          status: "passed",
          required: true,
          evidenceIds: ["ship_cockpit_route_dispatch_cli"],
          metadata: expect.objectContaining({
            dispatches: 1,
            closed: 1,
            escalated: 0,
            blockers: 0,
            actions: ["dispatch_release"],
            owners: ["release-captain"]
          })
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "ship_cockpit_route_dispatch_cli",
          kind: "ship_cockpit_route_dispatch",
          status: "closed",
          passed: true,
          metadata: expect.objectContaining({
            protocol: "omega-ship-cockpit-route-dispatch/v0",
            action: "dispatch_release",
            owner: "release-captain",
            blockerCount: 0
          })
        })
      ]));
      expect(created.scorecard.multiAgent).toMatchObject({
        shipCockpitRouteDispatches: 1,
        closedShipCockpitRouteDispatches: 1,
        escalatedShipCockpitRouteDispatches: 0,
        shipCockpitRouteDispatchBlockers: 0
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches launch evidence command center proof receipts to release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-launch-evidence-command-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const receiptPath = path.join(tmp, "launch-evidence-command.receipt.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_launch_evidence_command",
        name: "Release CLI Launch Evidence Command Agent",
        instructions: "Ship only after launch evidence command is ready.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(receiptPath, `${JSON.stringify(
        launchEvidenceCommandCenterReceipt("launch_evidence_command_center_cli"),
        null,
        2
      )}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--require-launch-evidence-command-center-ready",
        "--launch-evidence-command-center-proof-receipt",
        receiptPath,
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "launch_evidence_command_center",
          status: "passed",
          required: true,
          metadata: expect.objectContaining({
            commandCenters: 1,
            ready: 1,
            blocked: 0,
            readiness: 96
          })
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: "launch_evidence_command_center",
          status: "ready",
          passed: true,
          metadata: expect.objectContaining({
            evidenceCommandProtocol: "omega-evidence-command-center/v0",
            route: "command",
            proofReceipts: 5,
            blockedLanes: 0
          })
        })
      ]));
      expect(created.scorecard.multiAgent).toMatchObject({
        launchEvidenceCommandCenters: 1,
        readyLaunchEvidenceCommandCenters: 1,
        blockedLaunchEvidenceCommandCenters: 0,
        launchEvidenceCommandCenterReadiness: 96,
        launchEvidenceCommandCenterReady: true
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("plans, applies, rolls back, and attaches trust repair quality policy evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-a2a-trust-policy-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const recoveryStore = path.join(tmp, "trust.recoveries.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const dispatchPath = path.join(tmp, "trust.dispatch.json");
    const recoveryPath = path.join(tmp, "trust.recovery.json");
    const rehearsalPath = path.join(tmp, "trust.rehearsal.json");
    const rollbackPath = path.join(tmp, "trust.rollback.json");
    const rolledBackRecoveriesPath = path.join(tmp, "trust.rolled-back-recoveries.json");
    const policyPlanPath = path.join(tmp, "trust.policy-plan.json");
    const policyApplicationPath = path.join(tmp, "trust.policy.json");
    const policyRollbackPath = path.join(tmp, "trust.policy.rollback.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_a2a_trust_policy",
        name: "Release CLI Trust Policy Agent",
        instructions: "Track whether peer trust repairs keep getting reversed.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(dispatchPath, `${JSON.stringify({
        dispatchResult: {
          id: "cli-a2a-trust-policy-dispatch",
          planId: "cli-a2a-trust-policy-plan",
          dispatchedAt: "2026-05-25T00:00:00.000Z",
          dryRun: false,
          records: [{
            id: "cli-a2a-trust-policy-record",
            planId: "cli-a2a-trust-policy-plan",
            deliveryId: "cli-a2a-trust-policy-delivery",
            alertId: "cli-a2a-trust-policy-alert",
            alertCode: "keys_expiring",
            peerId: "cli-recurring-peer",
            releaseId: "cli-release-trust-policy",
            agentId: "agent_release_cli_a2a_trust_policy",
            environment: "production",
            sinkId: "cli-trust-console",
            sinkKind: "console",
            severity: "warning",
            dedupeKey: "cli-release-trust-policy:cli-recurring-peer:keys_expiring",
            status: "delivered",
            attemptedAt: "2026-05-25T00:00:00.000Z",
            transport: "console"
          }],
          summary: {
            attempts: 1,
            delivered: 1,
            failed: 0,
            skipped: 0,
            dryRun: 0,
            critical: 0,
            warnings: 1,
            peers: 1,
            releases: 1,
            sinks: 1,
            dryRunMode: false
          }
        }
      }, null, 2)}\n`, "utf8");

      const baseline = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--environment",
        "production",
        "--label",
        "baseline",
        "--a2a-trust-dispatch",
        dispatchPath,
        "--json"
      ]);
      const recovery = await runReleaseCommand([
        "a2a-trust-remediation",
        baseline.release.id,
        "--store",
        releaseStore,
        "--execute",
        "--approved",
        "--approval-id",
        "cli-trust-policy-recovery-approval",
        "--approved-by",
        "identity-owner",
        "--owner-id",
        "identity-owner",
        "--team-id",
        "trust-team",
        "--queue-id",
        "trust-queue",
        "--record",
        "--recovery-store",
        recoveryStore,
        "--recovered-a2a-trust-dispatch",
        dispatchPath,
        "--out",
        recoveryPath,
        "--json"
      ]);
      const rehearsal = await runReleaseCommand([
        "a2a-trust-recovery-rehearse",
        recovery.recovery.id,
        "--recovery-store",
        recoveryStore,
        "--recovered-a2a-trust-dispatch",
        dispatchPath,
        "--out",
        rehearsalPath,
        "--json"
      ]);
      await runReleaseCommand([
        "a2a-trust-recovery-rollback",
        recovery.recovery.id,
        "--recovery-store",
        recoveryStore,
        "--recovery-rehearsal",
        rehearsalPath,
        "--execute",
        "--approved",
        "--approval-id",
        "cli-trust-policy-rollback-approval",
        "--approved-by",
        "identity-owner",
        "--out",
        rollbackPath,
        "--json"
      ]);
      const rolledBack = await runReleaseCommand([
        "a2a-trust-recoveries",
        "--recovery-store",
        recoveryStore,
        "--status",
        "rolled_back",
        "--json"
      ]);
      await writeFile(rolledBackRecoveriesPath, `${JSON.stringify({ recoveries: rolledBack.recoveries }, null, 2)}\n`, "utf8");

      for (const label of ["regressed-one", "regressed-two"]) {
        await runReleaseCommand([
          "create",
          "--spec",
          specPath,
          "--store",
          releaseStore,
          "--prompt-store",
          promptStore,
          "--policy",
          "development",
          "--environment",
          "production",
          "--label",
          label,
          "--a2a-trust-dispatch",
          dispatchPath,
          "--a2a-trust-recovery",
          rolledBackRecoveriesPath,
          "--json"
        ]);
      }

      const policyPlan = await runReleaseCommand([
        "a2a-trust-repair-policy-plan",
        "--store",
        releaseStore,
        "--agent-id",
        "agent_release_cli_a2a_trust_policy",
        "--environment",
        "production",
        "--base-policy",
        "release",
        "--min-rollbacks",
        "2",
        "--out",
        policyPlanPath,
        "--json"
      ]);
      expect(policyPlan.summary).toMatchObject({
        basePolicyId: "release",
        recommendationCount: expect.any(Number),
        summary: expect.objectContaining({
          policyChanged: true,
          peerRestrictions: expect.any(Number)
        })
      });
      expect(policyPlan.trendSummary).toMatchObject({
        rolledBackRecoveries: 2,
        repeatedRollbackGroups: expect.any(Number)
      });

      const dryRunApplication = await runReleaseCommand([
        "a2a-trust-repair-policy-apply",
        "--plan",
        policyPlanPath,
        "--json"
      ]);
      expect(dryRunApplication.applicationSummary).toMatchObject({
        status: "dry_run",
        approved: false
      });

      const application = await runReleaseCommand([
        "a2a-trust-repair-policy-apply",
        "--plan",
        policyPlanPath,
        "--execute",
        "--approved",
        "--approval-id",
        "cli-trust-policy-apply-approval",
        "--approved-by",
        "identity-owner",
        "--out",
        policyApplicationPath,
        "--json"
      ]);
      expect(application.applicationSummary).toMatchObject({
        status: "ready",
        approved: true,
        appliedPolicyId: "release_a2a_trust_repair_hardened",
        approvalId: "cli-trust-policy-apply-approval"
      });

      const policyRollback = await runReleaseCommand([
        "a2a-trust-repair-policy-rollback",
        "--application",
        policyApplicationPath,
        "--execute",
        "--approved",
        "--approval-id",
        "cli-trust-policy-undo-approval",
        "--approved-by",
        "identity-owner",
        "--out",
        policyRollbackPath,
        "--json"
      ]);
      expect(policyRollback.rollbackSummary).toMatchObject({
        status: "ready",
        approved: true,
        restoredPolicyId: "release",
        rolledBackPolicyId: "release_a2a_trust_repair_hardened",
        approvalId: "cli-trust-policy-undo-approval"
      });

      const releaseWithPolicyEvidence = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--a2a-trust-repair-policy",
        policyApplicationPath,
        "--a2a-trust-repair-policy-rollback",
        policyRollbackPath,
        "--json"
      ]);
      expect(releaseWithPolicyEvidence.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "a2a_trust_repair_quality_policy", passed: true }),
        expect.objectContaining({ kind: "a2a_trust_repair_quality_policy_rollback", passed: true })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("creates, lists, promotes, and rolls back file-backed releases", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const reportPath = path.join(tmp, "release.scorecard.json");
    const learningPlanPath = path.join(tmp, "release.shared-memory-lease-learning.json");
    const learningMaterializationPath = path.join(tmp, "release.shared-memory-lease-learning-materialization.json");
    const learningReviewStorePath = path.join(tmp, "learning-reviews.json");
    const evalStorePath = path.join(tmp, "evals.json");
    const regressionStorePath = path.join(tmp, "regression-packs.json");
    const runStorePath = path.join(tmp, "runs.json");
    const onlineEvalWorkerRunStorePath = path.join(tmp, "release-online-eval-worker-runs.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli",
        name: "Release CLI Agent",
        instructions: "Answer {{tenant}}.",
        model: "echo",
        sandbox: { mode: "local", root: "/workspace", network: "none" }
      }, null, 2)}\n`, "utf8");

      const created = await runReleaseCommand([
        "create",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        "development",
        "--environment",
        "staging",
        "--capture-prompt",
        "--deployment-id",
        "cli-staging-local",
        "--deployment-endpoint",
        "http://127.0.0.1:8787",
        // A flag-built target is `planned` unless its status is given: nothing probes the URL.
        "--deployment-status",
        "ready",
        "--deployment-adapter",
        "omega-server",
        "--json"
      ]);
      expect(created.release).toMatchObject({
        agentId: "agent_release_cli",
        environment: "staging",
        status: "ready",
        promptVersions: [expect.objectContaining({ promptId: "agent:agent_release_cli:instructions" })]
      });
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "deployment_target", id: "deployment_cli-staging-local", status: "ready" })
      ]));

      const listed = await runReleaseCommand(["list", "--store", releaseStore, "--agent-id", "agent_release_cli", "--json"]);
      expect(listed.count).toBe(1);
      expect(listed.releases[0]).toMatchObject({ id: created.release.id, status: "ready" });

      const fetched = await runReleaseCommand(["get", created.release.id, "--store", releaseStore, "--json"]);
      expect(fetched.release.id).toBe(created.release.id);
      const report = await runReleaseCommand([
        "report",
        created.release.id,
        "--store",
        releaseStore,
        "--out",
        reportPath,
        "--shared-memory-lease-learning-plan-out",
        learningPlanPath,
        "--shared-memory-lease-learning-materialization-out",
        learningMaterializationPath,
        "--learning-review-store",
        learningReviewStorePath,
        "--eval-store",
        evalStorePath,
        "--regression-store",
        regressionStorePath,
        "--materialize-learning",
        "--queue-learning-reviews",
        "--json"
      ]);
      expect(report.scorecard).toMatchObject({
        releaseId: created.release.id,
        readiness: "promotable",
        score: 75,
        deployment: expect.objectContaining({ targets: 1, ready: 1 })
      });
      // This release is promotable under the development policy, which requires
      // no communication evidence, so its remediation actions are advice rather
      // than promotion blockers (OMEGA-QA-017).
      expect(report.teamProtocolPlan).toMatchObject({
        releaseId: created.release.id,
        ready: false,
        nextAction: "attach_communication_profile",
        actions: expect.arrayContaining([
          expect.objectContaining({ action: "attach_communication_profile", status: "planned", priority: "warning" }),
          expect.objectContaining({ action: "attach_communication_policy", status: "planned", priority: "warning" })
        ])
      });
      expect(report.teamProtocolPlanSummary).toMatchObject({
        releaseId: created.release.id,
        actions: 2,
        blockedActions: 0
      });
      expect(report.scorecard.criticalRemediationActions).toEqual([]);
      expect(report.contextDriftPlan).toMatchObject({
        releaseId: created.release.id,
        ready: true,
        nextAction: "ready",
        actions: []
      });
      expect(report.contextDriftPlanSummary).toMatchObject({
        releaseId: created.release.id,
        actions: 0,
        blockedActions: 0
      });
      expect(report.sharedMemoryLeasePlan).toMatchObject({
        releaseId: created.release.id,
        ready: true,
        nextAction: "ready",
        actions: []
      });
      expect(report.sharedMemoryLeasePlanSummary).toMatchObject({
        releaseId: created.release.id,
        actions: 0,
        blockedActions: 0
      });
      expect(report.sharedMemoryLeaseLearningPlan).toMatchObject({
        agentId: "agent_release_cli",
        risk: "low",
        metadata: expect.objectContaining({
          source: "omega_release_report",
          releaseId: created.release.id
        }),
        items: expect.arrayContaining([
          expect.objectContaining({ kind: "runbook_entry" }),
          expect.objectContaining({ kind: "release_checklist_item" })
        ])
      });
      expect(report.sharedMemoryLeaseLearningMaterialization).toMatchObject({
        summary: expect.objectContaining({ drafted: 2 }),
        records: expect.arrayContaining([
          expect.objectContaining({ artifactKind: "runbook_entry" }),
          expect.objectContaining({ artifactKind: "release_checklist_item" })
        ])
      });
      expect(report.sharedMemoryLeaseLearningReviews).toEqual(expect.arrayContaining([
        expect.objectContaining({ artifactKind: "runbook_entry" }),
        expect.objectContaining({ artifactKind: "release_checklist_item" })
      ]));
      expect(JSON.parse(await readFile(reportPath, "utf8"))).toMatchObject({
        scorecard: expect.objectContaining({ releaseId: created.release.id, score: 75 }),
        teamProtocolPlanSummary: expect.objectContaining({ releaseId: created.release.id, actions: 2 }),
        contextDriftPlanSummary: expect.objectContaining({ releaseId: created.release.id, actions: 0 }),
        sharedMemoryLeasePlanSummary: expect.objectContaining({ releaseId: created.release.id, actions: 0 }),
        sharedMemoryLeaseLearningPlan: expect.objectContaining({
          risk: "low",
          items: expect.arrayContaining([
            expect.objectContaining({ kind: "runbook_entry" })
          ])
        })
      });
      expect(JSON.parse(await readFile(learningPlanPath, "utf8"))).toMatchObject({
        metadata: expect.objectContaining({ source: "omega_release_report" }),
        items: expect.arrayContaining([expect.objectContaining({ kind: "runbook_entry" })])
      });
      expect(JSON.parse(await readFile(learningMaterializationPath, "utf8"))).toMatchObject({
        summary: expect.objectContaining({ drafted: 2 })
      });
      expect(JSON.parse(await readFile(learningReviewStorePath, "utf8"))).toMatchObject({
        reviews: expect.arrayContaining([
          expect.objectContaining({ artifactKind: "runbook_entry" }),
          expect.objectContaining({ artifactKind: "release_checklist_item" })
        ])
      });
      await writeFile(runStorePath, `${JSON.stringify([
        {
          id: "durable_release_online_success",
          agent: {
            id: "agent_release_cli",
            name: "Release CLI Agent",
            instructions: "Answer {{tenant}}.",
            model: "echo",
            sandbox: { mode: "local", root: "/workspace", network: "none" }
          },
          input: { input: "release smoke" },
          status: "succeeded",
          sessionId: "session_release_online_success",
          traceId: "trace_release_online_success",
          createdAt: "2026-05-25T00:00:00.000Z",
          updatedAt: "2026-05-25T00:01:00.000Z",
          startedAt: "2026-05-25T00:00:10.000Z",
          endedAt: "2026-05-25T00:01:00.000Z",
          output: {
            id: "run_release_online_success",
            agentId: "agent_release_cli",
            sessionId: "session_release_online_success",
            content: "ok",
            messages: [],
            toolResults: [],
            learningItems: [],
            memoriesWritten: [],
            traceId: "trace_release_online_success"
          },
          checkpoints: [],
          metadata: {
            source: "release_invocation",
            releaseId: created.release.id,
            releaseFingerprint: created.release.fingerprint,
            releaseEnvironment: "staging"
          }
        }
      ], null, 2)}\n`, "utf8");
      const onlineEval = await runReleaseCommand([
        "online-evals",
        created.release.id,
        "--store",
        releaseStore,
        "--run-store",
        runStorePath,
        "--min-observations",
        "1",
        "--min-pass-rate",
        "1",
        "--min-average-score",
        "1",
        "--tag",
        "release-smoke",
        "--required-tag",
        "release-smoke",
        "--json"
      ]);
      expect(onlineEval.onlineEval).toMatchObject({
        releaseId: created.release.id,
        status: "passed",
        totalObservations: 1,
        evaluatedObservations: 1,
        passedObservations: 1,
        passRate: 1,
        averageScore: 1
      });
      expect(onlineEval.onlineEval.findings).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "required_tags", status: "passed" })
      ]));
      const onlineEvalWorker = await runReleaseCommand([
        "online-eval-worker",
        "--store",
        releaseStore,
        "--run-store",
        runStorePath,
        "--worker-run-store",
        onlineEvalWorkerRunStorePath,
        "--schedule-id",
        "staging-online-eval",
        "--interval-ms",
        "60000",
        "--now",
        "2026-05-25T00:05:00.000Z",
        "--min-observations",
        "1",
        "--min-pass-rate",
        "1",
        "--min-average-score",
        "1",
        "--tag",
        "release-smoke",
        "--required-tag",
        "release-smoke",
        "--gate-promotion",
        "--json"
      ]);
      expect(onlineEvalWorker.workerRun).toMatchObject({
        scheduleId: "staging-online-eval",
        status: "completed",
        windows: [expect.objectContaining({ releaseId: created.release.id, status: "passed" })],
        promotionDecisions: [expect.objectContaining({ releaseId: created.release.id, status: "ready" })]
      });
      const onlineEvalWorkerRuns = await runReleaseCommand([
        "online-eval-worker-runs",
        "--worker-run-store",
        onlineEvalWorkerRunStorePath,
        "--schedule-id",
        "staging-online-eval",
        "--json"
      ]);
      expect(onlineEvalWorkerRuns).toMatchObject({
        count: 1,
        runs: [expect.objectContaining({ id: onlineEvalWorker.workerRun.id, status: "completed" })]
      });

      const promoted = await runReleaseCommand([
        "promote",
        created.release.id,
        "--store",
        releaseStore,
        "--environment",
        "production",
        "--promoted-by",
        "release_manager",
        "--reason",
        "staging gates passed",
        "--json"
      ]);
      expect(promoted.release).toMatchObject({
        status: "promoted",
        environment: "production",
        metadata: expect.objectContaining({ promotedFromReleaseId: created.release.id })
      });

      const rolledBack = await runReleaseCommand([
        "rollback",
        promoted.release.id,
        "--store",
        releaseStore,
        "--rolled-back-by",
        "release_manager",
        "--reason",
        "rollback drill",
        "--json"
      ]);
      expect(rolledBack.release).toMatchObject({
        status: "rolled_back",
        rollbackOf: promoted.release.id,
        metadata: expect.objectContaining({ rolledBackFromReleaseId: promoted.release.id })
      });

      expect(JSON.parse(await readFile(releaseStore, "utf8"))).toMatchObject({
        releases: expect.arrayContaining([
          expect.objectContaining({ id: created.release.id }),
          expect.objectContaining({ id: promoted.release.id }),
          expect.objectContaining({ id: rolledBack.release.id })
        ])
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("attaches workflow eval and workflow optimization release gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-workflow-"));
    const releaseStore = path.join(tmp, "releases.json");
    const promptStore = path.join(tmp, "prompts.json");
    const workflowCommunicationPolicyStore = path.join(tmp, "workflow-communication-policies.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const frameworkCheckPath = path.join(tmp, "omega.framework.check.json");
    const workflowEvalPath = path.join(tmp, "omega.workflow.eval-result.json");
    const optimizationPath = path.join(tmp, "omega.optimization-result.json");
    const workflowOptimizationPath = path.join(tmp, "omega.workflow.optimization-result.json");
    const workflowCommunicationAdaptationPath = path.join(tmp, "omega.workflow.communication-adaptation.json");
    const workflowCommunicationPolicyPath = path.join(tmp, "omega.workflow.communication-policy.json");
    const alertOutboxPath = path.join(tmp, "release-alerts.jsonl");
    const alertDispatchStore = path.join(tmp, "release-alert-dispatches.json");

    try {
      await writeFile(specPath, `${JSON.stringify({
        id: "agent_release_cli_workflow",
        name: "Release CLI Workflow Agent",
        instructions: "Coordinate workflow releases.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(workflowEvalPath, `${JSON.stringify({
        id: "team-release-eval",
        workflowId: "team-release-workflow",
        passed: true,
        score: 1,
        passedCases: 1,
        failedCases: 0,
        caseResults: [
          {
            id: "coordination",
            input: "coordinate release readiness",
            passed: true,
            score: 0.96,
            workflowRunId: "workflow_run_cli_team_coordination",
            traceId: "trace_cli_team_coordination",
            traceIds: ["trace_cli_team_coordination"],
            output: {
              id: "workflow_run_cli_team_coordination",
              workflowId: "team-release-workflow",
              traceId: "trace_cli_team_coordination",
              status: "succeeded",
              startedAt: "2026-05-23T00:00:03.000Z",
              endedAt: "2026-05-23T00:00:03.500Z",
              supersteps: 2,
              output: { ready: true },
              steps: [],
              checkpoints: []
            },
            judgeSpecs: [
              {
                id: "agent-coordination-quality",
                kind: "workflow.agent.coordination_quality",
                threshold: 0.9,
                params: { componentThreshold: 0.9 }
              }
            ],
            judgeResults: [
              {
                id: "agent-coordination-quality",
                kind: "workflow.agent.coordination_quality",
                passed: true,
                score: 0.96,
                weight: 1,
                required: true,
                reason: "Coordination quality met the release floor.",
                metadata: {
                  score: 0.96,
                  componentThreshold: 0.9,
                  components: [
                    { name: "messages", score: 0.98, weight: 1, passed: true, reason: "Message exchange quality." },
                    { name: "contextLeases", score: 0.94, weight: 1, passed: true, reason: "Context lease quality." }
                  ]
                }
              }
            ],
            traceEvents: []
          }
        ],
        cases: [{ id: "smoke", passed: true, score: 1 }]
      }, null, 2)}\n`, "utf8");
      await writeFile(frameworkCheckPath, `${JSON.stringify({
        result: {
          passed: true,
          files: 6,
          errors: 0,
          warnings: 0,
          counts: {
            manifest: 1,
            agent_spec: 1,
            workflow: 1,
            eval_suite: 1,
            workflow_eval_suite: 1,
            agent_optimization_plan: 1,
            workflow_optimization_plan: 1
          },
          issues: [],
          manifest: {
            id: "cli-workflow-release",
            name: "CLI Workflow Release",
            files: [],
            releaseArtifacts: [],
            metadata: { source: "cli-test" }
          }
        }
      }, null, 2)}\n`, "utf8");
      await writeFile(optimizationPath, `${JSON.stringify({
        id: "team-release-agent-optimization",
        accepted: false,
        selectedCandidateId: "baseline-agent",
        selectedAgentId: "agent_release_cli_workflow",
        selectedScore: 1,
        baselineCandidateId: "baseline-agent",
        baselineAgentId: "agent_release_cli_workflow",
        baselineScore: 1,
        constraints: {
          minScore: 1,
          requireAllPassed: true,
          maxFailedSuites: 0,
          maxFailedScenarios: 0
        },
        candidates: [
          {
            id: "baseline-agent",
            agentId: "agent_release_cli_workflow",
            score: 1,
            passed: true,
            violations: []
          }
        ]
      }, null, 2)}\n`, "utf8");
      await writeFile(workflowOptimizationPath, `${JSON.stringify({
        id: "team-release-optimization",
        accepted: false,
        selectedCandidateId: "baseline",
        selectedWorkflowId: "team-release-workflow",
        selectedScore: 1,
        baselineCandidateId: "baseline",
        baselineWorkflowId: "team-release-workflow",
        baselineScore: 1,
        constraints: {
          minScore: 1,
          requireAllPassed: true,
          maxFailedSuites: 0
        },
        candidates: [
          {
            id: "baseline",
            workflowId: "team-release-workflow",
            score: 1,
            passed: true,
            violations: []
          }
        ]
      }, null, 2)}\n`, "utf8");
      await writeFile(workflowCommunicationAdaptationPath, `${JSON.stringify({
        id: "team-release-communication-adaptation",
        strictness: "balanced",
        profile: {
          id: "team-release-communication-profile",
          minHandoffs: 1,
          requireHandoffTraceRefs: true
        },
        recommendations: [
          {
            id: "team-release-communication-adaptation.handoff",
            focus: "handoff",
            reason: "Handoff evidence failed.",
            evidence: [
              {
                suiteId: "team-release-eval",
                caseId: "smoke",
                judgeId: "workflow.agent.handoff_integrity",
                kind: "workflow.agent.handoff_integrity",
                score: 0,
                reason: "missing handoff trace refs"
              }
            ],
            changes: {
              minHandoffs: 1,
              requireHandoffTraceRefs: true
            }
          }
        ],
        sourceEvalResultIds: ["team-release-eval"],
        evidenceCount: 1
      }, null, 2)}\n`, "utf8");
      await writeFile(workflowCommunicationPolicyPath, `${JSON.stringify({
        policy: {
          id: "wcp_team_release_communication_v1",
          policyId: "team-release-communication",
          version: 1,
          status: "promoted",
          fingerprint: "cli_policy_fingerprint",
          profile: {
            id: "team-release-communication-profile",
            minHandoffs: 1,
            requireHandoffTraceRefs: true
          },
          profileId: "team-release-communication-profile",
          workflowId: "team-release-workflow",
          workflowOptimizationResultId: "team-release-optimization",
          sourceEvalResultIds: ["team-release-eval"],
          recommendationCount: 1,
          evidenceCount: 1,
          tags: ["workflow-optimization", "release-bound"],
          createdAt: "2026-05-23T00:00:03.000Z",
          updatedAt: "2026-05-23T00:00:03.000Z",
          reviewerId: "cli-release-reviewer",
          reviewedAt: "2026-05-23T00:00:03.000Z"
        }
      }, null, 2)}\n`, "utf8");
      const workflowReleasePolicy = JSON.stringify({
        id: "workflow-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: true,
        requireEvalPass: true,
        requireWorkflowEvalPass: true,
        requireOptimizationEvidence: true,
        requireWorkflowOptimizationEvidence: true,
        requireWorkflowCommunicationProfileEvidence: true,
        requireWorkflowCommunicationPolicyEvidence: true,
        allowWarnings: false
      });

      const baseline = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        workflowReleasePolicy,
        "--framework-check-result",
        frameworkCheckPath,
        "--json"
      ]);
      expect(baseline.release.status).toBe("review_required");

      const created = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--workflow-communication-policy-store",
        workflowCommunicationPolicyStore,
        "--policy",
        workflowReleasePolicy,
        "--framework-check-result",
        frameworkCheckPath,
        "--workflow-eval-result",
        workflowEvalPath,
        "--optimization-result",
        optimizationPath,
        "--workflow-optimization-result",
        workflowOptimizationPath,
        "--workflow-communication-adaptation",
        workflowCommunicationAdaptationPath,
        "--auto-workflow-communication-policy",
        "--workflow-communication-policy-id",
        "team-release-communication",
        "--workflow-communication-policy-status",
        "accepted",
        "--workflow-id",
        "team-release-workflow",
        "--json"
      ]);

      expect(created.release.status).toBe("ready");
      expect(created.workflowCommunicationPolicyStore).toBe(workflowCommunicationPolicyStore);
      expect(created.workflowCommunicationPolicies).toHaveLength(1);
      expect(created.workflowCommunicationPolicySummaries).toEqual([
        expect.objectContaining({
          policyId: "team-release-communication",
          status: "accepted",
          releaseId: created.release.id,
          adaptationId: "team-release-communication-adaptation"
        })
      ]);
      expect(created.workflowCommunicationPolicies[0]).toEqual(expect.objectContaining({
        releaseId: created.release.id,
        metadata: expect.objectContaining({
          boundReleaseId: created.release.id,
          materializedForRelease: true
        })
      }));
      expect(created.release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "eval",
          status: "passed",
          evidenceIds: ["workflow_eval_team-release-eval"]
        }),
        expect.objectContaining({
          id: "framework_check",
          status: "passed",
          evidenceIds: ["framework_check_cli-workflow-release"]
        }),
        expect.objectContaining({
          id: "optimization",
          status: "passed",
          evidenceIds: expect.arrayContaining(["opt_team-release-agent-optimization", "workflow_opt_team-release-optimization"])
        }),
        expect.objectContaining({
          id: "communication_profile",
          status: "passed",
          evidenceIds: ["workflow_comm_profile_team-release-communication-profile"]
        }),
        expect.objectContaining({
          id: "communication_policy",
          status: "passed",
          evidenceIds: expect.arrayContaining([expect.stringMatching(/^workflow_comm_policy_wcomm_policy_/)])
        })
      ]));
      expect(created.release.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "framework_bundle_check", id: "framework_check_cli-workflow-release" }),
        expect.objectContaining({ kind: "workflow_eval_suite", id: "workflow_eval_team-release-eval" }),
        expect.objectContaining({ kind: "optimization_run", id: "opt_team-release-agent-optimization" }),
        expect.objectContaining({ kind: "workflow_optimization_run", id: "workflow_opt_team-release-optimization" }),
        expect.objectContaining({ kind: "workflow_communication_profile", id: "workflow_comm_profile_team-release-communication-profile" }),
        expect.objectContaining({
          kind: "workflow_communication_policy",
          id: expect.stringMatching(/^workflow_comm_policy_wcomm_policy_/),
          status: "accepted",
          metadata: expect.objectContaining({
            policyId: "team-release-communication",
            releaseId: created.release.id,
            adaptationId: "team-release-communication-adaptation",
            tags: expect.arrayContaining(["release-bound", "release-automation", "communication_adaptation"]),
            policyMetadata: expect.objectContaining({
              boundReleaseId: created.release.id
            })
          })
        })
      ]));
      expect(JSON.parse(await readFile(workflowCommunicationPolicyStore, "utf8"))).toMatchObject({
        policies: [
          expect.objectContaining({
            id: created.workflowCommunicationPolicies[0].id,
            policyId: "team-release-communication",
            status: "accepted",
            releaseId: created.release.id
          })
        ]
      });

      const compared = await runReleaseCommand([
        "compare",
        baseline.release.id,
        created.release.id,
        "--store",
        releaseStore,
        "--json"
      ]);
      expect(compared.comparison).toMatchObject({
        baselineReleaseId: baseline.release.id,
        candidateReleaseId: created.release.id,
        readiness: "improved",
        regressions: 0
      });
      expect(compared.comparison.scoreDelta).toBeGreaterThan(0);
      expect(compared.comparison.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "multi_agent.workflowEvalSuites", direction: "improved" }),
        expect.objectContaining({ id: "multi_agent.workflowOptimizationRuns", direction: "improved" }),
        expect.objectContaining({ id: "multi_agent.communicationPolicies", direction: "improved" }),
        expect.objectContaining({ id: "team_protocol.communicationPolicies", direction: "improved" })
      ]));

      const regressed = await runReleaseCommand([
        "create", "--allow-unverified-evidence",
        "--spec",
        specPath,
        "--store",
        releaseStore,
        "--prompt-store",
        promptStore,
        "--policy",
        workflowReleasePolicy,
        "--framework-check-result",
        frameworkCheckPath,
        "--json"
      ]);
      expect(regressed.release.status).toBe("review_required");

      const history = await runReleaseCommand([
        "history",
        "--store",
        releaseStore,
        "--agent-id",
        "agent_release_cli_workflow",
        "--json"
      ]);
      expect(history.history.alerts).toEqual(expect.arrayContaining([
        expect.objectContaining({ releaseId: regressed.release.id, kind: "blocking_regression", severity: "critical" }),
        expect.objectContaining({ releaseId: regressed.release.id, kind: "coordination_quality_regression", severity: "critical" })
      ]));

      const alerts = await runReleaseCommand([
        "alerts",
        "--store",
        releaseStore,
        "--agent-id",
        "agent_release_cli_workflow",
        "--sink",
        "console",
        "--sink",
        "webhook:https://ops.example/releases",
        "--min-severity",
        "critical",
        "--cadence",
        "hourly",
        "--json"
      ]);
      expect(alerts.deliveryPlan.deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({
          sinkKind: "webhook",
          alertKind: "multi_agent_regression",
          severity: "critical",
          releaseId: regressed.release.id,
          cadence: "hourly"
        })
      ]));
      expect(alerts.summary).toMatchObject({
        deliveries: alerts.deliveryPlan.deliveries.length,
        summary: expect.objectContaining({
          multiAgentDeliveries: expect.any(Number)
        })
      });

      const coordinationAlerts = await runReleaseCommand([
        "alerts",
        "--store",
        releaseStore,
        "--agent-id",
        "agent_release_cli_workflow",
        "--sink",
        "console",
        "--alert-kind",
        "coordination_quality_regression",
        "--min-severity",
        "warning",
        "--json"
      ]);
      expect(coordinationAlerts.deliveryPlan.deliveries).toEqual([
        expect.objectContaining({
          sinkKind: "console",
          alertKind: "coordination_quality_regression",
          severity: "critical",
          releaseId: regressed.release.id
        })
      ]);
      expect(coordinationAlerts.summary).toMatchObject({
        summary: expect.objectContaining({ coordinationQualityDeliveries: 1 })
      });

      const dispatched = await runReleaseCommand([
        "alerts",
        "--store",
        releaseStore,
        "--agent-id",
        "agent_release_cli_workflow",
        "--sink",
        `file:${alertOutboxPath}`,
        "--min-severity",
        "critical",
        "--cadence",
        "hourly",
        "--dispatch",
        "--execute",
        "--dispatch-store",
        alertDispatchStore,
        "--json"
      ]);
      expect(dispatched.dispatchResult).toMatchObject({
        dryRun: false,
        summary: expect.objectContaining({ delivered: expect.any(Number), failed: 0 })
      });
      expect(await readFile(alertOutboxPath, "utf8")).toContain("multi_agent_regression");

      const dispatches = await runReleaseCommand([
        "alert-dispatches",
        "--dispatch-store",
        alertDispatchStore,
        "--status",
        "delivered",
        "--json"
      ]);
      expect(dispatches.count).toBe(1);
      expect(dispatches.dispatches[0]).toMatchObject({
        id: dispatched.dispatchResult.id,
        records: expect.arrayContaining([
          expect.objectContaining({ sinkKind: "file", status: "delivered" })
        ])
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to promote a release whose agent cannot run, and still promotes one that can (OMEGA-QA-017)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-promote-gate-"));
    try {
      const releaseStore = path.join(tmp, "releases.json");

      const unrunnablePath = path.join(tmp, "unrunnable.agent.json");
      await writeFile(unrunnablePath, JSON.stringify({
        id: "qa-agent",
        name: "QA Agent",
        instructions: "Review release readiness and support ticket triage with approval.",
        model: "echo",
        tools: ["search_docs", "approval_request"],
        skills: ["support-triage"],
        sandbox: { mode: "none" }
      }), "utf8");

      const blocked = await runReleaseCommand([
        "create", "--spec", unrunnablePath, "--policy", "development", "--store", releaseStore, "--json"
      ]);
      // The release-internal contract check now agrees with omega run: declared
      // but unregistered capabilities block the release, so it never reads ready.
      expect(blocked.release.status).toBe("blocked");
      expect(blocked.scorecard.readiness).toBe("blocked");
      expect(blocked.scorecard.score).toBeLessThan(100);

      const refused = await runReleaseCommand([
        "promote", blocked.release.id, "--store", releaseStore, "--environment", "staging", "--json"
      ]);
      expect(refused.promoted).toBe(false);
      expect(refused.reasons.map((reason: { readonly code: string }) => reason.code)).toEqual(
        expect.arrayContaining(["release.not_ready", "tool.unregistered", "skill.unregistered"])
      );
      // Nothing crossed the environment boundary.
      const listed = await runReleaseCommand(["list", "--store", releaseStore, "--json"]);
      expect(listed.releases).toHaveLength(1);
      expect(listed.releases[0]).toMatchObject({ id: blocked.release.id, status: "blocked" });

      const runnablePath = path.join(tmp, "runnable.agent.json");
      await writeFile(runnablePath, JSON.stringify({
        id: "clean-agent",
        name: "Clean Agent",
        instructions: "Summarize a release note.",
        model: "echo",
        tools: ["remember"],
        sandbox: { mode: "none" }
      }), "utf8");

      const ready = await runReleaseCommand([
        "create", "--spec", runnablePath, "--policy", "development", "--store", releaseStore, "--json"
      ]);
      expect(ready.release.status).toBe("ready");
      expect(ready.scorecard.readiness).toBe("promotable");

      const promoted = await runReleaseCommand([
        "promote", ready.release.id, "--store", releaseStore, "--environment", "staging", "--json"
      ]);
      expect(promoted.promoted).toBe(true);
      expect(promoted.release).toMatchObject({ status: "promoted", environment: "staging" });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not refuse a promotion for a model this CLI has no provider for (OMEGA-QA-017)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-cli-promote-model-"));
    try {
      const releaseStore = path.join(tmp, "releases.json");
      const specPath = path.join(tmp, "house-model.agent.json");
      await writeFile(specPath, JSON.stringify({
        id: "house-agent",
        name: "House Agent",
        instructions: "Summarize a release note.",
        model: "gemini-3.5-flash",
        tools: ["remember"],
        sandbox: { mode: "none" }
      }), "utf8");

      const created = await runReleaseCommand([
        "create", "--spec", specPath, "--policy", "development", "--store", releaseStore, "--json"
      ]);
      const refused = await runReleaseCommand([
        "promote", created.release.id, "--store", releaseStore, "--environment", "staging", "--json"
      ]);

      // Model resolution and contract policy depend on the provider registry
      // this CLI happens to hold, which is not the deployment's. Promotion may
      // only cite capability registration, plus the record's own gates.
      const codes: string[] = refused.reasons.map((reason: { readonly code: string }) => reason.code);
      expect(codes).not.toContain("model.unresolved");
      expect(codes).not.toContain("contract_policy.failed");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function runtimeSessionCommunicationEvalResponse(evalId: string): any {
  const workflowEvalResult = {
    id: evalId,
    name: "Runtime session communication eval",
    workflowId: "runtime-session-communication-cli-runtime-session",
    passed: true,
    score: 1,
    passedCases: 1,
    failedCases: 0,
    caseResults: [{
      id: "cli-runtime-session-communication",
      passed: true,
      score: 1,
      judgeResults: [{
        id: "runtime-session-messages",
        kind: "workflow.agent.messages",
        passed: true,
        score: 1,
        weight: 1,
        required: true,
        reason: "Protocol messages were captured."
      }]
    }],
    metadata: {
      protocol: "omega-runtime-session-communication-eval/v0",
      sessionId: "cli-runtime-session",
      profileId: "runtime-session-communication"
    }
  };
  return {
    result: {
      protocol: "omega-runtime-session-communication-eval/v0",
      id: "runtime_session_communication_eval_cli",
      sessionId: "cli-runtime-session",
      passed: true,
      score: 1,
      passThreshold: 1,
      workflowId: workflowEvalResult.workflowId,
      workflowEvalResult
    },
    summary: {
      sessionId: "cli-runtime-session",
      passed: true,
      workflowEval: { passed: true }
    },
    workflowEvalResult
  };
}

function runtimeSessionCommunicationEvalProofReceipt(workflowEvalResult: any): any {
  return {
    protocol: "omega-evidence-proof/v0",
    status: "passed",
    generatedAt: "2026-05-31T00:00:00.000Z",
    surface: "runtime-session-communication-eval",
    subject: {
      kind: "runtime_session_communication_eval",
      id: "runtime_session_communication_eval_cli_proof",
      ref: workflowEvalResult.id,
      metadata: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "cli-runtime-session",
        profileId: "runtime-session-communication"
      }
    },
    checks: [{
      id: "runtime_session_messages",
      status: "passed",
      assertions: ["Runtime-session messages were captured."],
      summary: "Runtime-session communication passed."
    }],
    metadata: {
      protocol: "omega-runtime-session-communication-eval/v0",
      sessionId: "cli-runtime-session",
      profileId: "runtime-session-communication",
      workflowEvalResult
    }
  };
}

function delegatedWorkReplayComparison(
  baselineSessionId: string,
  candidateSessionId: string,
  options: {
    readonly passed: boolean;
    readonly regressed: boolean;
    readonly improved: boolean;
    readonly score: number;
  }
): any {
  return {
    protocol: "omega-subagent-session-replay-comparison/v0",
    id: `subagent_replay_comparison_${baselineSessionId}_${candidateSessionId}`,
    generatedAt: "2026-06-01T05:00:00.000Z",
    baseline: {
      replayId: `subagent_replay_${baselineSessionId}`,
      sessionId: baselineSessionId,
      status: "succeeded",
      profileId: "reviewer",
      runtime: "review-agent",
      generatedAt: "2026-06-01T04:55:00.000Z"
    },
    candidate: {
      replayId: `subagent_replay_${candidateSessionId}`,
      sessionId: candidateSessionId,
      status: options.passed ? "succeeded" : "failed",
      profileId: "reviewer",
      runtime: "review-agent",
      generatedAt: "2026-06-01T04:59:00.000Z"
    },
    passed: options.passed,
    regressed: options.regressed,
    improved: options.improved,
    score: options.score,
    summary: options.passed ? "Candidate preserved delegated-work quality." : "Candidate delegated-work replay regressed.",
    metrics: {
      baselineCriticalFindings: 0,
      candidateCriticalFindings: options.passed ? 0 : 1,
      criticalFindingDelta: options.passed ? 0 : 1,
      baselineWarningFindings: 0,
      candidateWarningFindings: options.passed ? 0 : 1,
      warningFindingDelta: options.passed ? 0 : 1,
      baselineDurationMs: 1000,
      candidateDurationMs: options.passed ? 900 : 2400,
      durationDeltaMs: options.passed ? -100 : 1400,
      baselineTranscriptBytes: 128,
      candidateTranscriptBytes: options.passed ? 120 : 512,
      transcriptByteDelta: options.passed ? -8 : 384,
      baselineTimelineEvents: 4,
      candidateTimelineEvents: options.passed ? 4 : 3,
      timelineEventDelta: options.passed ? 0 : -1
    },
    changes: options.passed
      ? [{ kind: "budget", severity: "info", code: "duration_improved", summary: "Candidate completed faster." }]
      : [
          { kind: "status", severity: "critical", code: "status_changed", summary: "Candidate failed after baseline succeeded." },
          { kind: "budget", severity: "warning", code: "duration_regressed", summary: "Candidate took longer." }
        ]
  };
}

function agentOrchestrationReceipt(receiptId: string): any {
  return {
    protocol: "omega-agent-orchestration-receipt/v0",
    receiptId,
    planId: "agent-orchestration-plan-cli",
    fingerprint: `${receiptId}-fingerprint`,
    generatedAt: "2026-06-01T05:06:00.000Z",
    status: "ready",
    objective: "Ship a release through native agent orchestration.",
    traceId: "trace-agent-orchestration-cli",
    conversationId: "conversation-agent-orchestration-cli",
    gates: [
      { phase: "orient", status: "passed", summary: "Objective captured.", evidenceRefs: ["evidence:release-module"] },
      { phase: "divide", status: "passed", summary: "Work divided.", evidenceRefs: ["evidence:release-module"] },
      { phase: "lease", status: "passed", summary: "Context leased.", evidenceRefs: ["evidence:release-module"] },
      { phase: "delegate", status: "passed", summary: "Work delegated.", evidenceRefs: ["evidence:release-module"] },
      { phase: "synchronize", status: "passed", summary: "Commitment fulfilled.", evidenceRefs: ["evidence:release-module"] },
      { phase: "review", status: "passed", summary: "Review accepted.", evidenceRefs: ["evidence:release-module"] },
      { phase: "integrate", status: "passed", summary: "Work merged.", evidenceRefs: ["evidence:release-module"] },
      { phase: "consolidate", status: "passed", summary: "Learning consolidated.", evidenceRefs: ["memory:release-module-learning"] }
    ],
    issues: [],
    metrics: {
      participantCount: 4,
      requiredParticipantCount: 4,
      workItemCount: 1,
      delegatedWorkItems: 1,
      completedWorkItems: 1,
      failedWorkItems: 0,
      reviewedWorkItems: 1,
      mergedWorkItems: 1,
      consolidatedWorkItems: 1,
      contextLeaseCount: 1,
      commitmentCount: 1,
      fulfilledCommitments: 1,
      openCommitments: 0,
      dependencyViolations: 0,
      expectedEvidenceRefs: 1,
      observedEvidenceRefs: 2
    },
    evidenceRefs: ["evidence:release-module", "memory:release-module-learning"],
    nextActions: []
  };
}

function shipCockpitRouteDispatchReceipt(agentId: string, id: string): any {
  return {
    protocol: "omega-evidence-proof/v0",
    status: "passed",
    generatedAt: "2026-05-31T00:00:00.000Z",
    surface: "ship-cockpit-route-dispatch",
    subject: {
      kind: "ship_cockpit_route_dispatch",
      id,
      ref: `${id}-release`,
      metadata: {
        releaseId: `${id}-release`,
        agentId,
        action: "dispatch_release",
        laneId: "mission-control",
        command: "release.ship",
        operatorRole: "release-captain",
        owner: "release-captain"
      }
    },
    checks: [
      { id: "route_allowed", status: "passed", assertions: ["allowed=true"], summary: "Route allowed by cockpit policy." },
      { id: "owning_command_closed", status: "passed", assertions: ["status=closed"], summary: "Owning command closed." },
      { id: "rollback_context_preserved", status: "passed", assertions: ["rollback=ready"], summary: "Rollback context preserved." }
    ],
    evidenceRefs: {
      release: [`${id}-release`],
      agent: [agentId],
      owner: ["release-captain"],
      action: ["dispatch_release"]
    },
    metrics: {
      closed: 1,
      escalated: 0,
      blockers: 0,
      closureLatencyMs: 2400
    },
    metadata: {
      protocol: "omega-ship-cockpit-route-dispatch/v0",
      dispatchId: id,
      releaseId: `${id}-release`,
      agentId,
      action: "dispatch_release",
      laneId: "mission-control",
      command: "release.ship",
      policy: "two-key-release-command",
      operatorRole: "release-captain",
      owner: "release-captain",
      rollbackReadiness: "ready",
      memoryRollbackDiffRisk: "low",
      allowed: true,
      status: "closed",
      blockers: [],
      blockerCount: 0,
      closureLatencyMs: 2400,
      routeSummary: "Cockpit dispatch closed by owning command.",
      summary: "Ship cockpit route dispatch closed."
    }
  };
}

function launchEvidenceCommandCenterReceipt(id: string): any {
  return {
    protocol: "omega-evidence-proof/v0",
    status: "passed",
    generatedAt: "2026-06-01T00:00:00.000Z",
    surface: "builder-evidence-command-center",
    subject: {
      kind: "builder_evidence_command_center",
      id,
      ref: "command",
      metadata: {
        evidenceCommandProtocol: "omega-evidence-command-center/v0",
        status: "ready",
        tone: "good",
        route: "command",
        routeLabel: "Command Center"
      }
    },
    checks: [
      { id: "evidence_command_route", status: "passed", assertions: ["route=command"], summary: "Evidence command center has an actionable route." },
      { id: "evidence_command_lane_coverage", status: "passed", assertions: ["lanes=proof,release,runtime,learning,continuity"], summary: "Evidence command center covers launch lanes." },
      { id: "evidence_command_launch_posture", status: "passed", assertions: ["status=ready"], summary: "Launch evidence is ready." },
      { id: "evidence_command_metrics", status: "passed", assertions: ["readiness=96"], summary: "Evidence command metrics are recorded." }
    ],
    evidenceRefs: {
      evidenceCommandLanes: ["proof", "release", "runtime", "learning", "continuity"],
      routes: ["command", "proof", "release", "runs", "learning"]
    },
    metrics: {
      readiness: 96,
      queueActions: 2,
      requiredProofGates: 4,
      releaseGates: 6,
      proofReceipts: 5,
      passedProofReceipts: 5,
      warningProofReceipts: 0,
      failedProofReceipts: 0,
      runEvents: 8,
      learningDecisions: 1,
      reviewPackets: 2,
      blockedLanes: 0,
      warningLanes: 0
    },
    metadata: {
      headline: "Evidence ready for release",
      decision: "All launch evidence lanes are ready.",
      evidence: "4 gates / 5 receipts / 8 runtime events / 2 packets",
      nextAction: "Open Command Center",
      lanes: [
        { id: "proof", label: "Promotion proof", value: "ready", detail: "Proof receipts passed", owner: "Proof reviewer", route: "proof", tone: "good" },
        { id: "release", label: "Release packet", value: "ready", detail: "Release gates passed", owner: "Release manager", route: "release", tone: "good" },
        { id: "runtime", label: "Runtime trace", value: "ready", detail: "Runtime events loaded", owner: "Runtime operator", route: "runs", tone: "good" },
        { id: "learning", label: "Learning memory", value: "ready", detail: "Learning review captured", owner: "Learning steward", route: "learning", tone: "good" },
        { id: "continuity", label: "Review continuity", value: "ready", detail: "Review packets saved", owner: "Operator", route: "command", tone: "good" }
      ]
    }
  };
}

function releaseReadyBenchmarkDashboard(id: string, includeBridgeVerification = true): any {
  return {
    id,
    generatedAt: "2026-06-04T12:03:00.000Z",
    status: "ready",
    reasons: [],
    recommendations: [],
    official: {
      evidenceCount: 1,
      totalTrials: 10,
      resolvedTrials: 10,
      unresolvedTrials: 0,
      bestAccuracy: 1,
      latestAccuracy: 1,
      leaderboardCompatibleRuns: 1,
      publicSubsetRuns: 0,
      ...(includeBridgeVerification ? {
        bridgeVerification: {
          passed: 10,
          failed: 0,
          missing: 0
        }
      } : {}),
      datasets: ["terminal-bench@2.0"],
      runKinds: {
        leaderboard: 1
      }
    },
    gates: {
      total: 1,
      passed: 1,
      failed: 0,
      presetCounts: {
        "leaderboard-top5": 1
      },
      failedReasons: []
    }
  };
}

function releaseReadyBenchmarkTop5PriorityPlan(id: string): any {
  const nextCommand = `omega bench score-loop-next /workspace/omega/.omega/${id}.score-loop.json --check --json`;
  const priority = {
    rank: 1,
    id: `${id}-priority-1`,
    module: "repair-lane-throughput",
    title: "Close the next Terminal-Bench repair lane",
    urgency: "critical",
    priorityScore: 100,
    reason: "Top-5 progress depends on turning score-loop repair evidence into repeated executed improvements before any UI work.",
    blockerCount: 0,
    evidenceRefs: [`omega://terminal-bench/score-loop/${id}-score-loop`],
    recommendedCommands: [nextCommand],
    exitEvidence: ["updated score-loop receipt and refreshed benchmark dashboard"]
  };
  return {
    protocol: "omega-terminal-bench-top5-priority-plan/v0",
    planId: `${id}-top5-priority-plan`,
    fingerprint: `${id}-top5-priority-plan-fingerprint`,
    createdAt: "2026-06-04T12:03:30.000Z",
    scoreLoop: {
      planId: `${id}-score-loop`,
      fingerprint: `${id}-score-loop-fingerprint`,
      path: `/workspace/omega/.omega/${id}.score-loop.json`,
      decisionAction: "repair",
      decisionCommandAvailable: true
    },
    target: {
      presetId: "leaderboard-top5",
      metric: "pass@5",
      requiredScore: 0.8,
      latestScore: 1,
      bestScore: 1,
      gapToRequired: 0,
      metricAvailable: true
    },
    firstMilestone: {
      id: "terminal-bench-top5-no-ui",
      summary: "Ship the no-UI prototype toward Terminal-Bench top-5 before UI work.",
      uiDeferred: true
    },
    priorities: [priority],
    selectedPriority: priority,
    nextCommand,
    nextActions: ["Run the selected repair-lane-throughput command and feed the result back into the score loop."],
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: ["Priority plans rank modules from redacted benchmark metadata only."]
    }
  };
}

async function runReleaseCommand(args: string[], overrides: Partial<Omit<ReleaseCommandIo, "stdout" | "stdin">> = {}): Promise<any> {
  const chunks: string[] = [];
  const io: ReleaseCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    },
    stdin: emptyStdin(),
    ...overrides
  };
  await releaseCommand(args, io);
  return JSON.parse(chunks.join("")) as any;
}

async function runReleaseCommandExit(
  args: string[],
  overrides: Partial<Omit<ReleaseCommandIo, "stdout" | "stdin">> = {}
): Promise<{ readonly code: number; readonly json: any }> {
  const chunks: string[] = [];
  const io: ReleaseCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    },
    stdin: emptyStdin(),
    ...overrides
  };
  const code = await releaseCommand(args, io);
  return { code, json: JSON.parse(chunks.join("")) as any };
}

async function saveSqliteDelegatedWorkRecord(
  storePath: string,
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) {
  const store = await SqliteOmegaDelegatedWorkArtifactStore.open(storePath);
  try {
    return await store.save(input);
  } finally {
    store.close();
  }
}

async function* emptyStdin(): AsyncIterable<Buffer | string> {
  // No stdin content is needed for these command-path tests.
}
