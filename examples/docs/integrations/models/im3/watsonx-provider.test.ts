// integrations/models/watsonx, Options: a provider built with a space and a token function sends
// space_id, calls the token function instead of IBM Cloud IAM, and goes to the region it names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, watsonxInSpace } from "./watsonx-provider.ts";
import { jsonBody, sseResponse, withScriptedFetch } from "./scripted-fetch.ts";

const answer = () =>
  sseResponse([
    { id: "c", model_id: "ibm/granite-4-h-small", choices: [{ index: 0, delta: { role: "assistant", content: "Lisbon." } }] },
    { id: "c", model_id: "ibm/granite-4-h-small", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32 } }
  ]);

test("space_id, the token function and the region reach the request; no IAM exchange happens", async () => {
  let minted = 0;
  const mint = async () => {
    minted += 1;
    return "token-from-your-code";
  };
  const { result, requests } = await withScriptedFetch([answer], {}, () => main("space-42", mint));
  assert.equal(result.content, "Lisbon.");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, "https://eu-de.ml.cloud.ibm.com/ml/v1/text/chat_stream?version=2026-04-20");
  assert.equal(requests[0]!.headers.authorization, "Bearer token-from-your-code");
  const body = jsonBody(requests[0]!);
  assert.equal(body.space_id, "space-42");
  assert.equal(body.project_id, undefined);
  assert.equal(minted, 1);
});

test("the provider's id is watsonx:<model>", () => {
  assert.equal(watsonxInSpace("s", async () => "t").id, "watsonx:ibm/granite-4-h-small");
});
