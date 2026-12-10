import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  benchSiaGateCommand,
  benchSiaImportCommand,
  benchSiaInspectCommand,
  benchSiaPlanCommand
} from "./bench-sia-command.js";

describe("bench SIA CLI commands", () => {
  it("plans and inspects SIA reference tasks from the CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-sia-plan-"));
    try {
      const taskDir = await createSiaTaskFixture(tmp);
      const manifestOut = path.join(tmp, "sia-manifest.json");
      const planOutput = await captureJson(() => benchSiaPlanCommand([
        "--task",
        "gpqa",
        "--max-generations",
        "5",
        "--run-id",
        "9",
        "--backend",
        "openhands",
        "--meta-model",
        "gemini/gemini-3.1-pro-preview",
        "--task-model",
        "openai/gpt-5",
        "--out",
        manifestOut,
        "--json"
      ]));

      expect(planOutput).toMatchObject({
        out: manifestOut,
        manifest: {
          protocol: "omega-sia-reference-run-manifest/v0",
          mode: "bundled-task",
          task: "gpqa",
          maxGenerations: 5,
          runId: "9",
          backend: "openhands",
          command: expect.arrayContaining(["sia", "--task", "gpqa"])
        }
      });
      expect(JSON.parse(await readFile(manifestOut, "utf8"))).toMatchObject({
        protocol: "omega-sia-reference-run-manifest/v0",
        task: "gpqa"
      });

      const inspectionOut = path.join(tmp, "sia-inspection.json");
      const inspectionOutput = await captureJson(() => benchSiaInspectCommand([
        taskDir,
        "--task-id",
        "fixture-task",
        "--out",
        inspectionOut,
        "--json"
      ]));

      expect(inspectionOutput).toMatchObject({
        out: inspectionOut,
        inspection: {
          protocol: "omega-sia-task-inspection/v0",
          taskId: "fixture-task",
          ready: true,
          privateDataPresent: true,
          integrity: {
            publicPrivateSplitPresent: true,
            privateDataNotRead: true
          }
        }
      });
      expect(JSON.stringify(inspectionOutput)).not.toContain("private-label");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("imports and gates SIA reference evidence from the CLI", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-sia-import-"));
    try {
      const taskDir = await createSiaTaskFixture(tmp);
      const runDir = await createSiaRunFixture(tmp);
      const inspectionOut = path.join(tmp, "sia-inspection.json");
      await captureJson(() => benchSiaInspectCommand([taskDir, "--task-id", "fixture-task", "--out", inspectionOut, "--json"]));

      const evidenceOut = path.join(tmp, "sia-evidence.json");
      const importOutput = await captureJson(() => benchSiaImportCommand([
        runDir,
        "--task-inspection",
        inspectionOut,
        "--primary-metric",
        "accuracy",
        "--out",
        evidenceOut,
        "--json"
      ]));

      expect(importOutput).toMatchObject({
        out: evidenceOut,
        evidence: {
          protocol: "omega-sia-reference-run-evidence/v0",
          runId: "77",
          taskId: "fixture-task",
          summary: {
            totalGenerations: 2,
            evaluatedGenerations: 2,
          primaryMetric: "accuracy",
          bestMetricValue: 0.8,
          bestGeneration: 2,
          improvementDelta: expect.any(Number)
        },
          integrity: {
            privateDataNotImported: true,
            executionLogsHashed: true,
            resultMetricsOnly: true
          }
        }
      });
      expect(importOutput.evidence.summary.improvementDelta).toBeCloseTo(0.3);
      expect(JSON.stringify(importOutput)).not.toContain("private-label");

      const gateOut = path.join(tmp, "sia-gate.json");
      const gateOutput = await captureJson(() => benchSiaGateCommand([
        evidenceOut,
        "--primary-metric",
        "accuracy",
        "--min-generations",
        "2",
        "--min-evaluated-generations",
        "2",
        "--min-primary-metric",
        "0.75",
        "--require-improvement",
        "--out",
        gateOut,
        "--json"
      ]));

      expect(gateOutput).toMatchObject({
        out: gateOut,
        gate: {
          passed: true,
          evidenceId: importOutput.evidence.id,
          evalResult: {
            passed: true,
            score: 0.8,
            metadata: expect.objectContaining({
              source: "sia-reference",
              taskId: "fixture-task",
              bestGeneration: 2
            })
          }
        }
      });
      expect(JSON.parse(await readFile(gateOut, "utf8"))).toMatchObject({
        passed: true,
        metadata: expect.objectContaining({
          source: "sia-reference"
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function captureJson(run: () => Promise<number>, expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await run();
    expect(code).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function createSiaTaskFixture(root: string): Promise<string> {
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

async function createSiaRunFixture(root: string): Promise<string> {
  const runDir = path.join(root, "run_77");
  await mkdir(runDir, { recursive: true });
  for (const [generation, accuracy] of [[1, 0.5], [2, 0.8]] as const) {
    const genDir = path.join(runDir, `gen_${generation}`);
    await mkdir(genDir, { recursive: true });
    await writeFile(path.join(genDir, "target_agent.py"), `print('gen ${generation}')\n`);
    await writeFile(path.join(genDir, "agent_execution.json"), JSON.stringify([{ role: "assistant", content: `gen ${generation}` }]));
    await writeFile(path.join(genDir, "results.json"), JSON.stringify({ accuracy }));
    if (generation > 1) {
      await writeFile(path.join(genDir, "improvement.md"), "Better scaffold.\n");
    }
  }
  return runDir;
}
