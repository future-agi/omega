import { InMemoryForgedToolStore, RuntimeToolForge, ToolHealthLedger, makeForgedToolRecord, runAgent } from "@omega/core";
import { functionModel } from "@omega/core/testing";

// A tool an earlier run forged and saved: it throws on a duration it cannot read.
const parseDuration = makeForgedToolRecord({
  name: "parse_duration",
  description: "Seconds in a duration such as 2h.",
  inputSchemaProperties: { text: { type: "string" } },
  code: "function parse_duration(input) { const m = /^(\\d+)h$/.exec(input.text); if (!m) throw new Error('unsupported unit: ' + input.text); return { seconds: Number(m[1]) * 3600 }; }"
});

export async function main() {
  const forge = new RuntimeToolForge({
    codegen: { generate: () => { throw new Error("this example forges nothing"); } },
    store: new InMemoryForgedToolStore([parseDuration]),
    health: new ToolHealthLedger(),
    selfHeal: true // with health and a store, the forge can repair, so the model is offered improve_tool
  });
  // The model calls parse_duration once, then answers.
  const model = functionModel({
    respond: (request) => request.messages.some((m) => m.role === "tool")
      ? "done"
      : { toolCalls: [{ id: "c1", name: "parse_duration", arguments: { text: "1h30m" } }] }
  });
  const result = await runAgent(
    { name: "Timer", instructions: "Use a tool.", model: model.id, tools: [] },
    "How many seconds is 1h30m?",
    { providers: [model], toolForgeEngine: forge }
  );
  const call = result.toolResults[0]!;
  // A failing call is a failed call: ok is false and error says why.
  const failed = !call.ok;
  const offered = (model.requests[0]!.tools ?? []).map((tool) => tool.name);
  return { call, failed, offered };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
