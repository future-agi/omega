// integrations/models/sap-ai-core, Options: a provider built with a resource group, a deployment id and
// a response format calls that deployment in that group with no lookup, and sends the response format
// in the prompt, with the user's text moved into a placeholder value.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, sapForTeam } from "./sap-ai-core-provider.ts";
import { API_URL, SERVICE_KEY } from "./sap-ai-core-output.ts";
import { jsonBody, jsonResponse, withScriptedFetch } from "./scripted-fetch.ts";

const REPLY = "{\"city\":\"Lisbon\"}";

const answer = () =>
  new Response(
    [
      { request_id: "r", final_result: { id: "c", object: "chat.completion.chunk", created: 1, model: "amazon--nova-pro", choices: [{ index: 0, delta: { role: "assistant", content: REPLY } }] } },
      { request_id: "r", final_result: { id: "c", object: "chat.completion.chunk", created: 1, model: "amazon--nova-pro", choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 6, total_tokens: 46 } } }
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );

test("the deployment, the resource group and the response format reach the request; no lookup happens", async () => {
  const token = () => jsonResponse({ access_token: "sap-oauth-token", expires_in: 43199 });
  const { result, requests } = await withScriptedFetch([token, answer], {}, () => main(JSON.stringify(SERVICE_KEY)));
  assert.equal(result.content, REPLY);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.url, `${API_URL}/v2/inference/deployments/d0a1b2c3/v2/completion`);
  assert.equal(requests[1]!.headers["ai-resource-group"], "team-a");
  const body = jsonBody(requests[1]!) as {
    config: { modules: { prompt_templating: { prompt: unknown; model: { name: string } } } };
    messages_history: unknown;
    placeholder_values: unknown;
  };
  assert.equal(body.config.modules.prompt_templating.model.name, "amazon--nova-pro");
  assert.deepEqual(body.config.modules.prompt_templating.prompt, {
    template: [{ role: "user", content: "{{?omega_text_0}}" }],
    response_format: { type: "json_object" }
  });
  assert.deepEqual(body.placeholder_values, { omega_text_0: "Which city is the capital of Portugal?" });
  assert.deepEqual(body.messages_history, [{ role: "system", content: "Answer with a JSON object." }]);
});

test("the provider's id is sap-ai-core:<model>", () => {
  assert.equal(sapForTeam(JSON.stringify(SERVICE_KEY)).id, "sap-ai-core:amazon--nova-pro");
});
