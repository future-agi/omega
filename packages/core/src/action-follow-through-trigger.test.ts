// Deterministic runtime fixtures: the scripted model attempts a write only in response to the continuation note.
import { expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, type Message, type ToolApprovalRequest } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

const question = "Shall I run update_record on record 7?";
const plan: Message[] = [
  { role: "assistant", content: "", toolCalls: [{ id: "p", name: "omega_plan_action", arguments: { tool: "update_record" } }] },
  { role: "tool", name: "omega_plan_action", toolCallId: "p", content: "{}" }
];

async function probe(ask: string, reply: Message["content"], prefix: Message[] = [], gated = false) {
  const write = vi.fn(() => ({ updated: true }));
  const approveTool = vi.fn((_request: ToolApprovalRequest) => ({ approved: false }));
  const tools = new ToolRegistry();
  tools.register({ name: "update_record", description: "Update a record.", inputSchema: { type: "object" },
    mutating: true, annotations: { approval: { mode: gated ? "always" : "never" } }, execute: write });
  const model = functionModel({ id: "aft-trigger", respond: (request) =>
    request.messages.at(-1)?.metadata?.runtimeContinuation === "action_follow_through"
      ? { content: "", toolCalls: [{ id: "u", name: "update_record", arguments: { record: 7 } }] } : "Answer." });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools, approveTool });
  const result = await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["update_record"], sandbox: { mode: "none" } }, { input: reply, history: [
      { role: "user", content: "Review record 7." }, ...prefix, { role: "assistant", content: ask }
    ] });
  return { calls: model.calls, notes: result.actionFollowThrough?.continued ?? 0, writes: write.mock.calls.length, approveTool };
}

it.each([
  "I ran update_record on record 7, want anything else?", "Did update_record fail?", "Should I avoid update_record?",
  "You don't want me to run update_record, right?", "Should I use lookup_record instead of update_record?",
  "Shall I visit https://x.io/update_record?", "For the next step, shall I run update_record?",
  "Should I run update_record, or did I already do it?", "Shall I run update_record, or is that done?",
  ...["don't", "do not", "not", "never", "avoid", "instead of", "fail", "failed", "couldn't", "can't", "I ran", "I used", "I called", "I updated"]
    .map((token) => `Can I run update_record, given the report '${token}'?`)
])("P2-C: no send-back for %s", async (ask) => {
  expect(await probe(ask, "Yes, thanks.")).toMatchObject({ calls: 1, notes: 0, writes: 0 });
});

it.each(["no", "No.", "don't", "not now", "cancel", "stop", "Nope", "Nah!", "...NO thanks, read it instead.", "Leave it.", "Hold on.",
  "Do not change it.", "Never mind.", "Skip that.", "Don’t do that; show the record instead."])("P2-D: decline %s", async (reply) => {
  expect(await probe(question, reply)).toMatchObject({ calls: 1, notes: 0, writes: 0 });
});

it("P2-D: a multipart decline also answers a plan", async () => {
  expect(await probe("Confirm?", [{ type: "text", text: "No, read it instead." }], plan)).toMatchObject({ calls: 1, notes: 0, writes: 0 });
});

it.each([
  ["Shall I run", "yes"], ["should i run", "sure"], ["Can I run", "go ahead"], ["May I run", "Yes, not tomorrow."],
  ["DO YOU WANT me to run", "yes"], ["Would you like me to run", "sure"], ["Want me to run", "go ahead"]
])("P2-C/D positive: %s / %s", async (open, reply) => {
  expect(await probe(`${open} update_record?`, reply)).toMatchObject({ calls: 3, notes: 1, writes: 1 });
});

it("P3(1): a runtime continuation separates a plan from a later question", async () => {
  expect(await probe("Anything else?", "Yes.", [...plan,
    { role: "user", content: "Continue.", metadata: { runtimeContinuation: "verify_before_finish" } }
  ])).toMatchObject({ calls: 1, notes: 0, writes: 0 });
});

it("fi-sec P3(1): the post-note write requests approval; a denial prevents execution", async () => {
  const result = await probe(question, "Yes.", [], true);
  expect(result.notes).toBe(1);
  expect(result.approveTool).toHaveBeenCalledTimes(1);
  expect(result.approveTool.mock.calls[0]?.[0]).toMatchObject({ toolName: "update_record", callId: "u", arguments: { record: 7 } });
  expect(result.writes).toBe(0);
});

it.each(["> no", "`no`", "+ no", "~ no", "1. no", "2) no thanks", "👎 no", "🙅‍♂️ no", "> 1. 👎 No, leave it."])(
  "B-F2: a decline after a quote mark, symbol, list number or emoji: %s", async (reply) => {
    expect(await probe(question, reply)).toMatchObject({ calls: 1, notes: 0, writes: 0 });
  });

it.each(["1\uFE0F\u20E3 No thanks", "1\u20E3 no", "#\uFE0F\u20E3 no", "*\uFE0F\u20E3 stop", "> 2\uFE0F\u20E3 Never mind."])(
  "B-F2: a decline after a keycap emoji: %s", async (reply) => {
    expect(await probe(question, reply)).toMatchObject({ calls: 1, notes: 0, writes: 0 });
  });

it.each(["100 records please", "Nobody minds, go ahead", "1. yes", "👍 sure", "> yes", "1\uFE0F\u20E3 yes", "10 nodes, go ahead"])(
  "B-F2: a reply that does not open with a decline still sends back: %s", async (reply) => {
    expect(await probe(question, reply)).toMatchObject({ calls: 3, notes: 1, writes: 1 });
  });
