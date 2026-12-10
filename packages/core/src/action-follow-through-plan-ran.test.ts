// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
// The plan path: an `omega_plan_action` frame counts only for a tool that did not run after it.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type Message, type ToolDefinition
} from "./index.js";
import { actionFollowThroughProposal } from "./action-follow-through.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { functionModel, type ScriptedReply } from "./testing/scripted-model.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";

function fixture(respond: (call: number) => ScriptedReply | string) {
  const updates: unknown[] = [];
  const registry = new ToolRegistry({ validateInput: true });
  registry.register({
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
    execute: (args) => { updates.push(args); return { updated: true }; }, annotations: { approval: { mode: "never" } }
  } as ToolDefinition);
  const model = functionModel({ id: "scripted-aft-plan-ran", respond: (_request, { call }) => respond(call) });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: registry, trace, maxTurns: 8 });
  const spec: AgentSpec = {
    id: "aft-plan", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["update_record"], sandbox: { mode: "none" }
  };
  return {
    model, updates,
    run: (input: string, history: Message[], options: OmegaRuntimeRunOptions = {}) =>
      runtime.run(spec, { input, history, sessionId: "aft-plan" }, options),
    continued: () => trace.events.filter((event) => event.kind === "model.action_follow_through.continued").length,
    noteSent: () => model.requests.some((request) => request.messages.some((m) => m.role === "user" && m.content === NOTE))
  };
}

const plan = (id = "plan-1"): ScriptedReply => ({ content: "", toolCalls: [{ id, name: "omega_plan_action", arguments: { tool: "update_record" } }] });
const update = (id = "u1"): ScriptedReply => ({ content: "", toolCalls: [{ id, name: "update_record", arguments: { id: 7 } }] });

describe("actionFollowThrough plan path after the planned tool ran (B-1)", () => {
  it("B1_PLANNED_TOOL_THAT_RAN_IS_NOT_SENT_BACK_ACROSS_RUNS", async () => {
    // Run 1: plan update_record, run it (write 1), then report and ask an open question.
    const first = fixture((n) => n === 1 ? plan() : n === 2 ? update() : "I updated record 7. Anything else?");
    const out1 = await first.run("Please change record 7.", [], { completionAudit: true });
    expect(out1.content).toBe("I updated record 7. Anything else?");
    expect(first.updates).toHaveLength(1);
    const transcript: Message[] = [
      ...first.model.requests.at(-1)!.messages.filter((m) => m.role !== "system"),
      { role: "assistant", content: out1.content }
    ];
    expect(transcript.some((m) => m.toolCalls?.some((c) => c.name === "update_record"))).toBe(true);

    // Run 2: the user answers the open question; a note would draw a second update_record.
    const second = fixture((n) => n === 1 ? "Glad to help." : n === 2 ? update("u2") : "Updated again.");
    const out2 = await second.run("Yes, thanks.", transcript);
    expect(second.model.calls).toBe(1);
    expect(second.continued()).toBe(0);
    expect(second.noteSent()).toBe(false);
    expect("actionFollowThrough" in out2).toBe(false);
    expect(second.updates).toHaveLength(0);
    expect(out2.content).toBe("Glad to help.");
  });

  it("B1_PLANNED_TOOL_WITHOUT_A_LATER_RUN_STILL_SENDS_BACK", async () => {
    const history: Message[] = [
      { role: "user", content: "Please change record 7." },
      { role: "assistant", content: "", toolCalls: [{ id: "plan-1", name: "omega_plan_action", arguments: { tool: "update_record" } }] },
      { role: "tool", name: "omega_plan_action", toolCallId: "plan-1", content: "{\"ok\":true}" },
      { role: "assistant", content: "I will change record 7. Confirm?" }
    ];
    const f = fixture((n) => n === 1 ? "Sure." : n === 2 ? update() : "Updated.");
    const out = await f.run("Yes, go ahead.", history);
    expect(f.model.calls).toBe(3);
    expect(f.continued()).toBe(1);
    expect(f.noteSent()).toBe(true);
    expect(f.updates).toHaveLength(1);
    expect(out.content).toBe("Updated.");
  });

  it("B1_PROPOSAL_UNIT_ROWS", () => {
    const planFrame = (id: string, tool: string): Message =>
      ({ role: "assistant", content: "", toolCalls: [{ id, name: "omega_plan_action", arguments: { tool } }] });
    const planResult = (id: string): Message => ({ role: "tool", name: "omega_plan_action", toolCallId: id, content: "{\"ok\":true}" });
    const ask: Message = { role: "assistant", content: "Anything else?" };
    const yes: Message = { role: "user", content: "Yes." };
    const start: Message = { role: "user", content: "Please change record 7." };

    // A later call of the planned tool drops it.
    const ranCall = actionFollowThroughProposal([start, planFrame("p", "update_record"), planResult("p"),
      { role: "assistant", content: "", toolCalls: [{ id: "u", name: "update_record", arguments: {} }] }, ask, yes])!;
    expect(ranCall("update_record")).toBe(false);

    // A later tool result of that name (its call compacted away) drops it as well.
    const ranResult = actionFollowThroughProposal([start, planFrame("p", "update_record"), planResult("p"),
      { role: "tool", name: "update_record", toolCallId: "u", content: "{\"updated\":true}" }, ask, yes])!;
    expect(ranResult("update_record")).toBe(false);

    // A call later in the same message as the plan frame counts as after it.
    const sameMessage = actionFollowThroughProposal([start, { role: "assistant", content: "", toolCalls: [
      { id: "p", name: "omega_plan_action", arguments: { tool: "update_record" } },
      { id: "u", name: "update_record", arguments: {} }
    ] }, planResult("p"), ask, yes])!;
    expect(sameMessage("update_record")).toBe(false);

    // A tool that ran before a newer plan frame is planned again; another tool's run leaves the plan in place.
    const replanned = actionFollowThroughProposal([start,
      { role: "assistant", content: "", toolCalls: [{ id: "u", name: "update_record", arguments: {} }] },
      { role: "tool", name: "update_record", toolCallId: "u", content: "{\"updated\":true}" },
      planFrame("p", "update_record"), planResult("p"), planFrame("q", "delete_record"), planResult("q"),
      { role: "assistant", content: "", toolCalls: [{ id: "l", name: "lookup_record", arguments: {} }] }, ask, yes])!;
    expect(replanned("update_record")).toBe(true);
    expect(replanned("delete_record")).toBe(true);
  });
});

describe("actionFollowThrough plan path: a tool result with only a call id (B-F3)", () => {
  const confirm: Message = { role: "assistant", content: "I will change record 7. Confirm?" };
  const planResult: Message = { role: "tool", name: "omega_plan_action", toolCallId: "plan-1", content: "{\"ok\":true}" };

  it("B_F3_NAMELESS_RESULT_OF_THE_PLANNED_TOOL_IS_NOT_SENT_BACK", async () => {
    // The call precedes the plan frame in one message; only its nameless result comes after the plan.
    const history: Message[] = [
      { role: "user", content: "Please change record 7." },
      { role: "assistant", content: "", toolCalls: [
        { id: "u1", name: "update_record", arguments: { id: 7 } },
        { id: "plan-1", name: "omega_plan_action", arguments: { tool: "update_record" } }
      ] },
      { role: "tool", toolCallId: "u1", content: "{\"updated\":true}" },
      planResult,
      confirm
    ];
    const f = fixture((n) => n === 1 ? "Sure." : n === 2 ? update("u2") : "Updated again.");
    await f.run("Yes, go ahead.", history);
    expect({ calls: f.model.calls, continued: f.continued(), writes: f.updates.length }).toEqual({ calls: 1, continued: 0, writes: 0 });
  });

  it("B_F3_NAMELESS_RESULT_OF_ANOTHER_TOOL_KEEPS_THE_PLAN", () => {
    const history: Message[] = [
      { role: "user", content: "Please change record 7." },
      { role: "assistant", content: "", toolCalls: [
        { id: "l1", name: "lookup_record", arguments: { id: 7 } },
        { id: "plan-1", name: "omega_plan_action", arguments: { tool: "update_record" } }
      ] },
      { role: "tool", toolCallId: "l1", content: "{\"found\":true}" },
      planResult,
      confirm,
      { role: "user", content: "Yes." }
    ];
    expect(actionFollowThroughProposal(history)!("update_record")).toBe(true);
  });
});
