// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
// The follow-through and the completion audit: one send-back in a run, the audit's end kept.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type JsonObject, type Message, type RunOutput, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { functionModel, type ScriptedReply } from "./testing/scripted-model.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";

function fixture(respond: (call: number) => ScriptedReply | string, opts: { mutating?: boolean } = {}) {
  const updates: unknown[] = [];
  const registry = new ToolRegistry({ validateInput: true });
  registry.register({
    name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" },
    execute: () => ({ found: true }), annotations: { readOnly: true, approval: { mode: "never" } }
  });
  registry.register({
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" },
    ...(opts.mutating === false ? {} : { mutating: true }),
    execute: (args) => { updates.push(args); return { updated: true }; }, annotations: { approval: { mode: "never" } }
  } as ToolDefinition);
  const model = functionModel({ id: "scripted-aft-proposal", respond: (_request, { call }) => respond(call) });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: registry, trace, maxTurns: 8 });
  const spec: AgentSpec = {
    id: "aft", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["lookup_record", "update_record"], sandbox: { mode: "none" }
  };
  return {
    model, updates, trace,
    run: (history: Message[], reply: string, options: OmegaRuntimeRunOptions = {}) =>
      runtime.run(spec, { input: reply, history, sessionId: "aft" }, options),
    followThroughEvents: () => trace.events.filter((event) => event.kind === "model.action_follow_through.continued"),
    auditReasons: () => trace.events.filter((event) => event.kind === "model.completion_audit").map((event) => (event.data as JsonObject)["reason"])
  };
}

const asking = (question: string): Message[] => [
  { role: "user", content: "Please change record 7." },
  { role: "assistant", content: question }
];
/** The assistant named update_record through the plan tool, then asked; the question itself names no tool. */
const planned = (): Message[] => [
  { role: "user", content: "Please change record 7." },
  { role: "assistant", content: "", toolCalls: [{ id: "plan-1", name: "omega_plan_action", arguments: { tool: "update_record" } }] },
  { role: "tool", name: "omega_plan_action", toolCallId: "plan-1", content: "{\"ok\":true}" },
  { role: "assistant", content: "I will change record 7. Confirm?" }
];
const sentNotes = (f: ReturnType<typeof fixture>) =>
  f.model.requests.at(-1)!.messages.filter((m) => m.role === "user" && m.content === NOTE);
const continuations = (messages: readonly Message[]) =>
  messages.filter((m) => m.role === "user" && m.metadata?.["runtimeContinuation"] !== undefined);
const audit = (out: RunOutput) => (out.metadata?.["completionAudit"] ?? {}) as Record<string, number>;

describe("actionFollowThrough with the completion audit (P2-1)", () => {
  it("P2_1_AUDIT_PENDING_ONE_SEND_BACK_TOTAL", async () => {
    const f = fixture((n) => `Answer ${n}.`);
    const out = await f.run(planned(), "Yes, go ahead.", { completionAudit: true });
    // The audit's send-back is the only one; its second attempt ends the run.
    expect(f.model.calls).toBe(2);
    expect(continuations(f.model.requests.at(-1)!.messages).map((m) => m.metadata?.["runtimeContinuation"])).toEqual(["completion_audit"]);
    expect(sentNotes(f)).toHaveLength(0);
    expect(f.followThroughEvents()).toHaveLength(0);
    expect("actionFollowThrough" in out).toBe(false);
    expect(audit(out)).toMatchObject({ auditTriggered: 1, auditPendingAtEnd: 1 });
    expect(f.auditReasons()).toEqual(["pending_confirmed_action", "pending_at_end"]);
    expect(f.updates).toHaveLength(0);
  });

  it("P2_1_AUDIT_END_KEPT_AS_WITH_FOLLOW_THROUGH_OFF", async () => {
    const on = fixture((n) => `Answer ${n}.`);
    const off = fixture((n) => `Answer ${n}.`);
    const withDefault = await on.run(planned(), "Yes, go ahead.", { completionAudit: true });
    const withOff = await off.run(planned(), "Yes, go ahead.", { completionAudit: true, actionFollowThrough: false });
    expect(withDefault.content).toBe("Answer 2.");
    expect(withDefault.content).toBe(withOff.content);
    expect(withDefault.stopReason).toBe(withOff.stopReason);
    expect(audit(withDefault)).toEqual(audit(withOff));
    expect(on.auditReasons()).toEqual(off.auditReasons());
  });

  it("P2_1_NO_AUDIT_PENDING_FOLLOW_THROUGH_STILL_SENDS_BACK", async () => {
    // The audit is on but nothing is pending (no plan call); the question names update_record, so the follow-through applies.
    const f = fixture((n) => n === 1 ? "It is updated." : n === 2 ? { content: "", toolCalls: [{ id: "u1", name: "update_record", arguments: {} }] } : "Updated.");
    const out = await f.run(asking("Shall I run update_record on record 7?"), "Yes.", { completionAudit: true });
    expect(f.followThroughEvents()).toHaveLength(1);
    expect(f.updates).toHaveLength(1);
    expect(out.content).toBe("Updated.");
  });
});

