import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  createSubagentSpawnTool,
  subagentSessionRecordToJson,
  type AgentSpec,
  type CommandSubagentRunner,
  type JsonObject,
  type SubagentRunInput,
  type SubagentRunResult,
  type ToolExecutionContext
} from "./index.js";

// A refused spawn returns a failed session whose `error` and `metadata.refusal` stay the code and whose `message` says what happened and how to change it.

const agent = { id: "caps", name: "Caps", instructions: "x", model: "test" } as AgentSpec;
const profile = createShellSubagentProfile({ id: "p", name: "P", command: "true", args: [] });
const sandbox = new LocalSandbox(process.cwd());
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const DEPTH = "Subagent not started: this spawn would be depth 4, past the limit of 3. Set maxDepth higher, or Infinity, to allow deeper chains.";
const CONCURRENCY = "Subagent not started: 2 subagents are already running for this run, the limit is 2. Wait for one to finish, or set maxConcurrent higher.";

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
  const waiting: (() => void)[] = [];
  const runner = {
    defaultTimeoutMs: 1000,
    run: (input: SubagentRunInput) => new Promise<SubagentRunResult>((resolve) => { waiting.push(() => resolve(result(input))); })
  } as unknown as CommandSubagentRunner;
  return { runner, release: () => { for (const resolve of waiting.splice(0)) resolve(); } };
}

function context(runId: string, metadata?: JsonObject): ToolExecutionContext {
  return {
    runId, traceId: "trace", agent, sessionId: "session", sandbox,
    ...(metadata !== undefined ? { metadata } : {}),
    remember: async () => { throw new Error("unused"); },
    learn: async () => undefined
  } as unknown as ToolExecutionContext;
}
const spawn = (tool: ReturnType<typeof createSubagentSpawnTool>, ctx: ToolExecutionContext) =>
  tool.execute({ profileId: "p", task: "t" }, ctx) as Promise<JsonObject>;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("subagent_spawn tool refusal message", () => {
  it("a depth refusal keeps the code and says the depth and the limit", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" } });
    const refused = await spawn(tool, context("root_d", { subagentDepth: 3, subagentRoot: "root_d" }));
    expect(refused.error).toBe("subagent_depth_limit");
    expect(refused.metadata).toMatchObject({ refusal: "subagent_depth_limit" });
    expect(refused.message).toBe(DEPTH);
  });

  it("a concurrency refusal keeps the code and says the live count and the limit", async () => {
    const g = gatedRunner();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxConcurrent: 2 });
    const ctx = context("root_c");
    const live = [spawn(tool, ctx), spawn(tool, ctx)];
    await tick();
    const refused = await spawn(tool, ctx);
    expect(refused.error).toBe("subagent_concurrency_limit");
    expect(refused.metadata).toMatchObject({ refusal: "subagent_concurrency_limit" });
    expect(refused.message).toBe(CONCURRENCY);
    g.release();
    const admitted = await Promise.all(live);
    for (const session of admitted) expect(Object.hasOwn(session, "message")).toBe(false);
  });
});

describe("subagent supervisor refusal message", () => {
  function make(options: { maxDepth?: number; maxConcurrent?: number } = {}) {
    const g = gatedRunner();
    const supervisor = new SubagentSupervisor({ runner: g.runner, ...options });
    cleanups.push(() => { g.release(); supervisor.dispose(); });
    const start = (parent: Record<string, string>) => supervisor.start({ task: "t", profile, sandbox, parent });
    return { start };
  }

  it("a depth refusal keeps the code and says the depth and the limit", async () => {
    const { start } = make();
    const d1 = await start({ runId: "root" });
    const d2 = await start({ runId: "root", subagentSessionId: d1.id });
    const d3 = await start({ runId: "root", subagentSessionId: d2.id });
    const d4 = await start({ runId: "root", subagentSessionId: d3.id });
    expect(d4.error).toBe("subagent_depth_limit");
    expect(d4.metadata).toMatchObject({ refusal: "subagent_depth_limit" });
    expect(d4.message).toBe(DEPTH);
    expect(subagentSessionRecordToJson(d4).message).toBe(DEPTH);
    for (const admitted of [d1, d2, d3]) expect(Object.hasOwn(admitted, "message")).toBe(false);
  });

  it("a concurrency refusal keeps the code and says the live count and the limit", async () => {
    const { start } = make({ maxConcurrent: 2 });
    const started = [await start({ runId: "r" }), await start({ runId: "r" })];
    const refused = await start({ runId: "r" });
    expect(refused.error).toBe("subagent_concurrency_limit");
    expect(refused.metadata).toMatchObject({ refusal: "subagent_concurrency_limit" });
    expect(refused.message).toBe(CONCURRENCY);
    for (const admitted of started) expect(Object.hasOwn(admitted, "message")).toBe(false);
    expect(Object.hasOwn(subagentSessionRecordToJson(started[0]!), "message")).toBe(false);
  });
});
