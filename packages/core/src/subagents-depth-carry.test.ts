import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SUBAGENT_DEPTH_LIMIT_CODE,
  CommandSubagentRunner,
  SubagentSupervisor,
  createShellSubagentProfile,
  createSubagentSpawnTool,
  type AgentSpec,
  type JsonObject,
  type SubagentRunInput,
  type SubagentRunResult,
  type ToolExecutionContext
} from "./index.js";
import { LocalSandbox } from "./sandbox.js";

// The depth of a spawn chain is carried to each child: in-process in the metadata of the child's run (`subagentDepth`,
// `subagentRoot`), and to a child process in the env keys OMEGA_SUBAGENT_DEPTH and OMEGA_SUBAGENT_ROOT, which the runner
// owns. A child that is an Omega process reads the two keys when its spawn tool is created, so maxDepth applies by default.

const agent = { id: "carry", name: "Carry", instructions: "x", model: "test" } as AgentSpec;
const profile = createShellSubagentProfile({ id: "p", name: "P", command: "true", args: [] });
const sandbox = new LocalSandbox(process.cwd());
const DEPTH = "OMEGA_SUBAGENT_DEPTH";
const ROOT = "OMEGA_SUBAGENT_ROOT";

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

const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const key of [DEPTH, ROOT]) { saved[key] = process.env[key]; delete process.env[key]; } });
afterEach(() => { for (const key of [DEPTH, ROOT]) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });

describe("subagent depth carried in-process", () => {
  it("a supervisor start runs its child with depth parent+1 and the root run, and a nested start with one more", async () => {
    const seen: SubagentRunInput[] = [];
    const runner = { defaultTimeoutMs: 1000, run: async (input: SubagentRunInput) => { seen.push(input); return result(input); } } as unknown as CommandSubagentRunner;
    const supervisor = new SubagentSupervisor({ runner });
    try {
      const first = await supervisor.start({ task: "t", profile, sandbox, parent: { runId: "root_run" } });
      await supervisor.wait(first.id);
      const second = await supervisor.start({ task: "t", profile, sandbox, parent: { runId: "root_run", subagentSessionId: first.id } });
      await supervisor.wait(second.id);
      expect(seen[0]!.metadata).toMatchObject({ subagentDepth: 1, subagentRoot: "root_run" });
      expect(seen[1]!.metadata).toMatchObject({ subagentDepth: 2, subagentRoot: "root_run" });
    } finally { supervisor.dispose(); }
  });

  it("the spawn tool runs its child with depth parent+1, and a chain of spawns is refused at depth 4 under the default maxDepth", async () => {
    const depths: unknown[] = [];
    let tool: ReturnType<typeof createSubagentSpawnTool>;
    let refusal: JsonObject | undefined;
    const runner = {
      defaultTimeoutMs: 1000,
      // The child's own spawn tool call: its context metadata is the metadata its run was started with.
      run: async (input: SubagentRunInput) => {
        depths.push(input.metadata?.subagentDepth);
        const nested = await tool.execute({ profileId: "p", task: "t" }, context("root_chain", input.metadata)) as JsonObject;
        if (nested.status === "failed") refusal = nested;
        return result(input);
      }
    } as unknown as CommandSubagentRunner;
    tool = createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" } });
    await tool.execute({ profileId: "p", task: "t" }, context("root_chain"));
    expect(depths).toEqual([1, 2, 3]);
    expect(refusal).toMatchObject({ status: "failed", error: SUBAGENT_DEPTH_LIMIT_CODE });
  });

  it("a payload metadata cannot set the depth or the root of the child", async () => {
    const seen: SubagentRunInput[] = [];
    const runner = { defaultTimeoutMs: 1000, run: async (input: SubagentRunInput) => { seen.push(input); return result(input); } } as unknown as CommandSubagentRunner;
    const tool = createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" } });
    await tool.execute({ profileId: "p", task: "t", metadata: { subagentDepth: 0, subagentRoot: "mine", other: "kept" } }, context("root_meta", { subagentDepth: 2, subagentRoot: "root_meta" }));
    expect(seen[0]!.metadata).toMatchObject({ subagentDepth: 3, subagentRoot: "root_meta", other: "kept" });
  });

  it("pin: a top-level run is at depth 0, so maxDepth 1 admits its spawn", async () => {
    const seen: SubagentRunInput[] = [];
    const runner = { defaultTimeoutMs: 1000, run: async (input: SubagentRunInput) => { seen.push(input); return result(input); } } as unknown as CommandSubagentRunner;
    const tool = createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" }, maxDepth: 1 });
    expect(await tool.execute({ profileId: "p", task: "t" }, context("root_top"))).toMatchObject({ status: "succeeded" });
    expect(seen).toHaveLength(1);
  });
});

describe("subagent depth carried to a child process", () => {
  const printer = createShellSubagentProfile({
    id: "printer", name: "Printer", command: process.execPath,
    args: ["-e", `process.stdout.write(JSON.stringify({ depth: process.env.${DEPTH} ?? null, root: process.env.${ROOT} ?? null }))`]
  });
  let dir: string;
  let local: LocalSandbox;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-depth-carry-"));
    local = new LocalSandbox({ mode: "local", root: dir, commandAllowlist: [path.basename(process.execPath)] });
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const seenByChild = async (input: Partial<SubagentRunInput>, profileUsed = printer) => {
    const out = await new CommandSubagentRunner().run({ task: "t", profile: profileUsed, sandbox: local, ...input });
    return JSON.parse(out.stdout) as { depth: string | null; root: string | null };
  };

  it("the child's env carries the depth and the root its run was started with", async () => {
    expect(await seenByChild({ metadata: { subagentDepth: 2, subagentRoot: "root_env" } })).toEqual({ depth: "2", root: "root_env" });
  });

  it("an env of the payload or the profile that sets either key is replaced by the runner's value", async () => {
    const withProfileEnv = createShellSubagentProfile({ ...printer, env: { [DEPTH]: "0", [ROOT]: "profile_root" } } as never);
    expect(await seenByChild({ env: { [DEPTH]: "0", [ROOT]: "mine" }, metadata: { subagentDepth: 3, subagentRoot: "root_env" } }, withProfileEnv))
      .toEqual({ depth: "3", root: "root_env" });
  });

  it("an env of the payload that sets either key is dropped when the run has no depth", async () => {
    expect(await seenByChild({ env: { [DEPTH]: "0", [ROOT]: "mine" } })).toEqual({ depth: null, root: null });
  });

  it("a spawn from a run at depth 1 starts a child that sees depth 2 and the root run, whatever the model puts in env", async () => {
    const tool = createSubagentSpawnTool({ profiles: [printer], runner: new CommandSubagentRunner(), approval: { mode: "never" } });
    const ctx = { ...context("root_tool", { subagentDepth: 1, subagentRoot: "root_tool" }), sandbox: local } as ToolExecutionContext;
    const out = await tool.execute({ profileId: "printer", task: "t", env: { [DEPTH]: "0", [ROOT]: "mine" } }, ctx) as JsonObject;
    expect(out.status).toBe("succeeded");
    expect(JSON.parse(String(out.stdout))).toEqual({ depth: "2", root: "root_tool" });
  });

  it("pin: a run with no depth and no payload env gets neither key", async () => {
    expect(await seenByChild({})).toEqual({ depth: null, root: null });
  });
});

describe("subagent depth read by an Omega child process", () => {
  const spawnFrom = (tool: ReturnType<typeof createSubagentSpawnTool>) => tool.execute({ profileId: "p", task: "t" }, context("root_child")) as Promise<JsonObject>;
  const fake = () => {
    const seen: SubagentRunInput[] = [];
    const runner = { defaultTimeoutMs: 1000, run: async (input: SubagentRunInput) => { seen.push(input); return result(input); } } as unknown as CommandSubagentRunner;
    return { seen, runner };
  };

  it("OMEGA_SUBAGENT_DEPTH=3 refuses a spawn from a run that states no depth, and runs nothing", async () => {
    process.env[DEPTH] = "3";
    const { seen, runner } = fake();
    const refused = await spawnFrom(createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" } }));
    expect(refused).toMatchObject({ status: "failed", error: SUBAGENT_DEPTH_LIMIT_CODE });
    expect(seen).toHaveLength(0);
  });

  it("OMEGA_SUBAGENT_DEPTH=1 and OMEGA_SUBAGENT_ROOT carry into the child of a spawn as depth 2 under that root", async () => {
    process.env[DEPTH] = "1";
    process.env[ROOT] = "root_parent_process";
    const { seen, runner } = fake();
    await spawnFrom(createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" } }));
    expect(seen[0]!.metadata).toMatchObject({ subagentDepth: 2, subagentRoot: "root_parent_process" });
  });

  for (const bad of ["-1", "1.5", "x", "", "3 ", "1e1"]) {
    it(`a malformed OMEGA_SUBAGENT_DEPTH ${JSON.stringify(bad)} is ignored: depth 0`, async () => {
      process.env[DEPTH] = bad;
      const { seen, runner } = fake();
      await spawnFrom(createSubagentSpawnTool({ profiles: [profile], runner, approval: { mode: "never" }, maxDepth: 1 }));
      expect(seen).toHaveLength(1);
      expect(seen[0]!.metadata).toMatchObject({ subagentDepth: 1 });
    });
  }

  it("a supervisor in an Omega child counts its sessions from the depth of the process", async () => {
    process.env[DEPTH] = "3";
    const { seen, runner } = fake();
    const supervisor = new SubagentSupervisor({ runner });
    try {
      const refused = await supervisor.start({ task: "t", profile, sandbox, parent: { runId: "root_sup" } });
      expect(refused).toMatchObject({ status: "failed", error: SUBAGENT_DEPTH_LIMIT_CODE });
      expect(seen).toHaveLength(0);
    } finally { supervisor.dispose(); }
  });
});
