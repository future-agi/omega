// Pins the lines the Models and providers page's output blocks show, one test per script.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { main as modelParameters } from "./model-parameters-output.ts";
import { main as ownEndpoint } from "./own-endpoint-output.ts";
import { main as ownProvider } from "./own-provider-output.ts";
import { main as retry } from "./retry-output.ts";
import { main as router } from "./router-output.ts";
import { main as vendorString } from "./vendor-string-output.ts";
import { main as vertex } from "./vertex-output.ts";

function logged(t: TestContext): () => string[] {
  const log = t.mock.method(console, "log", () => {});
  return () => log.mock.calls.map((call) => call.arguments.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" "));
}

test("own-endpoint-output.ts", async (t) => {
  const lines = logged(t);
  await ownEndpoint();
  assert.deepEqual(lines(), [
    "Lisbon is the capital of Portugal.",
    "sent to: https://llm.internal.example/v1/chat/completions, model qwen2.5-7b-instruct"
  ]);
});

test("vendor-string-output.ts", async () => {
  assert.deepEqual(await vendorString(), [
    "secret read: groq-api-key",
    "sent to: https://api.groq.com/openai/v1/chat/completions, model openai/gpt-oss-120b",
    "answer: Lisbon is the capital of Portugal."
  ]);
});

test("vertex-output.ts", async (t) => {
  const lines = logged(t);
  await vertex();
  assert.deepEqual(lines(), [
    "vertex:gemini-3.5-flash: Lisbon is the capital of Portugal.",
    "token exchange: signed-jwt; model call: aiplatform.googleapis.com, model google/gemini-3.5-flash"
  ]);
});

test("model-parameters-output.ts", async () => {
  assert.deepEqual(await modelParameters(), [
    'anthropic: {"temperature":0.2} -> Crumb & Co.',
    'gemini: {"reasoning_effort":"low"} -> Rise Up.'
  ]);
});

test("retry-output.ts", async (t) => {
  const lines = logged(t);
  await retry();
  assert.deepEqual(lines(), ["retry 1 in 500 ms", "retry 2 in 1000 ms", "Lisbon is the capital of Portugal.", "requests sent: 3"]);
});

test("router-output.ts", async () => {
  const lines = await router();
  assert.deepEqual(lines.slice(0, 3), ['routerId: "support-model"', 'providerId: "anthropic:claude-sonnet-4-6"', "attempt: 2"]);
  assert.match(lines.find((line) => line.startsWith("fallbackFailures:"))!, /openai:gpt-6-luna failed: 500/);
  assert.equal(lines.at(-1), "answer: Lisbon is the capital of Portugal.");
});

test("own-provider-output.ts", async (t) => {
  const lines = logged(t);
  await ownProvider();
  assert.deepEqual(lines(), [
    'Lisbon is the capital of Portugal. {"inputTokens":21,"outputTokens":8,"totalTokens":29}',
    "the service received:",
    "  system: Answer in one sentence.",
    "  user: What is the capital of Portugal?"
  ]);
});

test("provider-cli-output.ts", async () => {
  const { main: providerCli } = await import("./provider-cli-output.ts");
  const lines = providerCli();
  assert.deepEqual(lines.slice(0, 2), [
    '$ omega provider add google --key-stdin --label "Gemini key"',
    'Added acct_google_<id>  google  api-key …-key  "Gemini key"  local/providers-v2  active'
  ]);
  assert.ok(lines.includes("key found  google/api/gemini-3.5-flash  transport=chat-completions  credential=account  account=acct_google_<id>  (not checked with google)"));
  assert.ok(lines.includes("google/api/gemini-3.5-flash   transport=chat-completions   catalogued=yes"));
  assert.ok(lines.includes("google  Google (Gemini)"));
});
