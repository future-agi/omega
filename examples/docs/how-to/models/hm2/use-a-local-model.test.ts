// Use a local model: the agent runs over real HTTP against a Chat Completions server on 127.0.0.1,
// with no key, streaming, and the tool round trip in the server's own wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError, runAgent } from "@omega/core";
import { startChatServer } from "./chat-server.ts";
import { ANSWER, LOCAL_MODEL, REPLIES, main as check, runChecked } from "./use-a-local-model-check.ts";
import { localModel, main } from "./use-a-local-model.ts";

test("the agent calls the tool and answers through the local server, with no key", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await runChecked();

  assert.equal(result.content, ANSWER);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["get_order_status", true, { orderId: "A-1001", status: "shipped", eta: "2026-09-26" }]
  ]);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.path, "/v1/chat/completions");
    assert.equal(request.body.model, LOCAL_MODEL, "the model name goes to the server as given");
    assert.equal(request.body.stream, true);
    assert.deepEqual(request.body.stream_options, { include_usage: true });
    assert.equal(request.authorization, undefined, "no apiKey, no Authorization header");
  }
  const toolMessage = (requests[1]!.body.messages as { role: string; tool_call_id?: string; content: string }[]).at(-1)!;
  assert.equal(toolMessage.role, "tool");
  assert.equal(toolMessage.tool_call_id, "call_1");
  assert.deepEqual(JSON.parse(toolMessage.content), { orderId: "A-1001", status: "shipped", eta: "2026-09-26" });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [`answer: ${ANSWER}`]);
});

test("the check script prints both requests the server received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `answer: ${ANSWER}`,
    "request 1: POST /v1/chat/completions",
    "  model qwen2.5:3b, stream true, authorization none, tools get_order_status\n  messages: system, user",
    "request 2: POST /v1/chat/completions",
    "  model qwen2.5:3b, stream true, authorization none, tools get_order_status\n  messages: system, user, assistant, tool"
  ]);
});

test("the provider id is the name the agent uses, not the server's model name", () => {
  const local = localModel("http://localhost:11434/v1", LOCAL_MODEL);
  assert.equal(local.id, "local");
  assert.equal(local.billing, "paid");
});

test("nothing listening: the run fails with fetch failed", async () => {
  const server = await startChatServer([]);
  const closedUrl = server.baseUrl;
  await server.close();
  await assert.rejects(main(closedUrl, LOCAL_MODEL), (error: Error) => {
    assert.match(error.message, /fetch failed/);
    return true;
  });
});

test("an unknown model: the server's HTTP error fails the run with its status and body", async () => {
  const server = await startChatServer([{ status: 404, json: { error: { message: "model not found" } } }]);
  try {
    await assert.rejects(main(server.baseUrl, "no-such-model"), {
      message: 'Model provider local failed: 404 {"error":{"message":"model not found"}}'
    });
    assert.equal(server.requests.length, 1, "nothing is retried");
  } finally {
    await server.close();
  }
});

test("under a spend budget the local provider needs a positive price, like any paid provider", async () => {
  const server = await startChatServer(REPLIES);
  try {
    const local = localModel(server.baseUrl, LOCAL_MODEL);
    const agent = { name: "Helper", instructions: "Answer.", model: local.id };
    await assert.rejects(
      runAgent(agent, "Hi", { providers: [local], spendBudget: { maxRunUsd: 0.05, maxRunTokens: 5000 } }),
      (error: Error) => {
        assert.ok(error instanceof OmegaSpendBudgetExceededError);
        assert.match(error.message, /^Paid model provider local has no valid positive price-table entry/);
        return true;
      }
    );
    assert.equal(server.requests.length, 0, "refused before any request");
  } finally {
    await server.close();
  }
});
