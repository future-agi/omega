import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OMEGA_SIA_REFERENCE_EVIDENCE_PROTOCOL,
  OMEGA_SIA_REFERENCE_MANIFEST_PROTOCOL,
  createSiaReferenceGateResult,
  createSiaReferenceRunManifest,
  importSiaReferenceRunEvidence,
  inspectSiaTaskDirectory
} from "./index.js";

describe("SIA reference harness", () => {
  it("creates dry run manifests for bundled and external SIA tasks", async () => {
    const taskDir = await createSiaTaskFixture();
    const bundled = createSiaReferenceRunManifest({
      task: "gpqa",
      maxGenerations: 5,
      runId: 7,
      backend: "openhands",
      metaModel: "gemini/gemini-3.1-pro-preview",
      taskModel: "openai/gpt-5"
    });
    expect(bundled).toMatchObject({
      protocol: OMEGA_SIA_REFERENCE_MANIFEST_PROTOCOL,
      mode: "bundled-task",
      command: [
        "sia",
        "--task",
        "gpqa",
        "--max_gen",
        "5",
        "--run_id",
        "7",
        "--backend",
        "openhands",
        "--meta_model",
        "gemini/gemini-3.1-pro-preview",
        "--task_model",
        "openai/gpt-5"
      ],
      integrity: {
        commandIsDryPlan: true,
        benchmarkPrivate: true,
        publicPrivateSplitRequired: true
      }
    });

    const external = createSiaReferenceRunManifest({
      taskDir,
      maxGenerations: 3,
      runId: "omega",
      backend: "claude",
      env: ["ANTHROPIC_API_KEY"]
    });
    expect(external.mode).toBe("external-task");
    expect(external.command).toEqual([
      "sia",
      "--task_dir",
      path.resolve(taskDir),
      "--max_gen",
      "3",
      "--run_id",
      "omega",
      "--backend",
      "claude"
    ]);
    expect(external.env).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("inspects task layout without reading private data", async () => {
    const taskDir = await createSiaTaskFixture();
    const inspection = await inspectSiaTaskDirectory({ taskDir });

    expect(inspection).toMatchObject({
      protocol: "omega-sia-task-inspection/v0",
      taskId: path.basename(taskDir),
      ready: true,
      privateDataPresent: true,
      trainingDataPresent: false,
      integrity: {
        publicPrivateSplitPresent: true,
        privateDataNotRead: true
      }
    });
    expect(inspection.publicFiles).toEqual(["evaluate.py", "task.md"]);
    expect(inspection.requiredFiles.taskMd).toMatchObject({
      present: true,
      bytes: expect.any(Number),
      sha256: expect.any(String)
    });
    expect(inspection.findings).toEqual([
      expect.stringContaining("shared sample_agent_execution")
    ]);
  });

  it("imports generation evidence and gates an improving run", async () => {
    const taskDir = await createSiaTaskFixture();
    const taskInspection = await inspectSiaTaskDirectory({ taskDir, taskId: "fixture-task" });
    const runDir = await createSiaRunFixture([
      { generation: 1, accuracy: 0.42, execution: "single" },
      { generation: 2, accuracy: 0.71, execution: "multi" }
    ]);

    const evidence = await importSiaReferenceRunEvidence({
      runDir,
      taskInspection,
      primaryMetric: "accuracy"
    });

    expect(evidence).toMatchObject({
      protocol: OMEGA_SIA_REFERENCE_EVIDENCE_PROTOCOL,
      runId: "42",
      taskId: "fixture-task",
      summary: {
        totalGenerations: 2,
        generatedGenerations: 2,
        executedGenerations: 2,
        evaluatedGenerations: 2,
        primaryMetric: "accuracy",
        metricDirection: "higher-is-better",
        firstMetricValue: 0.42,
        latestMetricValue: 0.71,
        bestMetricValue: 0.71,
        bestGeneration: 2,
        improvementDelta: 0.29
      },
      integrity: {
        privateDataNotImported: true,
        executionLogsHashed: true,
        resultMetricsOnly: true
      }
    });
    expect(evidence.generations[1]?.executionLog).toMatchObject({
      format: "multi-trajectory",
      trajectoryCount: 2,
      parseErrors: []
    });
    expect(JSON.stringify(evidence)).not.toContain("private-label");

    const gate = createSiaReferenceGateResult(evidence, {
      primaryMetric: "accuracy",
      minGenerations: 2,
      minEvaluatedGenerations: 2,
      minPrimaryMetric: 0.7,
      requireImprovement: true
    });
    expect(gate.passed).toBe(true);
    expect(gate.evalResult).toMatchObject({
      passed: true,
      score: 0.71,
      metadata: expect.objectContaining({
        source: "sia-reference",
        taskId: "fixture-task",
        bestGeneration: 2,
        benchmarkPrivate: true
      })
    });
  });

  it("fails gates for missing improvement or wrong metric direction", async () => {
    const runDir = await createSiaRunFixture([
      { generation: 1, mse: 0.1, execution: "single" },
      { generation: 2, mse: 0.2, execution: "single" }
    ]);
    const evidence = await importSiaReferenceRunEvidence({
      runDir,
      primaryMetric: "mse"
    });

    expect(evidence.summary).toMatchObject({
      primaryMetric: "mse",
      metricDirection: "lower-is-better",
      bestMetricValue: 0.1,
      bestGeneration: 1,
      improvementDelta: 0.1
    });
    const gate = createSiaReferenceGateResult(evidence, {
      primaryMetric: "mse",
      maxPrimaryMetric: 0.15,
      requireImprovement: true
    });
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual([
      expect.stringContaining("does not improve")
    ]);
  });

  it("rejects invalid manifest and gate inputs", () => {
    expect(() => createSiaReferenceRunManifest({
      task: "gpqa",
      taskDir: "also-set"
    })).toThrow("exactly one");
    expect(() => createSiaReferenceRunManifest({
      task: "gpqa",
      maxGenerations: 0
    })).toThrow("maxGenerations");
  });
});

async function createSiaTaskFixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-sia-task-"));
  const taskDir = path.join(root, "fixture-task");
  await mkdir(path.join(taskDir, "data/public"), { recursive: true });
  await mkdir(path.join(taskDir, "data/private"), { recursive: true });
  await mkdir(path.join(taskDir, "reference"), { recursive: true });
  await writeFile(path.join(taskDir, "data/public/task.md"), "Solve the fixture task with a benchmark-safe public/private split.\n");
  await writeFile(path.join(taskDir, "data/public/evaluate.py"), "def evaluate(_submission_path):\n    return {'accuracy': 1.0}\n");
  await writeFile(path.join(taskDir, "data/private/labels.json"), "{\"label\":\"private-label\"}\n");
  await writeFile(path.join(taskDir, "reference/reference_target_agent.py"), "print('reference')\n");
  await writeFile(path.join(taskDir, "reference/SAMPLE_TASK_DESCRIPTIONS.md"), "Example task description.\n");
  return taskDir;
}

async function createSiaRunFixture(
  generations: readonly Array<{ readonly generation: number; readonly accuracy?: number; readonly mse?: number; readonly execution: "single" | "multi" }>
): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-sia-run-"));
  const runDir = path.join(root, "run_42");
  await mkdir(runDir, { recursive: true });
  for (const generation of generations) {
    const genDir = path.join(runDir, `gen_${generation.generation}`);
    await mkdir(genDir, { recursive: true });
    await writeFile(path.join(genDir, "target_agent.py"), `print('gen ${generation.generation}')\n`);
    if (generation.generation > 1) {
      await writeFile(path.join(genDir, "improvement.md"), `Improved generation ${generation.generation}.\n`);
    }
    if (generation.execution === "single") {
      await writeFile(path.join(genDir, "agent_execution.json"), JSON.stringify([{ role: "assistant", content: "done" }]));
    } else {
      const execDir = path.join(genDir, "agent_execution");
      await mkdir(execDir);
      await writeFile(path.join(execDir, "execution_q0.json"), JSON.stringify([{ role: "assistant", content: "done 0" }]));
      await writeFile(path.join(execDir, "execution_q1.json"), JSON.stringify([{ role: "assistant", content: "done 1" }]));
    }
    const results: Record<string, number> = {};
    if (generation.accuracy !== undefined) {
      results.accuracy = generation.accuracy;
    }
    if (generation.mse !== undefined) {
      results.mse = generation.mse;
    }
    await writeFile(path.join(genDir, "results.json"), JSON.stringify(results));
  }
  return runDir;
}
