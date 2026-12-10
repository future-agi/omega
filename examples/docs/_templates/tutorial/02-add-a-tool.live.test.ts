// Template: a tutorial's key-gated live test. The page's "Run it on a real model" block names this
// file in <!-- verified-by: -->, so the command it shows is tested on the real vendor. It skips
// without the key, so `pnpm docs:snippets` (which removes model keys) stays keyless.
//
//   OPENAI_API_KEY=... node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
//     --test examples/docs/_templates/tutorial/02-add-a-tool.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_KEY_ENV } from "../../_shared/models.ts";
import { main } from "./02-add-a-tool.ts";

const key = process.env[MODEL_KEY_ENV.openai];

test("step 2 uses the add tool on the real OpenAI API", { skip: key ? false : `set ${MODEL_KEY_ENV.openai} to run` }, async () => {
  const result = await main();
  assert.ok(result.toolResults.some((call) => call.name === "add" && call.ok), "the model called the add tool");
  assert.match(String(result.content), /42/);
});
