// The Vertex AI page: both Gemini providers mint an access token from a service-account key (a
// throwaway RSA key and a stand-in token endpoint here), then call Vertex AI with it. The
// OpenAI-compatible provider runs against a wire replay; the native one against a Gemini stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVertexGeminiProvider, knownModelPrice } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { installReplayFetch, vendorReply } from "@omega/core/testing";
import { nativeGeminiFetch, userRequest, type WireRequest } from "./support-checks.ts";
import { main as credentials } from "./vertex-ai-credentials.ts";
import { main as streaming } from "./vertex-ai-streaming.ts";
import { main } from "./vertex-ai.ts";
import { COMPAT_URL, NATIVE_URL, throwawayKeyFile, withTokenEndpoint } from "./vertex-plumbing.ts";

test("vertex: the key file is minted into a token, and a USD cap is priced from the built-in table", async (t) => {
  t.mock.method(console, "log", () => {});
  const key = throwawayKeyFile();
  const replay = installReplayFetch({
    exchanges: [{
      request: { url: COMPAT_URL, expect: { model: "google/gemini-3.5-flash" } },
      response: vendorReply(MODELS.google, { text: "Lisbon is the capital of Portugal.", usage: { input: 50, output: 10 } })
    }]
  });
  const tokens: string[] = [];
  const restoreToken = withTokenEndpoint(tokens);
  t.after(() => { restoreToken(); replay.restore(); key.cleanup(); });

  const result = await main();
  replay.assertDone();
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.deepEqual(tokens, ["signed JWT"], "one token exchange, with a signed assertion");
  const body = replay.requests[0]!.body;
  assert.equal(body.reasoning_effort, "high", "thinking is on at high by default");
  assert.equal(body.max_tokens, 8192, "reserveOutputTokens is the output cap");
  const price = knownModelPrice(MODELS.vertex)!;
  assert.deepEqual(price, { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 });
  assert.equal(result.usage?.costUsd?.toFixed(6), ((50 * 1.5 + 10 * 9) / 1_000_000).toFixed(6));
});

test("vertex: with no key file configured, requireVertexCredentialsPath names the variables", async () => {
  for (const name of ["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]) delete process.env[name];
  await assert.rejects(main(), {
    message: "Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS."
  });
  process.env.OMEGA_VERTEX_CREDS = "/path/to/missing-key.json";
  try {
    await assert.rejects(main(), { message: "Vertex credentials file is not readable: /path/to/missing-key.json" });
  } finally {
    delete process.env.OMEGA_VERTEX_CREDS;
  }
});

test("vertex: the native provider streams text from streamGenerateContent", async (t) => {
  const key = throwawayKeyFile();
  const requests: WireRequest[] = [];
  const guarded = globalThis.fetch;
  globalThis.fetch = nativeGeminiFetch([{ text: "Air scatters blue light more than red." }], requests);
  const tokens: string[] = [];
  const restoreToken = withTokenEndpoint(tokens);
  t.after(() => { restoreToken(); globalThis.fetch = guarded; key.cleanup(); });

  const pieces: string[] = [];
  const result = await streaming((text) => pieces.push(text));
  assert.equal(result.content, "Air scatters blue light more than red.");
  assert.deepEqual(pieces, ["Air sca", "tters blue light more than red."], "text arrives in pieces");
  assert.deepEqual(requests.map((request) => request.url), [`${NATIVE_URL}:streamGenerateContent?alt=sse`]);
  const config = requests[0]!.body.generationConfig as Record<string, unknown>;
  assert.deepEqual(config.thinkingConfig, { thinkingLevel: "HIGH" });
  assert.deepEqual(tokens, ["signed JWT"]);
});

test("vertex: the credential helpers read the variables in order and name regional routes", async () => {
  assert.deepEqual(await credentials(), [
    "looked up, in order: OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS",
    "key file: /path/to/key.json",
    "global id: vertex:gemini-3.5-flash",
    "regional id: vertex:gemini-3.5-flash@europe-west4"
  ]);
});

test("vertex: reasoningEffort \"\" turns thinking off on the OpenAI-compatible provider", async () => {
  const replay = installReplayFetch({ exchanges: [{ request: { url: COMPAT_URL }, response: vendorReply(MODELS.google, { text: "Lisbon." }) }] });
  try {
    const gemini = createVertexGeminiProvider({
      project: "my-project", location: "global", model: "gemini-3.5-flash", reasoningEffort: "", tokenSource: async () => "token"
    });
    await gemini.generate(userRequest("Capital of Portugal?"));
  } finally {
    replay.restore();
  }
  const body = replay.requests[0]!.body;
  assert.equal("reasoning_effort" in body, false);
  assert.deepEqual(body.extra_body, { google: { thinking_config: { thinking_budget: 0 } } });
});
