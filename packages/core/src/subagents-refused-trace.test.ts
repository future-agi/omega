import { afterEach, describe, expect, it } from "vitest";
import {
  CommandSubagentRunner as CommandSubagentRunnerClass,
  InMemoryTraceSink,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  createSubagentSpawnTool,
  type AgentSpec,
  type CommandSubagentRunner,
  type JsonObject,
  type SubagentRunInput,
  type SubagentRunResult,
  type ToolExecutionContext,
  type TraceEvent
} from "./index.js";

// A spawn refused by maxDepth or maxConcurrent records one `subagent.refused` trace event, so a trace reader sees the
// refusal: the session id, the code, the plain message, the task, the profile name and the parent run. It carries no
// command, arguments, working directory, env or stdin. An admitted spawn records none, and an admitted spawn made by a
// subagent session names that session as its parent.

const agent = { id: "caps", name: "Caps", instructions: "x", model: "test" } as AgentSpec;
const profile = createShellSubagentProfile({
  id: "p", name: "Planner", command: "secret-command", args: ["--token", "arg-value"], env: { PROFILE_ENV: "profile-env-value" }
});
const sandbox = new LocalSandbox(process.cwd());
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const DEPTH = "Subagent not started: this spawn would be depth 2, past the limit of 1. Set maxDepth higher, or Infinity, to allow deeper chains.";
const CONCURRENCY = "Subagent not started: 1 subagents are already running for this run, the limit is 1. Wait for one to finish, or set maxConcurrent higher.";
const SECRETS = ["secret-command", "arg-value", "profile-env-value", "payload-env-value", "stdin-value", "/tmp/cwd-value"];

function result(input: SubagentRunInput): SubagentRunResult {
  return {
    id: "run_x", profileId: input.profile.id, profileName: input.profile.name, runtime: input.profile.runtime, status: "succeeded",
    command: "true", args: [], cwd: ".", startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:00.000Z", durationMs: 0, exitCode: 0,
    stdout: "", stderr: "", timedOut: false, cancelled: false, timeoutMs: 1000, summary: "ok",
    evidence: { commandLine: ["true"], sandboxMode: "none", taskPreview: "t", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0 }
  } as unknown as SubagentRunResult;
}

/** A runner whose runs resolve only when `release()` is called; it records nothing itself. */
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
    runId, traceId: "trace_tool", agent, sessionId: "agent_session", sandbox,
    ...(metadata !== undefined ? { metadata } : {}),
    remember: async () => { throw new Error("unused"); },
    learn: async () => undefined
  } as unknown as ToolExecutionContext;
}
const spawn = (tool: ReturnType<typeof createSubagentSpawnTool>, ctx: ToolExecutionContext) =>
  tool.execute({ profileId: "p", task: "Summarize the refunds", stdin: "stdin-value", cwd: "/tmp/cwd-value", env: { PAYLOAD: "payload-env-value" } }, ctx) as Promise<JsonObject>;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const refusals = (trace: InMemoryTraceSink): TraceEvent[] => trace.events.filter((event) => event.kind === "subagent.refused");

function expectValueFree(event: TraceEvent): void {
  const text = JSON.stringify(event);
  for (const secret of SECRETS) expect(text.includes(secret), secret).toBe(false);
  for (const key of ["command", "args", "cwd", "env", "stdin"]) expect(Object.hasOwn(event.data, key), key).toBe(false);
}

describe("subagent.refused on the supervisor", () => {
  function make(options: { maxDepth?: number; maxConcurrent?: number }) {
    const g = gatedRunner();
    const supervisor = new SubagentSupervisor({ runner: g.runner, ...options });
    cleanups.push(() => { g.release(); supervisor.dispose(); });
    const trace = new InMemoryTraceSink();
    const start = (parent: Record<string, string>) => supervisor.start({
      task: "Summarize the refunds", profile, sandbox, trace, parent, stdin: "stdin-value", cwd: "/tmp/cwd-value", env: { PAYLOAD: "payload-env-value" }
    });
    return { start, trace };
  }

  it("a depth-refused spawn records one subagent.refused with its code and message and no env or arguments", async () => {
    const { start, trace } = make({ maxDepth: 1 });
    const first = await start({ traceId: "trace_s", runId: "root_run" });
    const refused = await start({ traceId: "trace_s", runId: "root_run", subagentSessionId: first.id });
    const events = refusals(trace);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event!.traceId).toBe("trace_s");
    expect(event!.runId).toBe("root_run");
    expect(event!.data).toMatchObject({
      sessionId: refused.id, code: "subagent_depth_limit", message: DEPTH, task: "Summarize the refunds", profileName: "Planner",
      parentRunId: "root_run", parentSubagentSessionId: first.id
    });
    expectValueFree(event!);
  });

  it("a concurrency-refused spawn records one subagent.refused with its code and message and no env or arguments", async () => {
    const { start, trace } = make({ maxConcurrent: 1 });
    await start({ traceId: "trace_s", runId: "root_c" });
    const refused = await start({ traceId: "trace_s", runId: "root_c" });
    const events = refusals(trace);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({
      sessionId: refused.id, code: "subagent_concurrency_limit", message: CONCURRENCY, task: "Summarize the refunds", profileName: "Planner",
      parentRunId: "root_c"
    });
    expect(Object.hasOwn(events[0]!.data, "parentSubagentSessionId")).toBe(false);
    expectValueFree(events[0]!);
  });

  it("an admitted spawn records no subagent.refused", async () => {
    const { start, trace } = make({ maxDepth: 3, maxConcurrent: 3 });
    await start({ traceId: "trace_s", runId: "root_ok" });
    expect(refusals(trace)).toEqual([]);
  });
});

describe("subagent.refused on the subagent_spawn tool", () => {
  it("a depth-refused spawn records one subagent.refused through the tool's trace option", async () => {
    const g = gatedRunner();
    const trace = new InMemoryTraceSink();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxDepth: 1, trace });
    const refused = await spawn(tool, context("tool_root", { subagentDepth: 1, subagentRoot: "tool_root" }));
    const events = refusals(trace);
    expect(events).toHaveLength(1);
    expect(events[0]!.traceId).toBe("trace_tool");
    expect(events[0]!.runId).toBe("tool_root");
    expect(events[0]!.data).toMatchObject({
      sessionId: refused.id, code: "subagent_depth_limit", message: DEPTH, task: "Summarize the refunds", profileName: "Planner", parentRunId: "tool_root"
    });
    expectValueFree(events[0]!);
  });

  it("a concurrency-refused spawn records one subagent.refused through the tool's trace option", async () => {
    const g = gatedRunner();
    const trace = new InMemoryTraceSink();
    const tool = createSubagentSpawnTool({ profiles: [profile], runner: g.runner, approval: { mode: "never" }, maxConcurrent: 1, trace });
    const ctx = context("tool_c");
    const live = spawn(tool, ctx);
    await tick();
    const refused = await spawn(tool, ctx);
    const events = refusals(trace);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({
      sessionId: refused.id, code: "subagent_concurrency_limit", message: CONCURRENCY, task: "Summarize the refunds", profileName: "Planner", parentRunId: "tool_c"
    });
    expectValueFree(events[0]!);
    g.release();
    await live;
    expect(refusals(trace)).toHaveLength(1);
  });
});

describe("subagent.refused keeps the runner's preview length", () => {
  it("a refusal cuts its task to the runner's previewChars", async () => {
    const trace = new InMemoryTraceSink();
    const runner = new CommandSubagentRunnerClass({ previewChars: 9 });
    const supervisor = new SubagentSupervisor({ runner, maxDepth: 1 });
    cleanups.push(() => supervisor.dispose());
    const first = await supervisor.start({ task: "first", profile, sandbox, parent: { traceId: "trace_p", runId: "root_p" } });
    await supervisor.start({ task: "Summarize the refunds", profile, sandbox, trace, parent: { traceId: "trace_p", runId: "root_p", subagentSessionId: first.id } });
    await supervisor.wait(first.id);
    const tool = createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" }, maxDepth: 1, trace });
    await spawn(tool, context("tool_p", { subagentDepth: 1, subagentRoot: "tool_p" }));
    const tasks = refusals(trace).map((event) => event.data.task);
    expect(tasks).toHaveLength(2);
    expect(tasks).toEqual(["Summarize...", "Summarize..."]);
  });
});

describe("a tool call's metadata names no session", () => {
  it("the spawn tool drops subagentSessionId, subagentSupervisorId and childRunId from the call's metadata and keeps the rest", async () => {
    const seen: JsonObject[] = [];
    const runner = { defaultTimeoutMs: 1000, run: async (input: SubagentRunInput) => { seen.push(input.metadata ?? {}); return result(input); } } as unknown as CommandSubagentRunner;
    const tool = createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" } });
    await tool.execute({ profileId: "p", task: "t", metadata: { subagentSessionId: "forged", subagentSupervisorId: "forged", childRunId: "run_forged", label: "kept" } }, context("meta_root"));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ label: "kept" });
    for (const key of ["subagentSessionId", "subagentSupervisorId", "childRunId"]) expect(Object.hasOwn(seen[0]!, key), key).toBe(false);
  });
});

describe("subagent.started names the parent session", () => {
  it("a spawn made by a subagent session names that session as its parent", async () => {
    const trace = new InMemoryTraceSink();
    const supervisor = new SubagentSupervisor({ maxDepth: 3 });
    cleanups.push(() => supervisor.dispose());
    const quick = createShellSubagentProfile({ id: "q", name: "Quick", command: process.execPath, args: ["-e", ""] });
    const parent = await supervisor.start({ task: "parent", profile: quick, sandbox, trace, parent: { traceId: "trace_n", runId: "root_n" } });
    const child = await supervisor.start({
      task: "child", profile: quick, sandbox, trace, parent: { traceId: "trace_n", runId: "root_n", subagentSessionId: parent.id }
    });
    await supervisor.wait(parent.id);
    await supervisor.wait(child.id);
    const started = trace.events.filter((event) => event.kind === "subagent.started");
    const childStart = started.find((event) => (event.data.metadata as JsonObject | undefined)?.subagentSessionId === child.id);
    const parentStart = started.find((event) => (event.data.metadata as JsonObject | undefined)?.subagentSessionId === parent.id);
    expect(childStart?.data.parentSubagentSessionId).toBe(parent.id);
    expect(parentStart !== undefined && Object.hasOwn(parentStart.data, "parentSubagentSessionId")).toBe(false);
  });
});
