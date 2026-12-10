// Deterministic evidence for the completion audit's confirmation rule: a user reply that declines or asks a question does not
// confirm a proposed action, and a cancel entry of the plan tool clears it. Scripted provider; not a live-provider result.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, completionAuditPlanActionSchema, pendingConfirmedActions,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type ToolDefinition
} from "./index.js";

const MUTATING = ["cancel_order", "refund_order"];
const isMutating = (name: string) => MUTATING.includes(name);
const call = (name: string, args: JsonObject, id: string) => ({ id, name, arguments: args });

/** The assistant names `tool` through the plan tool (answered), then asks the user to confirm. */
function plan(tool: string, id: string, action?: string): Message[] {
  return [
    { role: "assistant", content: "", toolCalls: [call("omega_plan_action", action === undefined ? { tool } : { tool, action }, id)] },
    { role: "tool", name: "omega_plan_action", toolCallId: id, content: "{\"ok\":true}" },
    { role: "assistant", content: "Shall I go ahead? Confirm?" }
  ];
}
const user = (content: Message["content"]): Message => ({ role: "user", content });
const proposed = (...replies: Message["content"][]): Message[] =>
  [user("Please cancel my order."), ...plan("cancel_order", "plan-1"), ...replies.map(user)];
const pending = (messages: readonly Message[]) => pendingConfirmedActions(messages, isMutating);

describe("completion audit: replies that decline or ask do not confirm", () => {
  it("a reply that starts with no does not confirm the proposed action", () => {
    expect(pending(proposed("No, keep my order."))).toEqual([]);
    expect(pending(proposed("no"))).toEqual([]);
    expect(pending(proposed("Nope."))).toEqual([]);
  });

  it("a reply that says do not, stop, wait or cancel does not confirm the proposed action", () => {
    for (const reply of ["Don't do that.", "Do not cancel it.", "Stop.", "Wait, let me check first.", "Hold on.", "Cancel.", "Cancel that."]) {
      expect(pending(proposed(reply)), reply).toEqual([]);
    }
  });

  it("a reply that asks a question does not confirm the proposed action", () => {
    for (const reply of ["How much is the refund?", "Which order is that?", "  Do I get my money back ?  "]) {
      expect(pending(proposed(reply)), reply).toEqual([]);
    }
  });

  it("a declining reply in text parts does not confirm the proposed action", () => {
    expect(pending(proposed([{ type: "text", text: "No." }]))).toEqual([]);
    expect(pending(proposed([{ type: "text", text: "What does that do?" }]))).toEqual([]);
  });

  it("a plain yes still confirms", () => {
    expect(pending(proposed("Yes."))).toEqual(["cancel_order"]);
    expect(pending(proposed("yes"))).toEqual(["cancel_order"]);
    expect(pending(proposed("Yes, go ahead."))).toEqual(["cancel_order"]);
  });

  it("a yes that names the action or adds a question still confirms", () => {
    expect(pending(proposed("Yes, please cancel it."))).toEqual(["cancel_order"]);
    expect(pending(proposed("Please cancel it."))).toEqual(["cancel_order"]);
    expect(pending(proposed("Yes, and can you email me the receipt?"))).toEqual(["cancel_order"]);
  });

  it("a yes after an earlier no confirms", () => {
    expect(pending(proposed("No, wait.", "Actually yes, go ahead."))).toEqual(["cancel_order"]);
  });

  it("a runtime continuation does not confirm, as before", () => {
    const messages = [...proposed(), { role: "user", content: "Continue.", metadata: { runtimeContinuation: "completion_audit" } } as Message];
    expect(pending(messages)).toEqual([]);
  });
});

describe("completion audit: a cancel entry of the plan tool", () => {
  it("the plan tool schema offers an optional action of propose or cancel and requires only the tool", () => {
    const schema = completionAuditPlanActionSchema().inputSchema as JsonObject;
    const properties = schema["properties"] as JsonObject;
    expect(properties["action"]).toMatchObject({ type: "string", enum: ["propose", "cancel"] });
    expect(schema["required"]).toEqual(["tool"]);
  });

  it("a cancel plan action clears the pending tool", () => {
    const messages = [...proposed("Yes."), ...plan("cancel_order", "plan-2", "cancel")];
    expect(pending(messages)).toEqual([]);
  });

  it("a cancel plan action clears only the tool it names", () => {
    const messages = [
      user("Cancel my order and refund me."), ...plan("cancel_order", "plan-1"), ...plan("refund_order", "plan-2"), user("Yes."),
      ...plan("refund_order", "plan-3", "cancel")
    ];
    expect(pending(messages)).toEqual(["cancel_order"]);
  });

  it("a cancel plan action for a tool with nothing pending adds nothing", () => {
    expect(pending([...plan("cancel_order", "plan-1", "cancel"), user("Yes.")])).toEqual([]);
  });

  it("an explicit propose action is a proposal, as a plan call without an action is", () => {
    expect(pending([...plan("cancel_order", "plan-1", "propose"), user("Yes.")])).toEqual(["cancel_order"]);
  });
});

describe("completion audit run: a declining reply does not block the end", () => {
  function fixture(script: readonly ModelResponse[]) {
    const executed: string[] = [];
    const tools = new ToolRegistry({ validateInput: true });
    for (const name of MUTATING) {
      tools.register({
        name, description: "Fixture mutating tool", inputSchema: { type: "object" }, mutating: true,
        annotations: { approval: { mode: "never" } },
        execute: () => { executed.push(name); return { ok: true }; }
      } as ToolDefinition);
    }
    const requests: ModelRequest[] = [];
    const provider = { id: "audit-decline-script", supports: ["text"] as const, async generate(request: ModelRequest) {
      requests.push({ ...request, messages: [...request.messages] });
      return script[Math.min(requests.length - 1, script.length - 1)]!;
    } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(), maxTurns: 8 });
    const spec: AgentSpec = { id: "audit", name: "Audit", instructions: "Do the task", model: provider.id, tools: MUTATING, sandbox: { mode: "none" } };
    const history = [user("Please cancel my order."), ...plan("cancel_order", "plan-1")];
    return { requests, executed, run: (input: string) => runtime.run(spec, { input, sessionId: "audit", history }, { completionAudit: true }) };
  }
  const counters = (out: { metadata?: JsonObject }) => (out.metadata?.["completionAudit"] ?? {}) as Record<string, number>;

  it("a no reply ends the run on its first end attempt, with nothing executed", async () => {
    const f = fixture([{ content: "Understood, I kept your order." }]);
    const out = await f.run("No, keep my order.");
    expect(f.requests).toHaveLength(1);
    expect(f.executed).toEqual([]);
    expect(counters(out)).toEqual({ auditTriggered: 0, auditPendingAtEnd: 0, oneActionDeferrals: 0, completionAuditEvaluations: 1 });
  });

  it("a yes reply still sends the end back once while the action has not run", async () => {
    const f = fixture([{ content: "Done." }, { content: "Done." }]);
    const out = await f.run("Yes, go ahead.");
    expect(f.requests).toHaveLength(2);
    expect(counters(out)).toEqual({ auditTriggered: 1, auditPendingAtEnd: 1, oneActionDeferrals: 0, completionAuditEvaluations: 2 });
  });
});

describe("completion audit: reply forms around the decline openings", () => {
  it("no problem, no worries and don't worry confirm", () => {
    for (const reply of ["No problem, go ahead.", "No worries, do it.", "Don't worry, go ahead."]) {
      expect(pending(proposed(reply)), reply).toEqual(["cancel_order"]);
    }
  });

  it("a decline after leading quotes or symbols does not confirm", () => {
    for (const reply of ["\"No\"", "👎 no", "...no, thanks", "— stop"]) {
      expect(pending(proposed(reply)), reply).toEqual([]);
    }
  });

  it("a question followed by more punctuation or a symbol does not confirm", () => {
    for (const reply of ["Why?!", "Why? 🙂", "What does it cost? :)"]) {
      expect(pending(proposed(reply)), reply).toEqual([]);
    }
  });

  it("words that only start like a decline confirm", () => {
    for (const reply of ["Nothing else, go ahead.", "Notify me when it is done, and go ahead.", "Stopping by later, but yes."]) {
      expect(pending(proposed(reply)), reply).toEqual(["cancel_order"]);
    }
  });
});
