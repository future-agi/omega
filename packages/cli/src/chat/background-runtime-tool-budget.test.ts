import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import { taskSnapshot } from "./status-formatters.js";
import { createBackgroundExecutionRecorder, parseBackgroundExecutionReceipt } from "./background-execution-receipt.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

class BackgroundBudgetProvider implements ModelProvider {
  readonly id = "background-budget-provider";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  readonly settledPlanToolCounts: number[] = [];
  private readonly settledPlanFingerprints = new Set<string>();
  private batch = 0;
  constructor(private readonly failAfterTools = false) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const settledIds = request.messages.flatMap((message) => (
      message.role === "tool" ? [message.toolCallId] : []
    ));
    if (settledIds.length > 0) {
      const fingerprint = settledIds.join("\0");
      if (!this.settledPlanFingerprints.has(fingerprint)) {
        this.settledPlanFingerprints.add(fingerprint);
        this.settledPlanToolCounts.push(settledIds.length);
      }
    }
    if (this.failAfterTools && settledIds.length > 0) throw new Error("fixture verification failure");
    if (
      request.toolChoice === "none"
      || request.messages.some((message) => message.role === "tool")
    ) return { content: "bounded background artifact" };
    const batch = ++this.batch;
    return {
      content: "checking background evidence",
      toolCalls: [1, 2, 3].map((sequence) => ({
        id: `background-${batch}-call-${sequence}`,
        name: "background_read_probe",
        arguments: { sequence },
      })),
    };
  }
}

describe("chat background runtime aggregate tool-call budget", () => {
  it.each([false, true])("preserves cap and execution receipts when lanes fail=%s", async (failAfterTools) => {
    const provider = new BackgroundBudgetProvider(failAfterTools);
    const memory = new InMemoryMemoryStore();
    let executions = 0;
    const readProbe = defineTool({
      name: "background_read_probe",
      description: "Count one read-only background operation.",
      inputSchema: { type: "object" },
      annotations: { readOnly: true, provenance: { kind: "local" } },
      execute: () => {
        executions += 1;
        return { ok: true, privateValue: "DO_NOT_RECORD_TOOL_CONTENT" };
      },
    });
    const app = createOmega({ providers: [provider], memory, tools: [readProbe] });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: provider.id,
      tools: [readProbe.name],
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "background-budget", workspaceId: "project" },
      metadata: { chatSessionId: "background-budget", projectId: "project" },
    });
    const turnBudget = createTurnToolCallBudget(5);
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [readProbe],
      io: { stdout: { write: () => true } },
      isTty: false,
      json: false,
      sessionStore,
      sessionRecord,
      sessionId: "background-budget",
      projectId: "project",
      workspaceRoot: mkdtempSync(path.join(tmpdir(), "omega-background-budget-")),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      getToolCallBudget: () => turnBudget,
      sleep: async () => {},
      subagents: [{
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        instructions: "Inspect with the read probe.",
      }],
    });

    await Promise.all([1, 2, 3].map((index) => runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: `inspect shard ${index}`,
    })));
    await Promise.all(runtime.tasks.map((task) => task.promise));

    expect(turnBudget.snapshot()).toEqual({
      limit: 5,
      admitted: 4,
      remaining: 1,
      deniedResultCount: 5,
    });
    expect(executions).toBe(4);
    expect(runtime.tasks.map((task) => task.status)).toEqual(Array(3).fill(failAfterTools ? "failed" : "done"));
    // Every oversized three-call plan is transcript-complete, including calls denied by the ledger.
    expect(provider.settledPlanToolCounts).toEqual([3, 3, 3]);
    const receipts = runtime.tasks.map((task) => task.executionReceipt!);
    expect(receipts.every((receipt) => receipt.settled)).toBe(true);
    expect(receipts.flatMap((receipt) => receipt.tools).filter((tool) => tool.ok)).toHaveLength(4);
    expect(receipts.flatMap((receipt) => receipt.tools).filter((tool) => tool.reason === "shared-budget")).toHaveLength(5);
    expect(receipts.every((receipt) => receipt.availableTools.includes("background_read_probe"))).toBe(true);
    expect(receipts.every((receipt) => receipt.settledBudget?.admitted === 4)).toBe(true);
    expect(JSON.stringify(receipts)).not.toContain("DO_NOT_RECORD_TOOL_CONTENT");
    const saved = await sessionStore.get(sessionRecord.id);
    const restored = restoreBackgroundTaskRecords(saved!);
    expect(restored.map((task) => task.executionReceipt)).toEqual(receipts);
    expect(taskSnapshot(runtime.tasks[0]!).executionReceipt).toEqual(receipts[0]);

    // The parent can still execute a final inspection through the real runtime. It shares the
    // same hard cap, so its oversized plan admits only the reserved slot, never another allowance.
    const parentRun = app.runtime.run(agent, { input: "inspect the finished artifacts" }, {
      toolCallBudget: turnBudget,
    });
    if (failAfterTools) await expect(parentRun).rejects.toThrow("fixture verification failure");
    else await parentRun;
    expect(executions).toBe(5);
    expect(turnBudget.snapshot()).toEqual({
      limit: 5, admitted: 5, remaining: 0, deniedResultCount: 7,
    });
  });

  it("bounds receipt data and keeps only metadata-based failure reasons", () => {
    const recorder = createBackgroundExecutionRecorder({ availableTools: ["probe"], knownTools: ["probe"] });
    const reasons = [
      { metadata: { runtimeSharedToolCallBudgetDenied: true }, expected: "shared-budget" },
      { metadata: { runtimeToolCallBudgetDenied: true }, expected: "run-budget" },
      { metadata: { runtimeToolDenied: true }, expected: "allowlist" },
      { metadata: { runtimeFinalizationToolCallDenied: true }, expected: "finalization" },
      { metadata: { approval: { approved: false } }, expected: "approval" },
      { metadata: {}, expected: "tool-error" }
    ];
    for (const { metadata } of reasons) recorder.observe({ id: "secret-call-id", name: "probe", ok: false, content: "SECRET", error: "SECRET", metadata });
    expect(recorder.snapshot().tools.map((tool) => tool.reason)).toEqual(reasons.map((row) => row.expected));
    for (let index = 0; index < 130; index += 1) recorder.observe({ id: "secret-call-id", name: "SECRET", ok: true, content: "SECRET" });
    recorder.settle();
    const receipt = recorder.snapshot();
    expect(receipt.tools).toHaveLength(128);
    expect(receipt.observedResults).toBe(136);
    expect(receipt.truncatedResults).toBe(8);
    expect(JSON.stringify(receipt)).not.toContain("SECRET");
    expect(JSON.stringify(parseBackgroundExecutionReceipt({ ...receipt, content: "SECRET", error: "SECRET" }))).not.toContain("SECRET");
    expect(parseBackgroundExecutionReceipt({ protocol: "unknown" })).toBeUndefined();
  });

  it("names a call the runtime did not run, on a declined or cut turn, by the turn's reason, and keeps it on restore", () => {
    const recorder = createBackgroundExecutionRecorder({ availableTools: ["probe"], knownTools: ["probe"] });
    recorder.observe({ id: "c1", name: "probe", ok: false, content: null, error: "not run: the provider declined this turn",
      metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" } });
    recorder.observe({ id: "c2", name: "probe", ok: false, content: null, error: "not run: the provider stopped this turn at its output limit (length)",
      metadata: { runtimeNotRun: "output_limit_stop", providerStopReason: "length" } });
    recorder.observe({ id: "c3", name: "probe", ok: false, content: null, error: "boom", metadata: {} });
    recorder.settle();
    const receipt = recorder.snapshot();
    expect(receipt.tools.map((tool) => tool.reason)).toEqual(["provider-declined", "output-limit-stop", "tool-error"]);
    expect(parseBackgroundExecutionReceipt(JSON.parse(JSON.stringify(receipt)))?.tools.map((tool) => tool.reason))
      .toEqual(["provider-declined", "output-limit-stop", "tool-error"]);
    // A receipt that names a reason this build does not know keeps the row and drops the reason.
    const unknown = parseBackgroundExecutionReceipt({ ...receipt, tools: [{ name: "probe", ok: false, reason: "a-later-reason" }] });
    expect(unknown?.tools).toEqual([{ name: "probe", ok: false }]);
  });

  it("keeps a running lane on its captured old ledger after the controller starts a fresh turn", async () => {
    let releasePlan!: () => void;
    const planGate = new Promise<void>((resolve) => { releasePlan = resolve; });
    class DelayedBackgroundProvider implements ModelProvider {
      readonly id = "delayed-background-budget";
      readonly supports = ["text"] as const;
      readonly requests: ModelRequest[] = [];

      async generate(request: ModelRequest): Promise<ModelResponse> {
        this.requests.push(request);
        if (request.toolChoice === "none") return { content: "old turn lane finalized" };
        await planGate;
        return {
          content: "delayed old-turn plan",
          toolCalls: [1, 2, 3].map((sequence) => ({
            id: `delayed-background-${sequence}`,
            name: "delayed_background_read",
            arguments: { sequence },
          })),
        };
      }
    }

    const provider = new DelayedBackgroundProvider();
    const memory = new InMemoryMemoryStore();
    let executions = 0;
    const readProbe = defineTool({
      name: "delayed_background_read",
      description: "Read using the ledger captured before the provider delay.",
      inputSchema: { type: "object" },
      annotations: { readOnly: true, provenance: { kind: "local" } },
      execute: () => {
        executions += 1;
        return { ok: true };
      },
    });
    const app = createOmega({ providers: [provider], memory, tools: [readProbe] });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat-delayed",
      name: "Omega Chat",
      instructions: "fixture",
      model: provider.id,
      tools: [readProbe.name],
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "delayed-background", workspaceId: "project" },
      metadata: { chatSessionId: "delayed-background", projectId: "project" },
    });
    const oldTurn = createTurnToolCallBudget(2);
    const nextTurn = createTurnToolCallBudget(5);
    let controllerBudget = oldTurn;
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [readProbe],
      io: { stdout: { write: () => true } },
      isTty: false,
      json: false,
      sessionStore,
      sessionRecord,
      sessionId: "delayed-background",
      projectId: "project",
      workspaceRoot: mkdtempSync(path.join(tmpdir(), "omega-delayed-background-budget-")),
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      getToolCallBudget: () => controllerBudget,
      sleep: async () => {},
      subagents: [{
        id: "researcher",
        name: "Researcher",
        scope: "read-only",
        instructions: "Inspect with the delayed probe.",
      }],
    });

    await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "inspect after delay" });
    controllerBudget = nextTurn;
    releasePlan();
    await runtime.tasks[0]?.promise;

    expect(executions).toBe(1);
    expect(oldTurn.snapshot()).toEqual({
      limit: 2,
      admitted: 1,
      remaining: 1,
      deniedResultCount: 2,
    });
    expect(nextTurn.snapshot()).toEqual({
      limit: 5,
      admitted: 0,
      remaining: 5,
      deniedResultCount: 0,
    });
    const finalRequest = provider.requests.find((request) => request.toolChoice === "none");
    expect(finalRequest?.messages.filter((message) => message.role === "tool")).toHaveLength(3);
  });
});
