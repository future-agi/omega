import { describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolDefinition,
} from "@omega/core";
import type { ChatBackgroundTaskSettlementEvent } from "./background-task-events.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

function requestTransportFailure(): Error {
  return Object.assign(
    new Error(
      "Codex request transport failed before response headers after 1 attempt(s) " +
      "(body_bytes=122822 input_items=102 tools=7 instructions_chars=2377): fetch failed"
    ),
    {
      name: "CodexTransportError",
      code: "CODEX_TRANSPORT_REQUEST_FAILED",
      phase: "request",
      replaySafe: true,
      retryable: true,
      attempts: 1,
      requestAttempts: 1,
    }
  );
}

class TransportThenSuccessProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  calls = 0;

  constructor(
    readonly id: string,
    private readonly failuresBeforeSuccess: number
  ) {}

  async generate(): Promise<ModelResponse> {
    this.beginAttempt();
    return { content: "recovered background artifact" };
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    this.beginAttempt();
    yield { kind: "model.stream.delta", content: "recovered background artifact" };
    yield {
      kind: "model.stream.completed",
      response: { content: "recovered background artifact" },
    };
  }

  private beginAttempt(): void {
    this.calls += 1;
    if (this.calls <= this.failuresBeforeSuccess) {
      throw requestTransportFailure();
    }
  }
}

class ToolThenTransportFailureProvider implements ModelProvider {
  readonly id = "tool-then-transport-failure";
  readonly supports = ["text"] as const;
  calls = 0;

  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1 || this.calls === 3) {
      return {
        content: "",
        toolCalls: [{ id: `effect-${this.calls}`, name: "record_effect", arguments: {} }],
      };
    }
    if (this.calls === 2) {
      throw requestTransportFailure();
    }
    return { content: "unexpected replay completed" };
  }
}

interface RuntimeFixtureInput {
  readonly provider: ModelProvider;
  readonly tools?: readonly ToolDefinition[];
  readonly maxRetries: number;
  readonly retryWindowMs?: number;
  readonly sleep: (ms: number) => Promise<void>;
}

async function createRuntimeFixture(input: RuntimeFixtureInput): Promise<{
  readonly runtime: Awaited<ReturnType<typeof createChatBackgroundRuntime>>;
  readonly sessionStore: InMemoryDurableRunStore;
  readonly sessionRecordId: string;
  readonly settled: ChatBackgroundTaskSettlementEvent[];
}> {
  const tools = [...(input.tools ?? [])];
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [input.provider], memory, tools });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: input.provider.id,
    tools: tools.map((tool) => tool.name),
  };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "retry-session", workspaceId: "retry-project" },
    metadata: { chatSessionId: "retry-session", projectId: "retry-project" },
  });
  const settled: ChatBackgroundTaskSettlementEvent[] = [];
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider: input.provider,
    memory,
    tools,
    io: {},
    isTty: false,
    json: true,
    sessionStore,
    sessionRecord,
    sessionId: "retry-session",
    projectId: "retry-project",
    workspaceRoot: process.cwd(),
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    maxRetries: input.maxRetries,
    ...(input.retryWindowMs !== undefined ? { retryWindowMs: input.retryWindowMs } : {}),
    sleep: input.sleep,
    onTaskSettled: (event) => settled.push(event),
    subagents: [{
      id: "researcher",
      name: "Researcher",
      scope: "read-only",
      instructions: "Inspect only.",
    }],
  });
  return { runtime, sessionStore, sessionRecordId: sessionRecord.id, settled };
}

async function durableTask(
  fixture: Awaited<ReturnType<typeof createRuntimeFixture>>
): Promise<ReturnType<typeof restoreBackgroundTaskRecords>[number] | undefined> {
  const record = (await fixture.sessionStore.list())
    .find((candidate) => candidate.id === fixture.sessionRecordId);
  return record === undefined ? undefined : restoreBackgroundTaskRecords(record)[0];
}

describe("chat background runtime transport retry", () => {
  it("recovers a replay-safe pre-header Codex failure and settles durably once", async () => {
    const provider = new TransportThenSuccessProvider("retry-provider", 1);
    const sleeps: number[] = [];
    const fixture = await createRuntimeFixture({
      provider,
      maxRetries: 2,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    await expect(fixture.runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "research the transport failure",
    })).resolves.toMatchObject({ ok: true, id: "bg-1" });
    await fixture.runtime.tasks[0]?.promise;

    expect(provider.calls).toBe(2);
    expect(sleeps).toHaveLength(1);
    expect(fixture.runtime.tasks[0]).toMatchObject({
      status: "done",
      result: "recovered background artifact",
      artifact: {
        result: "recovered background artifact",
        provenance: { producer: { providerId: "retry-provider" } },
      },
    });
    expect(fixture.settled.map((event) => event.status)).toEqual(["done"]);
    await expect(durableTask(fixture)).resolves.toMatchObject({
      id: "bg-1",
      status: "done",
      result: "recovered background artifact",
    });
  });

  it("honors a zero retry budget and persists the original failure", async () => {
    const provider = new TransportThenSuccessProvider("no-retry-provider", 1);
    const sleeps: number[] = [];
    const fixture = await createRuntimeFixture({
      provider,
      maxRetries: 0,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    await fixture.runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "do not retry this lane",
    });
    await fixture.runtime.tasks[0]?.promise;

    expect(provider.calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(fixture.runtime.tasks[0]).toMatchObject({
      status: "failed",
      error: expect.stringContaining("before response headers"),
    });
    expect(fixture.runtime.tasks[0]?.artifact).toBeUndefined();
    expect(fixture.settled.map((event) => event.status)).toEqual(["failed"]);
    await expect(durableTask(fixture)).resolves.toMatchObject({ status: "failed" });
  });

  it("keeps trying for the retry window, as a turn does", async () => {
    const provider = new TransportThenSuccessProvider("retry-window-provider", 4);
    const fixture = await createRuntimeFixture({
      provider,
      maxRetries: 1,
      retryWindowMs: 60_000,
      sleep: async () => {},
    });

    await fixture.runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "wait for the network",
    });
    await fixture.runtime.tasks[0]?.promise;

    expect(provider.calls).toBe(5);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "done" });
  });

  it("cancels immediately during retry backoff without launching another request", async () => {
    const provider = new TransportThenSuccessProvider("cancel-retry-provider", Number.POSITIVE_INFINITY);
    let markSleepStarted: () => void = () => {};
    const sleepStarted = new Promise<void>((resolve) => { markSleepStarted = resolve; });
    const fixture = await createRuntimeFixture({
      provider,
      maxRetries: 2,
      sleep: async () => {
        markSleepStarted();
        await new Promise<void>(() => {});
      },
    });

    await fixture.runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "cancel during transport recovery",
    });
    const task = fixture.runtime.tasks[0];
    await sleepStarted;
    await fixture.runtime.cancelBackgroundTask("bg-1", true);
    await task?.promise;

    expect(provider.calls).toBe(1);
    expect(task).toMatchObject({ status: "cancelled", error: "cancelled by operator" });
    expect(fixture.settled.map((event) => event.status)).toEqual(["cancelled"]);
    await expect(durableTask(fixture)).resolves.toMatchObject({ status: "cancelled" });
  });

  it("does not replay a lane after a successful tool side effect", async () => {
    const provider = new ToolThenTransportFailureProvider();
    let effects = 0;
    const effectTool: ToolDefinition = {
      name: "record_effect",
      description: "Record one successful effect.",
      inputSchema: {},
      annotations: { readOnly: true, risk: "low", provenance: { kind: "local" } },
      execute: () => {
        effects += 1;
        return { ok: true };
      },
    };
    const sleeps: number[] = [];
    const fixture = await createRuntimeFixture({
      provider,
      tools: [effectTool],
      maxRetries: 2,
      sleep: async (ms) => { sleeps.push(ms); },
    });

    await fixture.runtime.startBackgroundTaskFromTool({
      agentId: "researcher",
      task: "run the effect once",
    });
    await fixture.runtime.tasks[0]?.promise;

    expect(provider.calls).toBe(2);
    expect(effects).toBe(1);
    expect(sleeps).toEqual([]);
    expect(fixture.runtime.tasks[0]).toMatchObject({ status: "failed" });
    expect(fixture.settled.map((event) => event.status)).toEqual(["failed"]);
  });
});
