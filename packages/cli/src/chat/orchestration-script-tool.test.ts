import { InMemoryOmegaDurableTaskJournalStore, type JsonObject, type ModelProvider, type ToolExecutionContext } from "@omega/core";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nodeHasStablePermissionModel } from "./forged-tools.js";
import { orchestrationApprovalOwner, recordOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import { FakeLaneLauncher, hasRealOrchestrationLauncher, RUN_A, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";

// The run lock sits next to the journal, so the journal directory must be writable.
const WORK = mkdtempSync(path.join(tmpdir(), "omega-orchestration-tool-"));

// The first test loads the whole chat, which alone takes more than four seconds.
vi.setConfig({ testTimeout: 20_000 });

const loadTool = () => import("./orchestration-script-tool.js");
const loadHost = () => import("./orchestration-script-inline-host.test-helper.js");

const context = (signal?: AbortSignal, identity: Partial<Pick<ToolExecutionContext, "sessionId" | "userId" | "toolCallId">> = {}): ToolExecutionContext =>
  ({ signal, sessionId: "chat-a", userId: "fixture-operator", ...identity }) as ToolExecutionContext;

async function buildTool(options: { launcher?: FakeLaneLauncher; journals?: Map<string, InMemoryOmegaDurableTaskJournalStore>; inline?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const { createOrchestrationScriptTool } = await loadTool();
  const { createInlineInterpreterHost } = await loadHost();
  const journals = options.journals ?? new Map<string, InMemoryOmegaDurableTaskJournalStore>();
  const opened: string[] = [];
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => options.launcher,
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) => {
      opened.push(runId);
      let journal = journals.get(runId);
      if (journal === undefined) {
        journal = new InMemoryOmegaDurableTaskJournalStore();
        journals.set(runId, journal);
      }
      return journal;
    },
    journalPath: (runId) => `${WORK}/.omega/orchestration-scripts/${runId}/journal.json`,
    ...(options.inline !== false ? { host: createInlineInterpreterHost() } : {}),
    env: options.env ?? {},
    newRunId: () => RUN_A
  });
  return { tool, opened, journals };
}

describe("chatOrchestrationScriptsRequested", () => {
  it.each([
    [[], {}, false],
    [["--orchestration-scripts"], {}, true],
    [[], { OMEGA_ORCHESTRATION_SCRIPTS: "1" }, true],
    [[], { OMEGA_ORCHESTRATION_SCRIPTS: "true" }, true],
    [[], { OMEGA_ORCHESTRATION_SCRIPTS: "yes" }, false],
    [["--no-orchestration-scripts"], { OMEGA_ORCHESTRATION_SCRIPTS: "1" }, false],
    [["--orchestration-scripts", "--no-orchestration-scripts"], {}, false]
  ])("args %j env %j -> %s", async (args, env, expected) => {
    const { chatOrchestrationScriptsRequested, OMEGA_ORCHESTRATION_SCRIPTS_ENV } = await loadTool();
    expect(OMEGA_ORCHESTRATION_SCRIPTS_ENV).toBe("OMEGA_ORCHESTRATION_SCRIPTS");
    expect(chatOrchestrationScriptsRequested(args, env as NodeJS.ProcessEnv)).toBe(expected);
  });
});

describe("run_orchestration_script tool definition", () => {
  it("keeps the schema closed and describes options that the card validates", async () => {
    const { tool } = await buildTool();
    expect(tool.name).toBe("run_orchestration_script");
    const schema = tool.inputSchema as JsonObject & { properties: Record<string, JsonObject> };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toBeUndefined();
    expect(schema.properties.script).toEqual({ description: expect.stringContaining("32768 UTF-8 bytes") });
    expect(schema.properties.runId).toEqual({ description: expect.stringContaining("osr- followed by 16 characters") });
    expect(schema.properties.laneToolCalls).toEqual({ description: expect.stringContaining("Whole number from 1 to 200") });
    expect(schema.properties.carryHistory).toEqual({ description: expect.stringContaining("Boolean") });
    expect(schema.properties.maxConcurrency).toMatchObject({ type: "integer", minimum: 1, maximum: 32 });
    expect(schema.properties.maxAgents).toMatchObject({ type: "integer", minimum: 1, maximum: 1000 });
    expect(schema.properties.maxItems).toMatchObject({ type: "integer", minimum: 1, maximum: 4096 });
    expect(schema.properties.waitMs).toMatchObject({ type: "integer", minimum: 0, maximum: 600000 });
    expect(schema.properties.retryFailed).toMatchObject({ type: "boolean" });
  });

  it("asks for approval with approve or reject only, at high risk", async () => {
    const { tool } = await buildTool();
    expect(tool.annotations).toMatchObject({
      readOnly: false, destructive: false, idempotent: false, openWorld: false, risk: "high",
      approval: { mode: "on-risk", allowedDecisions: ["approve", "reject"] },
      provenance: { kind: "local", source: "@omega/cli/chat/orchestration-script-tool" }
    });
  });

  it("lists only the read-only roster ids and says prompts must be self-contained", async () => {
    const { tool } = await buildTool();
    expect(tool.description).toContain("researcher");
    expect(tool.description).toContain("scout");
    expect(tool.description).not.toMatch(/\bcoder\b/);
    expect(tool.description).not.toMatch(/\beditor\b/);
    expect(tool.description).toMatch(/self-contained/);
    expect(tool.description).toMatch(/runId/);
  });
});

describe("run_orchestration_script execution", () => {
  it("marks the result envelope containing sub-agent answers as untrusted", async () => {
    const { tool } = await buildTool({ launcher: new FakeLaneLauncher() });
    const result = await tool.execute({ script: `const answer = await agent("one"); log(answer); return { answer };` }, context());
    expect(result).toMatchObject({
      communicationBoundary: "untrusted-inter-agent-artifact",
      logs: ["answer:one"],
      result: { answer: "answer:one" }
    });
  });

  it("exposes the tool off-switch reason even when the interpreter host detects the switch first", async () => {
    const { createOrchestrationScriptTool } = await loadTool();
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const host = createChildProcessInterpreterHost();
    const launcher = new FakeLaneLauncher();
    const open = vi.fn<typeof host.open>(async (input, options) => {
      vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", "0");
      try {
        const refused = host.open(input, options);
        await expect(refused).rejects.toMatchObject({ code: "scripts_disabled" });
        return await refused;
      } finally {
        vi.unstubAllEnvs();
      }
    });
    const tool = createOrchestrationScriptTool({
      permissionMode: () => "full-access",
      getLauncher: () => launcher,
      getSubagents: () => TEST_ROSTER,
      openJournal: () => new InMemoryOmegaDurableTaskJournalStore(),
      host: { ...host, open },
      env: {},
      newRunId: () => RUN_A
    });
    vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", "0");
    try {
      await expect(tool.execute({ script: "return 1;" }, context())).resolves.toMatchObject({ ok: false, status: "refused", reason: "orchestration_scripts_off" });
      expect(open).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(tool.execute({ script: "return 1;" }, context())).resolves.toMatchObject({ ok: false, status: "refused", reason: "orchestration_scripts_off" });
    expect(open).toHaveBeenCalledOnce();
    expect(launcher.launches).toHaveLength(0);
  });
  it("returns a scan refusal without opening a journal", async () => {
    const launcher = new FakeLaneLauncher();
    const { tool, opened } = await buildTool({ launcher });
    const result = await tool.execute({ script: "return Math.random();" }, context()) as JsonObject;
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "script_refused" });
    expect((result.findings as JsonObject[])[0]).toMatchObject({ token: "Math.random", reason: "randomness" });
    expect(opened).toEqual([]);
    expect(launcher.launches).toHaveLength(0);
  });

  it("refuses before the background runtime is attached", async () => {
    const { tool } = await buildTool();
    const result = await tool.execute({ script: "return 1;" }, context()) as JsonObject;
    expect(result).toMatchObject({ ok: false, reason: "background_runtime_not_ready" });
  });

  it("waits for the run and returns done with the result", async () => {
    const launcher = new FakeLaneLauncher();
    const { tool } = await buildTool({ launcher });
    const result = await tool.execute({ script: "return await parallel(['a', 'b'], (p) => agent(p));", waitMs: 10_000 }, context()) as JsonObject;
    expect(result).toMatchObject({
      ok: true, protocol: "omega-orchestration-script-run/v0", runId: RUN_A, attempt: 1, status: "done",
      result: ["answer:a", "answer:b"], journalPath: `${WORK}/.omega/orchestration-scripts/${RUN_A}/journal.json`, sandbox: "inline"
    });
    expect(result.counts).toMatchObject({ launched: 2, succeeded: 2 });
  });

  it("pauses when waitMs elapses and resumes from the journal with runId", async () => {
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { tool, journals } = await buildTool({ launcher });
    const paused = await tool.execute({ script: "return await agent('slow');", waitMs: 50 }, context()) as JsonObject;
    expect(paused).toMatchObject({ ok: false, status: "paused", reason: "wait_elapsed", runId: RUN_A });
    expect(typeof paused.statusHint).toBe("string");
    const resumeLauncher = new FakeLaneLauncher();
    const { tool: again } = await buildTool({ launcher: resumeLauncher, journals });
    const done = await again.execute({ script: "return await agent('slow');", runId: RUN_A }, context()) as JsonObject;
    expect(done).toMatchObject({ ok: true, status: "done", attempt: 2, result: "answer:slow" });
  });

  it.each([
    ["session", { sessionId: "chat-b" }],
    ["principal", { userId: "other-operator" }]
  ] as const)("requires a fresh card approval before a changed %s can resume a lane", async (field, identity) => {
    const script = "return await agent('slow');";
    const { buildOrchestrationScriptCard } = await import("./orchestration-script-card.js");
    const initialCard = buildOrchestrationScriptCard({ script }, { env: {} });
    if (!initialCard.ok) throw new Error(initialCard.reason);
    const initialCallId = `start-before-${field}-change`;
    const { tool, journals } = await buildTool({ launcher: new FakeLaneLauncher({ mode: "manual" }) });
    recordOrchestrationScriptApproval(initialCallId, initialCard, orchestrationApprovalOwner(context())!);
    await expect(tool.execute({ script, waitMs: 100 }, context(undefined, { toolCallId: initialCallId })))
      .resolves.toMatchObject({ status: "paused", reason: "wait_elapsed" });

    const launcher = new FakeLaneLauncher();
    const { tool: resume } = await buildTool({ launcher, journals });
    const input = { script, runId: RUN_A };
    await expect(resume.execute(input, context(undefined, identity)))
      .resolves.toMatchObject({ status: "refused", reason: "fresh_approval_required" });
    expect(launcher.launches).toHaveLength(0);

    const approvedCallId = `approve-after-${field}-change`;
    const resumeCard = buildOrchestrationScriptCard(input, { env: {} });
    if (!resumeCard.ok) throw new Error(resumeCard.reason);
    recordOrchestrationScriptApproval(approvedCallId, resumeCard, orchestrationApprovalOwner(context(undefined, identity))!);
    await expect(resume.execute(input, context(undefined, { ...identity, toolCallId: approvedCallId })))
      .resolves.toMatchObject({ status: "done", result: "answer:slow" });
    expect(launcher.launches).toHaveLength(1);
  });

  it("refuses an explicit runId with no journal even in full-access mode", async () => {
    const launcher = new FakeLaneLauncher();
    const { tool, journals } = await buildTool({ launcher });
    const result = await tool.execute({ script: "return await agent('new');", runId: RUN_A }, context());
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "run_not_found", attempt: 0 });
    expect(launcher.launches).toHaveLength(0);
    expect(await journals.get(RUN_A)?.list()).toEqual([]);
  });

  it("does not launch a runId that is already live in this session", async () => {
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { tool } = await buildTool({ launcher });
    const first = tool.execute({ script: "return await agent('once');" }, context());
    await waitUntil(() => launcher.open.length === 1);
    const second = await tool.execute({ script: "return await agent('once');", runId: RUN_A }, context()) as JsonObject;
    expect(second).toMatchObject({ ok: false, reason: "run_in_progress", runId: RUN_A });
    expect(launcher.launches).toHaveLength(1);
    launcher.settlePrompt("once");
    expect(await first).toMatchObject({ ok: true, status: "done" });
  });

  it("stops and cancels lanes when the tool call is aborted", async () => {
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { tool } = await buildTool({ launcher });
    const controller = new AbortController();
    const pending = tool.execute({ script: "return await agent('stop me');" }, context(controller.signal));
    await waitUntil(() => launcher.open.length === 1);
    const signal = launcher.open[0]!.signal;
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, status: "paused", reason: "aborted" });
    expect(signal.aborted).toBe(true);
  });

  it("clamps tool input above an operator ceiling", async () => {
    const launcher = new FakeLaneLauncher();
    const { tool } = await buildTool({ launcher, env: { OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY: "2" } });
    const result = await tool.execute({ script: "return 1;", maxConcurrency: 8 }, context()) as JsonObject;
    expect(result.limits).toMatchObject({ maxConcurrency: 2 });
  });

  it("reports an invalid operator env value instead of running", async () => {
    const { tool } = await buildTool({ launcher: new FakeLaneLauncher(), env: { OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS: "5000" } });
    const result = await tool.execute({ script: "return 1;" }, context()) as JsonObject;
    expect(result).toMatchObject({ ok: false, reason: "invalid_operator_limits" });
    expect(String(result.error)).toContain("OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS");
  });

  it.skipIf(!nodeHasStablePermissionModel() || !hasRealOrchestrationLauncher())("uses the child-process host when no host is injected", async () => {
    const launcher = new FakeLaneLauncher();
    const { tool } = await buildTool({ launcher, inline: false });
    const result = await tool.execute({ script: "return await agent('x');" }, context()) as JsonObject;
    expect(result).toMatchObject({ ok: true, status: "done", sandbox: "child-process", result: "answer:x" });
  }, 20_000);
});

describe("run_orchestration_script wiring", () => {
  const provider: ModelProvider = { id: "unused", supports: ["text"], async generate() { throw new Error("no model call in this test"); } };

  it("createChatAutonomyTools leaves the tool out by default and adds it when enabled", async () => {
    const { createChatAutonomyTools } = await import("./chat-autonomy-tools.js");
    const off = createChatAutonomyTools({ provider });
    expect(off.tools.map((tool) => tool.name)).not.toContain("run_orchestration_script");
    const disabled = createChatAutonomyTools({ provider, orchestrationScripts: { enabled: false, getSubagents: () => TEST_ROSTER, journalRoot: "/work" } });
    expect(disabled.tools.map((tool) => tool.name)).not.toContain("run_orchestration_script");
    const on = createChatAutonomyTools({ provider, orchestrationScripts: { enabled: true, getSubagents: () => TEST_ROSTER, journalRoot: "/work" } });
    expect(on.tools.map((tool) => tool.name)).toContain("run_orchestration_script");
  });

  it("registers both flags as chat launch flags and documents them in help", async () => {
    const { CHAT_TUI_BOOL_FLAGS } = await import("../chat-command/tui-routing.js");
    const { chatHelpText } = await import("./help-text.js");
    expect(CHAT_TUI_BOOL_FLAGS).toContain("--orchestration-scripts");
    expect(CHAT_TUI_BOOL_FLAGS).toContain("--no-orchestration-scripts");
    const help = chatHelpText();
    expect(help).toMatch(/(?<![\w-])--orchestration-scripts(?![\w-])/);
    expect(help).toMatch(/(?<![\w-])--no-orchestration-scripts(?![\w-])/);
    expect(help).toContain("OMEGA_ORCHESTRATION_SCRIPTS");
  });
});
