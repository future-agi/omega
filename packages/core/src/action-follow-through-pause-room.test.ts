// Deterministic fixture for lens-18073 P2-3: a pause after the follow-through note must leave room to answer a write.
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, modelCallLimitMiddleware } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

type Options = Partial<ConstructorParameters<typeof OmegaRuntime>[0]>;

async function probe(options: Options) {
  let writes = 0;
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "aft-pause-room", respond: (request) => {
    const last = request.messages.findLast((message) => message.role !== "system");
    if (last?.metadata?.runtimeContinuation === "action_follow_through") {
      return { content: "One moment.", metadata: { omegaPausedTurn: [{ type: "text", text: "One moment." }] } };
    }
    if (Array.isArray(last?.metadata?.omegaPausedTurn)) {
      return request.toolChoice === "none" ? "I did not change the owner."
        : { toolCalls: [{ id: "write", name: "set_owner", arguments: {} }] };
    }
    return last?.role === "tool" ? "Owner set." : "I can do that.";
  } });
  const runtime = new OmegaRuntime({
    maxTurns: 8, ...options, trace, providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register({ name: "set_owner", description: "Set a record owner.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } })
  });
  const result = await runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["set_owner"], sandbox: { mode: "none" } }, { input: "Sure, please do.", history: [
    { role: "user", content: "Look at record 12." }, { role: "assistant", content: "Shall I run set_owner on record 12?" }
  ] });
  return {
    requests: model.requests.length,
    notes: trace.events.filter((event) => event.kind === "model.action_follow_through.continued").length,
    writes, content: result.content
  };
}

describe("action follow-through room after pause_turn", () => {
  it.each<[string, Options]>([
    ["maxModelCalls 3", { maxModelCalls: 3 }],
    ["model-call-limit middleware runLimit 3", { middleware: [modelCallLimitMiddleware({ runLimit: 3, exitBehavior: "end" })] }],
    ["maxTurns 3", { maxTurns: 3 }]
  ])("finishes without writing when the pause consumes the room: %s", async (_name, options) => {
    expect(await probe(options)).toEqual({ requests: 3, notes: 1, writes: 0, content: "I did not change the owner." });
  });

  it("resumes with tools when there is still room for the write and its answer", async () => {
    expect(await probe({ maxModelCalls: 5 })).toEqual({ requests: 4, notes: 1, writes: 1, content: "Owner set." });
  });
});
