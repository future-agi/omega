// Deterministic fixtures: one text answer, then a write only if the runtime sends its note.
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, type ModelRequest } from "./index.js";
import { estimateHardRequestInputTokens, type OmegaSpendBudgetPolicy } from "./spend-budget.js";
import { functionModel } from "./testing/scripted-model.js";

const answer = "Here is the record.";
const metadata = { omegaProviderTurn: { receipt: "provider data retained for the next request" } };
const note = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";

function fixture(options: { maxModelCalls?: number; toolCallLimits?: Record<string, number>; spendBudget?: OmegaSpendBudgetPolicy }, resultSize = 1) {
  let mutations = 0;
  const estimated: ModelRequest[] = [];
  const trace = new InMemoryTraceSink();
  const model = functionModel({
    id: "room", billing: "free", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens(request) {
      estimated.push({ ...request, messages: [...request.messages] });
      return estimateHardRequestInputTokens(request.messages, request.tools);
    } },
    respond: (request, { call }) => ({
      ...(call === 1 ? { content: answer, metadata } : call === 2
        ? { toolCalls: [{ id: "write", name: "update_record", arguments: {} }] }
        : { content: "Updated." }),
      usage: { inputTokens: estimateHardRequestInputTokens(request.messages, request.tools), outputTokens: 1 }
    })
  });
  const runtime = new OmegaRuntime({
    trace, providers: new ProviderRegistry().register(model), ...options,
    tools: new ToolRegistry().register({ name: "update_record", description: "Change a record.",
      inputSchema: { type: "object" }, mutating: true, annotations: { approval: { mode: "never" } },
      execute() { mutations++; return "x".repeat(resultSize); } })
  });
  return { model, estimated, mutations: () => mutations, continued: () => trace.events.some(e => e.kind === "model.action_follow_through.continued"),
    run: (off = false) => runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id, tools: ["update_record"], sandbox: { mode: "none" } }, {
      input: "Yes.", history: [{ role: "assistant", content: "Shall I run update_record?" }]
    }, off ? { actionFollowThrough: false } : {})
  };
}

async function expectPlainAnswer(f: ReturnType<typeof fixture>) {
  await expect(f.run()).resolves.toMatchObject({ content: answer });
  expect(f.mutations()).toBe(0);
  expect(f.continued()).toBe(false);
  expect(f.model.calls).toBe(1);
}

describe("action follow-through room before committing a send-back", () => {
  it("checks the same assistant metadata and continuation marker that it sends", async () => {
    // On this route neither the write nor an arbitrarily long tool result adds billable USD.
    const f = fixture({ spendBudget: { maxRunUsd: 1, reserveOutputTokens: 1 } });
    await f.run();
    expect(f.mutations()).toBe(1);
    const checked = f.estimated.find(request => request.messages.at(-1)?.content === note);
    expect(checked?.messages).toEqual(f.model.requests[1]!.messages);
    expect(checked?.messages.slice(-2)).toEqual([
      { role: "assistant", content: answer, metadata },
      { role: "user", content: note, metadata: { runtimeContinuation: "action_follow_through" } }
    ]);
  });

  it("keeps the answer when only a metadata-free note would fit", async () => {
    const probe = fixture({});
    await probe.run(true);
    const request = probe.model.requests[0]!;
    const first = estimateHardRequestInputTokens(request.messages, request.tools);
    const bare = estimateHardRequestInputTokens([...request.messages,
      { role: "assistant", content: answer }, { role: "user", content: note }], request.tools);
    await expectPlainAnswer(fixture({ spendBudget: { maxRunTokens: first + 1 + bare + 1, reserveOutputTokens: 1 } }));
  });

  it("keeps the answer when the call cap would strand the write", async () => {
    await expectPlainAnswer(fixture({ maxModelCalls: 2 }));
  });

  it.each(["update_record", "*"])("keeps the answer when the %s tool slot is unavailable", async name => {
    await expectPlainAnswer(fixture({ toolCallLimits: { [name]: 0 } }));
  });

  it("keeps the answer when the spend cap cannot bound the write result", async () => {
    await expectPlainAnswer(fixture({ spendBudget: { maxRunTokens: 10_000, reserveOutputTokens: 1 } }, 20_000));
  });

  it("admits a write and a final answer with two calls left", async () => {
    const f = fixture({ maxModelCalls: 3 });
    await expect(f.run()).resolves.toMatchObject({ content: "Updated." });
    expect(f.mutations()).toBe(1);
    expect(f.model.calls).toBe(3);
  });
});
