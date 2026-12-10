// integrations/models/watsonx: the minimal example exchanges WATSONX_AI_APIKEY for an IAM token once,
// streams from watsonx.ai's chat_stream path in project WATSONX_AI_PROJECT_ID, and the output block
// shows what was sent. A missing key or project stops the run before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./watsonx.ts";
import { ANSWER, ENV, WATSONX_TURNS, main as output } from "./watsonx-output.ts";
import { jsonBody, withScriptedFetch } from "./scripted-fetch.ts";

test("the output block prints the token exchange, the endpoint and the body fields", async () => {
  assert.deepEqual(await output(), [
    "request 1: POST https://iam.cloud.ibm.com/identity/token",
    "  body: grant_type urn:ibm:params:oauth:grant-type:apikey, apikey <WATSONX_AI_APIKEY>",
    "request 2: POST https://us-south.ml.cloud.ibm.com/ml/v1/text/chat_stream?version=2026-04-20",
    "  authorization: Bearer iam-access-token",
    "  body: model_id \"ibm/granite-4-h-small\", project_id \"<WATSONX_AI_PROJECT_ID>\", tools [get_weather]",
    "request 3: POST https://us-south.ml.cloud.ibm.com/ml/v1/text/chat_stream?version=2026-04-20",
    "  body: tool result {\"city\":\"Lisbon\",\"forecast\":\"sunny, 24 degrees\"}",
    `answer: ${ANSWER}`
  ]);
});

test("the token is reused for the second call, and usage adds up both calls", async () => {
  const { result, requests } = await withScriptedFetch(WATSONX_TURNS, ENV, main);
  assert.equal(requests.filter((request) => request.url.includes("iam.cloud.ibm.com")).length, 1);
  assert.equal(requests[2]!.headers.authorization, "Bearer iam-access-token");
  assert.equal(jsonBody(requests[2]!).model, undefined);
  assert.equal(result.usage?.inputTokens, 402 + 455);
  assert.equal(result.usage?.outputTokens, 21 + 13);
});

test("WATSONX_AI_URL picks the region", async () => {
  const { requests } = await withScriptedFetch(WATSONX_TURNS, { ...ENV, WATSONX_AI_URL: "https://eu-de.ml.cloud.ibm.com" }, main);
  assert.equal(requests[1]!.url, "https://eu-de.ml.cloud.ibm.com/ml/v1/text/chat_stream?version=2026-04-20");
});

test("a missing project stops the run before any request", async () => {
  await assert.rejects(
    withScriptedFetch([], { WATSONX_AI_APIKEY: "placeholder", WATSONX_AI_PROJECT_ID: "" }, main),
    { message: "watsonx:ibm/granite-4-h-small needs a project: set WATSONX_AI_PROJECT_ID, or build the provider with createWatsonxChatProvider." }
  );
});
