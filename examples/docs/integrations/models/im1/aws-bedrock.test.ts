// The AWS Bedrock page: the bedrock: prefix and createBedrockProvider run the real Converse provider
// against a Bedrock stand-in that answers in AWS event-stream frames and checks every SigV4
// signature. The tests pin what Bedrock receives, and the behaviours the page states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { BEDROCK_MODELS } from "../../../_shared/models.ts";
import { main as options } from "./aws-bedrock-options.ts";
import { main as output } from "./aws-bedrock-output.ts";
import { main } from "./aws-bedrock.ts";
import { KEYS, awsEnvironment, bedrockStandIn, writeAwsProfile } from "./bedrock-stand-in.ts";

import { markTestFetch } from "@omega/core/testing";
const NOVA_URL = "https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse-stream";

test("aws-bedrock: the agent runs a tool loop on ConverseStream, signed from the AWS variables", async (t) => {
  t.mock.method(console, "log", () => {});
  const restoreEnv = awsEnvironment({ AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey, AWS_REGION: "us-east-1" });
  const standIn = bedrockStandIn([
    { toolUse: { id: "tooluse_1", name: "get_weather", input: "{\"city\":\"Lisbon\"}" } },
    { text: "In Lisbon today it is sunny and 24 degrees." }
  ], "us-east-1");
  t.after(() => { standIn.restore(); restoreEnv(); });

  const result = await main();
  assert.equal(result.content, "In Lisbon today it is sunny and 24 degrees.");
  assert.deepEqual(standIn.requests.map((request) => request.url), [NOVA_URL, NOVA_URL]);
  assert.equal(standIn.requests[0]!.signedHeaders, "accept;content-type;host;x-amz-content-sha256;x-amz-date");
  const first = standIn.requests[0]!.body as { system: unknown; toolConfig: { tools: Array<{ toolSpec: { name: string } }> } };
  assert.deepEqual(first.system, [{ text: "Call get_weather, then answer in one sentence." }, { cachePoint: { type: "default" } }]);
  assert.deepEqual(first.toolConfig.tools.map((entry) => entry.toolSpec.name), ["get_weather"]);
  const last = (standIn.requests[1]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>).at(-1)!;
  assert.equal(last.role, "user");
  assert.deepEqual(Object.keys(last.content[0]!), ["toolResult"], "the tool result goes back as a toolResult block");
  assert.deepEqual(result.usage && { input: result.usage.inputTokens, output: result.usage.outputTokens }, { input: 240, output: 30 });
});

test("aws-bedrock: a signature made with the wrong secret is refused, as Bedrock refuses it", async (t) => {
  t.mock.method(console, "log", () => {});
  const restoreEnv = awsEnvironment({ AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: "not-the-secret", AWS_REGION: "us-east-1" });
  const standIn = bedrockStandIn([{ text: "never sent" }], "us-east-1");
  t.after(() => { standIn.restore(); restoreEnv(); });
  await assert.rejects(main(), /failed: 403 InvalidSignatureException \{"message":"The request signature we calculated does not match/);
  assert.equal(standIn.requests.length, 0);
});

test("aws-bedrock: a Bedrock API key is sent as a bearer token, with no signature", async (t) => {
  const restoreEnv = awsEnvironment({ AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key", AWS_REGION: "us-east-1" });
  const requests: Array<Record<string, string>> = [];
  const guarded = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (_url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    requests.push(headers);
    return Response.json({ output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn" });
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = guarded; restoreEnv(); });

  const provider = createProviderFromModel(BEDROCK_MODELS.claude);
  await provider.generate({ agent: { id: "a", name: "a", instructions: "", model: provider.id }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });
  assert.equal(requests[0]!.authorization, "Bearer bedrock-api-key");
  assert.equal(requests[0]!["x-amz-date"], undefined);
});

test("aws-bedrock: with no region or no credentials, the first call names what to set", async (t) => {
  let restoreEnv = awsEnvironment({ AWS_ACCESS_KEY_ID: KEYS.accessKeyId, AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey });
  t.after(() => restoreEnv());
  t.mock.method(console, "log", () => {});
  await assert.rejects(main(), {
    message: `Model provider bedrock:amazon.nova-lite-v1:0 has no AWS region: set AWS_REGION, pass region, or set region in the AWS profile.`
  });
  restoreEnv();
  restoreEnv = awsEnvironment({ AWS_REGION: "us-east-1" });
  await assert.rejects(main(), /^Error: Model provider bedrock:amazon\.nova-lite-v1:0: No AWS credentials found: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
});

test("aws-bedrock: createBedrockProvider reads the profile, and sends the region, cap and thinking fields", async (t) => {
  const restoreEnv = awsEnvironment({});
  writeAwsProfile("bedrock-dev", "eu-central-1");
  const standIn = bedrockStandIn([{ text: "Air scatters blue light more than red light." }], "us-west-2");
  t.after(() => { standIn.restore(); restoreEnv(); });

  const result = await options();
  assert.equal(result.content, "Air scatters blue light more than red light.");
  assert.match(standIn.requests[0]!.url, /^https:\/\/bedrock-runtime\.us-west-2\.amazonaws\.com\//, "the region option wins over the profile's");
  const body = standIn.requests[0]!.body;
  assert.deepEqual(body.inferenceConfig, { maxTokens: 4096 });
  assert.deepEqual(body.additionalModelRequestFields, { thinking: { type: "enabled", budget_tokens: 2048 } });
});

test("aws-bedrock: every model id the page shows builds a provider", () => {
  for (const id of Object.values(BEDROCK_MODELS)) {
    assert.equal(createProviderFromModel(id, { env: {} }).id, id);
  }
});

test("aws-bedrock: the output block prints both signed ConverseStream requests and the answer", async () => {
  const lines = await output();
  assert.equal(lines.filter((line) => line.startsWith(`request `) && line.endsWith(NOVA_URL)).length, 2);
  assert.ok(lines.includes("  tools [get_weather], last message: user toolResult"));
  assert.equal(lines.at(-1), "usage: 240 input and 30 output tokens over 2 calls");
});
