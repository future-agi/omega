import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  firstRunCommand,
  type FirstRunEvidenceUpdateResult,
  type FirstRunStatusResult
} from "./first-run-command.js";

// W4-A03-1: exercise the public evidence/status commands with synthetic result files.
// Only the proof item is needed: no provider, credentials, init, host probes or network.
async function withProject(run: (target: string) => Promise<void>): Promise<void> {
  const target = await mkdtemp(path.join(tmpdir(), "omega-first-run-outcomes-"));
  try {
    await mkdir(path.join(target, ".omega"));
    await writeJson(target, ".omega/first-run.json", {
      score: 0,
      items: [{
        id: "proof-gates",
        kind: "eval",
        status: "needs_review",
        label: "Proof Gates",
        detail: "Run evaluation and simulation proofs.",
        evidence: "Synthetic evaluation and simulation definitions.",
        next: "Run the failed proof again and attach a passing result."
      }]
    });
    await writeJson(target, "omega.eval.json", {
      id: "synthetic-eval",
      cases: [{ id: "case-one", input: "hello" }]
    });
    await writeJson(target, "omega.simulation.json", {
      id: "synthetic-simulation",
      turns: [{ id: "turn-one", input: "hello" }]
    });
    await run(target);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}

async function writeJson(target: string, ref: string, value: unknown): Promise<void> {
  await writeFile(path.join(target, ref), `${JSON.stringify(value)}\n`, "utf8");
}

async function command<T>(target: string, args: readonly string[]): Promise<{ code: number; output: T }> {
  let text = "";
  const code = await firstRunCommand([...args, "--dir", target, "--json"], {
    stdout: { write(chunk: string) { text += chunk; } }
  });
  return { code, output: JSON.parse(text) as T };
}

function attach(target: string, extra: readonly string[] = []) {
  return command<FirstRunEvidenceUpdateResult>(target, [
    "evidence", "--eval-result", "eval.json", "--simulation-result", "simulation.json", ...extra
  ]);
}

function status(target: string) {
  return command<FirstRunStatusResult>(target, ["status", "--require-complete"]);
}

const failedResults = [
  { name: "top-level failed verdict", value: { passed: false }, status: "failed" },
  { name: "nested failed verdict", value: { result: { passed: false } }, status: "failed" },
  { name: "failed status", value: { status: "failed" }, status: "failed" },
  { name: "blocked status", value: { status: "blocked" }, status: "blocked" },
  { name: "false verdict despite complete status", value: { passed: false, status: "complete" }, status: "failed" }
];

const passedResults = [
  { name: "top-level passed verdict", value: { passed: true } },
  { name: "nested passed verdict", value: { result: { passed: true } } },
  { name: "successful status", value: { status: "succeeded" } }
];

describe("W4-A03-1 first-run proof result outcomes", () => {
  it.each(failedResults)("does not turn $name into passing attached receipts", async (result) => {
    await withProject(async (target) => {
      await writeJson(target, "eval.json", result.value);
      await writeJson(target, "simulation.json", result.value);
      const attached = await attach(target);
      expect(attached.code).toBe(0);
      expect(attached.output.evidence.receipts.evalResult).toMatchObject({
        passed: false, status: result.status, evidenceRefs: ["eval.json"]
      });
      expect(attached.output.evidence.receipts.simulationResult).toMatchObject({
        passed: false, status: result.status, evidenceRefs: ["simulation.json"]
      });
      const persisted = JSON.parse(await readFile(path.join(target, ".omega/first-run-evidence.json"), "utf8"));
      expect(persisted.receipts.evalResult.passed).toBe(false);
      expect(persisted.receipts.simulationResult.passed).toBe(false);
      const current = await status(target);
      expect(current.code).toBe(1);
      expect(current.output.items[0]).toMatchObject({ id: "proof-gates", state: "ready", checkStatus: "needs_review" });
      expect(current.output.completedItems).toBe(0);
      expect(current.output.receipts.evalResult.status).toBe(result.status);
    });
  });

  it.each([
    { name: "evaluation", evalPassed: false, simulationPassed: true },
    { name: "simulation", evalPassed: true, simulationPassed: false },
    { name: "both proofs", evalPassed: false, simulationPassed: false }
  ])("does not complete conventional result files when $name failed", async (result) => {
    await withProject(async (target) => {
      await writeJson(target, ".omega/eval-result.json", { passed: result.evalPassed });
      await writeJson(target, ".omega/simulation-result.json", { passed: result.simulationPassed });
      const current = await status(target);
      expect(current.code).toBe(1);
      expect(current.output.items[0]).toMatchObject({ state: "ready", checkStatus: "needs_review" });
      expect(current.output.completedItems).toBe(0);
      expect(current.output.items[0]?.checks.join("; ")).toContain("result failed");
    });
  });

  it.each(failedResults)("uses the same $name verdict for conventional results", async (result) => {
    await withProject(async (target) => {
      await writeJson(target, ".omega/eval-result.json", result.value);
      await writeJson(target, ".omega/simulation-result.json", result.value);
      const current = await status(target);
      expect(current.code).toBe(1);
      expect(current.output.completedItems).toBe(0);
      expect(current.output.items[0]?.checks).toContain(`eval result ${result.status}`);
      expect(current.output.items[0]?.checks).toContain(`simulation result ${result.status}`);
    });
  });

  it.each([
    { name: "malformed JSON", content: "not a JSON result" },
    { name: "no verdict", content: "{}" },
    { name: "string verdict", content: '{"passed":"false"}' },
    { name: "array", content: '[{"passed":true}]' },
    { name: "bare string", content: '"some-result-id"' },
    { name: "null", content: "null" }
  ])("keeps $name unverified rather than claiming a passing result", async (result) => {
    await withProject(async (target) => {
      for (const ref of ["eval.json", "simulation.json", ".omega/eval-result.json", ".omega/simulation-result.json"]) {
        await writeFile(path.join(target, ref), result.content, "utf8");
      }
      const attached = await attach(target);
      expect(attached.output.evidence.receipts.evalResult).toMatchObject({ passed: false, status: "unverified" });
      expect(attached.output.evidence.receipts.simulationResult).toMatchObject({ passed: false, status: "unverified" });
      const current = await status(target);
      expect(current.code).toBe(1);
      expect(current.output.completedItems).toBe(0);
    });
  });

  it.each(passedResults)("still completes attached and conventional proofs with $name", async (result) => {
    await withProject(async (target) => {
      await writeJson(target, ".omega/eval-result.json", result.value);
      await writeJson(target, ".omega/simulation-result.json", result.value);
      expect((await status(target)).code).toBe(0);
      await rm(path.join(target, ".omega/eval-result.json"));
      await rm(path.join(target, ".omega/simulation-result.json"));
      await writeJson(target, "eval.json", result.value);
      await writeJson(target, "simulation.json", result.value);
      const attached = await attach(target);
      expect(attached.output.evidence.receipts.evalResult).toMatchObject({ passed: true, status: "complete" });
      expect(attached.output.evidence.receipts.simulationResult).toMatchObject({ passed: true, status: "complete" });
      const current = await status(target);
      expect(current.code).toBe(0);
      expect(current.output.items[0]).toMatchObject({ state: "complete", receiptRefs: ["eval.json", "simulation.json"] });
    });
  });

  it("selects a passing ref without hiding the other failed ref", async () => {
    await withProject(async (target) => {
      await writeJson(target, "eval.json", { passed: false });
      await writeJson(target, "retry.json", { passed: true });
      await writeJson(target, "simulation.json", { passed: true });
      const attached = await attach(target, ["--eval-result", "retry.json"]);
      expect(attached.output.evidence.receipts.evalResult).toMatchObject({
        passed: true, status: "complete", ref: "retry.json", evidenceRefs: ["eval.json", "retry.json"]
      });
      expect(attached.output.evidence.receipts.evalResult.summary).toContain("eval.json (failed)");
      expect((await status(target)).code).toBe(0);
    });
  });

  it("re-resolves changed result files on the next evidence call", async () => {
    await withProject(async (target) => {
      await writeJson(target, "eval.json", { passed: true });
      await writeJson(target, "simulation.json", { passed: true });
      await attach(target);
      expect((await status(target)).code).toBe(0);
      await writeJson(target, "eval.json", { passed: false });
      const attached = await attach(target);
      expect(attached.output.evidence.receipts.evalResult).toMatchObject({ passed: false, status: "failed" });
      expect((await status(target)).code).toBe(1);
    });
  });

  it("preserves workflow and development-release existence milestones", async () => {
    await withProject(async (target) => {
      await writeJson(target, "workflow-record.json", { id: "synthetic-workflow-record" });
      await writeJson(target, "release-record.json", { id: "synthetic-development-release" });
      const attached = await command<FirstRunEvidenceUpdateResult>(target, [
        "evidence", "--workflow-run", "workflow-record.json", "--release", "release-record.json"
      ]);
      expect(attached.output.evidence.receipts.workflowRun).toMatchObject({ passed: true, status: "complete" });
      expect(attached.output.evidence.receipts.release).toMatchObject({ passed: true, status: "complete" });
    });
  });
});
