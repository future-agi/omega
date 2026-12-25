import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  benchSchedulePlanCommand,
  benchSchedulePreflightCommand,
  benchScheduleRunCommand,
  benchScheduleRunsCommand,
  scheduledRunRecordStatusFromArg
} from "./bench-schedule-command.js";

describe("bench schedule CLI commands", () => {
  it("creates a deterministic scheduled public-subset plan and records it", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-plan-"));
    const storePath = path.join(tmp, "scheduled-runs.sqlite");
    const planPath = path.join(tmp, "plan.json");
    const manifestPath = path.join(tmp, "manifest.json");
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      await expect(benchSchedulePlanCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-api-key-env",
        "OMEGA_MODEL_API_KEY",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-public-subset-proof",
        "--output-dir",
        path.join(tmp, "runs"),
        "--schedule-run-store",
        storePath,
        "--record",
        "--out",
        planPath,
        "--manifest-out",
        manifestPath,
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output).toMatchObject({
        out: planPath,
        manifestOut: manifestPath,
        recordStore: storePath,
        record: {
          scheduleId: "nightly-public-subset",
          presetId: "public-subset",
          status: "planned"
        },
        plan: {
          scheduleId: "nightly-public-subset",
          presetId: "public-subset",
          due: true,
          runId: "nightly-public-subset-proof",
          manifest: {
            runner: "harbor",
            dataset: "terminal-bench@2.0",
            agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
            agentKwargs: expect.arrayContaining([
              "omega_api_key_env=OMEGA_MODEL_API_KEY"
            ]),
            runnerEnv: expect.arrayContaining([
              expect.stringContaining("PYTHONPATH=")
            ]),
            model: "futureagi/omega-terminal"
          }
        }
      });
      expect(output.plan.commands.runAndImport).toEqual(expect.arrayContaining([
        "official-run",
        "--import",
        "--evidence-out",
        output.plan.paths.evidencePath,
        "--receipt-out",
        output.plan.paths.receiptPath
      ]));
      expect(output.plan.commands.officialRun).toEqual(expect.arrayContaining([
        "official-run",
        "--receipt-out",
        output.plan.paths.receiptPath
      ]));
      expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
        scheduleId: "nightly-public-subset",
        receiptPath: output.plan.paths.receiptPath,
        manifest: {
          dataset: "terminal-bench@2.0"
        }
      });
      expect(JSON.parse(await readFile(manifestPath, "utf8"))).toMatchObject({
        runner: "harbor",
        dataset: "terminal-bench@2.0"
      });

      writes.length = 0;
      await expect(benchScheduleRunsCommand([
        "--schedule-run-store",
        storePath,
        "--schedule-id",
        "nightly-public-subset",
        "--json"
      ])).resolves.toBe(0);
      const listed = JSON.parse(writes.join("")) as any;
      expect(listed).toMatchObject({
        store: storePath,
        count: 1,
        records: [
          {
            scheduleId: "nightly-public-subset",
            status: "planned",
            runId: "nightly-public-subset-proof"
          }
        ]
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("executes a scheduled run, imports evidence, and stores an official-run receipt", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-run-"));
    const storePath = path.join(tmp, "scheduled-runs.json");
    const receiptOut = path.join(tmp, "custom-receipt.json");
    const failureFeedbackOut = path.join(tmp, "official-failure-feedback.json");
    const attemptFeedbackOut = path.join(tmp, "attempt-feedback.json");
    const scoreLoopOut = path.join(tmp, "score-loop.json");
    const top5PriorityPlanOut = path.join(tmp, "top5-priority-plan.json");
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const envSecret = "super-secret-schedule-value";
      const runner = await createFakeScheduleRunner(tmp, 0, { TEST_SCHEDULE_TOKEN: envSecret });
      const envFile = path.join(tmp, ".env");
      const omegaCliPath = path.join(tmp, "packages", "cli", "dist", "index.js");
      const proofPath = path.join(tmp, "harbor-repair-proof.json");
      await writeFile(proofPath, JSON.stringify(createPassedHarborRepairProof(), null, 2), "utf8");
      await writeFile(envFile, `TEST_SCHEDULE_TOKEN='${envSecret}' # loaded only at execution time\n`, "utf8");
      await expect(benchScheduleRunCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--agent",
        "oracle",
        "--model",
        "futureagi/omega-terminal",
        "--runner",
        "tb",
        "--tb",
        runner,
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-executed",
        "--output-dir",
        path.join(tmp, "runs"),
        "--schedule-run-store",
        storePath,
        "--execute",
        "--import",
        "--dashboard",
        "--harbor-repair-proof",
        proofPath,
        "--runner-env-file",
        envFile,
        "--omega-cli",
        omegaCliPath,
        "--receipt-out",
        receiptOut,
        "--score-loop",
        "--failure-feedback-out",
        failureFeedbackOut,
        "--attempt-feedback-out",
        attemptFeedbackOut,
        "--score-loop-out",
        scoreLoopOut,
        "--top5-priority-plan-out",
        top5PriorityPlanOut,
        "--target-score",
        "0.8",
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output).toMatchObject({
        store: storePath,
        record: {
          scheduleId: "nightly-public-subset",
          runId: "nightly-executed",
          status: "completed",
          exitCode: 0,
          receiptPath: receiptOut,
          officialFailureFeedbackPath: failureFeedbackOut,
          attemptFeedbackPath: attemptFeedbackOut,
          scoreLoopPath: scoreLoopOut,
          top5PriorityPlanPath: top5PriorityPlanOut,
          controllerSummary: {
            planId: "nightly-executed-score-loop",
            decisionAction: "repair",
            decisionCommand: expect.stringContaining("omega bench score-loop-dispatch"),
            top5PriorityPlanId: "nightly-executed-top5-priority-plan",
            selectedTop5Module: "official-harness-parity",
            top5NextCommand: expect.stringContaining("omega bench official-plan")
          },
          dashboardPath: expect.any(String)
        }
      });
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt).toMatchObject({
        protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
        status: "succeeded",
        exitCode: 0,
        integrity: {
          importAttempted: true,
          imported: true
        }
      });
      expect(receipt.metadata.envFileKeys).toEqual(["TEST_SCHEDULE_TOKEN"]);
      expect(JSON.stringify(receipt)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(output)).not.toContain(envSecret);
      expect(JSON.stringify(receipt)).not.toContain(envSecret);
      const failureFeedback = JSON.parse(await readFile(failureFeedbackOut, "utf8")) as any;
      expect(failureFeedback).toMatchObject({
        protocol: "omega-terminal-bench-official-failure-feedback/v0",
        evidenceId: expect.any(String),
        runId: "nightly-executed",
        metadata: {
          command: "bench schedule-run",
          scheduleId: "nightly-public-subset"
        }
      });
      const attemptFeedback = JSON.parse(await readFile(attemptFeedbackOut, "utf8")) as any;
      expect(attemptFeedback).toMatchObject({
        protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
        sourceOfficialRunIds: ["nightly-executed"],
        sourceOfficialFailureFeedbackIds: [failureFeedback.feedbackId]
      });
      const scoreLoop = JSON.parse(await readFile(scoreLoopOut, "utf8")) as any;
      expect(scoreLoop).toMatchObject({
        protocol: "omega-terminal-bench-score-loop/v0",
        planId: "nightly-executed-score-loop",
        target: {
          presetId: "leaderboard-top5",
          metric: "pass@5",
          requiredScore: 0.8
        },
        runs: {
          count: 1,
          latestRunId: "nightly-executed"
        },
        metadata: {
          source: "omega-cli",
          command: "bench schedule-run",
          scheduleId: "nightly-public-subset",
          officialFailureFeedbackPath: failureFeedbackOut,
          attemptFeedbackPath: attemptFeedbackOut,
          omegaCliPath,
          commandPaths: {
            officialRunId: "nightly-executed-score-loop-next",
            officialOutputDir: expect.stringContaining("nightly-executed-score-loop-next"),
            manifestPath: expect.stringContaining("manifest.json"),
            receiptPath: expect.stringContaining("official-run-receipt.json"),
            evidencePath: expect.stringContaining("official-evidence.json"),
            failureFeedbackPath: expect.stringContaining("official-failure-feedback.json"),
            gatePath: expect.stringContaining("official-gate.json"),
            dashboardPath: expect.stringContaining("dashboard.json"),
            dispatchPath: expect.stringContaining("score-loop-dispatch.json"),
            workerPoolEvalPath: expect.stringContaining("score-loop-worker-pool.eval.json"),
            runChainReceiptPath: expect.stringContaining("score-loop-run-chain.receipt.json"),
            cyclePlanPath: expect.stringContaining("score-loop-cycle.json"),
            cycleRunReceiptPath: expect.stringContaining("score-loop-cycle-run.receipt.json"),
            nextScoreLoopPath: expect.stringContaining("next-score-loop.json"),
            top5PriorityPlanPath: top5PriorityPlanOut
          }
        }
      });
      const top5PriorityPlan = JSON.parse(await readFile(top5PriorityPlanOut, "utf8")) as any;
      expect(top5PriorityPlan).toMatchObject({
        protocol: "omega-terminal-bench-top5-priority-plan/v0",
        planId: "nightly-executed-top5-priority-plan",
        scoreLoop: {
          planId: "nightly-executed-score-loop",
          path: scoreLoopOut,
          decisionAction: "repair",
          decisionCommandAvailable: true
        },
        firstMilestone: {
          id: "terminal-bench-top5-no-ui",
          uiDeferred: true
        },
        selectedPriority: {
          module: "official-harness-parity",
          recommendedCommands: expect.arrayContaining([
            scoreLoop.commands.officialPlan,
            scoreLoop.commands.officialRun
          ])
        },
        nextCommand: scoreLoop.commands.officialPlan,
        metadata: {
          source: "omega-cli",
          command: "bench schedule-run",
          scheduleId: "nightly-public-subset",
          scoreLoopPath: scoreLoopOut,
          firstMilestone: "terminal-bench-top5-no-ui"
        }
      });
      expect(scoreLoop.commands.attemptFeedback).toContain(failureFeedbackOut);
      expect(scoreLoop.decision.action).toBe("repair");
      expect(scoreLoop.commands.officialPlan).toContain("omega bench official-plan");
      expect(scoreLoop.commands.officialPlan).toContain("--omega-attempt-feedback");
      expect(scoreLoop.commands.officialPlan).toContain(attemptFeedbackOut);
      expect(scoreLoop.commands.officialPlan).toContain("--run-id nightly-executed-score-loop-next");
      expect(scoreLoop.commands.officialPlan).toContain("--out");
      expect(scoreLoop.commands.officialPlan).toContain("manifest.json");
      expect(scoreLoop.commands.officialPreflight).toContain("omega bench official-run");
      expect(scoreLoop.commands.officialPreflight).toContain("--dry-run");
      expect(scoreLoop.commands.officialRun).toContain("omega bench official-run");
      expect(scoreLoop.commands.officialRun).toContain("--import");
      expect(scoreLoop.commands.officialRun).toContain("--evidence-out");
      expect(scoreLoop.commands.officialRun).toContain("--feedback-out");
      expect(scoreLoop.commands.officialRun).toContain("--runner-env-file");
      expect(scoreLoop.commands.officialImport).toContain("omega bench official-import");
      expect(scoreLoop.commands.officialImport).toContain("--feedback-out");
      expect(scoreLoop.commands.officialGate).toContain("omega bench official-gate");
      expect(scoreLoop.commands.dashboard).toContain("omega bench dashboard");
      expect(scoreLoop.commands.scoreLoopRunNext).toContain("omega bench score-loop-next");
      expect(scoreLoop.commands.scoreLoopRunNext).toContain(scoreLoopOut);
      expect(scoreLoop.commands.scoreLoopRunChain).toContain("omega bench score-loop-run-chain");
      expect(scoreLoop.commands.scoreLoopRunChain).toContain(scoreLoopOut);
      expect(scoreLoop.commands.scoreLoopRunChain).toContain("--runner-env-file");
      expect(scoreLoop.commands.scoreLoopRunChain).toContain(`--omega-cli ${omegaCliPath}`);
      expect(scoreLoop.commands.scoreLoopCycle).toContain("omega bench score-loop-cycle");
      expect(scoreLoop.commands.scoreLoopCycle).toContain(`--omega-cli ${omegaCliPath}`);
      expect(scoreLoop.commands.scoreLoopCycleRun).toContain("omega bench score-loop-cycle-run");
      expect(scoreLoop.commands.scoreLoopCycleRun).toContain(`--omega-cli ${omegaCliPath}`);
      expect(scoreLoop.commands.scoreLoopDispatch).toContain("omega bench score-loop-dispatch");
      expect(scoreLoop.commands.scoreLoopDispatch).toContain(scoreLoopOut);
      expect(scoreLoop.commands.scoreLoopDispatch).toContain("--worker-pool-eval-out");
      expect(scoreLoop.commands.scoreLoopDispatch).toContain("--runner-env-file");
      expect(scoreLoop.commands.scoreLoopDispatch).toContain(`--omega-cli ${omegaCliPath}`);
      expect(scoreLoop.commands.decisionCommand).toBe(scoreLoop.commands.scoreLoopDispatch);
      expect(JSON.stringify(failureFeedback)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(attemptFeedback)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(scoreLoop)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(top5PriorityPlan)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(failureFeedback)).not.toContain(envSecret);
      expect(JSON.stringify(attemptFeedback)).not.toContain(envSecret);
      expect(JSON.stringify(scoreLoop)).not.toContain(envSecret);
      expect(JSON.stringify(top5PriorityPlan)).not.toContain(envSecret);
      const store = JSON.parse(await readFile(storePath, "utf8")) as any;
      expect(JSON.stringify(store)).not.toContain(envSecret);
      expect(store.records[0]).toMatchObject({
        status: "completed",
        receiptPath: receiptOut,
        officialFailureFeedbackPath: failureFeedbackOut,
        attemptFeedbackPath: attemptFeedbackOut,
        scoreLoopPath: scoreLoopOut,
        top5PriorityPlanPath: top5PriorityPlanOut,
        controllerSummary: {
          planId: "nightly-executed-score-loop",
          decisionAction: "repair",
          top5PriorityPlanId: "nightly-executed-top5-priority-plan",
          selectedTop5Module: "official-harness-parity"
        }
      });
      writes.length = 0;
      await expect(benchScheduleRunsCommand([
        "--schedule-run-store",
        storePath
      ])).resolves.toBe(0);
      const listOutput = writes.join("");
      expect(listOutput).toContain("controller=repair");
      expect(listOutput).toContain("top5=official-harness-parity");
      writes.length = 0;
      await expect(benchScheduleRunsCommand([
        "--schedule-run-store",
        storePath,
        "--next-actions"
      ])).resolves.toBe(0);
      const nextActionsOutput = writes.join("");
      expect(nextActionsOutput).toContain("Scheduled benchmark run next actions");
      expect(nextActionsOutput).toContain("Decision command: omega bench score-loop-dispatch");
      expect(nextActionsOutput).toContain("Top-5 next command: omega bench official-plan");
      expect(nextActionsOutput).toContain(`Score loop: ${scoreLoopOut}`);
      expect(nextActionsOutput).toContain(`Top-5 priority plan: ${top5PriorityPlanOut}`);
      writes.length = 0;
      await expect(benchScheduleRunsCommand([
        "--schedule-run-store",
        storePath,
        "--next-actions",
        "--json"
      ])).resolves.toBe(0);
      const nextActionsJson = JSON.parse(writes.join("")) as any;
      expect(nextActionsJson.nextActions[0]).toMatchObject({
        id: "nightly-public-subset-nightly-executed",
        controllerAction: "repair",
        selectedTop5Module: "official-harness-parity",
        scoreLoopPath: scoreLoopOut,
        top5PriorityPlanPath: top5PriorityPlanOut,
        decisionCommand: expect.stringContaining("omega bench score-loop-dispatch"),
        top5NextCommand: expect.stringContaining("omega bench official-plan"),
        nextCommand: expect.stringContaining("omega bench score-loop-dispatch")
      });
      const dashboard = JSON.parse(await readFile(output.record.dashboardPath, "utf8")) as any;
      expect(dashboard.harborRepairProofs).toMatchObject({
        total: 1,
        passed: 1,
        safeRuntimeRequired: 1,
        missingSafeRuntime: 0,
        latestTaskId: "task-a"
      });
      expect(dashboard.metadata.harborRepairProofPaths).toEqual([proofPath]);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("names a repair proof that is not valid JSON and the place, and repeats nothing of it", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-not-json-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      const value = ["zqv", "wkx", "jyp"].join("");
      const proofPath = path.join(tmp, "proof.json");
      await writeFile(proofPath, `{\n  "note": ${value}\n}`, "utf8");
      const thrown = await benchScheduleRunCommand([
        "--schedule-id", "nightly-public-subset", "--preset", "public-subset", "--agent", "oracle",
        "--model", "futureagi/omega-terminal", "--runner", "tb", "--tb", await createFakeScheduleRunner(tmp, 0),
        "--dataset", "terminal-bench-core==0.1.1", "--now", "2026-06-04T00:00:00.000Z", "--force",
        "--run-id", "nightly-executed", "--output-dir", path.join(tmp, "runs"),
        "--schedule-run-store", path.join(tmp, "scheduled-runs.json"), "--execute", "--import", "--dashboard",
        "--harbor-repair-proof", proofPath, "--omega-cli", path.join(tmp, "packages", "cli", "dist", "index.js")
      ]).then(() => "", (error: Error) => error.message);
      const said = `${writes.join("")}${thrown}`;
      expect(said).toContain("proof.json is not valid JSON: invalid JSON syntax at position 12 (line 2 column 11)");
      for (let at = 0; at + 4 <= value.length; at += 1) expect(said).not.toContain(value.slice(at, at + 4));
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes a failed official-run receipt for non-zero scheduled runner exits", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-run-fail-"));
    const storePath = path.join(tmp, "scheduled-runs.json");
    const receiptOut = path.join(tmp, "failed-receipt.json");
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const runner = await createFakeScheduleRunner(tmp, 9);
      await expect(benchScheduleRunCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--agent",
        "oracle",
        "--model",
        "futureagi/omega-terminal",
        "--runner",
        "tb",
        "--tb",
        runner,
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-failed",
        "--output-dir",
        path.join(tmp, "runs"),
        "--schedule-run-store",
        storePath,
        "--execute",
        "--receipt-out",
        receiptOut,
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output).toMatchObject({
        record: {
          status: "failed",
          exitCode: 9,
          receiptPath: receiptOut
        }
      });
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt).toMatchObject({
        protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
        status: "failed",
        exitCode: 9,
        integrity: {
          importAttempted: false,
          imported: false
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("salvages imported evidence and controller artifacts from non-zero scheduled runner exits", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-run-fail-salvage-"));
    const storePath = path.join(tmp, "scheduled-runs.json");
    const receiptOut = path.join(tmp, "failed-salvage-receipt.json");
    const failureFeedbackOut = path.join(tmp, "failed-salvage-official-failure-feedback.json");
    const attemptFeedbackOut = path.join(tmp, "failed-salvage-attempt-feedback.json");
    const scoreLoopOut = path.join(tmp, "failed-salvage-score-loop.json");
    const top5PriorityPlanOut = path.join(tmp, "failed-salvage-top5-priority-plan.json");
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const runner = await createFakeScheduleRunner(tmp, 7);
      await expect(benchScheduleRunCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--agent",
        "oracle",
        "--model",
        "futureagi/omega-terminal",
        "--runner",
        "tb",
        "--tb",
        runner,
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-failed-salvage",
        "--output-dir",
        path.join(tmp, "runs"),
        "--schedule-run-store",
        storePath,
        "--execute",
        "--import",
        "--dashboard",
        "--receipt-out",
        receiptOut,
        "--score-loop",
        "--failure-feedback-out",
        failureFeedbackOut,
        "--attempt-feedback-out",
        attemptFeedbackOut,
        "--score-loop-out",
        scoreLoopOut,
        "--top5-priority-plan-out",
        top5PriorityPlanOut,
        "--target-score",
        "0.8",
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      expect(output).toMatchObject({
        record: {
          status: "failed",
          exitCode: 7,
          receiptPath: receiptOut,
          evidencePath: expect.stringContaining("evidence.json"),
          officialFailureFeedbackPath: failureFeedbackOut,
          attemptFeedbackPath: attemptFeedbackOut,
          scoreLoopPath: scoreLoopOut,
          top5PriorityPlanPath: top5PriorityPlanOut,
          controllerSummary: {
            planId: "nightly-failed-salvage-score-loop",
            decisionAction: expect.any(String),
            decisionCommand: expect.any(String),
            top5PriorityPlanId: "nightly-failed-salvage-top5-priority-plan",
            selectedTop5Module: expect.any(String),
            top5NextCommand: expect.any(String)
          },
          dashboardPath: expect.any(String),
          error: "Official benchmark command exited with code 7."
        }
      });
      const receipt = JSON.parse(await readFile(receiptOut, "utf8")) as any;
      expect(receipt).toMatchObject({
        protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
        status: "failed",
        exitCode: 7,
        integrity: {
          importAttempted: true,
          imported: true
        },
        evidencePath: expect.stringContaining("evidence.json"),
        metadata: {
          runnerExitCode: 7,
          runnerStatus: "failed"
        }
      });
      const evidence = JSON.parse(await readFile(output.record.evidencePath, "utf8")) as any;
      const failureFeedback = JSON.parse(await readFile(failureFeedbackOut, "utf8")) as any;
      const attemptFeedback = JSON.parse(await readFile(attemptFeedbackOut, "utf8")) as any;
      const scoreLoop = JSON.parse(await readFile(scoreLoopOut, "utf8")) as any;
      const top5PriorityPlan = JSON.parse(await readFile(top5PriorityPlanOut, "utf8")) as any;
      const dashboard = JSON.parse(await readFile(output.record.dashboardPath, "utf8")) as any;

      expect(evidence).toMatchObject({
        metadata: {
          runId: "nightly-failed-salvage"
        }
      });
      expect(failureFeedback).toMatchObject({
        protocol: "omega-terminal-bench-official-failure-feedback/v0",
        runId: "nightly-failed-salvage"
      });
      expect(attemptFeedback).toMatchObject({
        protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
        sourceOfficialRunIds: ["nightly-failed-salvage"]
      });
      expect(scoreLoop).toMatchObject({
        protocol: "omega-terminal-bench-score-loop/v0",
        runs: {
          latestRunId: "nightly-failed-salvage"
        },
        metadata: {
          command: "bench schedule-run"
        }
      });
      expect(top5PriorityPlan).toMatchObject({
        protocol: "omega-terminal-bench-top5-priority-plan/v0",
        scoreLoop: {
          path: scoreLoopOut,
          decisionAction: scoreLoop.decision.action
        },
        firstMilestone: {
          id: "terminal-bench-top5-no-ui",
          uiDeferred: true
        }
      });
      expect(dashboard).toMatchObject({
        official: {
          evidenceCount: 1,
          publicSubsetRuns: 1,
          latestAccuracy: 1,
          bridgeVerification: {
            missing: 1
          }
        },
        gates: {
          failed: 1
        },
        metadata: {
          runId: "nightly-failed-salvage"
        }
      });
      const store = JSON.parse(await readFile(storePath, "utf8")) as any;
      expect(store.records[0]).toMatchObject({
        status: "failed",
        exitCode: 7,
        evidencePath: output.record.evidencePath,
        officialFailureFeedbackPath: failureFeedbackOut,
        attemptFeedbackPath: attemptFeedbackOut,
        scoreLoopPath: scoreLoopOut,
        top5PriorityPlanPath: top5PriorityPlanOut,
        controllerSummary: {
          planId: "nightly-failed-salvage-score-loop",
          top5PriorityPlanId: "nightly-failed-salvage-top5-priority-plan"
        }
      });
      expect(JSON.stringify(output)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(receipt)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(scoreLoop)).not.toContain("PRIVATE TASK TEXT");
      expect(JSON.stringify(top5PriorityPlan)).not.toContain("PRIVATE TASK TEXT");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("threads attempt-feedback hints into scheduled Omega score-loop rerun commands", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-run-omega-hint-"));
    const storePath = path.join(tmp, "scheduled-runs.json");
    const receiptOut = path.join(tmp, "omega-hint-receipt.json");
    const failureFeedbackOut = path.join(tmp, "omega-hint-official-failure-feedback.json");
    const attemptFeedbackOut = path.join(tmp, "omega-hint-attempt-feedback.json");
    const scoreLoopOut = path.join(tmp, "omega-hint-score-loop.json");
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const runner = await createFakeScheduleRunner(tmp, 0, {}, {
        results: [
          { task_id: "task-a", trial_name: "trial-a", instruction: "PRIVATE TASK TEXT", is_resolved: false, failure_mode: "test_assertion" }
        ]
      });
      await expect(benchScheduleRunCommand([
        "--schedule-id",
        "nightly-omega-hint",
        "--preset",
        "public-subset",
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-api-key-env",
        "OMEGA_MODEL_API_KEY",
        "--runner",
        "tb",
        "--tb",
        runner,
        "--dataset",
        "terminal-bench-core==0.1.1",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-omega-hint",
        "--output-dir",
        path.join(tmp, "runs"),
        "--schedule-run-store",
        storePath,
        "--execute",
        "--import",
        "--receipt-out",
        receiptOut,
        "--score-loop",
        "--failure-feedback-out",
        failureFeedbackOut,
        "--attempt-feedback-out",
        attemptFeedbackOut,
        "--score-loop-out",
        scoreLoopOut,
        "--json"
      ])).resolves.toBe(0);

      const output = JSON.parse(writes.join("")) as any;
      const scoreLoop = JSON.parse(await readFile(scoreLoopOut, "utf8")) as any;
      const attemptFeedback = JSON.parse(await readFile(attemptFeedbackOut, "utf8")) as any;

      expect(output.record).toMatchObject({
        status: "completed",
        scoreLoopPath: scoreLoopOut,
        attemptFeedbackPath: attemptFeedbackOut
      });
      expect(attemptFeedback.metrics).toMatchObject({
        officialBridgeVerificationMissing: 1
      });
      expect(scoreLoop.commands.officialPlan).toContain("--omega-attempt-feedback");
      expect(scoreLoop.commands.officialPlan).toContain(attemptFeedbackOut);
      expect(scoreLoop.commands.officialPlan).toContain("omega_attempt_strategies=spec-audit,test-first,baseline-repair,dependency-scout,adversarial-verifier");
      expect(scoreLoop.commands.officialPlan).toContain("omega_attempt_feedback_hint=");
      expect(scoreLoop.commands.officialPlan).toContain("official_bridge_verification_gap");
      expect(scoreLoop.commands.officialPlan).toContain("bridge_missing=1");
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns a non-zero result for blocked preflight gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-preflight-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousExitCode = process.exitCode;
    const previousApiKey = process.env.OMEGA_MODEL_API_KEY;
    process.exitCode = undefined;
    delete process.env.OMEGA_MODEL_API_KEY;

    try {
      await expect(benchSchedulePreflightCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-api-key-env",
        "OMEGA_MODEL_API_KEY",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-public-subset-preflight",
        "--output-dir",
        path.join(tmp, "runs"),
        "--harbor",
        path.join(tmp, "missing-harbor"),
        "--json"
      ])).resolves.toBe(1);
      expect(process.exitCode).toBe(1);
      const output = JSON.parse(writes.join("")) as any;
      expect(output.preflight).toMatchObject({
        status: "blocked",
        scheduleId: "nightly-public-subset",
        runId: "nightly-public-subset-preflight"
      });
      expect(output.preflight.command).toEqual(expect.arrayContaining([
        "--agent-import-path",
        "omega_tb_agent:OmegaTerminalBenchAgent",
        "--agent-kwarg",
        "omega_api_key_env=OMEGA_MODEL_API_KEY"
      ]));
      expect(output.preflight.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "runner_executable",
          status: "failed"
        }),
        expect.objectContaining({
          id: "model_credential",
          status: "failed",
          message: "Model credential env OMEGA_MODEL_API_KEY is not available from host env, runner env file, or runner env."
        })
      ]));
    } finally {
      process.exitCode = previousExitCode;
      if (previousApiKey === undefined) {
        delete process.env.OMEGA_MODEL_API_KEY;
      } else {
        process.env.OMEGA_MODEL_API_KEY = previousApiKey;
      }
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("checks Omega bridge build freshness during schedule preflight", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-preflight-bridge-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousExitCode = process.exitCode;
    const previousCwd = process.cwd();
    process.exitCode = undefined;

    try {
      const runner = await createFakeScheduleRunner(tmp, 0);
      const envFile = path.join(tmp, ".env");
      await writeFile(envFile, "OMEGA_MODEL_API_KEY='unit-test-key'\n", "utf8");
      await writeFakeOmegaBridgeBuild(tmp);
      process.chdir(tmp);

      const readyCode = await benchSchedulePreflightCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-api-key-env",
        "OMEGA_MODEL_API_KEY",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-public-subset-preflight-bridge-ready",
        "--output-dir",
        path.join(tmp, "runs-ready"),
        "--harbor",
        runner,
        "--runner-env-file",
        envFile,
        "--harness-provenance-verified",
        "--dataset-revision-verified",
        "--json"
      ]);
      expect([0, 1]).toContain(readyCode);
      const readyOutput = JSON.parse(writes.join("")) as any;
      expect(readyOutput.preflight.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "omega_bridge_build",
          status: "passed",
          message: "Omega Terminal-Bench bridge and bench dist asset-preflight exports are ready."
        })
      ]));
      expect(readyOutput.preflight.metadata).toMatchObject({
        omegaBridgeBuildChecked: true,
        omegaBridgeBuildReady: true,
        omegaBridgePath: expect.stringContaining(path.join("examples", "omega-tb-bridge.mjs")),
        omegaBenchDistIndexPath: expect.stringContaining(path.join("packages", "bench", "dist", "index.js")),
        omegaBenchDistAssetPreflightPath: expect.stringContaining(path.join("packages", "bench", "dist", "bridge-asset-preflight.js"))
      });

      writes.length = 0;
      process.exitCode = undefined;
      await writeFakeOmegaBridgeBuild(tmp, { omitTokenSelector: true });
      await expect(benchSchedulePreflightCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-api-key-env",
        "OMEGA_MODEL_API_KEY",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-public-subset-preflight-bridge-stale",
        "--output-dir",
        path.join(tmp, "runs-stale"),
        "--harbor",
        runner,
        "--runner-env-file",
        envFile,
        "--harness-provenance-verified",
        "--dataset-revision-verified",
        "--json"
      ])).resolves.toBe(1);
      const staleOutput = JSON.parse(writes.join("")) as any;
      expect(staleOutput.preflight.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "omega_bridge_build",
          status: "failed",
          message: "Omega Terminal-Bench bridge build is stale; missing bench dist export(s): selectTerminalBenchInitialAssetGroundingPreflightToken."
        })
      ]));
      expect(staleOutput.preflight.metadata).toMatchObject({
        omegaBridgeBuildChecked: true,
        omegaBridgeBuildReady: false,
        omegaBridgeBuildMissingExports: ["selectTerminalBenchInitialAssetGroundingPreflightToken"]
      });
    } finally {
      process.chdir(previousCwd);
      process.exitCode = previousExitCode;
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("loads schedule preflight credentials from a runner env file without leaking values", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-schedule-preflight-env-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previousExitCode = process.exitCode;
    const previousApiKey = process.env.OMEGA_MODEL_API_KEY;
    process.exitCode = undefined;
    delete process.env.OMEGA_MODEL_API_KEY;

    try {
      const envSecret = "super-secret-preflight-value";
      const runner = await createFakeScheduleRunner(tmp, 0);
      const envFile = path.join(tmp, ".env");
      await writeFile(envFile, `OMEGA_MODEL_API_KEY='${envSecret}'\n`, "utf8");

      const code = await benchSchedulePreflightCommand([
        "--schedule-id",
        "nightly-public-subset",
        "--preset",
        "public-subset",
        "--omega-agent",
        "--model",
        "futureagi/omega-terminal",
        "--omega-api-key-env",
        "OMEGA_MODEL_API_KEY",
        "--now",
        "2026-06-04T00:00:00.000Z",
        "--force",
        "--run-id",
        "nightly-public-subset-preflight-env",
        "--output-dir",
        path.join(tmp, "runs"),
        "--harbor",
        runner,
        "--runner-env-file",
        envFile,
        "--harness-provenance-verified",
        "--dataset-revision-verified",
        "--json"
      ]);
      expect([0, 1]).toContain(code);
      const output = JSON.parse(writes.join("")) as any;
      expect(output.preflight.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "runner_env_file",
          status: "passed",
          message: `Runner env file ${envFile} was loaded with 1 env key.`
        }),
        expect.objectContaining({
          id: "model_credential",
          status: "passed",
          message: "Model credential env OMEGA_MODEL_API_KEY is available from runner env file."
        })
      ]));
      expect(output.preflight.metadata).toMatchObject({
        runnerEnvFilePath: envFile,
        runnerEnvFileKeys: ["OMEGA_MODEL_API_KEY"],
        modelCredentialEnvKey: "OMEGA_MODEL_API_KEY",
        modelCredentialAvailable: true,
        modelCredentialSource: "runner-env-file"
      });
      expect(JSON.stringify(output)).not.toContain(envSecret);
    } finally {
      process.exitCode = previousExitCode;
      if (previousApiKey === undefined) {
        delete process.env.OMEGA_MODEL_API_KEY;
      } else {
        process.env.OMEGA_MODEL_API_KEY = previousApiKey;
      }
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("parses scheduled run statuses for dashboard filters", () => {
    expect(scheduledRunRecordStatusFromArg("completed")).toBe("completed");
    expect(() => scheduledRunRecordStatusFromArg("unknown")).toThrow("Unsupported scheduled benchmark run status");
  });
});

async function createFakeScheduleRunner(
  root: string,
  exitCode: number,
  requiredEnv: Record<string, string> = {},
  options: {
    readonly results?: readonly Record<string, unknown>[];
  } = {}
): Promise<string> {
  const runner = path.join(root, `fake-schedule-runner-${exitCode}.mjs`);
  const results = options.results ?? [
    { task_id: "task-a", trial_name: "trial-a", instruction: "PRIVATE TASK TEXT", is_resolved: true, failure_mode: "none" }
  ];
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
if (args.includes("--version")) {
  console.log("fake-schedule-runner 0.0.0");
  process.exit(0);
}
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const outputPath = valueAfter("--output-path") ?? valueAfter("--jobs-dir") ?? "runs";
const runId = valueAfter("--run-id") ?? valueAfter("--job-name") ?? "fake-run";
const runDir = path.join(outputPath, runId);
mkdirSync(runDir, { recursive: true });
writeFileSync(path.join(runDir, "run_metadata.json"), JSON.stringify({
  run_id: runId,
  dataset_name: "terminal-bench-core",
  dataset_version: "0.1.1",
  agent_name: "oracle"
}, null, 2));
writeFileSync(path.join(runDir, "results.json"), JSON.stringify({
  results: ${JSON.stringify(results)}
}, null, 2));
process.exit(${exitCode});
`,
    "utf8"
  );
  await chmod(runner, 0o755);
  return runner;
}

async function writeFakeOmegaBridgeBuild(
  root: string,
  options: { readonly omitTokenSelector?: boolean } = {}
): Promise<void> {
  const bridgeDir = path.join(root, "examples");
  const distDir = path.join(root, "packages", "bench", "dist");
  await mkdir(bridgeDir, { recursive: true });
  await mkdir(distDir, { recursive: true });
  await writeFile(
    path.join(bridgeDir, "omega-tb-bridge.mjs"),
    "import { createTerminalBenchInitialAssetGroundingPreflightInstructions } from '../packages/bench/dist/index.js';\n",
    "utf8"
  );
  await writeFile(
    path.join(distDir, "index.js"),
    "export * from './bridge-asset-preflight.js';\n",
    "utf8"
  );
  await writeFile(
    path.join(distDir, "bridge-asset-preflight.js"),
    [
      "export function createTerminalBenchBridgeAssetGroundingPreflightCommand() {}",
      "export function createTerminalBenchInitialAssetGroundingPreflightInstructions() {}",
      options.omitTokenSelector === true
        ? undefined
        : "export function selectTerminalBenchInitialAssetGroundingPreflightToken() {}"
    ].filter((line): line is string => line !== undefined).join("\n") + "\n",
    "utf8"
  );
}

function createPassedHarborRepairProof(): Record<string, unknown> {
  return {
    protocol: "omega-terminal-bench-harbor-repair-proof/v0",
    id: "tb_harbor_repair_proof_schedule",
    createdAt: "2026-06-04T00:02:00.000Z",
    status: "passed",
    evidenceId: "tb_evidence_schedule",
    runDir: "/redacted/terminal-bench/run",
    runId: "nightly-executed",
    dataset: "terminal-bench-core",
    datasetVersion: "0.1.1",
    modelName: "futureagi/omega-terminal",
    trial: {
      id: "trial-a",
      taskId: "task-a",
      trialName: "trial-a",
      failureMode: "reward_0",
      isResolved: false,
      integrityViolations: 0
    },
    repair: {
      runId: "tb_repair_task_a",
      status: "passed",
      providerId: "local",
      sandboxMode: "local-safe-integrity",
      safeIntegrity: true,
      steps: 5,
      phases: ["inspect", "hypothesize", "edit", "narrow-test", "full-test"],
      finalValidationPassed: true,
      pristineGraded: true,
      antiLeakChecksPassed: true,
      integrityFailed: false,
      integrityViolations: 0,
      traceIds: [],
      runIds: ["tb_repair_task_a"]
    },
    gates: {
      passed: true,
      reasons: [],
      maxIntegrityViolations: 0,
      requireUnresolvedSourceTrial: true,
      requirePristineRepairGrade: true,
      requireSafeRepairRuntime: true,
      requiredRepairPhases: ["inspect", "hypothesize", "edit", "narrow-test", "full-test"]
    },
    commands: {
      officialImport: [],
      repair: ["omega", "bench", "repair", "/redacted/task-a", "--safe-integrity"],
      proof: ["omega", "bench", "harbor-repair-proof", "/redacted/evidence.json", "--check"]
    },
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      zeroIntegrityRequired: true,
      sourceBridgeIntegrityViolations: 0,
      sourceTrialIntegrityViolations: 0,
      repairIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}
