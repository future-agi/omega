// integrations/models/azure-openai: the minimal example reaches the deployment's Chat Completions URL
// with the api-version query, the key from AZURE_OPENAI_API_KEY in the `api-key` header (never as a
// bearer), and the endpoint from AZURE_OPENAI_ENDPOINT; without an endpoint the run fails before any
// request; a tool whose name has a dot is offered under a legal name and mapped back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AZURE_OPENAI_DEFAULT_API_VERSION, runAgent, tool } from "@omega/core";
import { AZURE_DOCS_ENDPOINT, AZURE_ENDPOINT_ENV, MODELS } from "../../../_shared/models.ts";
import { replyExchange } from "../../../_shared/wire-builders.ts";
import { main as output } from "./azure-openai-output.ts";
import { main } from "./azure-openai.ts";
import { ANSWER, captureWire, weatherExchanges } from "./vendor-wire.ts";

const DEPLOYMENT_URL = `${AZURE_DOCS_ENDPOINT}/openai/deployments/my-gpt-4o/chat/completions?api-version=${AZURE_OPENAI_DEFAULT_API_VERSION}`;
const ENDPOINT = { [AZURE_ENDPOINT_ENV]: AZURE_DOCS_ENDPOINT };

test(`${MODELS.azure}: two calls to the deployment URL, the key from AZURE_OPENAI_API_KEY as api-key`, async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await captureWire(
    weatherExchanges(MODELS.azure),
    { ...ENDPOINT, AZURE_OPENAI_API_KEY: "placeholder-key" },
    main
  );
  assert.equal(result.content, ANSWER);
  assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), [`POST ${DEPLOYMENT_URL}`, `POST ${DEPLOYMENT_URL}`]);
  for (const request of requests) {
    assert.equal(request.headers["api-key"], "placeholder-key");
    assert.equal(request.headers.authorization, undefined, "an Azure key is never sent as a bearer");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.recorded.view.wire, "chat-completions");
    assert.equal(request.recorded.body.model, "my-gpt-4o");
    assert.equal(request.recorded.body.stream, true, "the runtime streams by default");
    assert.deepEqual(request.recorded.body.stream_options, { include_usage: true });
  }
  // Two replies of 50 input and 10 output tokens each, from the final stream chunks.
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120 });
});

test(`${MODELS.azure}: with AZURE_OPENAI_API_KEY unset, no key header is sent`, async (t) => {
  t.mock.method(console, "log", () => {});
  const saved = process.env.AZURE_OPENAI_API_KEY;
  delete process.env.AZURE_OPENAI_API_KEY;
  t.after(() => {
    if (saved !== undefined) process.env.AZURE_OPENAI_API_KEY = saved;
  });
  const { requests } = await captureWire(weatherExchanges(MODELS.azure), ENDPOINT, main);
  assert.equal(requests[0]!.headers["api-key"], undefined);
  assert.equal(requests[0]!.headers.authorization, undefined);
});

test(`${MODELS.azure}: with AZURE_OPENAI_ENDPOINT unset, the run fails before any request`, async (t) => {
  t.mock.method(console, "log", () => {});
  const saved = process.env[AZURE_ENDPOINT_ENV];
  delete process.env[AZURE_ENDPOINT_ENV];
  t.after(() => {
    if (saved !== undefined) process.env[AZURE_ENDPOINT_ENV] = saved;
  });
  await assert.rejects(
    captureWire([], { AZURE_OPENAI_API_KEY: "placeholder-key" }, main),
    /azure:my-gpt-4o needs an endpoint: set AZURE_OPENAI_ENDPOINT/
  );
});

test("the output block prints the endpoint, the headers and the body fields", async () => {
  assert.deepEqual(await output(), [
    `request 1: POST ${DEPLOYMENT_URL}`,
    "  accept: text/event-stream",
    "  api-key: <AZURE_OPENAI_API_KEY>",
    "  content-type: application/json",
    '  body: model "my-gpt-4o", tools [get_weather], stream true',
    '        stream_options {"include_usage":true}',
    `request 2: POST ${DEPLOYMENT_URL}`,
    '  body: model "my-gpt-4o", tool result {"city":"Lisbon","forecast":"sunny, 24 degrees"}',
    `answer: ${ANSWER}`
  ]);
});

test("a dotted tool name goes out as weather_today and the call comes back to weather.today", async () => {
  const today = tool({
    name: "weather.today",
    description: "Today's forecast for a city.",
    inputSchema: { city: "string" },
    execute: ({ city }: { city: string }) => ({ city, forecast: "sunny" })
  });
  const call = { id: "call_01", name: "weather_today", arguments: { city: "Lisbon" } };
  const { result } = await captureWire(
    [
      replyExchange(MODELS.azure, { id: "01", toolCalls: [call] }, { tools: ["weather_today"] }),
      replyExchange(MODELS.azure, { id: "02", text: "Sunny." }, { toolResultIncludes: ["sunny"] })
    ],
    { ...ENDPOINT, AZURE_OPENAI_API_KEY: "placeholder-key" },
    () => runAgent({ name: "Helper", instructions: "Use the tool.", model: MODELS.azure, tools: [today] }, "Lisbon?")
  );
  assert.deepEqual(result.toolResults.map((toolResult) => toolResult.name), ["weather.today"]);
  assert.equal(result.content, "Sunny.");
});
