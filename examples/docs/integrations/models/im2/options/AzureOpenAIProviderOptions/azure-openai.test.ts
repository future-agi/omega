// "Build the provider in code" on integrations/models/azure-openai: the Entra ID token is fetched for
// the request and sent as a bearer with no api-key header, the schema reaches Azure as
// response_format, and runJson returns the checked value. The entry point's Azure CLI token is cached.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AZURE_OPENAI_DEFAULT_API_VERSION } from "@omega/core";
import { MODELS } from "../../../../../_shared/models.ts";
import { replyExchange } from "../../../../../_shared/wire-builders.ts";
import { captureWire } from "../../vendor-wire.ts";
import { azureCliToken, main } from "./azure-openai.ts";

const ANSWER = { category: "billing", summary: "Charged twice for order A-1042; wants one refunded." };

test("createAzureOpenAIProvider: an Entra token as the bearer, the schema as response_format", async (t) => {
  t.mock.method(console, "log", () => {});
  let tokens = 0;
  const getEntraToken = async () => `entra-token-${(tokens += 1)}`;
  const { result, requests } = await captureWire(
    [replyExchange(MODELS.azure, { text: JSON.stringify(ANSWER) }, { tools: [] })],
    {},
    () => main(getEntraToken)
  );
  assert.deepEqual(result.value, ANSWER);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(
    request!.url,
    `https://my-resource.openai.azure.com/openai/deployments/my-gpt-4o/chat/completions?api-version=${AZURE_OPENAI_DEFAULT_API_VERSION}`
  );
  assert.equal(request!.headers.authorization, "Bearer entra-token-1");
  assert.equal(request!.headers["api-key"], undefined);
  assert.equal(tokens, 1, "the token is fetched for each request");
  assert.deepEqual(request!.recorded.body.response_format, {
    type: "json_schema",
    json_schema: {
      name: "ticket",
      strict: true,
      schema: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["billing", "bug", "other"] },
          summary: { type: "string" }
        },
        additionalProperties: false,
        required: ["category", "summary"]
      }
    }
  });
});

test("createAzureOpenAIProvider: runJson still rejects a reply that breaks the schema", async (t) => {
  t.mock.method(console, "log", () => {});
  await assert.rejects(
    captureWire(
      ["01", "02"].map((id) => replyExchange(MODELS.azure, { text: JSON.stringify({ category: "refund", summary: "x" }), id })),
      {},
      () => main(async () => "entra-token")
    ),
    /Structured output failed validation/
  );
});

test("azureCliToken: asks the Azure CLI once, and again five minutes before the token expires", async () => {
  const calls: string[][] = [];
  let clock = Date.parse("2026-10-03T12:00:00Z");
  const expiresOn = Math.floor(clock / 1000) + 3600;
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, ...args]);
    return JSON.stringify({ accessToken: `entra-${calls.length}`, expires_on: expiresOn, tokenType: "Bearer" });
  };
  const token = azureCliToken(run, () => clock);

  assert.deepEqual(await Promise.all([token(), token()]), ["entra-1", "entra-1"]);
  clock += 50 * 60_000;
  assert.equal(await token(), "entra-1");
  assert.equal(calls.length, 1, "one az call serves every request until the refresh point");
  assert.deepEqual(calls[0], ["az", "account", "get-access-token", "--resource", "https://cognitiveservices.azure.com", "-o", "json"]);

  clock += 6 * 60_000;
  assert.equal(await token(), "entra-2");
  assert.equal(calls.length, 2);
});

test("azureCliToken: reads the older expiresOn field, and asks again after a failed call", async () => {
  let calls = 0;
  const clock = Date.parse("2026-10-03T12:00:00Z");
  const run = async () => {
    calls += 1;
    if (calls === 1) throw new Error("Please run 'az login' to setup account.");
    return JSON.stringify({ accessToken: "entra-old-cli", expiresOn: "2026-10-03T13:00:00Z" });
  };
  const token = azureCliToken(run, () => clock);
  await assert.rejects(token(), /az login/);
  assert.equal(await token(), "entra-old-cli");
  assert.equal(await token(), "entra-old-cli");
  assert.equal(calls, 2);
});
