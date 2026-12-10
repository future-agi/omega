// Pins the "What each route sends" table, line for line. The adaptive-thinking floor reads
// OMEGA_ANTHROPIC_ADAPTIVE_MAX_TOKENS, so the test clears it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./vendors.ts";

delete process.env.OMEGA_ANTHROPIC_ADAPTIVE_MAX_TOKENS;

test("each route sends the parameters it supports, under its own field names", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const rows = await main();
  assert.deepEqual(rows.map((row) => new URL(row.request.url).host), [
    "api.openai.com",
    "api.anthropic.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "generativelanguage.googleapis.com",
    "aiplatform.googleapis.com",
    "aiplatform.googleapis.com"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "openai()                                             temperature 0.2, max_output_tokens 300",
    "anthropic()                                          temperature 0.2, max_tokens 300",
    'anthropic("low")                                     max_tokens 32000, thinking {"type":"adaptive"}, output_config {"effort":"low"}',
    "gemini()                                             temperature 0.2, reasoning_effort low",
    "gemini(), spendBudget with reserveOutputTokens: 300  temperature 0.2, max_tokens 300, reasoning_effort low",
    "vertexGemini(token)                                  temperature 0.2, reasoning_effort high",
    'vertexGemini(token, "")                              temperature 0.2, extra_body {"google":{"thinking_config":{"thinking_budget":0}}}'
  ]);
  // Vertex AI's route sends the model as `google/<model>`, and thinking off leaves reasoning_effort out.
  assert.equal(rows[5]!.request.body.model, "google/gemini-3.5-flash");
  assert.equal("reasoning_effort" in rows[6]!.request.body, false);
});

test("no route sends top_p, stop sequences or a seed: no provider option sets them", async (t) => {
  t.mock.method(console, "log", () => {});
  const rows = await main();
  for (const { label, request } of rows) {
    for (const field of ["top_p", "top_k", "stop", "stop_sequences", "seed"]) {
      assert.equal(field in request.body, false, `${label} sent ${field}`);
    }
  }
});
