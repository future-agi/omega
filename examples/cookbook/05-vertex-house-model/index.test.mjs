// Keyless test for cookbook 05. Run: node --test examples/cookbook/05-vertex-house-model/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { verify } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVertexGeminiProvider, knownModelPrice, vertexGeminiProviderId } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { FAKE_ACCESS_TOKEN, demoServiceAccount, fakeVertexFetch } from "./fake-vertex.mjs";
import { VERTEX_TURNS, createModel, houseModel, loadServiceAccount, runConverter } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const CHAT_URL = "https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/endpoints/openapi/chat/completions";
const ANSWER = "250 USD is 230.00 EUR at 0.92 EUR per USD.";
const chatCalls = (fetch) => fetch.calls.filter((call) => call.url.endsWith("/chat/completions"));
const base64urlJson = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

test("the agent runs on the house model: one token exchange, two chat requests, the tool in between", async () => {
  const { model, fetch } = createModel();
  const result = await runConverter({ model });

  assert.equal(model.id, "vertex:gemini-3.5-flash");
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["convert_to_eur", true, { amount: 250, currency: "USD", rate: 0.92, eur: 230 }]
  ]);
  assert.equal(result.content, ANSWER);
  assert.deepEqual(result.usage, { inputTokens: 291, outputTokens: 43, totalTokens: 334 });

  // The token is minted once and reused: the cache holds it until shortly before it expires.
  assert.deepEqual(fetch.calls.map((call) => call.url), ["https://oauth2.googleapis.com/token", CHAT_URL, CHAT_URL]);
  for (const call of chatCalls(fetch)) {
    assert.equal(call.headers.authorization, `Bearer ${FAKE_ACCESS_TOKEN}`);
    assert.equal(call.body.model, "google/gemini-3.5-flash");
    // Full thinking by default, and the runtime streams.
    assert.equal(call.body.reasoning_effort, "high");
    assert.equal(call.body.extra_body, undefined);
    assert.equal(call.body.stream, true);
  }
  assert.deepEqual(chatCalls(fetch)[0].body.tools.map((schema) => schema.function.name), ["convert_to_eur"]);
});

test("the token request is a JWT signed with the service-account key", async () => {
  const { model, fetch, key, publicKey } = createModel();
  await runConverter({ model });
  const form = new URLSearchParams(fetch.calls[0].body);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [header, claims, signature] = form.get("assertion").split(".");
  assert.deepEqual(base64urlJson(header), { alg: "RS256", typ: "JWT" });
  const payload = base64urlJson(claims);
  assert.equal(payload.iss, key.client_email);
  assert.equal(payload.aud, "https://oauth2.googleapis.com/token");
  assert.equal(payload.scope, "https://www.googleapis.com/auth/cloud-platform");
  assert.equal(payload.exp - payload.iat, 3600);
  // Signed with the private key: the public half verifies it.
  assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url")), true);
});

test("Gemini's thought signature is replayed on the next turn; an unsigned sibling call gets Google's skip value", async () => {
  const { model, fetch } = createModel();
  await runConverter({ model });
  const replayed = chatCalls(fetch)[1].body.messages.find((message) => message.role === "assistant");
  assert.deepEqual(replayed.tool_calls.map((call) => [call.id, call.extra_content]), [["call_1", { google: { thought_signature: "sig-convert-1" } }]]);

  // Two calls in one turn, only the first signed (as Gemini does for parallel calls).
  const { key } = demoServiceAccount();
  const parallel = fakeVertexFetch({
    turns: [
      {
        toolCalls: [
          { id: "call_a", name: "convert_to_eur", arguments: { amount: 10, currency: "GBP" }, thoughtSignature: "sig-a" },
          { id: "call_b", name: "convert_to_eur", arguments: { amount: 1000, currency: "JPY" } }
        ]
      },
      { content: "10 GBP is 11.70 EUR and 1000 JPY is 6.20 EUR." }
    ]
  });
  const result = await runConverter({ model: houseModel({ serviceAccount: key, project: key.project_id, fetch: parallel }), question: "10 GBP and 1000 JPY in euros?" });
  assert.deepEqual(result.toolResults.map((call) => call.content.eur), [11.7, 6.2]);
  const siblings = chatCalls(parallel)[1].body.messages.find((message) => message.role === "assistant").tool_calls;
  assert.deepEqual(siblings.map((call) => call.extra_content.google.thought_signature), ["sig-a", "skip_thought_signature_validator"]);
});

test("reasoningEffort: '' turns thinking off on the wire, and a region changes the host and the provider id", async () => {
  const { key } = demoServiceAccount({ project: "eu-project" });
  const fetch = fakeVertexFetch({ turns: [{ content: "ok" }] });
  const regional = houseModel({ serviceAccount: key, project: "eu-project", location: "europe-west4", reasoningEffort: "", fetch });
  assert.equal(regional.id, "vertex:gemini-3.5-flash@europe-west4");
  assert.equal(vertexGeminiProviderId("gemini-3.5-flash", "global"), "vertex:gemini-3.5-flash");

  await regional.generate({ messages: [{ role: "user", content: "hi" }] });
  const [chat] = chatCalls(fetch);
  assert.equal(chat.url, "https://europe-west4-aiplatform.googleapis.com/v1/projects/eu-project/locations/europe-west4/endpoints/openapi/chat/completions");
  // No reasoning_effort value disables Gemini thinking on this endpoint; a zero thinking budget does.
  assert.equal(chat.body.reasoning_effort, undefined);
  assert.deepEqual(chat.body.extra_body, { google: { thinking_config: { thinking_budget: 0 } } });
});

test("a tokenSource can replace the key (F-115); without either the provider refuses to build", async () => {
  const fetch = fakeVertexFetch({ turns: VERTEX_TURNS });
  let asked = 0;
  const model = createVertexGeminiProvider({
    project: "demo-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource: async () => `from-my-refresher-${(asked += 1)}`,
    fetch
  });
  const result = await runConverter({ model });
  assert.equal(result.content, ANSWER);
  // No token exchange: every chat request asked the tokenSource for its bearer.
  assert.deepEqual(fetch.calls.map((call) => call.headers.authorization), ["Bearer from-my-refresher-1", "Bearer from-my-refresher-2"]);

  assert.throws(
    () => createVertexGeminiProvider({ project: "demo-project", location: "global", model: "gemini-3.5-flash" }),
    /createVertexGeminiProvider needs a serviceAccount or a tokenSource to authenticate with Vertex\./
  );
});

test("a refused token exchange fails the run before any chat request", async () => {
  const { key } = demoServiceAccount();
  const fetch = fakeVertexFetch({ turns: VERTEX_TURNS, tokenStatus: 400 });
  const model = houseModel({ serviceAccount: key, project: key.project_id, fetch });
  await assert.rejects(runConverter({ model }), /vertex token exchange failed: 400 /);
  assert.equal(chatCalls(fetch).length, 0);
});

test("the house model has a built-in price, so a USD spend budget needs no price table", async () => {
  assert.deepEqual(knownModelPrice("vertex:gemini-3.5-flash"), { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 });
  const { model, fetch } = createModel();
  const result = await runConverter({ model, spendBudget: { maxRunUsd: 0.01, mode: "block" } });
  assert.equal(result.content, ANSWER);
  // 291 input and 43 output tokens at $1.50 and $9 per million.
  assert.ok(Math.abs(result.usage.costUsd - (291 * 1.5 + 43 * 9) / 1e6) < 1e-12, String(result.usage.costUsd));
  // Under a budget every request carries an output cap.
  for (const call of chatCalls(fetch)) assert.equal(typeof call.body.max_tokens, "number");
});

test("loadServiceAccount finds the key through OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS", () => {
  const dir = tempDir("omega-cookbook-05-");
  const { key } = demoServiceAccount();
  const keyFile = join(dir, "key.json");
  writeFileSync(keyFile, JSON.stringify(key));
  const notAKey = join(dir, "not-a-key.json");
  writeFileSync(notAKey, JSON.stringify({ hello: "world" }));

  assert.equal(loadServiceAccount({ GOOGLE_APPLICATION_CREDENTIALS: keyFile }).client_email, key.client_email);
  assert.equal(loadServiceAccount({ OMEGA_VERTEX_SA: keyFile, GOOGLE_APPLICATION_CREDENTIALS: "/nowhere.json" }).client_email, key.client_email);
  // OMEGA_VERTEX_CREDS wins, even when it points at a bad file.
  assert.throws(() => loadServiceAccount({ OMEGA_VERTEX_CREDS: notAKey, GOOGLE_APPLICATION_CREDENTIALS: keyFile }), /not a service-account key/);
  assert.throws(() => loadServiceAccount({}), /Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS\./);
  assert.throws(() => loadServiceAccount({ OMEGA_VERTEX_CREDS: join(dir, "missing.json") }), /Vertex credentials file is not readable: /);
});

test("node examples/cookbook/05-vertex-house-model/index.mjs prints the answer and the wire", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^provider: vertex:gemini-3\.5-flash$/m);
  assert.match(run.stdout, /^answer: 250 USD is 230\.00 EUR at 0\.92 EUR per USD\.$/m);
  assert.match(run.stdout, /^wire: POST https:\/\/oauth2\.googleapis\.com\/token \(token exchange\)$/m);
  assert.match(run.stdout, /reasoning_effort=high replayed_signature=sig-convert-1$/m);
});
