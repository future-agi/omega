import { describe, expect, it } from "vitest";
import {
  SUBAGENT_CONCURRENCY_LIMIT_CODE,
  SUBAGENT_DEPTH_LIMIT_CODE,
  createShellSubagentProfile,
  createSubagentSpawnTool,
  createSubagentTools,
  type AgentSpec,
  type CommandSubagentRunner,
  type JsonObject,
  type SubagentRunInput,
  type SubagentRunResult,
  type ToolExecutionContext
} from "./index.js";
import { LocalSandbox } from "./sandbox.js";

// The subagent_spawn tool applies the supervisor's caps: a spawn chain deeper than maxDepth (default 3) and more than
// maxConcurrent (default 20) live spawns under one root run are refused as a failed session, not thrown. Deterministic
// fixtures: a fake runner that resolves only when released.

const agent = { id: "caps", name: "Caps", instructions: "x", model: "test" } as AgentSpec;
const profile = createShellSubagentProfile({ id: "p", name: "P", command: "true", args: [] });
const sandbox = new LocalSandbox(process.cwd());

function context(runId: string, metadata?: JsonObject): ToolExecutionContext {
  return {
    runId, traceId: "trace", agent, sessionId: "session", sandbox,
    ...(metadata !== undefined ? { metadata } : {}),
    remember: async () => { throw new Error("unused"); },
    learn: async () => undefined
  } as unknown as ToolExecutionContext;
}

function result(input: SubagentRunInput): SubagentRunResult {
  return {
    id: "run_x", profileId: input.profile.id, profileName: input.profile.name, runtime: input.profile.runtime, status: "succeeded",
    command: "true", args: [], cwd: ".", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:00.000Z", durationMs: 0, exitCode: 0,
    stdout: "", stderr: "", timedOut: false, cancelled: false, timeoutMs: 1000, summary: "ok",
    evidence: { commandLine: ["true"], sandboxMode: "none", taskPreview: "t", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0 }
  } as unknown as SubagentRunResult;
}

/** A runner whose runs resolve only when `release()` is called. */
function gatedRunner() {
  const inputs: SubagentRunInput[] = [];
  const waiting: (() => void)[] = [];
  const runner = {
    defaultTimeoutMs: 1000,
    run: (input: SubagentRunInput) => new Promise<SubagentRunResult>((resolve) => {
      inputs.push(input);
      waiting.push(() => resolve(result(input)));
    })
  } as unknown as CommandSubagentRunner;
  return { runner, inputs, release: (count = waiting.length) => { for (const resolve of waiting.splice(0, count)) resolve(); } };
}

const spawn = (tool: ReturnType<typeof createSubagentSpawnTool>, ctx: ToolExecutionContext) =>
  tool.execute({ profileId: "p", task: "t" }, ctx) as Promise<JsonObject>;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("subagent_spawn concurrency cap", () => {
  it("refuses the 21st live spawn under one root run with subagent_concurrency_limit", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" } });
    const ctx = context("root_a");
    const live = Array.from({ length: 20 }, () => spawn(tool, ctx));
    await tick();
    const refused = await spawn(tool, ctx);
    expect(refused.status).toBe("failed");
    expect(refused.error).toBe(SUBAGENT_CONCURRENCY_LIMIT_CODE);
    expect(g.inputs).toHaveLength(20);
    g.release();
    await Promise.all(live);
  });

  it("admits a further spawn after one run finishes", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxConcurrent: 2 });
    const ctx = context("root_b");
    const first = spawn(tool, ctx);
    const second = spawn(tool, ctx);
    await tick();
    g.release(1);
    await first;
    const third = spawn(tool, ctx);
    await tick();
    expect(g.inputs).toHaveLength(3);
    g.release();
    await Promise.all([second, third]);
  });

  it("counts each root run on its own", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxConcurrent: 1 });
    const a = spawn(tool, context("root_c1"));
    const b = spawn(tool, context("root_c2"));
    await tick();
    expect(g.inputs).toHaveLength(2);
    g.release();
    await Promise.all([a, b]);
  });

  it("maxConcurrent 2 refuses the third", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxConcurrent: 2 });
    const ctx = context("root_d");
    const live = [spawn(tool, ctx), spawn(tool, ctx)];
    await tick();
    expect((await spawn(tool, ctx)).error).toBe(SUBAGENT_CONCURRENCY_LIMIT_CODE);
    g.release();
    await Promise.all(live);
  });

  it("maxConcurrent Infinity admits 25", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxConcurrent: Infinity });
    const ctx = context("root_e");
    const live = Array.from({ length: 25 }, () => spawn(tool, ctx));
    await tick();
    expect(g.inputs).toHaveLength(25);
    g.release();
    await Promise.all(live);
  });

  it("a run that throws frees its slot", async () => {
    let calls = 0;
    const runner = { defaultTimeoutMs: 1000, run: async (input: SubagentRunInput) => { calls += 1; if (calls === 1) throw new Error("boom"); return result(input); } } as unknown as CommandSubagentRunner;
    const tool = createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" }, maxConcurrent: 1 });
    await expect(spawn(tool, context("root_f"))).rejects.toThrow("boom");
    expect((await spawn(tool, context("root_f"))).status).toBe("succeeded");
  });

  it("is applied through createSubagentTools", async () => {
    const g = gatedRunner();
    const [tool] = createSubagentTools({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxConcurrent: 1 });
    const live = spawn(tool as never, context("root_g"));
    await tick();
    expect((await spawn(tool as never, context("root_g"))).error).toBe(SUBAGENT_CONCURRENCY_LIMIT_CODE);
    g.release();
    await live;
  });
});

describe("subagent_spawn depth cap", () => {
  it("refuses a spawn whose parent is at depth 3 with subagent_depth_limit, and does not run it", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" } });
    const refused = await spawn(tool, context("root_h", { subagentDepth: 3, subagentRoot: "root_h" }));
    expect(refused.status).toBe("failed");
    expect(refused.error).toBe(SUBAGENT_DEPTH_LIMIT_CODE);
    expect(g.inputs).toHaveLength(0);
  });

  it("admits a spawn whose parent is at depth 2", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" } });
    const run = spawn(tool, context("root_i", { subagentDepth: 2 }));
    await tick();
    expect(g.inputs).toHaveLength(1);
    g.release();
    await run;
  });

  it("maxDepth Infinity admits a parent at depth 3", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxDepth: Infinity });
    const run = spawn(tool, context("root_j", { subagentDepth: 3 }));
    await tick();
    expect(g.inputs).toHaveLength(1);
    g.release();
    await run;
  });

  it("treats a parent that states no depth as depth 0", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxDepth: 1 });
    const run = spawn(tool, context("root_k", { subagentDepth: "deep" } as never));
    await tick();
    expect(g.inputs).toHaveLength(1);
    g.release();
    await run;
  });
});

describe("subagent_spawn cap options", () => {
  for (const key of ["maxDepth", "maxConcurrent"] as const) {
    for (const bad of [0, -1, 1.5, Number.NaN, "3"]) {
      it(`${key} ${String(bad)} is a TypeError that names the field, not the value`, () => {
        let thrown: unknown;
        try { createSubagentSpawnTool({ profiles: [profile], [key]: bad } as never); } catch (error) { thrown = error; }
        expect(thrown).toBeInstanceOf(TypeError);
        expect((thrown as Error).message).toBe(`Subagent spawn tool option ${key} must be a positive integer or Infinity.`);
      });
    }
  }

  it("pin: a single spawn with defaults passes the runner the same input and returns the run result JSON", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" } });
    const run = spawn(tool, context("root_l"));
    await tick();
    expect(g.inputs[0]).toMatchObject({ task: "t", profile: { id: "p" }, parent: { runId: "root_l", traceId: "trace", agentId: "caps", sessionId: "session" } });
    expect(g.inputs[0]!.parent).not.toHaveProperty("subagentSessionId");
    g.release();
    const out = await run;
    expect(out).toMatchObject({ status: "succeeded", profileId: "p", summary: "ok", exitCode: 0 });
  });
});
