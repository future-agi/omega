import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createSelfImprovementBenchmarkGateResult,
  importSelfImprovementBenchmarkRunEvidence,
  selfImprovementBenchmarkRunEvidenceToJson,
  summarizeSelfImprovementBenchmarkRunEvidence
} from "./index.js";

describe("self-improvement benchmark evidence adapter", () => {
  it("imports two generations with metric directions and redacted task/private boundaries", async () => {
    const { runDir, taskDir, secrets } = await createSelfImprovementFixture();

    const evidence = await importSelfImprovementBenchmarkRunEvidence({
      runDir,
      taskDir,
      taskId: "held-out-smoke",
      source: "unit-test",
      metricDirections: {
        accuracy: "maximize",
        loss: "minimize",
        "nested.latencyMs": "minimize"
      },
      budget: {
        generation: { maxGenerations: 2, maxWallClockMs: 60_000 },
        model: { model: "omega-smoke-model", maxCalls: 8, maxTotalTokens: 12_000 },
        backend: { backend: "local-sandbox", maxRuns: 2 },
        hardware: { accelerator: "cpu", maxCpuHours: 1 }
      }
    });

    expect(evidence.id).toMatch(/^self_improvement_evidence_/);
    expect(evidence.source).toBe("unit-test");
    expect(evidence.generations.map((generation) => generation.generation)).toEqual([1, 2]);
    expect(evidence.generations.at(0)?.execution.format).toBe("single-file");
    expect(evidence.generations.at(1)?.execution.format).toBe("directory");
    expect(evidence.generations.at(1)?.taskLearnerUpdate).toMatchObject({
      kind: "task-learner-update",
      sourceGeneration: 1,
      artifactsRedacted: true
    });
    expect(evidence.metricDirections).toMatchObject({
      accuracy: "maximize",
      loss: "minimize",
      "nested.latencyMs": "minimize"
    });
    expect(evidence.summary).toMatchObject({
      generationCount: 2,
      resultGenerationCount: 2,
      finalMetrics: {
        accuracy: 0.8,
        loss: 0.25,
        "nested.latencyMs": 12
      },
      bestMetrics: {
        accuracy: 0.8,
        loss: 0.25,
        "nested.latencyMs": 12
      },
      improvedMetricCount: 3,
      regressedMetricCount: 0,
      benchmarkPrivate: true
    });
    expect(evidence.summary.metricImprovements["accuracy"]).toBeCloseTo(0.2);
    expect(evidence.summary.metricImprovements["loss"]).toBeCloseTo(0.25);
    expect(evidence.summary.metricImprovements["nested.latencyMs"]).toBeCloseTo(8);
    const gen2LossMetric = evidence.generations.at(1)?.metrics.find((metric) => metric.name === "loss");
    expect(gen2LossMetric).toMatchObject({
      direction: "minimize",
      previousValue: 0.5,
      value: 0.25,
      improved: true
    });
    expect(gen2LossMetric?.directionalDelta).toBeCloseTo(0.25);
    expect(evidence.dataBoundary).toMatchObject({
      taskId: "held-out-smoke",
      publicDataPresent: true,
      privateDataPresent: true,
      privateInputsRedacted: true,
      taskContentRedacted: true
    });
    expect(evidence.dataBoundary.privateArtifactRefs.at(0)?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(evidence.integrity).toMatchObject({
      benchmarkPrivate: true,
      artifactContentsRedacted: true,
      privateInputsRedacted: true,
      taskContentRedacted: true,
      antiLeakChecksPassed: true
    });

    const serializedEvidence = JSON.stringify(selfImprovementBenchmarkRunEvidenceToJson(evidence));
    const serializedSummary = JSON.stringify(summarizeSelfImprovementBenchmarkRunEvidence(evidence));
    for (const secret of secrets) {
      expect(serializedEvidence).not.toContain(secret);
      expect(serializedSummary).not.toContain(secret);
    }
  });

  it("creates passing and failing metric-aware gates", async () => {
    const { runDir, taskDir } = await createSelfImprovementFixture();
    const evidence = await importSelfImprovementBenchmarkRunEvidence({
      runDir,
      taskDir,
      taskId: "gate-smoke",
      metricDirections: {
        accuracy: "maximize",
        loss: "minimize",
        "nested.latencyMs": "minimize"
      }
    });

    const passingGate = createSelfImprovementBenchmarkGateResult(evidence, {
      minGenerations: 2,
      requireResults: true,
      requirePrivateBoundary: true,
      metricTargets: {
        accuracy: 0.75,
        loss: 0.3
      },
      minMetricImprovements: {
        accuracy: 0.1,
        loss: 0.2
      }
    });
    expect(passingGate.passed).toBe(true);
    expect(passingGate.evalResult).toMatchObject({
      passed: true,
      score: 1,
      metadata: {
        source: "self-improvement-benchmark",
        evidenceId: evidence.id,
        generationCount: 2,
        privateDataPresent: true,
        antiLeakChecksPassed: true
      }
    });

    const failingGate = createSelfImprovementBenchmarkGateResult(evidence, {
      minGenerations: 3,
      metricTargets: {
        accuracy: 0.95,
        loss: 0.1
      },
      minMetricImprovements: {
        accuracy: 0.3
      }
    });
    expect(failingGate.passed).toBe(false);
    expect(failingGate.evalResult.passed).toBe(false);
    expect(failingGate.reasons).toEqual(expect.arrayContaining([
      expect.stringContaining("generation count"),
      expect.stringContaining("accuracy"),
      expect.stringContaining("loss"),
      expect.stringContaining("directional improvement")
    ]));
  });

  // cli:108: minScore/maxScore were only read inside `if (metric !== undefined)`, so a gate given a
  // score threshold but no metric passed whatever the scores were.
  it("refuses a minScore or maxScore without a metric instead of ignoring it", async () => {
    const { runDir, taskDir } = await createSelfImprovementFixture();
    const evidence = await importSelfImprovementBenchmarkRunEvidence({ runDir, taskDir, taskId: "gate-no-metric" });
    expect(() => createSelfImprovementBenchmarkGateResult(evidence, { minScore: 1 })).toThrow(/minScore needs a metric/);
    expect(() => createSelfImprovementBenchmarkGateResult(evidence, { maxScore: 0 })).toThrow(/maxScore needs a metric/);
  });
});

async function createSelfImprovementFixture(): Promise<{
  readonly runDir: string;
  readonly taskDir: string;
  readonly secrets: readonly string[];
}> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-self-improvement-"));
  const runDir = path.join(rootDir, "run");
  const taskDir = path.join(rootDir, "task");
  const gen1Dir = path.join(runDir, "gen_1");
  const gen2Dir = path.join(runDir, "gen_2");
  const publicDir = path.join(taskDir, "data", "public");
  const privateDir = path.join(taskDir, "data", "private");
  await mkdir(gen1Dir, { recursive: true });
  await mkdir(path.join(gen2Dir, "agent_execution"), { recursive: true });
  await mkdir(publicDir, { recursive: true });
  await mkdir(privateDir, { recursive: true });

  const privateSecret = "PRIVATE_HELD_OUT_LABEL_SHOULD_NOT_BE_COPIED";
  const taskSecret = "TASK_INSTRUCTION_SHOULD_BE_HASHED_NOT_COPIED";
  const gen1Source = "BASELINE_AGENT_SOURCE_SHOULD_BE_HASHED_ONLY";
  const gen2Source = "IMPROVED_AGENT_SOURCE_SHOULD_BE_HASHED_ONLY";

  await writeFile(path.join(publicDir, "input.csv"), "id,text\n1,public example\n", "utf8");
  await writeFile(path.join(privateDir, "answers.csv"), `id,label\n1,${privateSecret}\n`, "utf8");
  await writeFile(path.join(taskDir, "task.md"), `Solve the held-out task. ${taskSecret}\n`, "utf8");
  await writeFile(path.join(gen1Dir, "target_agent.py"), `print("${gen1Source}")\n`, "utf8");
  await writeFile(path.join(gen1Dir, "agent_execution.json"), JSON.stringify([
    { role: "assistant", content: "baseline execution summary" }
  ]), "utf8");
  await writeFile(path.join(gen1Dir, "results.json"), JSON.stringify({
    accuracy: 0.6,
    loss: 0.5,
    nested: { latencyMs: 20 }
  }), "utf8");

  await writeFile(path.join(gen2Dir, "target_agent.py"), `print("${gen2Source}")\n`, "utf8");
  await writeFile(path.join(gen2Dir, "improvement.md"), "Use aggregate validation errors to simplify the candidate.\n", "utf8");
  await writeFile(path.join(gen2Dir, "agent_execution", "execution_q0.json"), JSON.stringify([
    { role: "assistant", content: "improved execution summary" }
  ]), "utf8");
  await writeFile(path.join(gen2Dir, "results.json"), JSON.stringify({
    accuracy: 0.8,
    loss: 0.25,
    nested: { latencyMs: 12 }
  }), "utf8");

  return {
    runDir,
    taskDir,
    secrets: [privateSecret, taskSecret, gen1Source, gen2Source]
  };
}
