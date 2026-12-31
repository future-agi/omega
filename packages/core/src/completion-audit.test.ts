// Deterministic scripted-provider evidence for the zero-LLM completion audit; not a live-provider result.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { SCRUB_FIELDS, scrubFields } from "./completion-audit-scrub.fixture.js";

const done: ModelResponse = { content: "Done." };
const call = (name: string, args: JsonObject = {}, id = `${name}-1`) => ({ id, name, arguments: args });
const turn = (...toolCalls: ReturnType<typeof call>[]): ModelResponse => ({ content: "", toolCalls });
const MUTATING = ["cancel_order", "refund_order"];

function fixture(script: readonly ModelResponse[], opts: { executed?: string[]; maxTurns?: number } = {}) {
  const executed = opts.executed ?? [];
  const tools = new ToolRegistry({ validateInput: true });
  for (const name of MUTATING) {
    tools.register({
      name, description: "Fixture mutating tool", inputSchema: { type: "object" }, mutating: true,
      annotations: { approval: { mode: "never" } },
      execute: () => { executed.push(name); return { ok: true }; }
    } as ToolDefinition);
  }
  const trace = new InMemoryTraceSink(), requests: ModelRequest[] = [];
  const provider = { id: "audit-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    return script[Math.min(requests.length - 1, script.length - 1)]!;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, maxTurns: opts.maxTurns ?? 8 });
  const spec: AgentSpec = { id: "audit", name: "Audit", instructions: "Do the task", model: provider.id,
    tools: MUTATING, sandbox: { mode: "none" } };
  return {
    requests, trace, executed,
    events: () => trace.events.filter((e) => e.kind === "model.completion_audit"),
    run: (options: OmegaRuntimeRunOptions = { completionAudit: true }, history: Message[] = enumerated()) =>
      runtime.run(spec, { input: "Yes, go ahead.", sessionId: "audit", history }, options)
  };
}
/** An earlier turn: the user asked, the assistant named cancel_order through the plan tool and stopped. */
function enumerated(tool = "cancel_order"): Message[] {
  return [
    { role: "user", content: "Please cancel my order." },
    { role: "assistant", content: "", toolCalls: [call("omega_plan_action", { tool }, "plan-1")] },
    { role: "tool", name: "omega_plan_action", toolCallId: "plan-1", content: "{\"ok\":true}" },
    { role: "assistant", content: "I will cancel it. Confirm?" }
  ];
}
const continuations = (messages: readonly Message[]) =>
  messages.filter((m) => m.role === "user" && m.metadata?.["runtimeContinuation"] === "completion_audit");
const counters = (out: { metadata?: JsonObject }) => (out.metadata?.["completionAudit"] ?? {}) as Record<string, number>;

describe("completion audit (option)", () => {
  it("RED1: enumerated and confirmed but never executed blocks the end once with a fixed note", async () => {
    const f = fixture([done, turn(call("cancel_order")), done]);
    const out = await f.run();
    expect(continuations(f.requests[1]!.messages)).toHaveLength(1);
    expect(continuations(f.requests[1]!.messages)[0]!.content)
      .toBe("A confirmed action is still pending: cancel_order. Execute it or tell the user why not.");
    expect(counters(out)["auditTriggered"]).toBe(1);
    expect(f.executed).toEqual(["cancel_order"]);
    expect(counters(out)["auditPendingAtEnd"]).toBe(0);
  });

  it("RED2: an executed action is not blocked", async () => {
    const f = fixture([turn(call("cancel_order")), done]);
    const out = await f.run();
    expect(f.requests).toHaveLength(2);
    expect(continuations(f.requests[1]!.messages)).toHaveLength(0);
    expect(counters(out)).toEqual({ auditTriggered: 0, auditPendingAtEnd: 0, oneActionDeferrals: 0, completionAuditEvaluations: 1 });
  });

  it("RED3: a second end attempt after the note is allowed and counted", async () => {
    const f = fixture([done, done]);
    const out = await f.run();
    expect(f.requests).toHaveLength(2);
    expect(f.executed).toEqual([]);
    expect(counters(out)).toEqual({ auditTriggered: 1, auditPendingAtEnd: 1, oneActionDeferrals: 0, completionAuditEvaluations: 2 });
  });

  it("a history with no plan call has nothing pending", async () => {
    const f = fixture([done]);
    const out = await f.run({ completionAudit: true }, [{ role: "user", content: "Please cancel my order." }]);
    expect(f.requests).toHaveLength(1);
    expect(counters(out)["auditTriggered"]).toBe(0);
  });

  it("an unconfirmed plan made in this run does not block the end", async () => {
    const f = fixture([turn(call("omega_plan_action", { tool: "cancel_order" })), done]);
    const out = await f.run({ completionAudit: true }, []);
    expect(f.requests).toHaveLength(2);
    expect(counters(out)["auditTriggered"]).toBe(0);
    expect(f.executed).toEqual([]);
  });

  it("RED4: two mutating calls in one turn defer the second", async () => {
    const f = fixture([turn(call("cancel_order"), call("refund_order")), done]);
    const out = await f.run({ completionAudit: true }, []);
    expect(f.executed).toEqual(["cancel_order"]);
    expect(counters(out)["oneActionDeferrals"]).toBe(1);
    const deferred = f.requests[1]!.messages.find((m) => m.role === "tool" && m.toolCallId === "refund_order-1")!;
    expect(deferred.content).toContain("only one state-changing action runs per turn");
  });

  it("a deferred call does not count as executed", async () => {
    const f = fixture([turn(call("omega_plan_action", { tool: "refund_order" })), turn(call("cancel_order"), call("refund_order")), done, done]);
    const out = await f.run({ completionAudit: true }, []);
    expect(counters(out)["oneActionDeferrals"]).toBe(1);
    // The plan was never confirmed by a later user turn, so nothing is pending and the run ends.
    expect(counters(out)["auditTriggered"]).toBe(0);
  });

  it("RED5: option off is unchanged: no plan tool, no audit, no counters", async () => {
    const f = fixture([done]);
    // The history's plan names cancel_order and the user confirmed, so the default action follow-through would send the
    // answer back once; it is turned off here to isolate the audit.
    const out = await f.run({ actionFollowThrough: false });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.tools.map((t) => t.name)).toEqual(MUTATING);
    expect(out.metadata?.["completionAudit"]).toBeUndefined();
    expect(f.events()).toHaveLength(0);
    const off = fixture([turn(call("cancel_order"), call("refund_order")), done]);
    await off.run({}, []);
    expect(off.executed).toEqual(["cancel_order", "refund_order"]);
    const on = fixture([done]);
    await on.run();
    expect(on.requests[0]!.tools.map((t) => t.name)).toEqual([...MUTATING, "omega_plan_action"]);
  });

  it("RED6: events carry exactly turn, tool and reason, with no content-like key", async () => {
    const f = fixture([done, done]);
    await f.run();
    const events = f.events();
    expect(events.map((e) => (e.data as JsonObject)["reason"])).toEqual(["pending_confirmed_action", "pending_at_end"]);
    for (const e of events) {
      expect(Object.keys(e.data as JsonObject).sort()).toEqual(["reason", "tool", "turn"]);
      for (const key of Object.keys(e.data as JsonObject)) expect(key).not.toMatch(/value|text|message|content/i);
    }
  });

  it("a non-boolean option throws", async () => {
    const f = fixture([done]);
    await expect(f.run({ completionAudit: "yes" } as unknown as OmegaRuntimeRunOptions)).rejects.toThrow("completionAudit must be a boolean");
  });
});

// Captured from the same scripted run, option off, before the evaluation counter existed;
// the volatile fields are blanked by name with SCRUB_FIELDS.
const OFF_METADATA_JSON =
  "{\"terminalOutcome\":\"completed_with_output\",\"contextPack\":{\"query\":\"Yes, go ahead.\",\"version\":{\"id\":\"<scrubbed>\",\"fingerprint\":\"<scrubbed>\",\"generatedAt\":\"<scrubbed>\",\"query\":\"Yes, go ahead.\",\"tokenBudget\":\"unbounded\",\"totalEstimatedTokens\":0,\"omitted\":0,\"refs\":[]},\"generatedAt\":\"<scrubbed>\",\"totalEstimatedTokens\":0,\"tokenBudget\":\"unbounded\",\"omitted\":0,\"retrieval\":{\"entries\":0,\"entriesWithSignals\":0,\"modes\":{}},\"blocks\":[],\"entries\":[]},\"contextVersion\":{\"id\":\"<scrubbed>\",\"contextVersionId\":\"ctxv_1d9ba9cf\",\"fingerprint\":\"<scrubbed>\",\"source\":\"runtime\",\"capturedAt\":\"<scrubbed>\",\"agentId\":\"audit\",\"agentName\":\"Audit\",\"runId\":\"<scrubbed>\",\"traceId\":\"<scrubbed>\",\"sessionId\":\"audit\",\"totalEstimatedTokens\":0,\"tokenBudget\":\"unbounded\",\"omitted\":0,\"refs\":0,\"blocks\":0,\"entries\":0,\"rendered\":false}}";
describe("completion audit evaluation counter", () => {
  it("R1: a clean run that ends normally counts its evaluation and no firing", async () => {
    const f = fixture([done]);
    const out = await f.run({ completionAudit: true }, []);
    const c = counters(out);
    expect(c["completionAuditEvaluations"]).toBeGreaterThan(0);
    expect(c["auditTriggered"]).toBe(0);
    expect(c["auditPendingAtEnd"]).toBe(0);
    expect(c["oneActionDeferrals"]).toBe(0);
  });

  it("R2: a run whose first end is blocked once counts both end attempts", async () => {
    const f = fixture([done, turn(call("cancel_order")), done]);
    const out = await f.run();
    expect(counters(out)["auditTriggered"]).toBe(1);
    expect(counters(out)["completionAuditEvaluations"]).toBe(2);
  });

  it("R3: the counter key set is exact and every value is a non-negative integer", async () => {
    const expected = ["auditPendingAtEnd", "auditTriggered", "completionAuditEvaluations", "oneActionDeferrals"];
    for (const f of [fixture([done]), fixture([done, done])]) {
      const c = counters(await f.run());
      expect(Object.keys(c).sort()).toEqual(expected);
      for (const [key, value] of Object.entries(c)) {
        expect(Number.isInteger(value) && value >= 0).toBe(true);
        expect(key).not.toMatch(/value|text|message|content|argument|user/i);
      }
    }
  });

  it("R4: option off has no completion-audit block and a fixed serialisation", async () => {
    const f = fixture([turn(call("cancel_order")), done]);
    const out = await f.run({}, []);
    expect(out.metadata?.["completionAudit"]).toBeUndefined();
    expect(JSON.stringify(out.metadata ?? null)).not.toMatch(/completionAudit/i);
    expect(scrubFields(out.metadata ?? null, SCRUB_FIELDS)).toBe(OFF_METADATA_JSON);
  });
});
