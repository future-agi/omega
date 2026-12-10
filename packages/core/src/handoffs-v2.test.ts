import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { OMEGA_HANDOFF_TOOL_NAME, OmegaRuntime, type RuntimePendingToolTurn } from "./runtime.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { ProviderRegistry } from "./models.js";
import type { AgentSpec, JsonObject, Message, ModelProvider, ModelRequest, ModelToolSchema, RunInput } from "./types.js";

const modelId = "handoffs-v2-scripted";
const legacyDescription = "Hand off the conversation to another agent when it is better suited to continue. " +
  "The target agent receives the conversation so far. Use only when a different agent should take over.";

function target(id: string, description?: string): AgentSpec {
  return agent({ id, name: id, instructions: `Handle ${id}.`, model: modelId,
    ...(description !== undefined ? { description } : {}) }).spec;
}

async function offeredTransfer(targets: AgentSpec[], mode: "app" | "runtime" = "app"): Promise<ModelToolSchema> {
  let offered: ModelToolSchema | undefined;
  const model: ModelProvider = {
    id: modelId,
    supports: ["text"],
    async generate(request) {
      offered = request.tools.find((tool) => tool.name === OMEGA_HANDOFF_TOOL_NAME);
      return { content: "done" };
    }
  };
  const source = agent({ id: "triage", name: "Triage", instructions: "Route.", model: modelId,
    handoffs: targets.map((spec) => spec.id) }).spec;
  if (mode === "app") {
    const app = createOmega({ providers: [model], agents: [source] });
    for (const spec of targets) app.registerAgent(spec);
    await app.run("triage", "Help me.");
  } else {
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
    await runtime.run(source, { input: "Help me." }, { agents: targets });
  }
  expect(offered).toBeDefined();
  return offered!;
}

describe("handoffs v2 target descriptions", () => {
  it("offers registered target ids and descriptions without a contract policy", async () => {
    const schema = await offeredTransfer([target("billing", "Refunds and invoices."), target("support", "Technical help.")]);
    expect(schema.description).toContain("billing: Refunds and invoices.");
    expect(schema.description).toContain("support: Technical help.");
    expect(schema.inputSchema).toMatchObject({ properties: { agent: { enum: ["billing", "support"] } } });
  });

  it("uses the direct runtime run's target registry", async () => {
    const schema = await offeredTransfer([target("billing", "Refunds and invoices.")], "runtime");
    expect(schema.description).toContain("billing: Refunds and invoices.");
  });

  it("truncates each target description to 300 characters", async () => {
    const schema = await offeredTransfer([target("billing", "x".repeat(300) + "NOT_OFFERED")]);
    expect(schema.description).toContain(`billing: ${"x".repeat(300)}`);
    expect(schema.description).not.toContain("NOT_OFFERED");
  });

  it("caps description text at 32 targets without narrowing the allowlist", async () => {
    const schema = await offeredTransfer(Array.from({ length: 33 }, (_, index) => target(`desk-${index}`, `Description ${index}.`)));
    expect(schema.description).toContain("desk-31: Description 31.");
    expect(schema.description).not.toContain("desk-32: Description 32.");
    expect(schema.inputSchema).toMatchObject({ properties: { agent: { enum: Array.from({ length: 33 }, (_, index) => `desk-${index}`) } } });
  });

  it("keeps the legacy description and agent/reason schema when targets have no descriptions", async () => {
    const schema = await offeredTransfer([target("billing"), target("support", "")]);
    expect(schema).toEqual({
      name: OMEGA_HANDOFF_TOOL_NAME,
      description: legacyDescription,
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", enum: ["billing", "support"], description: "Id of the agent to hand off to. Must be one of the listed agents." },
          reason: { type: "string", description: "Brief reason for the handoff, passed to the target agent." },
          payload: { type: "object", additionalProperties: true,
            description: "Optional JSON object for the target's context (at most 16 KiB of UTF-8 JSON, eight container levels)." }
        },
        required: ["agent", "reason"]
      }
    });
  });
});

async function payloadTransfer(payload?: JsonObject, programmatic = false) {
  const requests: ModelRequest[] = [];
  let sourceCalls = 0;
  const model: ModelProvider = {
    id: modelId,
    supports: ["text"],
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      if (request.agent.id === "billing") return { content: "billing done" };
      if (sourceCalls++ > 0) return { content: "source recovered" };
      const data = payload === undefined ? {} : { payload };
      return programmatic
        ? { content: "Passing on.", handoff: { toAgentId: "billing", reason: "Review ticket.", ...data } }
        : { content: "Passing on.", toolCalls: [{ id: "transfer", name: OMEGA_HANDOFF_TOOL_NAME,
            arguments: { agent: "billing", reason: "Review ticket.", ...data } }] };
    }
  };
  const app = createOmega({ providers: [model], agents: [
    agent({ id: "triage", name: "Triage", instructions: "Route.", model: modelId, handoffs: ["billing"] }), target("billing")
  ] });
  const output = await app.run("triage", "Original request.", { maxHandoffs: 1 });
  return { output, requests, destination: requests.find((request) => request.agent.id === "billing") };
}

function nestedPayload(levels: number): JsonObject {
  let value: JsonObject = { leaf: true };
  for (let level = 1; level < levels; level += 1) value = { next: value };
  return value;
}

describe("handoffs v2 structured payload", () => {
  it("offers an optional object payload in the reserved transfer schema", async () => {
    const schema = await offeredTransfer([target("billing")]);
    expect(schema.inputSchema).toMatchObject({
      properties: { payload: { type: "object", additionalProperties: true } }, required: ["agent", "reason"]
    });
  });

  it("projects a model payload into the destination context like a programmatic payload", async () => {
    const payload = { ticket: { id: 7 } };
    const model = await payloadTransfer(payload);
    const programmatic = await payloadTransfer(payload, true);
    expect(model.output.agentId).toBe("billing");
    expect(model.destination?.metadata?.handoffPayload).toEqual(payload);
    expect(model.destination?.metadata?.handoffPayload).toEqual(programmatic.destination?.metadata?.handoffPayload);
    expect(model.destination?.messages.at(-1)?.content).toEqual(programmatic.destination?.messages.at(-1)?.content);
  });

  it.each([
    ["null", null],
    ["array", []],
    ["string", "not an object"],
    ["number", 7],
    ["oversize UTF-8", { text: "é".repeat(9000) }],
    ["nine container levels", nestedPayload(9)]
  ])("refuses %s payload through a paired tool error and continues", async (_label, invalid) => {
    const result = await payloadTransfer(invalid as JsonObject);
    expect(result.destination).toBeUndefined();
    expect(result.output.agentId).toBe("triage");
    expect(result.output.content).toBe("source recovered");
    expect(result.output.handoff).toBeUndefined();
    expect(result.output.toolResults).toEqual([expect.objectContaining({ id: "transfer", ok: false, error: expect.any(String) })]);
    const continued = result.requests[1];
    expect(continued?.messages).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "transfer" }));
    const error = continued?.messages.find((message) => message.role === "tool");
    expect(JSON.parse(String(error?.content))).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it.each([
    ["eight container levels", nestedPayload(8)],
    ["exactly 16 KiB of JSON", { data: "a".repeat(16 * 1024 - 11) }],
    ["nested JSON values", { values: [null, true, 1, "hello", { nested: [] }] }]
  ])("accepts %s without changing the payload", async (_label, payload) => {
    const result = await payloadTransfer(payload as JsonObject);
    expect(result.destination?.metadata?.handoffPayload).toEqual(payload);
  });

  it("preserves payload-absent routing and the target's task", async () => {
    const result = await payloadTransfer();
    expect(result.output.agentId).toBe("billing");
    expect(result.destination?.metadata).not.toHaveProperty("handoffPayload");
    expect(result.destination?.messages.at(-1)?.content).toBe("Continue this task. Handoff context: Review ticket.\n\nOriginal request: Original request.");
  });
});

type ContextMode = "full" | "last" | "none";
const priorHistory: Message[] = [
  { role: "user", content: "Earlier user request." },
  { role: "assistant", content: "Earlier assistant.", toolCalls: [{ id: "previous", name: "lookup", arguments: {} }] },
  { role: "tool", toolCallId: "previous", name: "lookup", content: "Earlier tool result." },
  { role: "assistant", content: "Earlier answer." }
];

async function contextTransfer(mode?: ContextMode, options: {
  readonly withPayload?: boolean;
  readonly policyTarget?: string;
  readonly input?: RunInput["input"];
  readonly preserveHistory?: boolean;
  readonly finalContent?: string;
} = {}) {
  let destination: ModelRequest | undefined;
  const payload = options.withPayload === false ? {} : { payload: { ticket: { id: 7 } } };
  const model: ModelProvider = {
    id: modelId,
    supports: ["text", "image"],
    async generate(request) {
      if (request.agent.id === "billing") {
        destination = { ...request, messages: [...request.messages] };
        return { content: "billing done" };
      }
      return { content: options.finalContent ?? "Final source note.", toolCalls: [{ id: "transfer", name: OMEGA_HANDOFF_TOOL_NAME,
        arguments: { agent: "billing", reason: "Review ticket.", ...payload } }] };
    }
  };
  const policies = mode === undefined ? [] : [{ toAgentId: options.policyTarget ?? "billing", contextMode: mode }];
  const app = createOmega({ providers: [model], agents: [
    agent({ id: "triage", name: "Triage", instructions: "Route.", model: modelId,
      handoffs: ["billing", "support"], handoffPolicies: policies }), target("billing"), target("support")
  ] });
  await app.run("triage", { input: options.input ?? "Original request.", history: priorHistory }, {
    maxHandoffs: 1, ...(options.preserveHistory === undefined ? {} : { preserveHandoffHistory: options.preserveHistory })
  });
  expect(destination).toBeDefined();
  return destination!;
}

function messageShape(messages: readonly Message[]) {
  return messages.map((message) => ({ role: message.role, content: message.content,
    ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls }),
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }) }));
}

function expectPairedTools(messages: readonly Message[]): void {
  const pending = new Set<string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) pending.add(call.id);
    if (message.role === "tool") {
      expect(pending.has(message.toolCallId!)).toBe(true);
      pending.delete(message.toolCallId!);
    }
  }
  expect([...pending]).toEqual([]);
}

describe("handoffs v2 per-route context", () => {
  it("defaults to full and preserves today's complete destination history", async () => {
    const defaultMode = await contextTransfer();
    const full = await contextTransfer("full");
    expect(messageShape(defaultMode.messages)).toEqual(messageShape(full.messages));
    const history = full.messages.slice(1, -1);
    expect(messageShape(history.slice(0, priorHistory.length))).toEqual(messageShape(priorHistory));
    expect(history.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant", "user", "assistant", "tool"]);
    expect(history.at(-3)?.content).toBe("Original request.");
    expect(history.at(-2)?.content).toBe("Final source note.");
    expect(full.messages.at(-1)?.content).toBe("Continue this task. Handoff context: Review ticket.\n\nOriginal request: Original request.");
  });

  it("last carries only the original user request and final assistant content before the hop task", async () => {
    const request = await contextTransfer("last", { preserveHistory: true });
    expect(messageShape(request.messages.slice(1))).toEqual([
      { role: "user", content: "Original request." },
      { role: "assistant", content: "Final source note." },
      { role: "user", content: "Continue this task. Handoff context: Review ticket." }
    ]);
    expect(request.metadata?.handoffPayload).toEqual({ ticket: { id: 7 } });
  });

  it("last preserves original attachments once without replaying tool calls or results", async () => {
    const input: RunInput["input"] = [{ type: "text", text: "Original request." },
      { type: "image", url: "https://files.example/receipt.png", mimeType: "image/png" }];
    const request = await contextTransfer("last", { input });
    expect(request.messages[1]).toMatchObject({ role: "user", content: input });
    expect(JSON.stringify(request.messages).split("receipt.png")).toHaveLength(2);
    expect(request.messages.every((message) => message.role !== "tool" && message.toolCalls === undefined)).toBe(true);
  });

  it("last omits an empty tool-only assistant rather than replaying an empty message", async () => {
    const request = await contextTransfer("last", { finalContent: "" });
    expect(messageShape(request.messages.slice(1))).toEqual([
      { role: "user", content: "Original request." },
      { role: "user", content: "Continue this task. Handoff context: Review ticket." }
    ]);
  });

  it("none gives only the payload and reason task with no source history", async () => {
    const request = await contextTransfer("none");
    expect(request.messages).toHaveLength(2);
    expect(request.messages[0]?.role).toBe("system");
    expect(request.messages[1]).toMatchObject({ role: "user",
      content: "Continue this task. Handoff context: Review ticket.\n\nHandoff payload: {\"ticket\":{\"id\":7}}" });
    expect(request.metadata?.handoffPayload).toEqual({ ticket: { id: 7 } });
    expect(JSON.stringify(request.messages)).not.toContain("Original request.");
    expect(JSON.stringify(request.messages)).not.toContain("Earlier");
  });

  it("none without payload gives only the reason task", async () => {
    const request = await contextTransfer("none", { withPayload: false });
    expect(messageShape(request.messages.slice(1))).toEqual([
      { role: "user", content: "Continue this task. Handoff context: Review ticket." }
    ]);
    expect(request.metadata).not.toHaveProperty("handoffPayload");
  });

  it("applies context mode only to the matching route", async () => {
    const otherRoute = await contextTransfer("none", { policyTarget: "support" });
    const full = await contextTransfer("full");
    expect(messageShape(otherRoute.messages)).toEqual(messageShape(full.messages));
  });

  it.each(["full", "last", "none"] as const)("%s never orphans a tool call or result", async (mode) => {
    const request = await contextTransfer(mode);
    expectPairedTools(request.messages);
  });

  it("retains the reduced task but never restores the original request after none then full", async () => {
    const seen: ModelRequest[] = [];
    const model: ModelProvider = {
      id: modelId, supports: ["text"],
      async generate(request) {
        seen.push({ ...request, messages: [...request.messages] });
        if (request.agent.id === "final") return { content: "done" };
        const to = request.agent.id === "triage" ? "billing" : "final";
        return { content: "Passing on.", toolCalls: [{ id: `transfer-${to}`, name: OMEGA_HANDOFF_TOOL_NAME,
          arguments: { agent: to, reason: "Next task.", ...(to === "billing" ? { payload: { ticket: { id: 7 } } } : {}) } }] };
      }
    };
    const policies = [{ toAgentId: "billing", contextMode: "none" as const }];
    const app = createOmega({ providers: [model], agents: [
      agent({ id: "triage", name: "Triage", instructions: "Route.", model: modelId, handoffs: ["billing"], handoffPolicies: policies }),
      agent({ id: "billing", name: "Billing", instructions: "Route.", model: modelId, handoffs: ["final"] }), target("final")
    ] });
    await app.run("triage", "Original private request.", { maxHandoffs: 2 });
    expect(seen.map((request) => request.agent.id)).toEqual(["triage", "billing", "final"]);
    for (const request of seen.slice(1)) {
      expect(JSON.stringify(request.messages)).not.toContain("Original private request.");
      expect(request.messages.some((message) => typeof message.content === "string" && message.content.includes('Handoff payload: {"ticket":{"id":7}}'))).toBe(true);
    }
  });
});

const journalInput = { input: "Original private request.", sessionId: "handoffs-v2-journal-session" };

type JournalShape = "plain" | "class" | "inherited";

function journalHandoffFixture(shape: JournalShape = "plain") {
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const unusedStore = new InMemoryOmegaDurableTaskJournalStore();
  const fields = { store, runId: "handoffs-v2-journal-run", epochId: "host-epoch" };
  // Valid host configurations whose fields are not own data properties: class getters and an inherited base.
  class JournalOptions {
    get store() { return fields.store; }
    get runId() { return fields.runId; }
    get epochId() { return fields.epochId; }
  }
  const journal: { readonly store: InMemoryOmegaDurableTaskJournalStore; readonly runId: string; readonly epochId: string } =
    shape === "class" ? new JournalOptions() : shape === "inherited" ? Object.create(fields) : fields;
  const seen: ModelRequest[] = [];
  const counts = { effects: 0, gates: 0 };
  // Recreate the app on retry/resume: neither routing nor journal identity may rely on live objects.
  const app = (mode: ContextMode, options: {
    readonly journalAtRun?: boolean;
    readonly checkpoint?: { readonly nextMode: ContextMode; readonly approved: boolean; readonly effects: boolean };
  } = {}) => {
    const checkpoint = options.checkpoint;
    const model: ModelProvider = {
      id: modelId, supports: ["text"],
      async generate(request) {
        seen.push({ ...request, messages: [...request.messages] });
        const id = request.agent.id;
        const result = request.messages.find((message) => message.role === "tool" && message.toolCallId === `${id}-effect`);
        const gated = request.messages.some((message) => message.role === "tool" && message.toolCallId === "B-gate");
        const needsEffect = checkpoint === undefined || checkpoint.effects;
        if ((needsEffect && result === undefined) || (id === "B" && checkpoint !== undefined && !gated)) {
          return { content: "", toolCalls: [
            ...(needsEffect ? [{ id: `${id}-effect`, name: "effect", arguments: {} }] : []),
            ...(id === "B" && checkpoint !== undefined ? [{ id: "B-gate", name: "gate", arguments: {} }] : [])
          ] };
        }
        const to = id === "A" ? "B" : id === "B" && checkpoint !== undefined ? "C" : undefined;
        return to === undefined
          ? { content: result === undefined ? "done" : String(result.content) }
          : { content: "Passing on.", toolCalls: [{ id: `${id}-transfer`, name: OMEGA_HANDOFF_TOOL_NAME,
              arguments: { agent: to, reason: "Next task." } }] };
      }
    };
    return createOmega({
      providers: [model], autoTracing: false, streaming: "off",
      journal: options.journalAtRun ? { store: unusedStore, runId: "unused-run", epochId: "unused-epoch" } : journal,
      approveTool: () => {
        if (checkpoint?.approved !== true) throw new Error("Approval suspended.");
        return { approved: true };
      },
      tools: [
        { name: "effect", description: "Count an effect for this agent.", inputSchema: { type: "object", properties: {} },
          execute: (_input, context) => ({ count: ++counts.effects, agent: context.agent.id }) },
        { name: "gate", description: "An approval-gated effect.", inputSchema: { type: "object", properties: {} },
          annotations: { approval: { mode: "always" } }, execute: () => ({ count: ++counts.gates }) }
      ],
      agents: [
        { id: "A", name: "A", instructions: "Route A.", model: modelId, tools: ["effect"], sandbox: { mode: "none" },
          handoffs: ["B"], handoffPolicies: [{ toAgentId: "B", contextMode: mode }] },
        { id: "B", name: "B", instructions: "Handle B.", model: modelId, tools: ["effect", "gate"], sandbox: { mode: "none" },
          ...(checkpoint === undefined ? {} : { handoffs: ["C"], handoffPolicies: [{ toAgentId: "C", contextMode: checkpoint.nextMode }] }) },
        { id: "C", name: "C", instructions: "Handle C.", model: modelId, tools: ["effect"], sandbox: { mode: "none" } }
      ]
    });
  };
  return { app, journal, store, unusedStore, seen, counts };
}

describe.each(["app", "run"] as const)("handoffs v2 with a durable %s journal", (scope) => {
  it.each(["last", "none", "full"] as const)("%s executes the destination's identical call and replays only its own result on retry", async (mode) => {
    const f = journalHandoffFixture();
    const journalAtRun = scope === "run";
    const options = { maxHandoffs: 1, ...(journalAtRun ? { journal: f.journal } : {}) };
    const first = await f.app(mode, { journalAtRun }).run("A", journalInput, options);
    expect(f.counts.effects).toBe(2);
    expect(first.toolResults.find((result) => result.name === "effect")).toMatchObject({ ok: true, content: { count: 2, agent: "B" } });
    expect(first.toolResults.find((result) => result.name === "effect")?.metadata?.replayed).not.toBe(true);
    expect(JSON.parse(String(first.content))).toEqual({ count: 2, agent: "B" });
    const entries = await f.store.list({ taskId: f.journal.runId, status: "succeeded" });
    const effects = entries.filter((entry) => typeof entry.input === "object" && entry.input !== null
      && !Array.isArray(entry.input) && entry.input.name === "effect");
    expect(effects).toHaveLength(2);
    // Full remains in the caller's original epoch with the original content/occurrence identities.
    if (mode === "full") {
      expect(effects.every((entry) => entry.epochId === "host-epoch")).toBe(true);
      expect(effects.map((entry) => entry.metadata?.occurrence).sort()).toEqual([1, 2]);
    }
    const retry = await f.app(mode, { journalAtRun }).run("A", journalInput, options);
    expect(f.counts.effects).toBe(2);
    expect(retry.toolResults.find((result) => result.name === "effect")).toMatchObject({
      content: { count: 2, agent: "B" }, metadata: { replayed: true }
    });
    expect(JSON.parse(String(retry.content))).toEqual({ count: 2, agent: "B" });
    expect(await f.store.list({ taskId: f.journal.runId, status: "succeeded" })).toHaveLength(entries.length);
    expect(await f.unusedStore.list()).toEqual([]);
  });
});

describe.each(["class", "inherited"] as const)("handoffs v2 keeps a %s journal configuration on reduced routes", (shape) => {
  it.each([["app", "last"], ["app", "none"], ["run", "last"], ["run", "none"]] as const)(
    "%s journal, %s route: the destination's call executes under the host's store and run id", async (scope, mode) => {
      const f = journalHandoffFixture(shape);
      const journalAtRun = scope === "run";
      const first = await f.app(mode, { journalAtRun }).run("A", journalInput, { maxHandoffs: 1, ...(journalAtRun ? { journal: f.journal } : {}) });
      expect(f.counts.effects).toBe(2);
      expect(JSON.parse(String(first.content))).toEqual({ count: 2, agent: "B" });
      const effects = (await f.store.list({ taskId: "handoffs-v2-journal-run", status: "succeeded" })).filter((entry) =>
        typeof entry.input === "object" && entry.input !== null && !Array.isArray(entry.input) && entry.input.name === "effect");
      expect(effects).toHaveLength(2);
      expect(await f.unusedStore.list()).toEqual([]);
    }
  );
});

describe("handoffs v2 journal epochs ignore inherited toJSON", () => {
  it.each(["none", "last"] as const)("%s keeps consecutive reduced hops in separate epochs", async (mode) => {
    const f = journalHandoffFixture();
    const app = f.app(mode, { checkpoint: { nextMode: mode, approved: true, effects: true } });
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    try {
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true, writable: true,
        value: function (this: unknown) {
          return Array.isArray(this) && this[0] === "omega-handoff-journal/v1" ? "collapsed-handoff-epoch" : this;
        }
      });
      await app.run("A", journalInput, { maxHandoffs: 2 });
    } finally {
      // Restore before any assertions: Vitest's own serialization also sees this hook.
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "toJSON");
      else Object.defineProperty(Object.prototype, "toJSON", original);
    }
    const effects = (await f.store.list({ taskId: f.journal.runId, status: "succeeded" })).filter((entry) =>
      typeof entry.input === "object" && entry.input !== null && !Array.isArray(entry.input) && entry.input.name === "effect");
    const reducedEffects = effects.filter((entry) => entry.epochId !== f.journal.epochId);
    expect(f.counts.effects).toBe(3);
    expect(effects).toHaveLength(3);
    expect(reducedEffects).toHaveLength(2);
    expect(new Set(reducedEffects.map((entry) => entry.epochId)).size).toBe(2);
    expect(reducedEffects.map((entry) => entry.result)).toEqual(expect.arrayContaining([
      { count: 2, agent: "B" }, { count: 3, agent: "C" }
    ]));
  });
});

describe("handoffs v2 journal identities across a durable continuation", () => {
  describe.each(["last", "none", "full"] as const)("after a %s route", (mode) => {
    it.each(["full", "last"] as const)("resumes B's own allocation and executes C's identical call on a later %s route", async (nextMode) => {
      const f = journalHandoffFixture();
      let saved: RuntimePendingToolTurn | undefined;
      await expect(f.app(mode, { checkpoint: { nextMode, approved: false, effects: true } }).run("A", journalInput, {
        maxHandoffs: 2,
        onToolApprovalPending: ({ index, messages }) => {
          saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
        }
      })).rejects.toThrow("Approval suspended.");
      expect(saved).toBeDefined();
      expect(f.counts).toEqual({ effects: 2, gates: 0 });
      f.seen.length = 0;
      const resumed = await f.app(mode, { checkpoint: { nextMode, approved: true, effects: true } }).run("B", journalInput, {
        pendingToolTurn: saved!, handoffResume: { chain: ["A"] }, maxHandoffs: 2
      });
      expect(f.counts).toEqual({ effects: 3, gates: 1 });
      expect(f.seen.map((request) => request.agent.id)).toEqual(["B", "C", "C"]);
      const bResult = f.seen[0]?.messages.find((message) => message.role === "tool" && message.toolCallId === "B-effect");
      expect(JSON.parse(String(bResult?.content))).toEqual({ count: 2, agent: "B" });
      expect(resumed.toolResults.find((result) => result.name === "effect")).toMatchObject({ content: { count: 3, agent: "C" } });
      expect(resumed.toolResults.find((result) => result.name === "effect")?.metadata?.replayed).not.toBe(true);
      expect(JSON.parse(String(resumed.content))).toEqual({ count: 3, agent: "C" });
      expect(resumed.metadata?.handoffChain).toEqual(["A", "B", "C"]);
    });
  });
});

describe("handoffs v2 none boundary across a durable continuation", () => {
  it.each(["full", "last"] as const)("does not restore the original request on a later %s route after approval resume", async (nextMode) => {
    const f = journalHandoffFixture();
    let saved: RuntimePendingToolTurn | undefined;
    await expect(f.app("none", { checkpoint: { nextMode, approved: false, effects: false } }).run("A", journalInput, {
      maxHandoffs: 2,
      onToolApprovalPending: ({ index, messages }) => {
        saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
      }
    })).rejects.toThrow("Approval suspended.");
    expect(saved).toBeDefined();
    expect(JSON.stringify(saved!.messages)).not.toContain(journalInput.input);
    f.seen.length = 0;
    const resumed = await f.app("none", { checkpoint: { nextMode, approved: true, effects: false } }).run("B", journalInput, {
      pendingToolTurn: saved!, handoffResume: { chain: ["A"] }, maxHandoffs: 2
    });
    expect(f.seen.map((request) => request.agent.id)).toEqual(["B", "C"]);
    expect(resumed.agentId).toBe("C");
    expect(f.counts).toEqual({ effects: 0, gates: 1 });
    for (const request of f.seen) expect(JSON.stringify(request.messages)).not.toContain(journalInput.input);
    expect(JSON.stringify(resumed.messages)).not.toContain(journalInput.input);
  });
});
