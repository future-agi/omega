import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const benchMocks = vi.hoisted(() => ({
  importSelfImprovementBenchmarkRunEvidence: vi.fn(),
  createSelfImprovementBenchmarkGateResult: vi.fn(),
  selfImprovementBenchmarkRunEvidenceToJson: vi.fn(),
  selfImprovementBenchmarkGateResultToJson: vi.fn(),
  summarizeSelfImprovementBenchmarkRunEvidence: vi.fn(),
  summarizeSelfImprovementBenchmarkGateResult: vi.fn()
}));

vi.mock("@omega/bench", async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    ...benchMocks
  };
});

// The first load of the CLI takes about as long as one test may, longer on a busy machine.
beforeAll(async () => { await import("./index.js"); }, 180_000);

describe("self-improvement benchmark CLI commands", () => {
  beforeEach(() => {
    benchMocks.selfImprovementBenchmarkRunEvidenceToJson.mockImplementation((value: unknown) => value);
    benchMocks.selfImprovementBenchmarkGateResultToJson.mockImplementation((value: unknown) => value);
    benchMocks.summarizeSelfImprovementBenchmarkRunEvidence.mockImplementation((value: any) => ({
      id: value.id,
      taskId: value.taskId,
      runDir: value.runDir,
      generationCount: 2,
      metricCount: 2
    }));
    benchMocks.summarizeSelfImprovementBenchmarkGateResult.mockImplementation((value: any) => ({
      id: value.evalResult.id,
      evidenceId: value.evidenceId,
      metric: value.metric,
      passed: value.passed,
      score: value.evalResult.score,
      reasons: value.reasons
    }));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("imports self-improvement run evidence with metric directions and writes JSON", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-si-bench-import-"));
    try {
      const runDir = path.join(tmp, "run");
      const taskDir = path.join(tmp, "task");
      const out = path.join(tmp, "evidence.json");
      const evidence = {
        id: "si_evidence_cli",
        runDir,
        taskId: "task_cli",
        metrics: [{ name: "score" }, { name: "loss" }]
      };
      benchMocks.importSelfImprovementBenchmarkRunEvidence.mockResolvedValue(evidence);

      const result = await runBenchCommand([
        "self-improvement-import",
        runDir,
        "--task-dir",
        taskDir,
        "--task-id",
        "task_cli",
        "--metric-direction",
        "score:higher",
        "--metric-direction",
        "loss:lower",
        "--max-generations",
        "3",
        "--model",
        "omega-frontier",
        "--backend",
        "local-harness",
        "--hardware",
        "m2",
        "--out",
        out,
        "--json"
      ]);

      expect(benchMocks.importSelfImprovementBenchmarkRunEvidence).toHaveBeenCalledWith({
        runDir,
        taskDir,
        taskId: "task_cli",
        metricDirections: {
          score: "maximize",
          loss: "minimize"
        },
        budget: {
          generation: { maxGenerations: 3 },
          model: { model: "omega-frontier" },
          backend: { backend: "local-harness" },
          hardware: { accelerator: "m2" }
        }
      });
      expect(result).toMatchObject({
        out,
        evidence: { id: "si_evidence_cli", taskId: "task_cli" },
        summary: { id: "si_evidence_cli", generationCount: 2, metricCount: 2 }
      });
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ id: "si_evidence_cli" });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30000);

  it("gates self-improvement evidence with score and anti-leak requirements", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-si-bench-gate-"));
    try {
      const evidencePath = path.join(tmp, "evidence.json");
      const out = path.join(tmp, "gate.json");
      const evidence = {
        id: "si_evidence_gate",
        taskId: "task_gate",
        summary: { score: 0.72 }
      };
      const gate = {
        evalResult: {
          id: "self-improvement-gate-si_evidence_gate",
          name: "Self-improvement benchmark gate",
          passed: true,
          score: 0.72,
          passedCases: 1,
          failedCases: 0,
          caseResults: [],
          metadata: {}
        },
        evidenceId: "si_evidence_gate",
        metric: "score",
        passed: true,
        reasons: [],
        thresholds: {
          metric: "score",
          minScore: 0.7,
          maxScore: 0.9,
          requirePrivateBoundary: true,
          requireNoLeak: true
        }
      };
      await writeFile(evidencePath, `${JSON.stringify({ evidence }, null, 2)}\n`, "utf8");
      benchMocks.createSelfImprovementBenchmarkGateResult.mockReturnValue(gate);

      const result = await runBenchCommand([
        "self-improvement-gate",
        evidencePath,
        "--metric",
        "score",
        "--min-score",
        "0.7",
        "--max-score",
        "0.9",
        "--require-private-boundary",
        "--require-no-leak",
        "--out",
        out,
        "--json"
      ]);

      expect(benchMocks.createSelfImprovementBenchmarkGateResult).toHaveBeenCalledWith(evidence, {
        metric: "score",
        minScore: 0.7,
        maxScore: 0.9,
        requirePrivateBoundary: true,
        requireNoLeak: true
      });
      expect(result).toMatchObject({
        out,
        gate: {
          evidenceId: "si_evidence_gate",
          passed: true,
          evalResult: { id: "self-improvement-gate-si_evidence_gate" }
        },
        summary: {
          id: "self-improvement-gate-si_evidence_gate",
          evidenceId: "si_evidence_gate",
          passed: true,
          score: 0.72
        }
      });
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ evidenceId: "si_evidence_gate" });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30000);
});

async function runBenchCommand(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    const { bench } = await import("./index.js");
    const code = await bench(args);
    expect(code).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = originalWrite;
  }
}
