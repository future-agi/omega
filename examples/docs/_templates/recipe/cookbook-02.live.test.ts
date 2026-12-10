// Template: a recipe's live test. The recipe page's "Your provider" block names this file in
// <!-- verified-by: -->, so the command it shows is tested on a real model. It runs the recipe as
// a reader does, in a child process, with the model the environment names, and skips when none is
// named, so `pnpm docs:snippets` (which removes model keys and live switches) stays keyless.
//
//   OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json \
//     node --import tsx --test examples/docs/_templates/recipe/cookbook-02.live.test.ts
//   OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node --import tsx --test examples/docs/_templates/recipe/cookbook-02.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const RECIPE = join(import.meta.dirname, "../../../cookbook/02-tool-calling-agent/index.mjs");
const model = process.env.OMEGA_LIVE_MODEL?.trim() || (process.env.OMEGA_LIVE_VERTEX === "1" ? "vertex:gemini-3.5-flash" : "");

test("cookbook 02 quotes three widgets on a real model", { skip: model ? false : "set OMEGA_LIVE_MODEL (and its key) or OMEGA_LIVE_VERTEX=1 to run" }, () => {
  // The recipe ignores OMEGA_LIVE_MODEL under `node --test` (NODE_TEST_CONTEXT), so a keyless test
  // never becomes a paid run; the child is a reader's run, so it gets the environment without it.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [RECIPE], { encoding: "utf8", env, timeout: 120_000 });
  console.log(run.stdout.trimEnd());
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: .*40\.50/m, "the quote's total is $40.50");
  assert.match(run.stdout, /^tool get_price ok=true/m);
  assert.match(run.stdout, /^tool quote_order ok=true .*"totalUsd":40\.5/m);
  assert.match(run.stdout, /^usage: /m);
});
