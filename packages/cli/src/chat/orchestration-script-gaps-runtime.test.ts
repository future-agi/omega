import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, InMemoryDurableRunStore, InMemoryMemoryStore, type AgentSpec, type ModelProvider, type ToolExecutionContext } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatBackgroundRuntime, type ChatBackgroundRuntimeInput } from "./background-runtime.js";
import { createBackgroundTaskTool } from "./background-task-tool.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { captureOrchestrationRoster } from "./orchestration-script-journal.js";
import { createBackgroundLaneLauncher, laneStartSpec } from "./orchestration-script-lanes.js";
import { RUN_A, TEST_ROSTER, runTestScript } from "./orchestration-script.test-helper.js";
import { CHAT_SUBAGENTS, type ChatSubAgentDescriptor } from "./subagents.js";
import { chatSubagentsFor } from "./workspace-subagents.js";

const SCOUT = TEST_ROSTER.find((agent) => agent.id === "scout")!;
const CALL = "return await agent('review the files', { agent: 'scout' });";
const MODEL_ID = "fixture-lane-model";
const MODEL = `openai:${MODEL_ID}`;
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-orch-runtime-gaps-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return { workspaceRoot: root, env: { OMEGA_HOME: path.join(root, "omega-home") } };
}

function workspaceScout(location: ReturnType<typeof workspace>) {
  const agentDir = path.join(location.workspaceRoot, ".omega", "agents");
  const spec = { id: "scout", name: "Scout", instructions: "Review read-only.", model: MODEL };
  const file = path.join(agentDir, "scout.json");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(file, JSON.stringify(spec));
  // Only a trusted directory admits workspace agents (workspace-subagents.ts), so the fixture starts trusted.
  recordDirectoryTrustDecision({ ...location, decision: "trusted", sessionId: "trust-fixture" });
  return {
    getSubagents: () => chatSubagentsFor(location.workspaceRoot, { env: location.env }),
    reduceTrust: () => { recordDirectoryTrustDecision({ ...location, decision: "reduced", sessionId: "trust-fixture" }); },
    makeWriteCapable: () => writeFileSync(file, JSON.stringify({ ...spec, tools: ["write_file"] }))
  };
}

async function runtimeFixture(
  location: ReturnType<typeof workspace>,
  roster: readonly ChatSubAgentDescriptor[],
  options: Pick<ChatBackgroundRuntimeInput, "getSubagents" | "getScriptSubagents" | "orgPolicy"> & {
    onModelCall?: () => void | Promise<void>;
    sleep?: ChatBackgroundRuntimeInput["sleep"];
  } = {}
) {
  const generate = vi.fn(async () => {
    await options.onModelCall?.();
    return { content: "lane fixture reply" };
  });
  const provider: ModelProvider = { id: MODEL, supports: ["text"], generate };
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: MODEL, tools: [] };
  const sessionId = "orch-runtime-gaps-session";
  const projectId = "orch-runtime-gaps-project";
  const sessionRecord = await sessionStore.create({ agent, input: { input: "", sessionId, workspaceId: projectId } });
  const input: ChatBackgroundRuntimeInput = {
    app, provider, memory, tools: [], sessionStore, sessionRecord, sessionId, projectId,
    workspaceRoot: location.workspaceRoot, io: { stdout: { write: () => true }, env: location.env },
    browserOriginPolicy: browserOriginPolicyFromConfig({}), isTty: false, json: false,
    getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [],
    maxRetries: 1, sleep: options.sleep ?? (async () => {}),
    subagents: roster,
    ...(options.getSubagents !== undefined ? { getSubagents: options.getSubagents } : {}),
    ...(options.getScriptSubagents !== undefined ? { getScriptSubagents: options.getScriptSubagents } : {}),
    ...(options.orgPolicy !== undefined ? { orgPolicy: options.orgPolicy } : {})
  };
  const runtime = await createChatBackgroundRuntime(input);
  cleanup.push(() => runtime.shutdown());
  return { runtime, generate };
}

const scriptLauncher = (runtime: Awaited<ReturnType<typeof runtimeFixture>>["runtime"]) =>
  createBackgroundLaneLauncher(runtime, { runId: RUN_A, carryHistory: false });

describe("script lane launch guards", () => {
  it("G1 refuses a write-capable descriptor before assigning a lane or invoking the model", async () => {
    // Only the runtime sees the write-scoped descriptor; the run's independent gate sees the read-only fixture.
    const { runtime, generate } = await runtimeFixture(workspace(), [{ ...SCOUT, scope: "all" }]);
    const result = await runTestScript({ script: CALL, launcher: scriptLauncher(runtime) });
    expect({ status: result.status, lanes: runtime.getBackgroundTasks().map((task) => task.id), turns: generate.mock.calls.length })
      .toEqual({ status: "failed", lanes: [], turns: 0 });
    expect(result.error ?? "").toMatch(/not[_ -]read[_ -]only/iu);
  });

  it.each(["reduced", "write-capable"] as const)("G2 re-reads a roster that became %s before a queued lane launches", async (change) => {
    const location = workspace();
    const { getSubagents, reduceTrust, makeWriteCapable } = workspaceScout(location);
    const initial = getSubagents();
    expect(initial.find((agent) => agent.id === "scout")?.scope).toBe("read-only");
    const { runtime, generate } = await runtimeFixture(location, initial, {
      getSubagents,
      onModelCall: change === "reduced" ? reduceTrust : makeWriteCapable
    });
    const result = await runTestScript({
      script: "const a = agent('first', { agent: 'scout' }); const b = agent('second', { agent: 'scout' }); return [await a, await b];",
      launcher: scriptLauncher(runtime), roster: initial, limits: { maxConcurrency: 1 }
    });
    expect(getSubagents().find((agent) => agent.id === "scout")?.scope).toBe(change === "reduced" ? undefined : "all");
    expect({ status: result.status, tasks: runtime.getBackgroundTasks().map((task) => task.task), turns: generate.mock.calls.length })
      .toEqual({ status: "failed", tasks: ["first"], turns: 1 });
    expect(result.error ?? "").toMatch(change === "reduced" ? /unknown_agent:scout|scout.*(trust|roster)/iu : /not[_ -]read[_ -]only/iu);
  });

  it.each([
    ["reduced", "unknown_agent:scout"],
    ["write-capable", "agent_not_read_only"]
  ] as const)("G2 refuses an admitted script lane at dispatch when its roster became %s", async (change, reason) => {
    const location = workspace();
    const { getSubagents, reduceTrust, makeWriteCapable } = workspaceScout(location);
    let releaseModel!: () => void;
    const holdModel = new Promise<void>((resolve) => { releaseModel = resolve; });
    const { runtime, generate } = await runtimeFixture(location, getSubagents(), {
      getSubagents,
      onModelCall: () => holdModel
    });
    const start = (stepId: string) => runtime.startBackgroundTaskFromTool(laneStartSpec(
      { runId: RUN_A, stepId, agentId: "scout", prompt: stepId }, { runId: RUN_A, carryHistory: false }
    ));
    try {
      await expect(start("first")).resolves.toMatchObject({ ok: true, id: "bg-1" });
      await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
      await expect(start("second")).resolves.toMatchObject({ ok: true, id: "bg-2", status: "running" });
      expect(generate).toHaveBeenCalledTimes(1);
      if (change === "reduced") reduceTrust();
      else makeWriteCapable();
    } finally {
      releaseModel();
    }
    await Promise.all(runtime.getBackgroundTasks().map((task) => task.promise));
    expect(runtime.getBackgroundTasks()).toMatchObject([
      { id: "bg-1", status: "done" }, { id: "bg-2", status: "failed", error: reason }
    ]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("G2 refuses a script lane's automatic retry after directory trust is reduced during backoff", async () => {
    const location = workspace();
    const { getSubagents, reduceTrust } = workspaceScout(location);
    const roster = getSubagents();
    const onModelCall = vi.fn().mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture pre-header transport failure"), { retryable: true });
    });
    const sleep = vi.fn(async () => { reduceTrust(); });
    const { runtime, generate } = await runtimeFixture(location, roster, { getSubagents, onModelCall, sleep });
    const result = await runTestScript({ script: CALL, launcher: scriptLauncher(runtime), roster });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("unknown_agent:scout");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("a script approved with the built-in agents still starts its lane next to the ready-made roles", async () => {
    const location = workspace();
    const { runtime, generate } = await runtimeFixture(location, [], {
      getSubagents: () => chatSubagentsFor(location.workspaceRoot, { env: location.env }),
      getScriptSubagents: () => CHAT_SUBAGENTS
    });
    await expect(runtime.startBackgroundTaskFromTool(laneStartSpec(
      { runId: RUN_A, stepId: "first", agentId: "researcher", prompt: "look", approvedRoster: captureOrchestrationRoster(CHAT_SUBAGENTS) },
      { runId: RUN_A, carryHistory: false }
    ))).resolves.toMatchObject({ ok: true, id: "bg-1" });
    await Promise.all(runtime.getBackgroundTasks().map((task) => task.promise));
    expect(runtime.getBackgroundTasks()).toMatchObject([{ id: "bg-1", status: "done" }]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("G3 applies the session model ceiling to script lanes as well as normal background tool launches", async () => {
    const orgPolicy = { name: "fixture-policy", deniedModels: [MODEL_ID] };
    const { runtime, generate } = await runtimeFixture(workspace(), TEST_ROSTER, { orgPolicy });
    const standardTool = createBackgroundTaskTool(runtime.startBackgroundTaskFromTool);
    const standard = await standardTool.execute({ agent: "researcher", task: "ordinary background review" }, {} as ToolExecutionContext);
    const scripted = await runTestScript({ script: CALL, launcher: scriptLauncher(runtime) });
    expect.soft(standard).toMatchObject({ ok: false, reason: expect.stringMatching(/(?:model.*(?:policy|denied)|policy.*model|blocked_by_policy)/iu) });
    expect.soft({ status: scripted.status, lanes: runtime.getBackgroundTasks().map((task) => task.id), turns: generate.mock.calls.length })
      .toEqual({ status: "failed", lanes: [], turns: 0 });
    expect(scripted.error ?? "").toMatch(/(?:model.*(?:policy|denied)|policy.*model|blocked_by_policy)/iu);
  });
});
