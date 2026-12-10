// A flat society task with `SocietyConfig.integratorMode: "verifier-only"`, the default (core's
// SOCIETY_INTEGRATOR_MODE_DEFAULT): members at the same time, each in its own copy of the task's workdir, and no
// integrating run after them. Core joins the parts' answers; the task's required
// outputs are checked in the merged workdir with no model call; the completion check reads that check; the result's
// `societyTelemetry.integrator` says which path ran. Core's real runSociety; only the model and the member runner are
// scripted, and the runner writes real files in real temporary folders.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest, TraceEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult, AgentUsage } from "./contract.js";
import type { SocietyConfig } from "./profiles.js";
import { runSocietyTask } from "./society.js";

// The society planner's system prompt (core's society-goal-planner.ts): two lanes that depend on nothing, one wave.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
const LANES = [
  { id: "parser", objective: "Write out/parser.txt with the parser", role: "implement", owner: "harness:researcher", dependsOn: [], successCriterion: "parser written" },
  { id: "formatter", objective: "Write out/formatter.txt with the formatter", role: "implement", owner: "harness:implementer", dependsOn: [], successCriterion: "formatter written" },
];
const REQUIRED = ["out/parser.txt", "out/formatter.txt"];
const MEMBER: AgentUsage = { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.01 };
/** Decoy grader files in the task's workdir: invented names the verifier has no reason to read. */
const DECOYS = [
  { path: "grading/expected_checks.txt", contents: "decoy grader checks\n" },
  { path: "grading/last_result.txt", contents: "decoy grader output\n" },
];
/** The task's seed files: the decoys, and the folder the parts write their outputs in. */
const SEEDS = [...DECOYS, { path: "out/README.txt", contents: "outputs go here\n" }];

/** The society's own model: the plan on the planner's call, "done" on any other; it counts every call. */
function teamModel() {
  const plan = JSON.stringify({ mode: "society", rationale: "two independent lanes", subtasks: LANES });
  const seen: string[] = [];
  const model = functionModel({ id: "verifier-only-team", respond: (request: ModelRequest) => {
    const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    seen.push(text);
    return { content: text.includes(SOCIETY_PLANNER) ? plan : "done", usage: { inputTokens: 50, outputTokens: 5, costUsd: 0.002 } };
  } });
  return { model, seen };
}

const subtaskOf = (task: AgentTaskInput): string => String(task.metadata?.["subtaskId"]);
const isFixCall = (task: AgentTaskInput): boolean => task.goal.includes("THE COMPLETION CHECK DID NOT PASS");

/**
 * A runner that works in its task's workdir: a part writes `out/<part>.txt` (except a part in `skipFirst`, on its first
 * run), and answers `<part> done`. It records every task it is given, the integrating run's (`(integrate)`) included.
 */
function workingRunner(skipFirst: readonly string[] = [], sharedPath?: string) {
  const tasks: AgentTaskInput[] = [];
  const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
    tasks.push(task);
    const part = subtaskOf(task);
    if (task.workdir !== undefined && part !== "(integrate)" && (!skipFirst.includes(part) || isFixCall(task))) {
      mkdirSync(join(task.workdir, "out"), { recursive: true });
      // With `sharedPath`, every part writes that one file, each its own way: members' changes collide there.
      writeFileSync(join(task.workdir, sharedPath ?? join("out", `${part}.txt`)), `the ${part}\n`);
    }
    return {
      taskId: task.taskId, status: "completed", output: `${part} done`, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0,
      artifacts: [], startedAtMs: 0, endedAtMs: 1, usage: MEMBER,
    };
  };
  return { runner, tasks, integratingRuns: () => tasks.filter((task) => subtaskOf(task) === "(integrate)").length };
}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "harness-verifier-only-")); roots.push(root);
  const workdir = join(root, "work"); mkdirSync(workdir);
  return { workdir, traceFile: join(root, "trace.jsonl") };
}

/** The team with no integratorMode set: the default. */
const TEAM: SocietyConfig = { maxConcurrentSubtasks: 2, maxWallClockMs: 60_000, perSubtaskMs: 10_000 };
const VERIFIER_ONLY = { ...TEAM, integratorMode: "verifier-only" } as SocietyConfig;

async function run(config: SocietyConfig, options: { readonly skipFirst?: readonly string[]; readonly traceFile?: string; readonly sharedPath?: string } = {}) {
  const { workdir } = scratch();
  const working = workingRunner(options.skipFirst, options.sharedPath);
  const team = teamModel();
  const result = await runSocietyTask({
    taskId: "team", goal: "PRIVATE GOAL", workdir, seedFiles: SEEDS, ...(options.sharedPath === undefined ? { requiredOutputs: REQUIRED } : {}),
    ...(options.traceFile !== undefined ? { metadata: { traceFile: options.traceFile } } : {}),
  }, { provider: team.model, config, runner: working.runner });
  return { result, working, team, workdir };
}

/** The wiring fields of a result's telemetry integrator. */
function wiringOf(result: AgentTaskResult): Record<string, unknown> {
  const integrator = result.societyTelemetry?.integrator as Record<string, unknown> | undefined;
  return {
    integratorMode: integrator?.["integratorMode"], integratorRan: integrator?.["integratorRan"],
    integratorVerifyCalls: integrator?.["integratorVerifyCalls"], integratorRewriteCalls: integrator?.["integratorRewriteCalls"],
    memberConflict: integrator?.["memberConflict"], memberConflictPaths: integrator?.["memberConflictPaths"],
    integratorVerified: integrator?.["integratorVerified"], integratorChecksRun: integrator?.["integratorChecksRun"],
  };
}
/**
 * The wiring of a verifier-only run with no conflict. The harness's verifier checks the task's required outputs: with
 * `checksRun` of them checked the run is verified, and with none to check (`0`) it is not.
 */
const ran = (verifyCalls: number, checksRun = REQUIRED.length) => ({
  integratorMode: "verifier-only", integratorRan: true, integratorVerifyCalls: verifyCalls, integratorRewriteCalls: 0, memberConflict: false, memberConflictPaths: 0,
  integratorVerified: checksRun > 0, integratorChecksRun: checksRun,
});
/** The integration record's note when the verifier ran and checked no required output. */
const CHECKED_NOTHING = "The parts were joined unchecked: the verifier checked no required output.";

describe("flat society with a verifier-only integrator", () => {
  it("is what a team with no integratorMode set runs: no integrating run, and the wiring says so", async () => {
    const { result, working } = await run(TEAM);
    expect(result.status).toBe("completed");
    expect(working.integratingRuns()).toBe(0);
    expect(result.societyWork?.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only" });
    expect(wiringOf(result)).toEqual(ran(1));
  });

  it("gives a team with no integratorMode at a width of 3 the required-outputs verifier, and runs it", async () => {
    const { result, working } = await run({ ...TEAM, maxConcurrentSubtasks: 3 });
    expect(working.integratingRuns()).toBe(0);
    const integrator = result.societyTelemetry?.integrator as Record<string, unknown> | undefined;
    expect(integrator).toBeDefined();
    expect(integrator).toMatchObject({ integratorMode: "verifier-only", integratorRan: true, integratorRewriteCalls: 0, integratorVerified: true });
    expect(integrator?.["integratorVerifyCalls"]).toBeGreaterThanOrEqual(1);
    // The task names two required outputs, and the verifier checked both.
    expect(integrator?.["integratorChecksRun"]).toBeGreaterThanOrEqual(1);
    expect(result.societyWork?.integration).not.toHaveProperty("uncheckedNote");
    expect(result.output).not.toContain("joined unchecked");
    // The verifier that ran is the required-outputs check: it listed the folders the required outputs name.
    expect(result.societyWork?.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only", verifierInputPaths: [".", "out"] });
    expect(result.status).toBe("completed");
  });

  it("is not verified when the task names no required outputs: checks run 0, and the record carries the unchecked note", async () => {
    const { workdir } = scratch();
    const working = workingRunner();
    const team = teamModel();
    const result = await runSocietyTask({ taskId: "no-outputs", goal: "PRIVATE GOAL", workdir, seedFiles: SEEDS },
      { provider: team.model, config: TEAM, runner: working.runner });
    expect(result.status).toBe("completed");
    expect(working.integratingRuns()).toBe(0);
    expect(wiringOf(result)).toEqual(ran(1, 0));
    expect(result.societyWork?.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only", verified: false, uncheckedNote: CHECKED_NOTHING });
    // The answer is the joined parts, with no note added to it.
    expect(result.output).toBe((result.transcriptRef as { readonly society: { readonly finalAnswer?: string } }).society.finalAnswer);
    expect(result.output).not.toContain("joined unchecked");
  });

  it("makes no integrating run, checks the required outputs in the merged workdir and completes", async () => {
    const { result, working, team, workdir } = await run(VERIFIER_ONLY);
    expect(result.status).toBe("completed");
    expect(working.integratingRuns()).toBe(0);
    expect(working.tasks.map(subtaskOf).sort()).toEqual(["formatter", "parser"]);
    expect(readFileSync(join(workdir, "out", "parser.txt"), "utf8")).toBe("the parser\n");
    expect(existsSync(join(workdir, "out", "formatter.txt"))).toBe(true);
    // No run was asked to integrate (the harness's integrating goal), and the team's model only planned and coordinated.
    expect(working.tasks.some((task) => task.goal.startsWith("Integrate the work of a society"))).toBe(false);
    expect(team.seen.some((text) => text.includes(SOCIETY_PLANNER))).toBe(true);
    expect(result.output).toContain("parser done");
    expect(result.output).toContain("formatter done");
    expect(result.societyWork?.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only" });
    expect(result.societyWork?.completionCheck).toMatchObject({ passed: true });
  });

  it("records which path ran on societyTelemetry.integrator, with a known 0 and a known total", async () => {
    const { result } = await run(VERIFIER_ONLY);
    expect(wiringOf(result)).toEqual(ran(1));
    const telemetry = result.societyTelemetry!;
    expect(telemetry.integrator).toMatchObject({ runs: 1, tokens: { input: 0, output: 0, total: 0 }, costUsd: 0 });
    expect(telemetry.members.map((member) => member.partId).sort()).toEqual(["formatter", "parser"]);
    expect(typeof telemetry.totals.costUsd).toBe("number");
    expect(telemetry.totals.costUsd).toBeGreaterThan(0);
    expect(JSON.stringify(telemetry)).not.toContain("PRIVATE GOAL");
  });

  it("sends a part whose output is missing back once, checks again and completes, still with no integrating run", async () => {
    const { result, working } = await run(VERIFIER_ONLY, { skipFirst: ["formatter"] });
    expect(working.integratingRuns()).toBe(0);
    expect(working.tasks.filter(isFixCall).map(subtaskOf)).toEqual(["formatter"]);
    expect(result.societyWork?.fixRound).toMatchObject({ outcome: "ran", checkPassed: true });
    expect(result.status).toBe("completed");
    expect(wiringOf(result)).toEqual(ran(2));
  });

  it("reads no grader file: the verifier's input list holds only the folders the required outputs name", async () => {
    const { result } = await run(VERIFIER_ONLY);
    const paths = (result.societyWork?.integration as { readonly verifierInputPaths?: readonly string[] } | undefined)?.verifierInputPaths;
    expect(paths).toEqual([".", "out"]);
    expect(paths!.some((path) => path.startsWith("grading"))).toBe(false);
    for (const decoy of DECOYS) expect(paths).not.toContain(decoy.path);
  });

  it("writes the wiring to the task's trace file in the society.task-spend event", async () => {
    const { traceFile } = scratch();
    const { result } = await run(VERIFIER_ONLY, { traceFile });
    const events = readFileSync(traceFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as TraceEvent);
    const spend = events.filter((event) => event.data.type === "society.task-spend");
    expect(spend).toHaveLength(1);
    expect(spend[0]!.data.integrator).toEqual(JSON.parse(JSON.stringify(result.societyTelemetry!.integrator)));
    expect(spend[0]!.data.integrator).toMatchObject(ran(1));
    expect(events.some((event) => event.data.type === "society.phase" && event.data.phase === "integrator")).toBe(true);
  });

  it("fails a unit whose members changed one path differently, and marks it as a member conflict with a count only", async () => {
    const { result, working } = await run(TEAM, { sharedPath: "out/shared.txt" });
    expect(working.integratingRuns()).toBe(0);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Members changed out/shared.txt in different ways and the team did not settle them");
    expect(result.societyWork?.workDirectory?.conflicts.some((conflict) => conflict.resolved === true)).toBe(false);
    // This task names no required outputs (its parts write one shared path), so the verifier had nothing to check.
    expect(wiringOf(result)).toEqual({ ...ran(1, 0), memberConflict: true, memberConflictPaths: 1 });
    expect(JSON.stringify(result.societyTelemetry)).not.toContain("shared.txt");
  });

  it("takes integratorMode with a passed roster of three: absent wiring as rewrite, present by default", async () => {
    // A host's own roster, with no named integration member; the planner's lanes name two of its members.
    const roster = [
      { id: "alpha", name: "Alpha", capabilities: "Investigates, reads, gathers evidence, verifies facts." },
      { id: "beta", name: "Beta", capabilities: "Executes changes: writes files, runs commands, builds artifacts." },
      { id: "gamma", name: "Gamma", capabilities: "Adversarially reviews work, finds flaws, verifies against the goal." },
    ];
    const lanes = LANES.map((lane, index) => ({ ...lane, owner: roster[index]!.id }));
    const runWith = async (config: SocietyConfig) => {
      const { workdir } = scratch();
      const working = workingRunner();
      const plan = JSON.stringify({ mode: "society", rationale: "two independent lanes", subtasks: lanes });
      const provider = functionModel({ id: "roster-team", respond: (request: ModelRequest) => {
        const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        return { content: text.includes(SOCIETY_PLANNER) ? plan : "done", usage: { inputTokens: 50, outputTokens: 5, costUsd: 0.002 } };
      } });
      const result = await runSocietyTask({ taskId: "roster", goal: "goal", workdir, requiredOutputs: REQUIRED, seedFiles: SEEDS },
        { provider, config, candidates: roster, runner: working.runner });
      return { result, working };
    };
    const rewrite = await runWith({ ...TEAM, integratorMode: "rewrite" } as SocietyConfig);
    expect(rewrite.working.integratingRuns()).toBe(1);
    const rewriteIntegrator = rewrite.result.societyTelemetry?.integrator as Record<string, unknown> | undefined;
    expect(rewriteIntegrator).toBeDefined();
    for (const field of ["integratorMode", "integratorRan", "integratorVerifyCalls", "integratorRewriteCalls", "memberConflict", "memberConflictPaths", "integratorVerified", "integratorChecksRun"]) {
      expect(rewriteIntegrator).not.toHaveProperty(field);
    }
    const unset = await runWith(TEAM);
    expect(unset.working.integratingRuns()).toBe(0);
    expect(unset.result.status).toBe("completed");
    expect(wiringOf(unset.result)).toEqual(ran(1));
  });

  it("takes integratorMode on the caller-given parts route: no planner, rewrite with no wiring, unset verifier-only and verified", async () => {
    // Three invented parts, given by the caller (SocietyConfig.parts): the planner is not asked, and each part is one member run.
    const parts = [
      { goal: "Write out/alpha.txt with the alpha notes" },
      { goal: "Write out/beta.txt with the beta notes" },
      { goal: "Write out/gamma.txt with the gamma notes" },
    ];
    const runWith = async (config: SocietyConfig) => {
      const { workdir } = scratch();
      const working = workingRunner();
      const team = teamModel();
      const result = await runSocietyTask({ taskId: "given", goal: "Write the three notes", workdir, seedFiles: SEEDS },
        { provider: team.model, config: { ...config, parts } as SocietyConfig, runner: working.runner });
      return { result, working, plannerCalls: team.seen.filter((text) => text.includes(SOCIETY_PLANNER)).length };
    };
    const given = { ...TEAM, maxConcurrentSubtasks: 3 } as SocietyConfig;

    const rewrite = await runWith({ ...given, integratorMode: "rewrite" } as SocietyConfig);
    expect(rewrite.plannerCalls).toBe(0);
    expect(rewrite.result.societyWidth).toStrictEqual({ asked: 3, ran: 3 });
    expect(rewrite.working.tasks.map(subtaskOf).filter((id) => id !== "(integrate)").sort()).toEqual(["part-1", "part-2", "part-3"]);
    expect(rewrite.working.integratingRuns()).toBe(1);
    const rewriteIntegrator = rewrite.result.societyTelemetry?.integrator as Record<string, unknown> | undefined;
    expect(rewriteIntegrator).toBeDefined();
    for (const field of ["integratorMode", "integratorRan", "integratorVerifyCalls", "integratorRewriteCalls", "memberConflict", "memberConflictPaths", "integratorVerified", "integratorChecksRun"]) {
      expect(rewriteIntegrator).not.toHaveProperty(field);
    }

    const unset = await runWith(given);
    expect(unset.plannerCalls).toBe(0);
    expect(unset.working.integratingRuns()).toBe(0);
    expect(unset.result.status).toBe("completed");
    // The task names no required outputs, so the verifier checked none: the parts were joined unchecked, and the record says so.
    expect(wiringOf(unset.result)).toEqual(ran(1, 0));
    expect(unset.result.societyWork?.integration).toMatchObject({ outcome: "integrated", mode: "verifier-only", verified: false, uncheckedNote: CHECKED_NOTHING });
  });

  it("asks the planner when only Object.prototype holds parts, and reports core's checks as its own", async () => {
    const prototype = Object.prototype as Record<string, unknown>;
    prototype["parts"] = [{ goal: "Write an inherited part" }];
    try {
      const { result, team } = await run(TEAM);
      expect(team.seen.some((text) => text.includes(SOCIETY_PLANNER))).toBe(true);
      expect(result.societyMemberRuns?.some((row) => row.subtaskId === "part-1")).toBe(false);
      // The harness's figures are core's: the same checks, and the same verified, as core's telemetry says.
      const core = (result.transcriptRef as { readonly society: { readonly telemetry?: { readonly integrator?: Record<string, unknown> } } }).society.telemetry?.integrator;
      const integrator = result.societyTelemetry?.integrator as Record<string, unknown> | undefined;
      expect(integrator?.["integratorChecksRun"]).toBe(core?.["integratorChecksRun"]);
      expect(integrator?.["integratorVerified"]).toBe(core?.["integratorVerified"]);
    } finally {
      delete prototype["parts"];
    }
  });

  it("refuses an integratorMode it does not know before the society plans", async () => {
    const { workdir } = scratch();
    const team = teamModel();
    await expect(runSocietyTask({ taskId: "team", goal: "goal", workdir }, {
      provider: team.model, config: { ...VERIFIER_ONLY, integratorMode: "sideways" } as unknown as SocietyConfig, runner: workingRunner().runner,
    })).rejects.toThrow(TypeError);
    expect(team.seen).toEqual([]);
  });
});
