import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `--repeats N` on `omega workflow eval`, `omega optimize` and `omega workflow optimize`, with the echo provider,
 * in an empty working directory.
 */
describe("omega workflow eval, optimize and workflow optimize --repeats", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-workflow-eval-repeats-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo", sandbox: { mode: "none" } }));
    await writeFile("omega.workflow.json", JSON.stringify({
      id: "order-flow",
      name: "Order flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "answer", kind: "agent", config: { agentId: "order-desk" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.answer.content" } }
      ],
      edges: [
        { id: "input-answer", source: "input", target: "answer" },
        { id: "answer-final", source: "answer", target: "final" }
      ]
    }));
    await writeFile("omega.workflow.eval.json", JSON.stringify({
      id: "order-flow-suite",
      cases: [
        { id: "names-order", input: "Where is order A-100?", judges: [{ kind: "output.contains", params: { text: "A-100" } }] },
        { id: "gives-status", input: "Where is order B-200?", judges: [{ kind: "output.contains", params: { text: "shipped" } }] }
      ]
    }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "order-desk",
      cases: [{ id: "names-order", input: "Where is order A-100?", judges: [{ kind: "output.contains", params: { text: "A-100" } }] }]
    }));
    await writeFile("omega.optimize.json", JSON.stringify({
      candidates: [{ id: "baseline", spec: "omega.agent.json" }],
      evalSuites: ["omega.eval.json"]
    }));
    await writeFile("omega.workflow.optimize.json", JSON.stringify({
      agents: ["omega.agent.json"],
      candidates: [{ id: "baseline", workflowPath: "omega.workflow.json" }],
      evalSuites: ["omega.workflow.eval.json"]
    }));
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  it("workflow eval runs each case N times and prints the runs that passed", async () => {
    const base = ["workflow", "eval", "omega.workflow.json", "--suite", "omega.workflow.eval.json", "--spec", "omega.agent.json"];
    const text = await runCli([...base, "--repeats", "3"]);
    expect(text.code).toBe(1);
    expect(text.stdout).toMatch(/^- names-order: passed score=1\.000 workflowRun=\S+; runs passed 3\/3, score stddev 0\.000$/m);
    expect(text.stdout).toMatch(/^- gives-status: failed score=0\.000 workflowRun=\S+; failed: output\.contains; runs passed 0\/3, score stddev 0\.000$/m);

    // The flag before the workflow path is not read as the path, and --repeats=N is read as --repeats N.
    for (const args of [
      ["workflow", "eval", "--repeats", "2", "omega.workflow.json", "--suite", "omega.workflow.eval.json", "--spec", "omega.agent.json", "--json"],
      [...base, "--repeats=2", "--json"]
    ]) {
      const json = await runCli(args);
      const parsed = JSON.parse(json.stdout) as {
        cases: { id: string; repeats?: { runs: number; passedRuns: number } }[];
        result: { caseResults: { samples?: unknown[] }[] };
      };
      expect(parsed.cases.map((entry) => [entry.id, entry.repeats?.runs, entry.repeats?.passedRuns])).toEqual([
        ["names-order", 2, 2],
        ["gives-status", 2, 0]
      ]);
      expect(parsed.result.caseResults.map((caseResult) => caseResult.samples?.length)).toEqual([2, 2]);
    }
  });

  it("workflow eval refuses a repeats value that is not a positive integer, or a missing one", async () => {
    const base = ["workflow", "eval", "omega.workflow.json", "--suite", "omega.workflow.eval.json", "--spec", "omega.agent.json"];
    const zero = await runCli([...base, "--repeats", "0"]);
    expect(zero.code).toBe(1);
    expect(zero.stderr).toContain("Eval repeats must be a positive integer; got 0.");
    const missing = await runCli([...base, "--repeats"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("--repeats needs a value");
    const flag = await runCli([...base, "--repeats", "--json"]);
    expect(flag.code).toBe(1);
    expect(flag.stderr).toContain("--repeats needs a value");
  });

  it("optimize and workflow optimize run each eval case N times per candidate", async () => {
    const agentPlan = await runCli(["optimize", "--plan", "omega.optimize.json", "--repeats", "3", "--json"]);
    const agentSummary = JSON.parse(agentPlan.stdout) as {
      repeats?: number;
      candidates: { evals: { cases?: { id: string; repeats: { runs: number; passedRuns: number } }[] }[] }[];
    };
    expect(agentSummary.repeats).toBe(3);
    expect(agentSummary.candidates[0]!.evals[0]!.cases).toEqual([
      { id: "names-order", repeats: expect.objectContaining({ runs: 3, passedRuns: 3 }) }
    ]);

    const workflowPlan = await runCli(["workflow", "optimize", "--plan", "omega.workflow.optimize.json", "--repeats", "2", "--json"]);
    const workflowSummary = JSON.parse(workflowPlan.stdout) as {
      repeats?: number;
      candidates: { evals: { cases?: { id: string; repeats: { runs: number; passedRuns: number } }[] }[] }[];
    };
    expect(workflowSummary.repeats).toBe(2);
    expect(workflowSummary.candidates[0]!.evals[0]!.cases).toEqual([
      { id: "names-order", repeats: expect.objectContaining({ runs: 2, passedRuns: 2 }) },
      { id: "gives-status", repeats: expect.objectContaining({ runs: 2, passedRuns: 0 }) }
    ]);
  });

  it("optimize reads the plan path after --repeats N or --repeats=N", async () => {
    for (const [args, repeats] of [
      [["optimize", "--repeats", "3", "omega.optimize.json", "--json"], 3],
      [["optimize", "--repeats=2", "omega.optimize.json", "--json"], 2]
    ] as const) {
      const run = await runCli([...args]);
      const summary = JSON.parse(run.stdout) as { repeats?: number; candidates: { evals: { cases?: { repeats: { runs: number } }[] }[] }[] };
      expect(summary.repeats).toBe(repeats);
      expect(summary.candidates[0]!.evals[0]!.cases?.[0]?.repeats.runs).toBe(repeats);
    }
  });

  it("workflow eval, optimize and workflow optimize refuse a bad --repeats before reading the workflow or plan", async () => {
    for (const [args, message] of [
      [["workflow", "eval", "missing.workflow.json", "--suite", "missing.workflow.eval.json", "--repeats", "0"], "Eval repeats must be a positive integer; got 0."],
      [["optimize", "--plan", "missing.optimize.json", "--repeats=2.5"], "Eval repeats must be a positive integer; got 2.5."],
      [["workflow", "optimize", "--plan", "missing.workflow.optimize.json", "--repeats"], "--repeats needs a value"]
    ] as const) {
      const run = await runCli([...args]);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain(message);
      expect(run.stderr).not.toContain("ENOENT");
    }
  });
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
