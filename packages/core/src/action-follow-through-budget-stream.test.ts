// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type Message, type ModelRequest, type ModelStreamEvent, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { estimateHardRequestInputTokens } from "./spend-budget.js";
import { functionModel, type ScriptedReply } from "./testing/scripted-model.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";
const CONTINUED = "model.action_follow_through.continued";

const asked: Message[] = [
  { role: "user", content: "Please change the record." },
  { role: "assistant", content: "I found the record. Shall I run update_record on it?" }
];

type Respond = (call: number, request: ModelRequest) => ScriptedReply | string;
type StreamRecord = { readonly kind: string; readonly provisional: boolean };

function fixture(respond: Respond, runtimeOptions: Record<string, unknown> = {}, providerFields: Record<string, unknown> = {}) {
  const updates: unknown[] = [];
  const registry = new ToolRegistry({ validateInput: true });
  const update: ToolDefinition = {
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
    execute: (args) => { updates.push(args); return { updated: true }; }, annotations: { approval: { mode: "never" } }
  };
  registry.register({
    name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" },
    execute: () => ({ found: true }), annotations: { readOnly: true, approval: { mode: "never" } }
  });
  registry.register(update);
  const model = functionModel({ id: "scripted-budget", respond: (request, { call }) => respond(call, request), ...providerFields });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: registry, trace, maxTurns: 8, ...runtimeOptions
  } as ConstructorParameters<typeof OmegaRuntime>[0]);
  const spec: AgentSpec = {
    id: "budget", name: "Records", instructions: "Help with records.", model: model.id,
    tools: registry.list().map((tool) => tool.name), sandbox: { mode: "none" }
  };
  const stream: StreamRecord[] = [];
  return {
    model, updates, stream,
    run: (options: Record<string, unknown>) =>
      runtime.run(spec, { input: "Yes, go ahead.", history: asked, sessionId: "budget" }, {
        ...options,
        onModelStreamEvent: (event: ModelStreamEvent, context: { provisional?: boolean }) => {
          stream.push({ kind: event.kind, provisional: context.provisional === true });
        }
      } as OmegaRuntimeRunOptions),
    events: () => trace.events.filter((event) => event.kind === (CONTINUED as string)),
    noteSeen: () => model.requests.some((r) => r.messages.some((m) => m.content === NOTE))
  };
}

const call = (name: string) => ({ content: "", toolCalls: [{ id: `${name}-1`, name, arguments: {} }] });
const script: Respond = (n) => n === 1 ? "It is updated." : n === 2 ? call("update_record") : "Updated.";

type Outcome = { ok: { content: string; stopReason?: unknown; actionFollowThrough?: unknown } } | { err: string };
async function settle(p: Promise<unknown>): Promise<Outcome> {
  try {
    const out = (await p) as { content: string; stopReason?: unknown; actionFollowThrough?: unknown };
    return { ok: { content: out.content, stopReason: out.stopReason, actionFollowThrough: out.actionFollowThrough } };
  } catch (error) {
    const e = error as { code?: string; name?: string };
    return { err: e.code ?? e.name ?? "unknown" };
  }
}

const ON = { actionFollowThrough: { maxContinuations: 1 } };
const OFF = { actionFollowThrough: false };

async function observe(respond: Respond, flag: Record<string, unknown>, runtimeOptions: Record<string, unknown> = {}, providerFields: Record<string, unknown> = {}) {
  const f = fixture(respond, runtimeOptions, providerFields);
  const outcome = await settle(f.run(flag));
  return { f, outcome, updates: f.updates.length, events: f.events().length, noteSeen: f.noteSeen(), stream: f.stream };
}

/** A priced scripted model that honors a hard budget: its input estimate is what the ledger reserves against. */
const OUTPUT_TOKENS = 1;
function budgetedProviderFields(estimates: number[]) {
  return {
    honorsMaxOutputTokens: true,
    billing: "free",
    hardBudget: {
      estimateInputTokens: (request: ModelRequest) => {
        const estimate = estimateHardRequestInputTokens(request.messages, request.tools);
        estimates.push(estimate);
        return estimate;
      }
    }
  };
}
const usageFor = (estimates: number[]) => ({ inputTokens: estimates.at(-1) ?? 1, outputTokens: OUTPUT_TOKENS, totalTokens: (estimates.at(-1) ?? 1) + OUTPUT_TOKENS });

/** Sizes the token budget from a probe: call 1 fits, spend after it is under the limit, one more call does not. */
async function sizedBudget(room: number): Promise<{ maxRunTokens: number; reserveOutputTokens: number }> {
  const estimates: number[] = [];
  const probe: Respond = () => ({ content: "It is updated.", usage: usageFor(estimates) });
  const f = fixture(probe, { spendBudget: { maxRunTokens: 1_000_000, reserveOutputTokens: 1 } }, budgetedProviderFields(estimates));
  await f.run(OFF);
  const first = estimates[0]!;
  const sent = f.model.requests[0]!;
  const next = estimateHardRequestInputTokens(
    [...sent.messages, { role: "assistant", content: "It is updated." }, { role: "user", content: NOTE }], sent.tools
  );
  // After call 1 the ledger holds `first + OUTPUT_TOKENS`; one more call needs `next` input plus one output token.
  return { maxRunTokens: first + OUTPUT_TOKENS + next + room, reserveOutputTokens: 1 };
}

async function budgetRuns(room: number) {
  const budget = await sizedBudget(room);
  const runs = [];
  for (const flag of [OFF, ON]) {
    const estimates: number[] = [];
    const respond: Respond = (n, request) => {
      estimates.push(estimateHardRequestInputTokens(request.messages, request.tools));
      return n === 1 ? { content: "It is updated.", usage: usageFor(estimates) } : n === 2 ? call("update_record") : "Updated.";
    };
    runs.push(await observe(respond, flag, { spendBudget: budget }, budgetedProviderFields([])));
  }
  return { off: runs[0]!, on: runs[1]!, budget };
}

describe("actionFollowThrough and the spend budget", () => {
  it("SPEND_BUDGET_LEAVES_NO_ROOM", async () => {
    // Room 0: the ledger would refuse one more call, though the limit is not reached after call 1.
    const r = await budgetRuns(0);
    expect(r.off.outcome).toEqual({ ok: { content: "It is updated.", stopReason: undefined, actionFollowThrough: undefined } });
    expect(r.off.f.model.calls).toBe(1);
    expect(r.on.events).toBe(0);
    expect(r.on.noteSeen).toBe(false);
    expect(r.on.outcome).toEqual(r.off.outcome);
    expect(r.on.f.model.calls).toBe(1);
  });

  it("SPEND_ROOM_LEFT_STILL_SENDS_BACK", async () => {
    // A USD-only cap on a declared free route has room for both calls regardless of the write result's size.
    const r = await observe(script, ON, { spendBudget: { maxRunUsd: 1 } }, budgetedProviderFields([]));
    expect(r.events).toBe(1);
    expect(r.noteSeen).toBe(true);
    expect(r.updates).toBe(1);
    expect(r.outcome).toMatchObject({ ok: { content: "Updated." } });
  });
});

describe("actionFollowThrough provisional streaming", () => {
  const streaming = { stream: true };

  it("PROVISIONAL_POSITIVE", async () => {
    const r = await observe(script, ON, {}, streaming);
    expect(r.events).toBe(1);
    expect(r.stream.filter((event) => event.provisional).length).toBeGreaterThanOrEqual(1);
    expect(r.stream.some((event) => event.kind === "model.stream.retracted")).toBe(true);
  });

  it("NO_PROVISIONAL_OFF", async () => {
    const r = await observe(script, OFF, {}, streaming);
    expect(r.stream.length).toBeGreaterThan(0);
    expect(r.stream.filter((event) => event.provisional)).toHaveLength(0);
  });

  it("NO_PROVISIONAL_CALL_CAP", async () => {
    const off = await observe(script, OFF, { maxModelCalls: 1 }, streaming);
    const on = await observe(script, ON, { maxModelCalls: 1 }, streaming);
    expect(on.stream.filter((event) => event.provisional)).toHaveLength(0);
    expect(on.stream).toEqual(off.stream);
    expect(on.outcome).toEqual(off.outcome);
  });

  it("NO_PROVISIONAL_FINISH_CAP", async () => {
    const options = { maxModelCalls: 2, onModelCallLimit: "finish" };
    const off = await observe(script, OFF, options, streaming);
    const on = await observe(script, ON, options, streaming);
    expect(on.stream.filter((event) => event.provisional)).toHaveLength(0);
    expect(on.stream).toEqual(off.stream);
    expect(on.outcome).toEqual(off.outcome);
  });

  it("DECLINE_STREAM_STANDS", async () => {
    const declined: Respond = () => ({
      content: "I cannot help with that.",
      decline: { kind: "classifier_refusal", providerReason: "refusal" }
    });
    const off = await observe(declined, OFF, {}, streaming);
    const on = await observe(declined, ON, {}, streaming);
    expect(on.stream.some((event) => event.kind === "model.stream.retracted")).toBe(false);
    expect(on.events).toBe(0);
    expect(on.outcome).toEqual(off.outcome);
  });
});

describe("actionFollowThrough option validation", () => {
  it("NULL_OPTION_TYPE_ERROR", async () => {
    const f = fixture(script);
    await expect(f.run({ actionFollowThrough: null })).rejects.toThrow(TypeError);
    await expect(fixture(script).run({ actionFollowThrough: null })).rejects.toThrow("actionFollowThrough must be an object or false");
    expect(f.model.calls).toBe(0);
  });
});
