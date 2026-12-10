// Deterministic fixture: direct calls of the follow-through trigger and a scripted-model runtime, no live provider.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, type Message } from "./index.js";
import { actionFollowThroughProposal } from "./action-follow-through.js";
import { functionModel } from "./testing/scripted-model.js";

const question = "Shall I run update_record?";
const BUDGET_MS = 50;

function timed(reply: string) {
  const messages: Message[] = [
    { role: "user", content: "Review record 7." }, { role: "assistant", content: question }, { role: "user", content: reply }
  ];
  const started = performance.now();
  const predicate = actionFollowThroughProposal(messages);
  return { ms: performance.now() - started, proposes: predicate?.("update_record") };
}

const keycaps = ["#⃣", "#️⃣", "*⃣", "1️⃣"];

describe("F-B1: the decline match stays linear on long leading runs", () => {
  it.each(keycaps.flatMap((cap) => [24, 48, 1000].map((count) => [cap, count] as const)))(
    "keycap %j x%i then yes or no", (cap, count) => {
      const yes = timed(`${cap.repeat(count)} yes`), no = timed(`${cap.repeat(count)} no`);
      expect({ yes: yes.proposes, no: no.proposes }).toEqual({ yes: true, no: false });
      expect(Math.max(yes.ms, no.ms)).toBeLessThan(BUDGET_MS);
    });

  it.each([
    ["emoji with variation selectors", "❤️".repeat(1000), true],
    ["a long digit run", "1".repeat(10000), false],
    ["a long list-number run", "1.".repeat(5000), true],
    ["digits before a bare keycap mark", `${"12".repeat(5000)}⃣`, false],
    ["mixed punctuation", "#.*)".repeat(2000), true],
    ["keycaps and dots", "#⃣.".repeat(2000), true]
  ] as const)("%s then yes or no", (_label, lead, skippable) => {
    const yes = timed(`${lead} yes`), no = timed(`${lead} no`);
    expect({ yes: yes.proposes, no: no.proposes }).toEqual({ yes: true, no: !skippable });
    expect(Math.max(yes.ms, no.ms)).toBeLessThan(BUDGET_MS);
  });
});

async function probe(reply: string) {
  const write = vi.fn(() => ({ updated: true }));
  const tools = new ToolRegistry();
  tools.register({ name: "update_record", description: "Update a record.", inputSchema: { type: "object" },
    mutating: true, annotations: { approval: { mode: "never" } }, execute: write });
  const model = functionModel({ id: "aft-decline-linear", respond: (request) =>
    request.messages.at(-1)?.metadata?.runtimeContinuation === "action_follow_through"
      ? { content: "", toolCalls: [{ id: "u", name: "update_record", arguments: { record: 7 } }] } : "Answer." });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools });
  const result = await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["update_record"], sandbox: { mode: "none" } }, { input: reply, history: [
      { role: "user", content: "Review record 7." }, { role: "assistant", content: question }
    ] });
  return { calls: model.calls, notes: result.actionFollowThrough?.continued ?? 0, writes: write.mock.calls.length };
}

it.each(["#⃣ no", "1️⃣ no", "1⃣ no", "> 2️⃣ no", "*️⃣ nope", "#⃣#⃣ no"])(
  "F-B1: a decline after keycaps: %j", async (reply) => {
    expect(await probe(reply)).toMatchObject({ calls: 1, notes: 0, writes: 0 });
  });

it.each(["1️⃣ yes", "#⃣ yes"])("F-B1: a keycap then yes still sends back: %j", async (reply) => {
  expect(await probe(reply)).toMatchObject({ calls: 3, notes: 1, writes: 1 });
});
