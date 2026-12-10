// Use an open model on Vertex AI: the harness reports the vertex-maas route ready from the key file, the key
// becomes one cached access token, both model calls go to the regional openapi endpoint with it, GLM's reasoning is
// sent back with its tool call, and the dollar cap is priced from the table the page passes. No price: refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveModelProvider } from "@omega/agent-harness";
import { OmegaSpendBudgetExceededError, runAgent } from "@omega/core";
import { installReplayFetch, markTestFetch } from "@omega/core/testing";
import { ANSWER, SPEC, fixture, main as check, runChecked } from "./use-open-models-on-vertex-ai-check.ts";
import { GLM_PRICE, maasStatus } from "./use-open-models-on-vertex-ai.ts";
import { standInTokenEndpoint, throwawayKeyFile } from "./vertex-stand-in.ts";

const REGIONAL_URL =
  "https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/endpoints/openapi/chat/completions";

test("the check script prints the readiness line, the answer, the cost and what reached Google", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "vertex-maas: ready (service-account file found and parses (the same service account as vertex))",
    `answer: ${ANSWER}`,
    "cost: $0.000830",
    "token request: POST https://oauth2.googleapis.com/token (jwt-bearer grant, signed JWT: true)",
    `model request 1: POST ${REGIONAL_URL}`,
    "  model zai-org/glm-5-maas, max_tokens 4096, bearer: the minted token, reasoning sent back: no",
    `model request 2: POST ${REGIONAL_URL}`,
    "  model zai-org/glm-5-maas, max_tokens 4096, bearer: the minted token, reasoning sent back: yes"
  ]);
});

test("one token for both calls, the tool ran, and the cost is the page's price times the usage", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests, exchanges, authorizations } = await runChecked();
  assert.equal(result.content, ANSWER);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["convert_to_eur", true]]);
  assert.equal(exchanges.length, 1);
  assert.deepEqual(authorizations, ["Bearer vertex-access-token", "Bearer vertex-access-token"]);
  assert.deepEqual(requests.map((request) => request.url), [REGIONAL_URL, REGIONAL_URL]);
  const expected = (650 * GLM_PRICE.inputPerMillionUsd + 60 * GLM_PRICE.outputPerMillionUsd) / 1_000_000;
  assert.equal(result.usage?.costUsd?.toFixed(9), expected.toFixed(9));
});

test("with no key file set, the route reports not ready and says what to set", () => {
  assert.equal(
    maasStatus({}),
    "vertex-maas: not ready (No Vertex service-account file configured (set one of OMEGA_VERTEX_CREDS / OMEGA_VERTEX_SA / GOOGLE_APPLICATION_CREDENTIALS), or run with --model echo for an offline pipeline run.)"
  );
});

test("a dollar cap with no price for the model refuses the first call, before anything reaches Vertex AI", async () => {
  const key = throwawayKeyFile();
  const replay = installReplayFetch(fixture());
  const google = standInTokenEndpoint();
  markTestFetch(globalThis.fetch);
  try {
    const glm = resolveModelProvider(SPEC, { env: { ...process.env, GOOGLE_CLOUD_PROJECT: "my-project" } });
    const failure = await runAgent({ name: "Converter", instructions: "Answer.", model: glm.id }, "250 USD in euros?", {
      providers: [glm],
      spendBudget: { maxRunUsd: 0.05 }
    }).then(() => undefined, (error: unknown) => error);
    assert.ok(failure instanceof OmegaSpendBudgetExceededError, String(failure));
    assert.match(failure.message, /vertex-maas:zai-org\/glm-5-maas@us-central1/);
    assert.equal(replay.requests.length, 0);
    assert.equal(google.exchanges.length, 0);
  } finally {
    google.restore();
    replay.restore();
    key.cleanup();
  }
});
