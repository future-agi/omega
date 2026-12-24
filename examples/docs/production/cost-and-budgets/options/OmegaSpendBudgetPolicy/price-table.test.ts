// priceTable: a table you pass is authoritative. A model it lists is priced; a model it does not list
// is refused before its first call, and so is a paid model when no table is passed and the built-in
// table has no entry for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_KNOWN_MODEL_PRICES, knownModelPrice, priceTokensUsd } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { orderReplies } from "../../replies.ts";
import { main } from "./price-table.ts";

test("an explicit priceTable is authoritative; with no table, built-in prices apply", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: [...orderReplies("1"), ...orderReplies("2")] }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "listed:     answered; caps 1024, 1024; cost $0.000900",
    "not listed: refused before call 1: usd, limit 0.05, projected 0",
    "no table:   answered; caps 1024, 1024; cost $0.000020",
    `built-in:   ${Object.keys(OMEGA_KNOWN_MODEL_PRICES).length} models (including openai:gpt-6-luna, vertex:gemini-3.5-flash)`,
    'regional:   {"inputPerMillionUsd":1.65,"outputPerMillionUsd":9.9,"cacheReadPerMillionUsd":0.165}'
  ]);
  assert.equal(requests.length, 4, "listed and no-table (built-in) runs reached OpenAI; not-listed was refused");
});

test("the built-in prices cover mainstream vendor models plus Vertex AI Gemini 3.5 Flash and GLM-5", () => {
  assert.deepEqual(knownModelPrice("vertex:gemini-3.5-flash"), { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 });
  assert.deepEqual(knownModelPrice("vertex:gemini-3.5-flash@global"), OMEGA_KNOWN_MODEL_PRICES["vertex:gemini-3.5-flash"]);
  assert.deepEqual(knownModelPrice("vertex-maas:zai-org/glm-5-maas@global"), { inputPerMillionUsd: 1, outputPerMillionUsd: 3.2, cacheReadPerMillionUsd: 0.1 });
  assert.equal(knownModelPrice("vertex-maas:zai-org/glm-5-maas@us-central1"), undefined, "Google publishes no regional GLM-5 rate");
  assert.deepEqual(knownModelPrice("openai:gpt-6-luna"), { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5, cacheReadPerMillionUsd: 0.01, cacheWritePerMillionUsd: 0.125 });
  assert.equal(knownModelPrice("openai:custom-unpriced-model"), undefined);
  assert.equal(knownModelPrice("vertex:gemini-3.5-pro"), undefined);
  assert.equal(priceTokensUsd(1_000_000, 0, "vertex:gemini-3.5-flash", { "openai:gpt-6-luna": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }), undefined,
    "a table you pass replaces the built-in prices, even for a model they know");
});
