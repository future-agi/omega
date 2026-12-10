import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyOmegaEvidenceIntegrity } from "@omega/core";

/**
 * `omega bench self-improvement-gate` EXITS NON-ZERO WHEN THE GATE FAILS (F-046 / IE-07).
 *
 * The receipt said `passed: false` while the process exited 0, so a CI step or script that trusted
 * the exit code shipped a regression. The sibling gates already return `passed ? 0 : 1`. This drives
 * the real import and gate (no mocks) over a two-generation run whose final score is 0.6.
 */
const exampleTaskDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../examples/self-improvement-benchmark"
);

describe("omega bench self-improvement-gate exit code (F-046)", { timeout: 30_000 }, () => {
  let tmp: string;
  let evidencePath: string;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-si-gate-exit-"));
    const runDir = path.join(tmp, "run");
    for (const [generation, score] of [["gen_1", 0.5], ["gen_2", 0.6]] as const) {
      await mkdir(path.join(runDir, generation), { recursive: true });
      await writeFile(path.join(runDir, generation, "results.json"), `${JSON.stringify({ score })}\n`, "utf8");
      await writeFile(path.join(runDir, generation, "target_agent.py"), "def solve(x):\n    return x\n", "utf8");
    }
    await writeFile(path.join(runDir, "gen_2", "improvement.md"), "tightened the explanation\n", "utf8");
    evidencePath = path.join(tmp, "evidence.json");
    const imported = await runBench([
      "self-improvement-import",
      runDir,
      "--task-dir",
      exampleTaskDir,
      "--task-id",
      "fixture-self-improvement",
      "--metric-direction",
      "score:higher",
      "--out",
      evidencePath,
      "--json"
    ]);
    expect(imported.code).toBe(0);
  }, 60_000);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("a failing gate (final score 0.6 < --min-score 1) exits 1 and says passed:false", async () => {
    const out = path.join(tmp, "gate-fail.json");
    const { code, json } = await runBench([
      "self-improvement-gate", evidencePath, "--metric", "score", "--min-score", "1", "--out", out, "--json"
    ]);
    expect(json.gate.passed).toBe(false);
    expect(JSON.parse(await readFile(out, "utf8")).passed).toBe(false);
    expect(code).toBe(1);
  });

  it("a passing gate (--min-score 0.5) exits 0 and says passed:true", async () => {
    const { code, json } = await runBench([
      "self-improvement-gate", evidencePath, "--metric", "score", "--min-score", "0.5", "--json"
    ]);
    expect(json.gate.passed).toBe(true);
    expect(code).toBe(0);
  });

  it("text mode fails the same way", async () => {
    const { code, stdout } = await runBench([
      "self-improvement-gate", evidencePath, "--metric", "score", "--min-score", "1"
    ]);
    expect(stdout).toContain("Self-improvement benchmark gate: failed");
    expect(code).toBe(1);
  });

  // cli:108: --min-score without --metric was dead (the gate passed, exit 0). It is a usage error, so it
  // exits 2, which a CI step can tell apart from a gate that ran and failed (1).
  it("--min-score without --metric is refused with exit 2, not silently ignored", async () => {
    for (const args of [[evidencePath, "--min-score", "1", "--json"], [evidencePath, "--max-score", "0"]]) {
      const { code, stdout, stderr } = await runBench(["self-improvement-gate", ...args]);
      expect(code).toBe(2);
      expect(stderr).toMatch(/--min-score\/--max-score need --metric/);
      expect(stdout).toBe("");
    }
  });

  // Known issue #80: the gate file is release evidence (`omega release create --eval-result`), so it records a digest.
  it("the --out gate file records a sha256 digest of its content", async () => {
    const out = path.join(tmp, "gate-digest.json");
    await runBench(["self-improvement-gate", evidencePath, "--metric", "score", "--min-score", "0.5", "--out", out, "--json"]);
    expect(verifyOmegaEvidenceIntegrity(JSON.parse(await readFile(out, "utf8"))).state).toBe("verified");
  });

  it("a missing evidence path is a usage error too (exit 2)", async () => {
    const { code, stderr } = await runBench(["self-improvement-gate", "--metric", "score"]);
    expect(code).toBe(2);
    expect(stderr).toContain("Usage: omega bench self-improvement-gate <evidence.json>");
  });
});

async function runBench(args: string[]): Promise<{ code: number; stdout: string; stderr: string; json: any }> {
  let stdout = "";
  let stderr = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const writeErr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  try {
    const { bench } = await import("./index.js");
    const code = await bench(args);
    let json: any;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = undefined;
    }
    return { code, stdout, stderr, json };
  } finally {
    write.mockRestore();
    writeErr.mockRestore();
  }
}
