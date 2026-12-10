// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
// The follow-through trigger: a question that proposes an offered mutating tool, and its interplay with the completion audit.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type Message, type ToolDefinition
} from "./index.js";
import { actionFollowThroughProposal } from "./action-follow-through.js";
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
    followThroughEvents: () => trace.events.filter((event) => event.kind === "model.action_follow_through.continued")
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

describe("actionFollowThrough trigger (P2-2)", () => {
  it("P2_2A_NOT_READ_ONLY_BUT_NOT_MUTATING_NO_SEND_BACK", async () => {
    const f = fixture(() => "Done.", { mutating: false });
    const out = await f.run(asking("Shall I run update_record on record 7?"), "Yes.");
    expect(f.model.calls).toBe(1);
    expect("actionFollowThrough" in out).toBe(false);
    expect(f.followThroughEvents()).toHaveLength(0);
  });

  it("P2_2B_PROPOSAL_NAMED_IN_TEXT_AND_YES_SENDS_BACK", async () => {
    const f = fixture((n) => n === 1 ? "It is updated." : n === 2 ? { content: "", toolCalls: [{ id: "u1", name: "update_record", arguments: {} }] } : "Updated.");
    const out = await f.run(asking("I can update record 7 for you. Shall I run update_record?"), "Yes, go ahead.");
    expect(f.model.calls).toBe(3);
    expect(f.model.requests[1]!.messages.at(-1)).toMatchObject({ role: "user", content: NOTE, metadata: { runtimeContinuation: "action_follow_through" } });
    expect(f.updates).toHaveLength(1);
    expect((out as { actionFollowThrough?: unknown }).actionFollowThrough).toEqual({ continued: 1 });
  });

  it("P2_2B_NAME_IN_WORDS_IS_NOT_A_PROPOSAL", async () => {
    // The tool's exact name is required: "update record 7" in words does not name update_record.
    const f = fixture(() => "Done.");
    await f.run(asking("Shall I update record 7?"), "Yes.");
    expect(f.model.calls).toBe(1);
    expect(f.followThroughEvents()).toHaveLength(0);
  });

  it("P2_2B_PAST_ACTION_REPORT_THEN_GENERIC_QUESTION_NO_SEND_BACK", async () => {
    // Only the question's own sentence is read: naming the tool in an earlier sentence reports, it does not propose.
    const f = fixture(() => "Sure.");
    const out = await f.run(asking("Done: I ran update_record on record 7. Anything else?"), "Yes, record 8 too.");
    expect(f.model.calls).toBe(1);
    expect("actionFollowThrough" in out).toBe(false);
  });

  it("P2_2B_PROPOSAL_IN_PLAN_SENDS_BACK", async () => {
    const f = fixture((n) => n === 1 ? "It is updated." : "Done.");
    await f.run(planned(), "Yes.");
    expect(f.model.calls).toBe(2);
    expect(f.followThroughEvents()).toHaveLength(1);
  });

  it("P2_2B_GENERIC_QUESTION_NO_SEND_BACK", async () => {
    const f = fixture(() => "Sure, here it is.");
    const out = await f.run(asking("I changed nothing yet. Anything else?"), "Yes, show me record 7.");
    expect(f.model.calls).toBe(1);
    expect("actionFollowThrough" in out).toBe(false);
    expect(f.followThroughEvents()).toHaveLength(0);
  });

  it("P2_2B_QUESTION_WITH_UNRELATED_WORDS_NO_SEND_BACK", async () => {
    // "update the record" does not name update_record: the words are not adjacent.
    const f = fixture(() => "Done.");
    await f.run(asking("Should I update the record?"), "Yes.");
    expect(f.model.calls).toBe(1);
  });

  it("P2_2B_QUESTION_NAMING_ONLY_READ_ONLY_TOOLS_NO_SEND_BACK", async () => {
    const f = fixture(() => "Record 7 is open.");
    const out = await f.run(asking("Shall I run lookup_record on record 7?"), "Yes.");
    expect(f.model.calls).toBe(1);
    expect("actionFollowThrough" in out).toBe(false);
  });
});

describe("actionFollowThroughProposal rule", () => {
  const user = (content: string): Message => ({ role: "user", content });
  const assistant = (content: string): Message => ({ role: "assistant", content });

  it("P3_RUNTIME_CONTINUATION_IS_NOT_A_REPLY", () => {
    const messages: Message[] = [user("Change it."), assistant("Shall I run update_record?"),
      { role: "user", content: NOTE, metadata: { runtimeContinuation: "verify_before_finish" } }];
    expect(actionFollowThroughProposal(messages)).toBeUndefined();
    expect(actionFollowThroughProposal([...messages.slice(0, 2), user("Yes.")])?.("update_record")).toBe(true);
  });

  it("P3_PLAN_OF_AN_EARLIER_USER_TURN_DOES_NOT_COUNT", () => {
    const messages: Message[] = [
      user("Change it."),
      { role: "assistant", content: "", toolCalls: [{ id: "p", name: "omega_plan_action", arguments: { tool: "update_record" } }] },
      { role: "tool", name: "omega_plan_action", toolCallId: "p", content: "{}" },
      assistant("Confirm?"), user("Actually, wait."), assistant("Okay. Anything else?"), user("No.")
    ];
    expect(actionFollowThroughProposal(messages)?.("update_record")).toBe(false);
    expect(actionFollowThroughProposal(messages.slice(0, 5))?.("update_record")).toBe(true);
  });

  it("P2_2B_NAMES_MATCH_EXACT_WHOLE_NAMES_ONLY", () => {
    const proposes = actionFollowThroughProposal([user("Hi"), assistant("Shall I run `update_record_v2`?"), user("Yes.")])!;
    expect(proposes("update_record")).toBe(false);
    expect(proposes("update_record_v2")).toBe(true);
    expect(proposes("")).toBe(false);
    const named = (question: string, tool: string) => actionFollowThroughProposal([user("Hi"), assistant(question), user("Yes.")])?.(tool);
    expect(named("Shall I run update_record on it?", "update_record")).toBe(true);
    expect(named("Shall I run Update_Record on it?", "update_record")).toBe(false);
    expect(named("Shall I run v2_update_record?", "update_record")).toBe(false);
    expect(named("Shall I run update_record.v2?", "update_record")).toBe(false);
    expect(named("Shall I update record 7?", "update_record")).toBe(false);
    expect(named("I found it.\nShall I run update_record?", "update_record")).toBe(true);
    expect(named("Shall I run update_record. Anything else?", "update_record")).toBe(false);
    expect(named("Shall I run a+b?", "a+b")).toBe(true);
    expect(actionFollowThroughProposal([user("Hi"), assistant("Shall I run update_record."), user("Yes.")])).toBeUndefined();
  });

  it("P2_2B_ONE_WORD_TOOL_NAMES_COUNT_ONLY_AS_CODE", () => {
    const named = (question: string, tool: string) => actionFollowThroughProposal([user("Hi"), assistant(question), user("Yes.")])?.(tool);
    expect(named("Do you want a shell script or a Python one?", "shell")).toBe(false);
    expect(named("How much memory does your laptop have?", "memory")).toBe(false);
    expect(named("Shall I run `shell` with ls?", "shell")).toBe(true);
  });

  it("P2_2B_LONG_QUESTION_IS_LINEAR", () => {
    const question = `Shall I run ${"a_".repeat(50_000)}${"-".repeat(50_000)} or update_record?`;
    const started = performance.now();
    expect(actionFollowThroughProposal([user("Hi"), assistant(question), user("Yes.")])?.("update_record")).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
