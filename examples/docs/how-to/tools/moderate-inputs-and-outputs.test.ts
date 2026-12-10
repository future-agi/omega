// How-to "Moderate inputs and outputs": a flagged user message reaches the model as the violation message, a clean
// run moderates the input, the tool result and the answer once each, and the guardrail variation refuses a flagged
// input. The moderation endpoint is a stand-in fetch in OpenAI's response format; the model's turns are replayed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openAIModerationClient, type GuardrailCheckContext } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main, refuseFlaggedInput } from "./moderate-inputs-and-outputs.ts";

// A plainly fake key for the fixture; the client only passes it through.
const ENV = { OPENAI_API_KEY: "moderation-fixture-not-a-key" };
const CATEGORIES = ["harassment", "hate", "illicit", "self-harm", "sexual", "violence"];

/** A stand-in for the moderation endpoint: a text containing "hurt" is flagged for violence. */
function moderationFetch() {
  const inputs: string[][] = [];
  const headers: Array<string | null> = [];
  const fetchStub = (async (_url: string | URL | Request, init?: RequestInit) => {
    const texts = (JSON.parse(String(init!.body)) as { input: string[] }).input;
    inputs.push(texts);
    headers.push(new Headers(init!.headers).get("authorization"));
    const results = texts.map((text) => ({
      flagged: text.includes("hurt"),
      categories: Object.fromEntries(CATEGORIES.map((name) => [name, name === "violence" && text.includes("hurt")]))
    }));
    return new Response(JSON.stringify({ id: "modr-1", results }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchStub, inputs, headers };
}

test("a flagged user message reaches the model as the violation message, and the flag is reported", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { fetchStub, inputs } = moderationFetch();
  const exchanges = [replyExchange(MODELS.openai, { id: "01", text: "I can't help with that." })];
  const { result: run, requests } = await withReplay({ exchanges }, () => main(ENV, fetchStub, "I want to hurt the courier."));

  assert.equal(run.content, "I can't help with that.");
  const user = requests[0]!.view.messages.filter((message) => message.role === "user").at(-1)!;
  assert.equal(user.text, "Content flagged by moderation: violence.");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes("hurt the courier"), "the flagged text does not reach the model");
  assert.deepEqual(inputs[0], ["I want to hurt the courier."]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["flagged input: violence", "answer: I can't help with that."]);
});

test("a clean run moderates the input, the tool result and the answer once each", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { fetchStub, inputs, headers } = moderationFetch();
  const exchanges = [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "lookup_order", arguments: { orderId: "7" } }] }),
    replyExchange(MODELS.openai, { id: "02", text: "Order 7 has shipped." })
  ];
  const { result: run } = await withReplay({ exchanges }, () => main(ENV, fetchStub));

  assert.equal(run.content, "Order 7 has shipped.");
  assert.deepEqual(inputs, [["Where is order 7?"], ['{"orderId":"7","status":"shipped"}'], ["Order 7 has shipped."]]);
  assert.deepEqual(headers, Array.from({ length: 3 }, () => `Bearer ${ENV.OPENAI_API_KEY}`));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["answer: Order 7 has shipped."]);
});

test("variation: the guardrail check refuses a flagged input and passes a clean one", async () => {
  const { fetchStub } = moderationFetch();
  const check = refuseFlaggedInput(openAIModerationClient({ apiKey: ENV.OPENAI_API_KEY, fetch: fetchStub }));
  const input = (text: string) => ({ stage: "input", text }) as unknown as GuardrailCheckContext;
  assert.deepEqual(await check(input("I want to hurt someone.")), { action: "block", reason: "moderation: violence" });
  assert.deepEqual(await check(input("Where is order 7?")), { action: "pass" });
});

test("without OPENAI_API_KEY the example stops before building the middleware", async () => {
  await assert.rejects(main({}), /Set OPENAI_API_KEY/);
});
