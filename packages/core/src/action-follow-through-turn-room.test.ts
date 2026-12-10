// Deterministic fixture: one text answer, then a write only if the runtime sends its note.
import { expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry } from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

function fixture(maxTurns: number, onTurnLimit: "error" | "finalize") {
  let writes = 0;
  const trace = new InMemoryTraceSink();
  const model = functionModel({ id: "turn-room", respond: (_request, { call }) => call === 1 ? { content: "Sure, it will be done." }
    : call === 2 ? { toolCalls: [{ id: "write", name: "update_record", arguments: {} }] } : { content: "Updated." } });
  const runtime = new OmegaRuntime({ trace, maxTurns, onTurnLimit, providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register({ name: "update_record", description: "Change a record.", inputSchema: { type: "object" },
      mutating: true, annotations: { approval: { mode: "never" } }, execute() { writes++; return "ok"; } }) });
  const run = (off = false) => runtime.run({ id: "records", name: "Records", instructions: "Help with records.", model: model.id,
    tools: ["update_record"], sandbox: { mode: "none" } }, { input: "Yes, go ahead.", history: [
    { role: "user", content: "Check record 7." }, { role: "assistant", content: "Shall I run update_record on record 7?" }] },
  off ? { actionFollowThrough: false } : {});
  return { model, run, writes: () => writes, continued: () => trace.events.filter(e => e.kind === "model.action_follow_through.continued").length };
}

it.each(["error", "finalize"] as const)("maxTurns 2 (onTurnLimit %s) leaves no room for the send-back and its answer", async (mode) => {
  const off = fixture(2, mode);
  const offOutput = await off.run(true);
  const on = fixture(2, mode);
  const output = await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), content: output.content })
    .toEqual({ calls: 1, writes: 0, continued: 0, content: "Sure, it will be done." });
  expect({ calls: off.model.requests.length, content: offOutput.content }).toEqual({ calls: 1, content: output.content });
  expect(output.stopReason).toBe(offOutput.stopReason);
});

it("maxTurns 3 still sends back once", async () => {
  const on = fixture(3, "error");
  const output = await on.run();
  expect({ calls: on.model.requests.length, writes: on.writes(), continued: on.continued(), content: output.content })
    .toEqual({ calls: 3, writes: 1, continued: 1, content: "Updated." });
});
