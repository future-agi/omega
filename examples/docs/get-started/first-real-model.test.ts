// first-real-model.ts on every `vendor:model` route, each against that vendor's own wire format:
// the key comes from the vendor's variable, the budget reserves and caps each call, and the run's
// usage carries its cost at the stated price.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError, runAgent } from "@omega/core";
import { MODEL_KEY_ENV, MODELS, routeEnv, type ModelVendor } from "../_shared/models.ts";
import { replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { main as noKey } from "./first-real-model-no-key.ts";
import { main } from "./first-real-model.ts";
import { getWeather } from "./hello.ts";

const ANSWER = "In Lisbon today it is sunny and 24 degrees.";
const VENDORS = (Object.keys(MODELS) as ModelVendor[]).filter((vendor) => vendor !== "vertex");

function exchanges(id: string) {
  return [
    replyExchange(id, { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }] }, { tools: ["get_weather"] }),
    replyExchange(id, { id: "02", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
  ];
}

for (const vendor of VENDORS) {
  const id = MODELS[vendor];
  test(`${id}: answers under the budget and reports usage and cost`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const keyVar = MODEL_KEY_ENV[vendor];
    const env = { ...routeEnv(vendor), [keyVar]: "placeholder-key" };
    Object.assign(process.env, env);
    t.after(() => {
      for (const name of Object.keys(env)) delete process.env[name];
    });
    const { result, requests } = await withReplay({ exchanges: exchanges(id) }, () => main(id));

    assert.equal(requests[0]!.url, vendorEndpoint(id).url);
    assert.equal(result.content, ANSWER);
    // Two calls of 50 input and 10 output tokens each, at $5 and $20 per million tokens.
    assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.0009 });
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      `answer: ${ANSWER}`,
      'usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0.0009}'
    ]);
  });
}

test("openai: the budget caps each call's output at the reserve the budget can pay for", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: exchanges(MODELS.openai) }, () => main());
  // 1,024, and what a sixteenth of the five cents pays for at $20 per million: 156 more.
  assert.deepEqual(requests.map((r) => r.body.max_output_tokens), [1180, 1180]);
});

test("without its price-table entry, the same budget refuses the first call before it is sent", async () => {
  const unpriced = "openai:gpt-4o-custom-unpriced";
  const agent = { name: "Weather helper", instructions: "Call get_weather, then answer in one sentence.", model: unpriced, tools: [getWeather] };
  const { result } = await withReplay({ exchanges: [] }, async () => {
    try {
      await runAgent(agent, "What's the weather in Lisbon today?", { spendBudget: { maxRunUsd: 0.05 } });
      return null;
    } catch (error) {
      return error;
    }
  });
  assert.ok(result instanceof OmegaSpendBudgetExceededError);
  assert.match(result.message, new RegExp(`no price for ${unpriced}`));
});

test("first-real-model-no-key.ts prints the answer and the priced usage", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await noKey();
  assert.equal(result.usage?.costUsd, 0.0009);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `answer: ${ANSWER}`,
    'usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0.0009}'
  ]);
});

test("first-real-model.ts is self-contained for standalone npm users (no relative or @omega/* imports)", () => {
  const source = readFileSync(new URL("./first-real-model.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from\s+["']\.\.?\//, "first-real-model.ts must not import repo-only relative files");
  assert.doesNotMatch(source, /from\s+["']@omega\//, "first-real-model.ts must use published @future-agi/* package names");
  assert.match(source, /await main\(process\.argv\[2\]\)/, "first-real-model.ts runs main() when executed directly");
});
