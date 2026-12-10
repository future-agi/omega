// integrations/models/sap-ai-core: the minimal example exchanges the AICORE_SERVICE_KEY client
// credentials for a token once, finds the orchestration deployment once, streams both turns through
// it, and the output block shows what was sent. A missing key stops the run before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sap-ai-core.ts";
import { ANSWER, API_URL, ENV, SAP_TURNS, main as output } from "./sap-ai-core-output.ts";
import { jsonBody, withScriptedFetch } from "./scripted-fetch.ts";

const COMPLETION = `${API_URL}/v2/inference/deployments/d0a1b2c3/v2/completion`;

test("the output block prints the token exchange, the deployment lookup and the envelope", async () => {
  assert.deepEqual(await output(), [
    "request 1: POST https://my-subaccount.authentication.eu10.hana.ondemand.com/oauth/token",
    "  body: grant_type client_credentials, client_id <clientid>, client_secret <clientsecret>",
    `request 2: GET ${API_URL}/v2/lm/deployments?scenarioId=orchestration&status=RUNNING`,
    "  ai-resource-group: default",
    `request 3: POST ${COMPLETION}`,
    "  authorization: Bearer sap-oauth-token",
    "  body: model \"anthropic--claude-4.5-sonnet\", tools [get_weather]",
    "  history [system], template [user {{?omega_text_0}}]",
    `request 4: POST ${COMPLETION}`,
    "  history [system, user, assistant], template [tool {{?omega_text_0}}]",
    "  omega_text_0: {\"city\":\"Lisbon\",\"forecast\":\"sunny, 24 degrees\"}",
    `answer: ${ANSWER}`
  ]);
});

test("the user's text reaches the model as a placeholder value, the stream is on, and usage adds up both calls", async () => {
  const { result, requests } = await withScriptedFetch(SAP_TURNS, ENV, main);
  assert.equal(result.content, ANSWER);
  const first = jsonBody(requests[2]!) as { config: { stream?: unknown; modules: { prompt_templating: { model: { params?: unknown } } } }; placeholder_values?: unknown };
  assert.deepEqual(first.placeholder_values, { omega_text_0: "What's the weather in Lisbon today?" });
  assert.deepEqual(first.config.stream, { enabled: true });
  assert.deepEqual(first.config.modules.prompt_templating.model.params, { stream_options: { include_usage: true } });
  assert.equal(requests[3]!.headers.authorization, "Bearer sap-oauth-token");
  assert.equal(result.usage?.inputTokens, 380 + 431);
  assert.equal(result.usage?.outputTokens, 18 + 12);
});

test("AICORE_RESOURCE_GROUP picks the resource group of the lookup and the calls", async () => {
  const { requests } = await withScriptedFetch(SAP_TURNS, { ...ENV, AICORE_RESOURCE_GROUP: "team-a" }, main);
  assert.deepEqual(requests.slice(1).map((request) => request.headers["ai-resource-group"]), ["team-a", "team-a", "team-a"]);
});

test("a missing service key stops the run before any request", async () => {
  await assert.rejects(withScriptedFetch([], { AICORE_SERVICE_KEY: "" }, main), {
    message: "sap-ai-core:anthropic--claude-4.5-sonnet needs an SAP AI Core service key: set AICORE_SERVICE_KEY to the key's JSON, or build the provider with createSapAiCoreChatProvider."
  });
});
