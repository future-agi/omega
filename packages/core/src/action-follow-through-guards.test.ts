// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type Message, type ModelRequest, type RuntimeMiddleware, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { functionModel, type ScriptedReply } from "./testing/scripted-model.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";

const asked: Message[] = [
  { role: "user", content: "Please change the record." },
  { role: "assistant", content: "I found the record. Shall I run update_record on it?" }
];

function fixture(respond: (call: number, request: ModelRequest) => ScriptedReply | string, runtimeOptions: Record<string, unknown> = {}) {
  const updates: unknown[] = [];
  const registry = new ToolRegistry({ validateInput: true });
  const lookup: ToolDefinition = {
    name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" },
    execute: () => ({ found: true }), annotations: { readOnly: true, approval: { mode: "never" } }
  };
  const update: ToolDefinition = {
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
    execute: (args) => { updates.push(args); return { updated: true }; }, annotations: { approval: { mode: "never" } }
  };
  registry.register(lookup);
  registry.register(update);
  const model = functionModel({ id: "scripted-aft", respond: (request, { call }) => respond(call, request) });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: registry, trace, maxTurns: 8, ...runtimeOptions
  } as ConstructorParameters<typeof OmegaRuntime>[0]);
  const spec: AgentSpec = {
    id: "aft", name: "Records", instructions: "Help with records.", model: model.id,
    tools: registry.list().map((tool) => tool.name), sandbox: { mode: "none" }
  };
  return {
    model, updates,
    run: (options: Record<string, unknown>) =>
      runtime.run(spec, { input: "Yes, go ahead.", history: asked, sessionId: "aft" }, options as OmegaRuntimeRunOptions),
    events: () => trace.events.filter((event) => event.kind === ("model.action_follow_through.continued" as string))
  };
}

const call = (name: string) => ({ content: "", toolCalls: [{ id: `${name}-1`, name, arguments: {} }] });
const script = (n: number) => n === 1 ? "It is updated." : n === 2 ? call("update_record") : "Updated.";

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

/** Runs the same scenario with the option on and off; `setup` builds the per-run state (clock, signal). */
async function both(
  respond: (state: { t: number; abort: () => void }) => (call: number) => ScriptedReply | string,
  runtimeOptions: Record<string, unknown>,
  runOptions: (state: { clock: () => number; signal: AbortSignal }) => Record<string, unknown> = () => ({})
) {
  const results = [];
  for (const flag of [OFF, ON]) {
    const controller = new AbortController();
    const state = { t: 0, abort: () => controller.abort() };
    const f = fixture((call) => respond(state)(call), runtimeOptions);
    const outcome = await settle(f.run({ ...flag, ...runOptions({ clock: () => state.t, signal: controller.signal }) }));
    results.push({
      outcome, calls: f.model.calls, updates: f.updates, events: f.events().length,
      noteSeen: f.model.requests.some((r) => r.messages.some((m) => m.content === NOTE))
    });
  }
  return { off: results[0]!, on: results[1]! };
}

function expectNoSendBack(r: Awaited<ReturnType<typeof both>>) {
  expect(r.on.events).toBe(0);
  expect(r.on.noteSeen).toBe(false);
  expect(r.on.calls).toBe(r.off.calls);
  expect(r.on.outcome).toEqual(r.off.outcome);
  expect(r.on.updates).toEqual(r.off.updates);
}

describe("actionFollowThrough send-back guards", () => {
  it("CALL_CAP_LEAVES_NO_ROOM", async () => {
    const r = await both(() => () => "It is updated.", { maxModelCalls: 1 });
    expectNoSendBack(r);
    expect(r.on.outcome).toEqual({ ok: { content: "It is updated.", stopReason: undefined, actionFollowThrough: undefined } });
    expect(r.on.calls).toBe(1);
  });

  it("CALL_CAP_FINISH_NEEDS_TWO", async () => {
    const r = await both(() => script, { maxModelCalls: 2, onModelCallLimit: "finish" });
    expectNoSendBack(r);
    expect(r.off.calls).toBe(1);
    expect(r.off.updates).toHaveLength(0);
    expect((r.off.outcome as { ok: { stopReason?: unknown } }).ok.stopReason).toBeUndefined();
  });

  it("DEADLINE_LEAVES_NO_ROOM", async () => {
    // The run deadline has passed by the time the answer arrives: no send-back.
    const r = await both(
      (s) => () => { s.t = 60_500; return "It is updated."; },
      {},
      ({ clock }) => ({ deadline: { inMs: 60_000, now: clock } })
    );
    expectNoSendBack(r);
    expect(r.on.calls).toBe(1);
  });

  it("DEADLINE_PASSED_IS_NOT_SENT_BACK", async () => {
    const r = await both(
      (s) => () => { s.t = 61_000; return "It is updated."; },
      {},
      ({ clock }) => ({ deadline: { inMs: 60_000, now: clock } })
    );
    expectNoSendBack(r);
    expect(r.on.calls).toBe(1);
  });

  it("JUMPED_TOOL_CALLS_ARE_NOT_SENT_BACK", async () => {
    // afterModel jumps the first response's tool call back to the model; the call does not run, but the model did call a tool.
    const jumper: RuntimeMiddleware = {
      name: "jumper",
      afterModel: (response) => ((response.toolCalls?.length ?? 0) > 0 ? { jumpTo: "model" } : undefined)
    };
    const respond = () => (n: number) => n === 1 ? call("update_record") : n === 2 ? "It is updated." : "Updated.";
    const r = await both(respond, { middleware: [jumper] });
    expectNoSendBack(r);
    expect(r.on.updates).toHaveLength(0);
    expect(r.on.calls).toBe(2);
  });

  it("ABORTED_RUN_IS_NOT_SENT_BACK", async () => {
    const r = await both((s) => () => { s.abort(); return "It is updated."; }, {}, ({ signal }) => ({ signal }));
    expectNoSendBack(r);
  });

  it.each([["true", true], ["a string", "x"], ["a number", 1], ["an array", []]])("OPTION_MUST_BE_OBJECT_OR_FALSE: %s", async (_label, value) => {
    const f = fixture(script);
    await expect(f.run({ actionFollowThrough: value })).rejects.toThrow(TypeError);
    await expect(fixture(script).run({ actionFollowThrough: value })).rejects.toThrow("actionFollowThrough must be an object or false");
    expect(f.model.calls).toBe(0);
  });

  it("ROOM_LEFT_STILL_SENDS_BACK", async () => {
    const f = fixture(script, { maxModelCalls: 3 });
    const output = await f.run(ON);
    expect(f.events()).toHaveLength(1);
    expect(f.updates).toHaveLength(1);
    expect(f.model.calls).toBe(3);
    expect(output.content).toBe("Updated.");
  });

  it("FINISH_ROOM_LEFT_STILL_SENDS_BACK", async () => {
    const f = fixture(script, { maxModelCalls: 3, onModelCallLimit: "finish" });
    const output = await f.run(ON);
    expect(f.events()).toHaveLength(1);
    expect(f.updates).toHaveLength(1);
    expect(f.model.calls).toBe(3);
    expect(output.content).toBe("Updated.");
  });
});
