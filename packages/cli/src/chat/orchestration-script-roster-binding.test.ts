import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, InMemoryDurableRunStore, InMemoryMemoryStore, InMemoryOmegaDurableTaskJournalStore, type AgentSpec, type JsonObject, type LocalSandbox, type ModelProvider, type ToolApprovalRequest, type ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { orchestrationApprovalOwner, takeOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { loadOrchestrationReplay, orchestrationAgentFingerprint } from "./orchestration-script-journal.js";
import { createBackgroundLaneLauncher, type OrchestrationLaneLauncher } from "./orchestration-script-lanes.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, RUN_B, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";

const SCRIPT = 'const first = await agent("first", { agent: "scout" });\nreturn [first, await agent("second")];';
const CHAT = { sessionId: "fixture", userId: "operator" };
const sandbox = { root: "/work" } as unknown as LocalSandbox;
const expectedFingerprint = createHash("sha256").update(JSON.stringify(TEST_ROSTER
  .filter((agent) => agent.scope === "read-only")
  .map((agent) => [agent.id, orchestrationAgentFingerprint(agent, "roster")])
  .sort((a, b) => a[0]!.localeCompare(b[0]!)))).digest("hex");

function fixture<L extends OrchestrationLaneLauncher>(launcher: L, journal = new InMemoryOmegaDurableTaskJournalStore()) {
  let roster = TEST_ROSTER;
  let mode: ChatPermissionMode = "default";
  const getRoster = () => roster;
  const tool = createOrchestrationScriptTool({
    getLauncher: () => launcher,
    permissionMode: () => mode,
    getSubagents: getRoster,
    openJournal: () => journal,
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A
  });
  let detail: string | undefined;
  const approve = makeChatApproveTool({
    stdout: { write: () => true }, env: {}, confirm: async (request) => { detail = request.detail; return true; }
  }, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, undefined, undefined, undefined, getRoster);
  return {
    launcher, journal, getRoster,
    get detail() { return detail; },
    setRoster(next: readonly ChatSubAgentDescriptor[]) { roster = next; },
    setPermissionMode(next: ChatPermissionMode) { mode = next; },
    async approve(callId: string, args: JsonObject = { script: SCRIPT }) {
      const request = { id: callId, callId, toolName: tool.name, annotations: tool.annotations, arguments: args, reason: "high risk" } as ToolApprovalRequest;
      expect((await approve(request, CHAT)).approved).toBe(true);
    },
    execute: (toolCallId: string, args: JsonObject = { script: SCRIPT }) =>
      tool.execute(args, { toolCallId, ...CHAT } as ToolExecutionContext)
  };
}

const changed = (id: string, fields: Partial<ChatSubAgentDescriptor>) => TEST_ROSTER.map((agent) => agent.id === id ? { ...agent, ...fields } : agent);

describe("orchestration script approval binds the dispatchable roster", () => {
  it.each(["default", "auto-edit", "plan", "full-access"] as const)(
    "R3-AP-1: missing pending approval in %s mode",
    async (mode) => {
      const launcher = new FakeLaneLauncher();
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const options = {
        getLauncher: () => launcher,
        getSubagents: () => TEST_ROSTER,
        openJournal: () => journal,
        host: createInlineInterpreterHost(),
        env: {},
        newRunId: () => RUN_A,
        permissionMode: (): ChatPermissionMode => mode
      };
      const tool = createOrchestrationScriptTool(options);
      const result = await tool.execute({ script: SCRIPT }, { ...CHAT, toolCallId: `missing-approval-${mode}` } as ToolExecutionContext);
      if (mode === "full-access") {
        expect(result).toMatchObject({ ok: true, status: "done" });
        expect(launcher.launches).toHaveLength(2);
      } else {
        expect(result).toMatchObject({ ok: false, status: "refused", reason: "script_not_approved" });
        expect(launcher.launches).toEqual([]);
        expect(await journal.list()).toEqual([]);
      }
    }
  );

  it("R3-AP-1: refuses automatic approval after a mode change during startup", async () => {
    let mode: ChatPermissionMode = "full-access";
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const list = journal.list.bind(journal);
    vi.spyOn(journal, "list").mockImplementationOnce(async (...args) => {
      entered();
      await blocked;
      return list(...args);
    });
    const host = createInlineInterpreterHost();
    const open = vi.spyOn(host, "open");
    const launcher = new FakeLaneLauncher();
    const tool = createOrchestrationScriptTool({
      getLauncher: () => launcher,
      getSubagents: () => TEST_ROSTER,
      openJournal: () => journal,
      host,
      env: {},
      newRunId: () => RUN_A,
      permissionMode: () => mode
    });

    const pending = tool.execute({ script: SCRIPT }, { ...CHAT, toolCallId: "mode-changed-during-startup" } as ToolExecutionContext);
    await reading;
    mode = "plan";
    release();

    expect(await pending).toMatchObject({ ok: false, status: "refused", reason: "script_not_approved" });
    expect(open).not.toHaveBeenCalled();
    expect(launcher.launches).toEqual([]);
  });

  it("R3-AP-1-HOST-START: disposes the opened host without starting the interpreter after a mode change", async () => {
    let mode: ChatPermissionMode = "full-access";
    const inner = createInlineInterpreterHost();
    const started = vi.fn();
    const disposed = vi.fn();
    const open = vi.fn<typeof inner.open>(async (input, options) => {
      const session = await inner.open(input, options);
      mode = "plan";
      return {
        ...session,
        start() { started(); return session.start(); },
        dispose() { disposed(); session.dispose(); }
      };
    });
    const tool = createOrchestrationScriptTool({
      getLauncher: () => new FakeLaneLauncher(),
      getSubagents: () => TEST_ROSTER,
      openJournal: () => new InMemoryOmegaDurableTaskJournalStore(),
      host: { kind: "inline", open },
      env: {},
      newRunId: () => RUN_A,
      permissionMode: () => mode
    });

    const result = await tool.execute({ script: 'return "fixture result";' }, { ...CHAT, toolCallId: "mode-changed-during-open" } as ToolExecutionContext);
    expect({ result, opens: open.mock.calls.length, starts: started.mock.calls.length, disposals: disposed.mock.calls.length })
      .toMatchObject({
        result: { ok: false, status: "refused", reason: "script_not_approved", error: "The current permission mode requires card approval for this script." },
        opens: 1, starts: 0, disposals: 1
      });
  });

  it.each(["between lanes", "during the started write"] as const)("R3-AP-1: refuses automatic approval after a mode change %s", async (when) => {
    const journal = new class extends InMemoryOmegaDurableTaskJournalStore {
      override async save(...args: Parameters<InMemoryOmegaDurableTaskJournalStore["save"]>) {
        const record = await super.save(...args);
        if (when === "during the started write" && record.stepId.startsWith("agent/") && record.status === "started") {
          run.setPermissionMode("plan");
        }
        return record;
      }
    }();
    const launcher = new FakeLaneLauncher({ respond(request) {
      if (when === "between lanes" && request.prompt === "first") run.setPermissionMode("plan");
      return { status: "succeeded", text: request.prompt };
    } });
    const run = fixture(launcher, journal);
    run.setPermissionMode("full-access");

    expect(await run.execute(`mode-changed-${when}`)).toMatchObject({ ok: false, status: "refused", reason: "script_not_approved" });
    expect(launcher.launches.map((lane) => lane.prompt)).toEqual(when === "between lanes" ? ["first"] : []);
  });

  const initialOptions = {
    script: SCRIPT, maxAgents: 5, maxConcurrency: 2, maxItems: 16, laneToolCalls: 5, carryHistory: false
  };
  const shownOptions = { ...initialOptions, runId: RUN_A };
  async function startRelaunchTarget(run: ReturnType<typeof fixture<FakeLaneLauncher>>) {
    await run.approve("start-card-options", initialOptions);
    expect(await run.execute("start-card-options", initialOptions)).toMatchObject({ status: "done", runId: RUN_A, attempt: 1 });
  }
  it.each([
    ["runId", RUN_B],
    ["maxAgents", 6],
    ["maxConcurrency", 3],
    ["maxItems", 32],
    ["laneToolCalls", 7],
    ["carryHistory", true]
  ] as const)("R3-AP-2: refuses a change to card-shown %s after approval", async (option, value) => {
    const run = fixture(new FakeLaneLauncher());
    await startRelaunchTarget(run);
    const priorLaunches = [...run.launcher.launches];
    const priorRecords = await run.journal.list();
    const callId = `changed-card-option-${option}`;
    await run.approve(callId, shownOptions);
    const changed = { ...shownOptions, [option]: value };
    const otherCard = buildOrchestrationScriptCard(changed, { env: {}, roster: TEST_ROSTER });
    if (!otherCard.ok) throw new Error(otherCard.reason);
    expect(run.detail).toBeDefined();
    expect(otherCard.text).not.toBe(run.detail);

    const result = await run.execute(callId, changed);
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "script_not_approved" });
    expect(run.launcher.launches).toEqual(priorLaunches);
    expect(await run.journal.list()).toEqual(priorRecords);
  });

  it("R3-AP-2: accepts the exact set of card-shown options", async () => {
    const run = fixture(new FakeLaneLauncher());
    await startRelaunchTarget(run);
    const callId = "matching-card-options";
    await run.approve(callId, shownOptions);
    expect(await run.execute(callId, { ...shownOptions })).toMatchObject({ ok: true, status: "done", runId: RUN_A, attempt: 2 });
  });

  it.each([
    ["edited instructions", changed("scout", { instructions: "New instructions." }), "scout"],
    ["edited tools", changed("scout", { toolNames: ["read_file"] }), "scout"],
    ["added agent", [...TEST_ROSTER, { ...TEST_ROSTER[0]!, id: "extra" }], "extra"],
    ["removed an unused agent", TEST_ROSTER.filter((agent) => agent.id !== "researcher"), "researcher"],
    ["changed scope", changed("scout", { scope: "all" }), "scout"]
  ] as const)("refuses %s after approval and before a lane starts", async (_case, roster, agent) => {
    const run = fixture(new FakeLaneLauncher());
    await run.approve("replace-after-approval");
    run.setRoster(roster);
    const result = await run.execute("replace-after-approval");
    expect(run.launcher.launches).toEqual([]);
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "agent_definition_changed", error: expect.stringContaining(agent) });
  });

  it("refuses a second admission if a dispatchable definition changes after the first", async () => {
    const launcher = new FakeLaneLauncher({ respond(request) {
      if (request.prompt === "first") run.setRoster(changed("scout", { instructions: "Changed after admission." }));
      return { status: "succeeded", text: request.prompt };
    } });
    const run = fixture(launcher);
    await run.approve("change-between-lanes");
    const result = await run.execute("change-between-lanes");
    expect(run.launcher.launches.map((lane) => lane.prompt)).toEqual(["first"]);
    expect(result).toMatchObject({ status: "refused", reason: "agent_definition_changed", error: expect.stringContaining("scout") });
  });

  it("re-checks the roster after the lane's asynchronous journal write", async () => {
    const journal = new class extends InMemoryOmegaDurableTaskJournalStore {
      override async save(...args: Parameters<InMemoryOmegaDurableTaskJournalStore["save"]>) {
        const record = await super.save(...args);
        if (record.stepId.startsWith("agent/") && record.status === "started") {
          run.setRoster(changed("scout", { instructions: "Changed during journal save." }));
        }
        return record;
      }
    }();
    const run = fixture(new FakeLaneLauncher(), journal);
    await run.approve("change-during-write");
    expect(await run.execute("change-during-write")).toMatchObject({ status: "refused", reason: "agent_definition_changed", error: expect.stringContaining("scout") });
    expect(run.launcher.launches).toEqual([]);
  });

  it.each([
    { when: "in the model gate with card approval", gate: true, approve: true },
    { when: "in the model gate in full-access mode", gate: true },
    { when: "during the started write in full-access mode", duringWrite: true },
    { when: "during retry backoff in full-access mode", retry: true }
  ])("refuses dispatch if the lane definition changes $when", async ({ gate, approve, duringWrite, retry }) => {
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const provider: ModelProvider = {
      id: "fixture-provider", supports: ["text"],
      async generate() {
        calls += 1;
        if (retry && calls === 1) {
          throw Object.assign(new Error("fixture transport failure"), {
            code: "CODEX_TRANSPORT_REQUEST_FAILED", phase: "request", replaySafe: true, retryable: true
          });
        }
        if (gate) await blocker;
        return { content: "fixture answer", usage: { inputTokens: 1, outputTokens: 1 } };
      }
    };
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", model: provider.id, instructions: "fixture", tools: [] };
    const sessionRecord = await sessionStore.create({ agent, input: { input: "" } });
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-roster-gate-"));
    let runtime: Awaited<ReturnType<typeof createChatBackgroundRuntime>> | undefined;
    try {
      let launcher: OrchestrationLaneLauncher;
      let changeDefinition: (() => void) | undefined;
      const journal = new class extends InMemoryOmegaDurableTaskJournalStore {
        override async save(...args: Parameters<InMemoryOmegaDurableTaskJournalStore["save"]>) {
          const record = await super.save(...args);
          if (duringWrite && record.stepId.startsWith("agent/") && record.status === "started") changeDefinition?.();
          return record;
        }
      }();
      const run = fixture({ launch: (...args) => launcher.launch(...args) }, journal);
      changeDefinition = () => run.setRoster(changed("scout", { instructions: "Different fixture instructions." }));
      runtime = await createChatBackgroundRuntime({
        browserOriginPolicy: browserOriginPolicyFromConfig({}), app, provider, memory, tools: [],
        io: { stdout: { write: () => true }, env: {} }, isTty: false, json: false,
        sessionStore, sessionRecord, sessionId: "fixture", projectId: "project", workspaceRoot,
        getAgentSpec: () => agent, getHistory: () => [], getSubagents: run.getRoster,
        approvedCommandPrefixes: () => [], maxRetries: retry ? 1 : 0,
        sleep: async () => { if (retry) changeDefinition(); }
      });
      launcher = createBackgroundLaneLauncher(runtime, { runId: RUN_A, carryHistory: false });
      if (gate) {
        expect(await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "hold the model gate" })).toMatchObject({ ok: true });
        await waitUntil(() => calls === 1);
      }
      const args = { script: 'return await agent("test script lane", { agent: "scout" });' };
      if (approve) await run.approve("change-before-dispatch", args);
      else run.setPermissionMode("full-access");
      const pending = run.execute("change-before-dispatch", args);
      if (gate) {
        await waitUntil(() => runtime?.getBackgroundTasks().length === 2);
        changeDefinition();
        release();
      }
      expect(await pending).toMatchObject({
        status: "refused", reason: "agent_definition_changed", error: expect.stringContaining("scout"),
        counts: { launched: retry ? 1 : 0 }
      });
      expect(calls).toBe(gate || retry ? 1 : 0);
    } finally {
      release();
      await Promise.allSettled(runtime?.getBackgroundTasks().map((task) => task.promise) ?? []);
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("admits both lanes when the dispatchable roster is unchanged, including in a different order", async () => {
    const run = fixture(new FakeLaneLauncher());
    await run.approve("stable-roster");
    run.setRoster([...changed("editor", { instructions: "Not dispatchable." })].reverse());
    expect(await run.execute("stable-roster")).toMatchObject({ ok: true, status: "done", result: ["answer:first", "answer:second"] });
    run.setPermissionMode("full-access");
    expect(await run.execute("stable-resume", { script: SCRIPT, runId: RUN_A })).toMatchObject({ status: "done", counts: { launched: 0, replayed: 2 } });
    expect(run.launcher.launches.map((lane) => lane.agentId)).toEqual(["scout", "researcher"]);
  });

  it("records the same roster digest in the approval and attempt header, and shows a short form on the card", async () => {
    const run = fixture(new FakeLaneLauncher());
    await run.approve("inspect-approval");
    expect(takeOrchestrationScriptApproval("inspect-approval", orchestrationApprovalOwner(CHAT))).toMatchObject({ rosterBinding: { fingerprint: expectedFingerprint } });
    expect(run.detail).toContain(expectedFingerprint.slice(0, 12));
    await run.approve("inspect-header");
    expect(await run.execute("inspect-header")).toMatchObject({ status: "done" });
    const replay = await loadOrchestrationReplay(run.journal, RUN_A, { retryFailed: true });
    expect(replay.headers).toMatchObject([{ approvedRoster: { fingerprint: expectedFingerprint } }]);
  });

  it.each([false, true])("refuses resume against a changed roster (fresh approval: %s)", async (freshApproval) => {
    const run = fixture(new FakeLaneLauncher());
    await run.approve("before-resume");
    expect(await run.execute("before-resume")).toMatchObject({ status: "done" });
    run.setRoster(changed("scout", { instructions: "Changed for resume." }));
    const resumeArgs = { script: SCRIPT, runId: RUN_A };
    if (freshApproval) await run.approve("resumed", resumeArgs);
    else run.setPermissionMode("full-access");
    expect(await run.execute("resumed", resumeArgs)).toMatchObject({ status: "refused", reason: "agent_definition_changed", error: expect.stringContaining("scout") });
    expect(run.launcher.launches.map((lane) => lane.prompt)).toEqual(["first", "second"]);
  });
});
