import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FileEvalRegistry, FileLearningStore, type AgentSpec } from "@omega/core";
import { learningCommand } from "./learning-command.js";

/**
 * `omega eval --record-run` saves the suite result as an eval run, so `omega learning
 * feedback-from-eval <run-id>` has a run to read (it used to need a run recorded in code).
 */
describe("omega eval --record-run", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-eval-record-run-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("records the run, prints its id, and feedback-from-eval learns from it", async () => {
    const agent: AgentSpec = {
      id: "agent_eval_record_run",
      name: "Eval record run",
      instructions: "Answer with a source.",
      model: "echo",
      learning: { mode: "supervised", scopes: ["agent"], reviewRequiredFor: ["procedure", "eval-feedback"] }
    };
    await writeFile("omega.agent.json", `${JSON.stringify(agent, null, 2)}\n`, "utf8");
    await writeFile(
      "omega.eval.json",
      `${JSON.stringify({
        id: "citation-gate",
        cases: [{ id: "needs-source", input: "Where is the refund policy?", judges: [{ kind: "output.contains", params: { text: "Source:" } }] }]
      })}\n`,
      "utf8"
    );

    const evaluated = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--record-run", "--json"]);
    expect(evaluated.code).toBe(1); // the echo answer has no "Source:", so the gate fails
    const printed = JSON.parse(evaluated.stdout) as { evalStore?: string; evalRunId?: string };
    expect(printed.evalStore).toBe(".omega/evals.json");
    expect(printed.evalRunId).toMatch(/\S/);
    const stored = await new FileEvalRegistry(path.join(tmp, ".omega", "evals.json")).getRun(printed.evalRunId!);
    expect(stored).toMatchObject({ id: printed.evalRunId, suiteId: "citation-gate" });

    const text = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--record-run", "--eval-store", "evals-2.json", "--label", "baseline"]);
    expect(text.stdout).toMatch(/^Eval run: \S+ \(recorded in evals-2\.json\)$/m);
    expect(text.stdout).toContain("omega learning feedback-from-eval ");
    expect(text.stdout).toMatch(/^Record feedback: omega learning feedback-from-eval \S+ --eval-store evals-2\.json$/m);

    const feedback = await captureStdout(() =>
      learningCommand(["feedback-from-eval", printed.evalRunId!, "--spec", "omega.agent.json", "--store", "learning.json", "--json"])
    );
    expect(feedback.code).toBe(0);
    expect(JSON.parse(feedback.stdout)).toMatchObject({ capture: { sourceKind: "eval_run", sourceRunId: printed.evalRunId } });
    expect(await new FileLearningStore(path.join(tmp, "learning.json")).list(agent.id)).toHaveLength(1);
  });

  it("records nothing without --record-run", async () => {
    await writeFile("omega.agent.json", JSON.stringify({ id: "plain", name: "Plain", instructions: "x", model: "echo" }), "utf8");
    await writeFile("omega.eval.json", JSON.stringify({ id: "plain-suite", cases: [{ id: "one", input: "hi" }] }), "utf8");
    const evaluated = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--json"]);
    expect(JSON.parse(evaluated.stdout)).not.toHaveProperty("evalRunId");
    expect(await new FileEvalRegistry(path.join(tmp, ".omega", "evals.json")).listRuns()).toEqual([]);
  });
});

async function captureStdout(body: () => Promise<number>): Promise<{ stdout: string; code: number }> {
  let stdout = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  try {
    const code = await body();
    return { stdout, code };
  } finally {
    out.mockRestore();
  }
}

async function runCli(argv: string[]): Promise<{ stdout: string; code: number | undefined }> {
  let stdout = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  try {
    const { main } = await import("./index.js");
    await main(argv);
    return { stdout, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
  }
}
