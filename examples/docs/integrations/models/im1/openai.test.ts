// The OpenAI page: the openai: prefix runs the real Responses API provider against OpenAI's
// recorded replies. The tests pin what OpenAI receives, and the behaviours the page states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILTIN_MODELS, agent, runAgent, tool } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { withReplay } from "../../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import { PIXEL } from "./support-checks.ts";
import { main as output } from "./openai-output.ts";
import { main } from "./openai.ts";
import { summarize } from "./wire-summary.ts";

type Json = Record<string, unknown>;

test("openai: the agent runs on the Responses API", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay("openai/tool-call", main);
  assert.equal(result.content, "27 + 15 = 42.");
  assert.deepEqual(requests.map((r) => r.url), ["https://api.openai.com/v1/responses", "https://api.openai.com/v1/responses"]);
  assert.deepEqual(requests.map((r) => r.view.wire), ["responses", "responses"]);
  const first = requests[0]!.body;
  assert.equal(first.instructions, "Use the add tool.", "the system prompt is sent as instructions");
  assert.equal(first.stream, true, "the runtime streams by default");
  assert.deepEqual((first.tools as Json[]).map((t) => [t.type, t.name]), [["function", "add"]]);
  const input = requests[1]!.body.input as Json[];
  assert.deepEqual(input.map((item) => item.type ?? item.role), ["user", "function_call", "function_call_output"]);
  assert.equal(summarize(requests).length > 0, true);
});

test("openai: the output script prints what OpenAI received", async () => {
  assert.deepEqual(await output(), [
    "request 1: POST https://api.openai.com/v1/responses",
    "  headers: authorization: Bearer <OPENAI_API_KEY>",
    "  body: model gpt-4o-mini, stream true",
    "  instructions: Use the add tool.",
    "  tools: add",
    "  input:",
    "    user: What is 27 + 15?",
    "request 2: POST https://api.openai.com/v1/responses",
    "  headers: authorization: Bearer <OPENAI_API_KEY>",
    "  body: model gpt-4o-mini, stream true",
    "  instructions: Use the add tool.",
    "  tools: add",
    "  input:",
    "    user: What is 27 + 15?",
    "    function_call add {\"a\":27,\"b\":15}",
    "    function_call_output {\"sum\":42}",
    "answer: 27 + 15 = 42.",
    "usage: 142 input and 27 output tokens over 2 calls"
  ]);
});

test("openai: the spec's temperature is left out for models the registry marks temperature: no", async () => {
  const marked = BUILTIN_MODELS.find((model) => model.id === "gpt-5.5");
  assert.equal(marked?.capabilities.temperature?.value, "no", "the registry says gpt-5.5 rejects temperature");
  const helper = agent({ name: "Helper", instructions: "Answer briefly.", model: "openai:gpt-5.5" });
  const { requests } = await withReplay({ exchanges: [replyExchange("openai:gpt-5.5", { text: "Hi." })] },
    () => runAgent({ ...helper, spec: { ...helper.spec, temperature: 0.2 } }, "Say hi."));
  assert.equal("temperature" in requests[0]!.body, false);
});

test("openai: detail original is kept only for models the registry says accept it", async () => {
  const image = (model: string) => runAgent({ name: "Viewer", instructions: "Describe it.", model }, [
    { type: "text", text: "What is this?" },
    { type: "image", mimeType: "image/png", data: PIXEL, imageDetail: "original" }
  ]);
  const { requests } = await withReplay({
    exchanges: [replyExchange(MODELS.openai, { id: "1", text: "A dot." }), replyExchange("openai:gpt-5.5", { id: "2", text: "A dot." })]
  }, async () => [await image(MODELS.openai), await image("openai:gpt-5.5")]);
  const detail = (index: number) => ((requests[index]!.body.input as Json[])[0]!.content as Json[])[1]!.detail;
  assert.equal(detail(0), "auto", "gpt-4o-mini: the registry has no fact, so original becomes auto");
  assert.equal(detail(1), "original");
});

test("openai: under a spend budget, an image counts as a visual-token upper bound and the request is sent", async () => {
  const { result, requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: "A dot." })] }, () => runAgent(
    { name: "Viewer", instructions: "Describe it.", model: MODELS.openai },
    [{ type: "text", text: "What is this?" }, { type: "image", mimeType: "image/png", data: PIXEL }],
    { spendBudget: { maxRunUsd: 0.05, priceTable: { [MODELS.openai]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } }
  ));
  assert.equal(result.content, "A dot.");
  assert.equal(requests.length, 1);
});

test("openai: a dotted tool name goes out with underscores and comes back as the real tool", async () => {
  let ran = false;
  const add = tool({
    name: "math.add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => { ran = true; return { sum: a + b }; }
  });
  const call = { id: "call_01", name: "math_add", arguments: { a: 27, b: 15 } };
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.openai, { id: "1", toolCalls: [call] }, { tools: ["math_add"] }),
      replyExchange(MODELS.openai, { id: "2", text: "42." }, { toolResultIncludes: ["42"] })
    ]
  }, () => runAgent({ name: "Math", instructions: "Use the tool.", model: MODELS.openai, tools: [add] }, "27 + 15?"));
  assert.equal(ran, true, "the model's math_add call ran the math.add tool");
  assert.equal(result.content, "42.");
  assert.equal(requests.length, 2);
});
