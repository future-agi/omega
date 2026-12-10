// priceTable: a table you pass is authoritative. A model it lists is priced; a model it does not list
// is refused before its first call, and so is a paid model when no table is passed and the built-in
// table has no entry for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_KNOWN_MODEL_PRICES, knownModelPrice, priceTokensUsd } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { orderReplies } from "../../replies.ts";
import { main } from "./price-table.ts";

test("only the models the table lists are priced; nothing unpriced is sent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: orderReplies() }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "listed:     answered; caps 1024, 1024; cost $0.000900",
    "not listed: refused before call 1: usd, limit 0.05, projected 0",
    "no table:   refused before call 1: usd, limit 0.05, projected 0",
    "built-in:   vertex:gemini-3.5-flash, vertex:gemini-3.5-flash@global, vertex-maas:zai-org/glm-5-maas, vertex-maas:zai-org/glm-5-maas@global",
    'regional:   {"inputPerMillionUsd":1.65,"outputPerMillionUsd":9.9,"cacheReadPerMillionUsd":0.165}'
  ]);
  assert.equal(requests.length, 2, "only the listed run reached OpenAI");
});

test("the built-in prices cover Vertex AI Gemini 3.5 Flash, global and regional, and GLM-5 on its global route", () => {
  assert.deepEqual(knownModelPrice("vertex:gemini-3.5-flash"), { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 });
  assert.deepEqual(knownModelPrice("vertex:gemini-3.5-flash@global"), OMEGA_KNOWN_MODEL_PRICES["vertex:gemini-3.5-flash"]);
  assert.deepEqual(knownModelPrice("vertex-maas:zai-org/glm-5-maas@global"), { inputPerMillionUsd: 1, outputPerMillionUsd: 3.2, cacheReadPerMillionUsd: 0.1 });
  assert.equal(knownModelPrice("vertex-maas:zai-org/glm-5-maas@us-central1"), undefined, "Google publishes no regional GLM-5 rate");
  assert.equal(knownModelPrice("openai:gpt-4o-mini"), undefined);
  assert.equal(knownModelPrice("vertex:gemini-3.5-pro"), undefined);
  assert.equal(priceTokensUsd(1_000_000, 0, "vertex:gemini-3.5-flash", { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }), undefined,
    "a table you pass replaces the built-in prices, even for a model they know");
});
