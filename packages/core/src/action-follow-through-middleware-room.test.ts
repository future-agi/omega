// Deterministic fixture: a model-call-limit middleware's run limit counts toward the send-back's call room.
import { expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, modelCallLimitMiddleware } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

type Limit = Parameters<typeof modelCallLimitMiddleware>[0];

function fixture(limit: Limit) {
  let writes = 0;
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "middleware-room", respond: (_request, { call }) => call === 1 ? { content: "OK, I will." }
    : call === 2 ? { toolCalls: [{ id: "write", name: "set_owner", arguments: {} }] } : { content: "Owner set." } });
  const runtime = new OmegaRuntime({ trace, maxTurns: 10, middleware: [modelCallLimitMiddleware(limit)],
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register({ name: "set_owner", description: "Set a record's owner.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } }) });
  const run = (off = false) => runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["set_owner"], sandbox: { mode: "none" } }, { sessionId: "s1", input: "Sure, please do.", history: [
    { role: "user", content: "Look at record 12." }, { role: "assistant", content: "Shall I run set_owner on record 12?" }] },
  off ? { actionFollowThrough: false } : {});
  const events = (kind: string) => trace.events.filter((event) => event.kind === kind);
  return { model, run, writes: () => writes,
    continued: () => events("model.action_follow_through.continued").length,
    skipped: () => events("model.action_follow_through.skipped").map((event) => event.data) };
}

it.each(["finish", "end"] as const)("runLimit 2 (exitBehavior %s) leaves no room for the send-back and its answer", async (exitBehavior) => {
  const on = fixture({ runLimit: 2, exitBehavior });
  const output = await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), skipped: on.skipped(), content: output.content })
    .toEqual({ calls: 1, writes: 0, continued: 0, skipped: [{ turn: 0, reason: "model_call_room" }], content: "OK, I will." });
  expect(output.stopReason).not.toBe("model_call_limit");
});

it("threadLimit 2 also leaves no room", async () => {
  const on = fixture({ threadLimit: 2 });
  const output = await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), skipped: on.skipped(), content: output.content })
    .toEqual({ calls: 1, writes: 0, skipped: [{ turn: 0, reason: "model_call_room" }], content: "OK, I will." });
});

it("runLimit 3 still sends back once and completes", async () => {
  const on = fixture({ runLimit: 3 });
  const output = await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), skipped: on.skipped(), content: output.content })
    .toEqual({ calls: 3, writes: 1, continued: 1, skipped: [], content: "Owner set." });
  expect(output.stopReason).not.toBe("model_call_limit");
});

it("OFF parity: runLimit 2 with actionFollowThrough false gives one call and no write", async () => {
  const off = fixture({ runLimit: 2 });
  const output = await off.run(true);
  expect({ calls: off.model.requests.length, writes: off.writes(), skipped: off.skipped(), content: output.content })
    .toEqual({ calls: 1, writes: 0, skipped: [], content: "OK, I will." });
});
