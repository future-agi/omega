// Template: an integration's key-gated live test. The page's "Set up" block names this file in
// <!-- verified-by: -->, so the command it shows is tested: here, against the real Anthropic API.
// It skips without the key, so `pnpm docs:snippets` (which removes model keys) stays keyless.
//
//   ANTHROPIC_API_KEY=... node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
//     --test examples/docs/_templates/integration/anthropic.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_KEY_ENV } from "../../_shared/models.ts";
import { main } from "./anthropic.ts";

const key = process.env[MODEL_KEY_ENV.anthropic];

test("the agent adds two numbers on the real Anthropic API", { skip: key ? false : `set ${MODEL_KEY_ENV.anthropic} to run` }, async () => {
  const result = await main();
  assert.ok(result.toolResults.some((call) => call.name === "add" && call.ok), "the model called the add tool");
  assert.match(String(result.content), /42/);
});
