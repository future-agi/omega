import { expect, it } from "vitest";
import { agent, createOmega, OmegaRuntime, ProviderRegistry, ToolRegistry, type ModelProvider, type ModelRequest } from "./index.js";

const question = "Found record 7. Shall I run update_record?";

function writerTool(writes: number[]) {
  return { name: "update_record", description: "Update the record.", mutating: true, approval: "never" as const,
    inputSchema: { type: "object" }, execute: () => { writes.push(1); return { updated: true }; } };
}

it("a runJson structured-output repair turn is not a user reply to a proposal", async () => {
  const requests: ModelRequest[] = [];
  const writes: number[] = [];
  const provider: ModelProvider = { id: "json-model", supports: ["text", "tools"], async generate(request) {
    requests.push({ ...request, messages: [...request.messages] });
    if (requests.length === 1) return { content: question };
    if (requests.length === 2) return { content: "{\"ok\":true}" };
    if (requests.length === 3) return { content: "", toolCalls: [{ id: "write", name: "update_record", arguments: { id: 7 } }] };
    return { content: "{\"ok\":true}" };
  } };
  const app = createOmega({ providers: [provider], streaming: "off", autoTracing: false, tools: [writerTool(writes)],
    agents: [agent({ id: "w", instructions: "Work.", model: provider.id, tools: ["update_record"] })] });
  const result = await app.runJson("w", "Check record 7.", {
    output: { schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } },
    maxRepairs: 1, strategy: "native"
  });
  expect(result.value).toEqual({ ok: true });
  expect({ requests: requests.length, writes: writes.length }).toEqual({ requests: 2, writes: 0 });
  expect(requests[1]?.messages.at(-1)?.metadata?.runtimeContinuation).toBe("structured_output_repair");
});

it.each(["handoff", "task_check", "structured_output_repair", "delegation"] as const)(
  "a run input marked %s is not a user reply to a proposal", async (origin) => {
    const requests: ModelRequest[] = [];
    const writes: number[] = [];
    const provider: ModelProvider = { id: "mark-model", supports: ["text", "tools"], async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      if (requests.length === 1) return { content: "Summary done." };
      if (requests.length === 2) return { content: "", toolCalls: [{ id: "write", name: "update_record", arguments: { id: 7 } }] };
      return { content: "Updated." };
    } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register({ ...writerTool(writes), annotations: { approval: { mode: "never" } } }) });
    await runtime.run({ id: "a", name: "A", instructions: "Work.", model: provider.id, tools: ["update_record"], sandbox: { mode: "none" } }, {
      input: "Now summarise data/west.csv.", metadata: { omegaInputContinuation: origin },
      history: [{ role: "user", content: "Check record 7." }, { role: "assistant", content: question }] });
    expect({ requests: requests.length, writes: writes.length }).toEqual({ requests: 1, writes: 0 });
    expect(requests[0]?.messages.at(-1)?.metadata?.runtimeContinuation).toBe(origin);
  }
);
