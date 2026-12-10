// location picks the host and suffixes the provider id; reasoningEffort: "" sends Vertex's own
// "thinking off" field; tokenSource replaces the service-account exchange.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVertexGeminiProvider } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, vendorReply, withReplay } from "@omega/core/testing";
import { throwawayKeyFile, withTokenEndpoint } from "../../vertex-key.ts";
import { modelRequest } from "../../model-request.ts";
import { main } from "./route.ts";

const REGIONAL = "https://europe-west4-aiplatform.googleapis.com/v1/projects/my-project/locations/europe-west4/endpoints/openapi/chat/completions";

test("a regional route, thinking off, and a token from tokenSource", async () => {
  const exchange = {
    request: { url: REGIONAL, expect: { model: "google/gemini-3.5-flash", body: { extra_body: { google: { thinking_config: { thinking_budget: 0 } } } } } },
    response: vendorReply(MODELS.google, { text: "Lisbon." })
  };
  let minted = 0;
  const { result, requests } = await withReplay({ exchanges: [exchange] }, () => main(async () => `token-${++minted}`));
  assert.equal(result.id, "vertex:gemini-3.5-flash@europe-west4");
  assert.equal(result.result.content, "Lisbon.");
  assert.equal(minted, 1);
  assert.equal("reasoning_effort" in requests[0]!.body, false);
});

test("the defaults: global host, reasoning_effort high, and a key file's token exchange", async (t) => {
  const key = throwawayKeyFile();
  const GLOBAL = "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions";
  const replay = installReplayFetch({ exchanges: [{ request: { url: GLOBAL, expect: { body: { reasoning_effort: "high" } } }, response: vendorReply(MODELS.google, { text: "ok" }) }] });
  const tokens: string[] = [];
  const restore = withTokenEndpoint(tokens);
  t.after(() => { restore(); replay.restore(); key.cleanup(); });
  const { readFileSync } = await import("node:fs");
  const gemini = createVertexGeminiProvider({ project: "my-project", location: "global", model: "gemini-3.5-flash", serviceAccount: JSON.parse(readFileSync(key.file, "utf8")) });
  assert.equal(gemini.id, MODELS.vertex);
  await gemini.generate(modelRequest());
  replay.assertDone();
  assert.deepEqual(tokens, ["signed-jwt"]);
});

test("apiVersion goes into the path, and neither credential is refused", async () => {
  const BETA = "https://aiplatform.googleapis.com/v1beta1/projects/p/locations/global/endpoints/openapi/chat/completions";
  const { requests } = await withReplay({ exchanges: [{ request: { url: BETA }, response: vendorReply(MODELS.google, { text: "ok" }) }] }, async () => {
    await createVertexGeminiProvider({ project: "p", location: "global", model: "gemini-3.5-flash", apiVersion: "v1beta1", tokenSource: async () => "t" }).generate(modelRequest());
  });
  assert.equal(requests.length, 1);
  assert.throws(() => createVertexGeminiProvider({ project: "p", location: "global", model: "gemini-3.5-flash" } as never), {
    message: "createVertexGeminiProvider needs a serviceAccount or a tokenSource to authenticate with Vertex."
  });
});
