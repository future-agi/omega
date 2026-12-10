// The Vertex AI provider signs a JWT with the service account's private key, exchanges it for an
// access token, then calls Vertex's OpenAI-compatible endpoint with that token. The test makes a
// throwaway RSA key, answers the token exchange itself and replays the model's reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { installReplayFetch, vendorReply } from "@omega/core/testing";
import { throwawayKeyFile, VERTEX_URL, withTokenEndpoint } from "./vertex-key.ts";
import { main } from "./vertex.ts";

test("the key file is found through OMEGA_VERTEX_CREDS, and the call goes to Vertex with a minted token", async (t) => {
  t.mock.method(console, "log", () => {});
  const key = throwawayKeyFile();
  process.env.OMEGA_VERTEX_CREDS = key.file;
  const replay = installReplayFetch({
    exchanges: [{
      request: { url: VERTEX_URL, expect: { model: "google/gemini-3.5-flash" } },
      response: vendorReply(MODELS.google, { text: "Lisbon is the capital of Portugal." })
    }]
  });
  const tokens: string[] = [];
  const restoreToken = withTokenEndpoint(tokens);
  t.after(() => { restoreToken(); replay.restore(); key.cleanup(); delete process.env.OMEGA_VERTEX_CREDS; });

  const { id, result } = await main();
  replay.assertDone();
  assert.equal(id, MODELS.vertex);
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.deepEqual(tokens, ["signed-jwt"]);
  assert.equal(replay.requests[0]!.headers.authorization, "<redacted>");
  // Thinking is on at "high" unless reasoningEffort says otherwise.
  assert.equal(replay.requests[0]!.body.reasoning_effort, "high");
});

test("with no key file configured, requireVertexCredentialsPath names the variables to set", async () => {
  for (const name of ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]) delete process.env[name];
  await assert.rejects(main(), {
    message: "Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS."
  });
});
