// Each ModelRequest carries the transcript so far, the agent's tools as JSON Schema, the agent's
// modalities and temperature, the run's metadata and signal. The second request adds the assistant's
// tool call and the tool's result. Each call gets its own copy of the message list: the runtime does
// not add to it after the call returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, type ModelRequest } from "@omega/core";
import { main, recordingModel } from "./what-a-provider-receives.ts";

test("what the runtime sends on each call", async () => {
  const seen: ModelRequest[] = [];
  const result = await main(seen);
  assert.equal(result.content, "Order A-1042 has shipped.");
  assert.equal(seen.length, 2);

  const [first, second] = seen as [ModelRequest, ModelRequest];
  assert.deepEqual(first.messages, [
    { role: "system", content: "Answer order questions." },
    { role: "user", content: "Where is order A-1042?" }
  ]);
  assert.deepEqual(first.tools, [
    {
      name: "lookup_order",
      description: "Look up an order by its id.",
      inputSchema: {
        type: "object",
        properties: { orderId: { type: "string" } },
        required: ["orderId"],
        additionalProperties: false
      }
    }
  ]);
  assert.deepEqual(first.modalities, ["text"]);
  assert.equal(first.temperature, 0.2);
  assert.equal(first.agent.model, "recorder");
  assert.deepEqual(first.metadata, { ticket: "T-7" });
  assert.ok(first.signal instanceof AbortSignal);
  for (const field of ["toolChoice", "maxOutputTokens", "reasoningEffort", "runtimeContinuation"] as const) {
    assert.equal(first[field], undefined, `${field} is not set on an ordinary call`);
  }

  assert.deepEqual(
    second.messages.slice(2).map(({ metadata: _metadata, ...rest }) => rest),
    [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042" } }]
      },
      {
        role: "tool",
        name: "lookup_order",
        toolCallId: "call_1",
        content: JSON.stringify({ orderId: "A-1042", status: "shipped" })
      }
    ]
  );
});

test("request.messages is this call's own copy: the runtime does not add to it after the call", async () => {
  const kept: ModelRequest[] = [];
  const provider = recordingModel([]);
  const keeping = { ...provider, generate: (request: ModelRequest) => (kept.push(request), provider.generate(request)) };
  await runAgent(
    { name: "Support", instructions: "Answer order questions.", model: "recorder" },
    "Where is order A-1042?",
    { providers: [keeping] }
  );
  const last = kept[0]!.messages.at(-1)!;
  assert.equal(kept[0]!.messages.length, 2, "the stored array did not grow after generate() returned");
  assert.equal(last.role, "user");
});

test("no temperature on the spec: none is sent; no metadata or signal on the run: none either", async () => {
  const seen: ModelRequest[] = [];
  await runAgent(
    { name: "Support", instructions: "Answer order questions.", model: "recorder" },
    "Where is order A-1042?",
    { providers: [recordingModel(seen)] }
  );
  assert.equal(seen[0]!.temperature, undefined);
  assert.equal(seen[0]!.metadata, undefined);
  assert.equal(seen[0]!.signal, undefined);
  assert.deepEqual(seen[0]!.tools, []);
});
