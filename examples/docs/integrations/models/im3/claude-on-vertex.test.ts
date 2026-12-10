// integrations/models/claude-on-vertex: the minimal example exchanges the service-account key for a Google
// token once, posts the Messages body (no model, anthropic_version set) to streamRawPredict with a bearer
// token, and the output block shows what was sent. A missing key stops the run before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./claude-on-vertex.ts";
import { ANSWER, VERTEX_TURNS, main as output, standInEnv } from "./claude-on-vertex-output.ts";
import { jsonBody, withScriptedFetch } from "./scripted-fetch.ts";

test("the output block prints the token exchange, the rawPredict URL and the Vertex body", async () => {
  assert.deepEqual(await output(), [
    "request 1: POST https://oauth2.googleapis.com/token",
    "  body: grant_type urn:ietf:params:oauth:grant-type:jwt-bearer, assertion signed with the key file",
    "request 2: POST https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-haiku-4-5:streamRawPredict",
    "  headers: authorization Bearer <access token>, x-api-key none, anthropic-version none",
    "  body: anthropic_version \"vertex-2023-10-16\", model absent, max_tokens 4096, stream true, tools [get_weather]",
    "request 3: POST https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-haiku-4-5:streamRawPredict",
    "  body: tool_result {\"city\":\"Lisbon\",\"forecast\":\"sunny, 24 degrees\"}",
    `answer: ${ANSWER}`
  ]);
});

test("the token is reused for the second call, and usage adds up both calls", async () => {
  const { result, requests } = await withScriptedFetch(VERTEX_TURNS, standInEnv(), main);
  assert.equal(requests.filter((request) => request.url.includes("oauth2.googleapis.com")).length, 1);
  assert.equal(requests[2]!.headers.authorization, "Bearer ya29.google-access-token");
  assert.equal(jsonBody(requests[2]!).anthropic_version, "vertex-2023-10-16");
  assert.equal(result.usage?.inputTokens, 402 + 455);
  assert.equal(result.usage?.outputTokens, 21 + 13);
});

test("OMEGA_VERTEX_LOCATION picks the regional host and path", async () => {
  const { requests } = await withScriptedFetch(VERTEX_TURNS, standInEnv({ OMEGA_VERTEX_LOCATION: "us-east5" }), main);
  assert.equal(
    requests[1]!.url,
    "https://us-east5-aiplatform.googleapis.com/v1/projects/my-project/locations/us-east5/publishers/anthropic/models/claude-haiku-4-5:streamRawPredict"
  );
});

test("a missing key file variable stops the run before any request", async () => {
  await assert.rejects(withScriptedFetch([], { OMEGA_VERTEX_CREDS: "", OMEGA_VERTEX_SA: "", GOOGLE_APPLICATION_CREDENTIALS: "" }, main), {
    message: "vertex-anthropic:claude-haiku-4-5 needs a Vertex AI service-account key: set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS."
  });
});
