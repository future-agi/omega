import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay,
  createSubagentSessionTools,
  createSubagentSpawnTool,
  type SubagentSessionRecord,
  type SubagentSessionReplay,
  type ToolDefinition
} from "./index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-options-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

function supervisorWith(options: ConstructorParameters<typeof SubagentSupervisor>[0] = {}): SubagentSupervisor {
  const supervisor = new SubagentSupervisor(options);
  cleanups.push(() => supervisor.dispose());
  return supervisor;
}

const toolContext = (sandbox: LocalSandbox) =>
  ({ sandbox, agent: { id: "lead" }, traceId: "trace-1", runId: "run-1", sessionId: "s-1" }) as unknown as Parameters<ToolDefinition["execute"]>[1];

function finishedRecord(id: string, durationMs: number): SubagentSessionRecord {
  const startedAt = "2026-05-27T00:00:00.000Z";
  const endedAt = new Date(Date.parse(startedAt) + durationMs).toISOString();
  return {
    id,
    task: "review the diff",
    profileId: "reviewer",
    profileName: "Reviewer",
    runtime: "review-agent",
    status: "succeeded",
    createdAt: startedAt,
    updatedAt: endedAt,
    startedAt,
    endedAt,
    budget: { maxDurationMs: 600_000 },
    result: {
      id: `run_${id}`,
      profileId: "reviewer",
      profileName: "Reviewer",
      runtime: "review-agent",
      status: "succeeded",
      command: "sh",
      args: [],
      cwd: ".",
      startedAt,
      endedAt,
      durationMs,
      exitCode: 0,
      stdout: "approved",
      stderr: "",
      timedOut: false,
      cancelled: false,
      timeoutMs: 600_000,
      summary: "Subagent succeeded.",
      evidence: {
        commandLine: ["sh"],
        sandboxMode: "local",
        taskPreview: "review the diff",
        stdoutPreview: "approved",
        stderrPreview: "",
        stdoutBytes: 8,
        stderrBytes: 0
      }
    }
  };
}

const replayOf = (id: string, durationMs: number): SubagentSessionReplay =>
  createSubagentSessionReplay(finishedRecord(id, durationMs), { generatedAt: "2026-05-27T01:00:00.000Z" });

const durationCodes = (baselineMs: number, candidateMs: number, options: { maxDurationRegressionMs?: number } = {}) => {
  const comparison = compareSubagentSessionReplays(replayOf("base", baselineMs), replayOf("cand", candidateMs), options);
  return {
    regressed: comparison.regressed,
    improved: comparison.improved,
    codes: comparison.changes.map((change) => change.code).filter((code) => code.startsWith("duration_"))
  };
};

describe("compareSubagentSessionReplays duration tolerance", () => {
  it("ignores timing noise by default: 1 ms slower or faster changes nothing", () => {
    expect(durationCodes(1_000, 1_001)).toEqual({ regressed: false, improved: false, codes: [] });
    expect(durationCodes(1_000, 999)).toEqual({ regressed: false, improved: false, codes: [] });
  });

  it("defaults the tolerance to the larger of 250 ms and 10% of the baseline", () => {
    expect(durationCodes(1_000, 1_250).codes).toEqual([]);
    expect(durationCodes(1_000, 1_251)).toEqual({ regressed: true, improved: false, codes: ["duration_regressed"] });
    expect(durationCodes(1_000, 749)).toEqual({ regressed: false, improved: true, codes: ["duration_improved"] });
    expect(durationCodes(10_000, 11_000).codes).toEqual([]);
    expect(durationCodes(10_000, 11_001).codes).toEqual(["duration_regressed"]);
    const regressed = compareSubagentSessionReplays(replayOf("base", 10_000), replayOf("cand", 11_001));
    expect(regressed.changes.find((change) => change.code === "duration_regressed")?.metadata).toEqual({ maxDurationRegressionMs: 1_000 });
  });

  it("uses an explicit maxDurationRegressionMs as given, so 0 keeps the strict comparison", () => {
    expect(durationCodes(1_000, 1_001, { maxDurationRegressionMs: 0 })).toEqual({ regressed: true, improved: false, codes: ["duration_regressed"] });
    expect(durationCodes(1_000, 999, { maxDurationRegressionMs: 0 })).toEqual({ regressed: false, improved: true, codes: ["duration_improved"] });
    expect(durationCodes(1_000, 5_000, { maxDurationRegressionMs: 5_000 }).codes).toEqual([]);
    expect(durationCodes(10_000, 4_000, { maxDurationRegressionMs: 5_000 }).codes).toEqual(["duration_improved"]);
    expect(durationCodes(10_000, 6_000, { maxDurationRegressionMs: 5_000 }).codes).toEqual([]);
  });
});

describe("SubagentSupervisor.start options", () => {
  const slow = createShellSubagentProfile({ command: "sh", args: ["-c", "sleep 0.5; echo done"] });

  it("falls back to the runner's defaultTimeoutMs, not 120 seconds", async () => {
    const root = await tempRoot();
    const supervisor = supervisorWith({ runner: new CommandSubagentRunner({ defaultTimeoutMs: 50 }) });
    const started = await supervisor.start({ task: "Wait, then report.", profile: slow, sandbox: new LocalSandbox(root) });
    expect(started.budget.maxDurationMs).toBe(50);
    const finished = await supervisor.wait(started.id);
    expect(finished.status).toBe("timed_out");
    expect(finished.result?.timeoutMs).toBe(50);
  });

  it("keeps the input's and the profile's timeout ahead of the runner's default", async () => {
    const root = await tempRoot();
    const supervisor = supervisorWith({ runner: new CommandSubagentRunner({ defaultTimeoutMs: 50 }) });
    const quick = createShellSubagentProfile({ command: "sh", args: ["-c", "echo done"], timeoutMs: 30_000 });
    const byProfile = await supervisor.start({ task: "Report.", profile: quick, sandbox: new LocalSandbox(root) });
    expect(byProfile.budget.maxDurationMs).toBe(30_000);
    const byInput = await supervisor.start({ task: "Report.", profile: quick, sandbox: new LocalSandbox(root), timeoutMs: 20_000 });
    expect(byInput.budget.maxDurationMs).toBe(20_000);
    expect((await supervisor.wait(byProfile.id)).status).toBe("succeeded");
    expect((await supervisor.wait(byInput.id)).status).toBe("succeeded");
  });

  it("stops the run when the caller's signal is already aborted", async () => {
    const root = await tempRoot();
    const supervisor = supervisorWith();
    const started = await supervisor.start({ task: "Wait.", profile: slow, sandbox: new LocalSandbox(root), signal: AbortSignal.abort() });
    const finished = await supervisor.wait(started.id);
    expect(finished.status).toBe("cancelled");
    expect(finished.result?.stdout ?? "").not.toMatch(/done/);
  });

  it("stops the run when the caller aborts its signal mid-run", async () => {
    const root = await tempRoot();
    const supervisor = supervisorWith();
    const controller = new AbortController();
    const started = await supervisor.start({ task: "Wait.", profile: slow, sandbox: new LocalSandbox(root), signal: controller.signal });
    setTimeout(() => controller.abort("caller gave up"), 50);
    const finished = await supervisor.wait(started.id);
    expect(finished.status).toBe("cancelled");
  });

  it("records the profile's description and metadata on the session, through a file store too", async () => {
    const root = await tempRoot();
    const profile = createShellSubagentProfile({
      id: "reviewer",
      command: "sh",
      args: ["-c", "cat"],
      description: "Reviews a diff for security problems.",
      metadata: { team: "appsec" }
    });
    const store = new FileSubagentSessionStore(path.join(root, "sessions.json"));
    const supervisor = supervisorWith({ store });
    const started = await supervisor.start({ task: "Review the diff.", profile, sandbox: new LocalSandbox(root) });
    expect(started).toMatchObject({ profileDescription: "Reviews a diff for security problems.", profileMetadata: { team: "appsec" } });
    await supervisor.wait(started.id);
    const reread = await new FileSubagentSessionStore(path.join(root, "sessions.json")).get(started.id);
    expect(reread).toMatchObject({
      status: "succeeded",
      profileDescription: "Reviews a diff for security problems.",
      profileMetadata: { team: "appsec" }
    });
  });
});

describe("subagent tools and profiles", () => {
  const reviewer = createShellSubagentProfile({
    id: "reviewer",
    command: "sh",
    args: ["-c", "cat"],
    description: "Reviews a diff for security problems."
  });
  const echoer = createShellSubagentProfile({ id: "echoer", command: "sh", args: ["-c", "cat"] });

  it("shows the model which profiles exist, in the tool description and the profileId field", () => {
    for (const tool of [createSubagentSpawnTool({ profiles: [reviewer, echoer] }), createSubagentSessionTools({ profiles: [reviewer, echoer] })[0]!]) {
      expect(tool.description).toContain("reviewer: Reviews a diff for security problems.");
      expect(tool.description).toContain("echoer");
      expect((tool.inputSchema as { properties: { profileId: { description?: string } } }).properties.profileId.description)
        .toBe("The profile to run: reviewer, echoer.");
    }
    const bare = createSubagentSpawnTool();
    expect(bare.description).not.toContain("profileId");
    expect((bare.inputSchema as { properties: { profileId: object } }).properties.profileId).toEqual({ type: "string" });
  });

  it("applies previewChars to a runner you pass as well", async () => {
    const root = await tempRoot();
    const run = async (options: Parameters<typeof createSubagentSpawnTool>[0]) => {
      const spawn = createSubagentSpawnTool({ profiles: [echoer], approval: { mode: "never" }, ...options });
      const result = await spawn.execute({ profileId: "echoer", task: "x".repeat(400) }, toolContext(new LocalSandbox(root))) as {
        evidence: { stdoutPreview: string };
      };
      return result.evidence.stdoutPreview.length;
    };
    expect(await run({ previewChars: 20 })).toBeLessThan(40);
    expect(await run({ previewChars: 20, runner: new CommandSubagentRunner() })).toBeLessThan(40);
    expect(await run({ runner: new CommandSubagentRunner({ previewChars: 20 }) })).toBeLessThan(40);
    expect(await run({ runner: new CommandSubagentRunner() })).toBeGreaterThanOrEqual(400);
  });
});

describe("inline commands in the spawn tools", () => {
  const reviewer = createShellSubagentProfile({ id: "reviewer", command: "sh", args: ["-c", "echo reviewed"] });
  const inline = { task: "Run it.", command: "sh", args: ["-c", "echo inline"] };
  const spawnWith = (options: Parameters<typeof createSubagentSpawnTool>[0]) =>
    createSubagentSpawnTool({ approval: { mode: "never" }, ...options });
  const startWith = (options: Parameters<typeof createSubagentSessionTools>[0]) =>
    createSubagentSessionTools({ approval: { mode: "never" }, supervisor: supervisorWith(), ...options })[0]!;

  it("refuses an inline command by default when profiles are given, in both tools", async () => {
    const root = await tempRoot();
    const context = toolContext(new LocalSandbox(root));
    const refusal = "Subagent inline commands are not allowed by this tool; pass profileId (one of: reviewer).";
    await expect(spawnWith({ profiles: [reviewer] }).execute(inline, context)).rejects.toThrow(refusal);
    await expect(startWith({ profiles: [reviewer] }).execute(inline, context)).rejects.toThrow(refusal);
    const byProfile = await spawnWith({ profiles: [reviewer] }).execute({ profileId: "reviewer", task: "Review." }, context);
    expect(byProfile).toMatchObject({ status: "succeeded" });
  });

  it("still runs an inline command when no profiles are given, or when allowInlineCommands is true", async () => {
    const root = await tempRoot();
    const context = toolContext(new LocalSandbox(root));
    expect(await spawnWith({}).execute(inline, context)).toMatchObject({ status: "succeeded" });
    expect(await spawnWith({ profiles: [reviewer], allowInlineCommands: true }).execute(inline, context)).toMatchObject({ status: "succeeded" });
  });

  it("refuses every inline command with allowInlineCommands false, even with no profiles", async () => {
    const root = await tempRoot();
    await expect(spawnWith({ allowInlineCommands: false }).execute(inline, toolContext(new LocalSandbox(root))))
      .rejects.toThrow("Subagent inline commands are not allowed by this tool.");
  });

  it("runs only the listed commands when allowInlineCommands is a list", async () => {
    const root = await tempRoot();
    const context = toolContext(new LocalSandbox(root));
    const tool = spawnWith({ allowInlineCommands: ["sh", "/usr/bin/env"] });
    expect(await tool.execute(inline, context)).toMatchObject({ status: "succeeded" });
    await expect(tool.execute({ task: "x", command: "rm", args: ["-rf", "x"] }, context))
      .rejects.toThrow("Subagent command rm is not in this tool's allowed commands: sh, /usr/bin/env.");
    await expect(tool.execute({ task: "x", command: "/tmp/sh" }, context))
      .rejects.toThrow("Subagent command /tmp/sh is not in this tool's allowed commands: sh, /usr/bin/env.");
  });
});
