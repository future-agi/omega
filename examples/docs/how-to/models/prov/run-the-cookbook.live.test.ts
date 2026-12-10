// Run the cookbook on your provider, live: the page's commands, each on the model it names.
// The Ollama and Vertex AI runs need no vendor key; the OpenAI, Anthropic and three-vendor runs need
// that vendor's key and bill its account, so each is skipped until its key is set.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { OLLAMA_BASE_URL, OLLAMA_MODEL, keySkip, ollamaSkip, runCommand, vertexEnv } from "../../../_shared/live-command.ts";

const WEATHER = /^answer: .*sunny.*24/im;
// A 3B local model calls the tool reliably but sometimes garbles the number in its answer
// ("2 mgC", "2 inches" in 2 of 5 runs), so the Ollama run checks the tool line and "sunny" only.
const WEATHER_LOCAL = /^answer: .*sunny/im;
const TOOL = /^tool get_weather ok=true/m;
// Only a live model reports usage; the scripted model the recipe falls back to prints no usage line.
const LIVE = /^usage: \{"inputTokens":\d+/m;

test("recipe 01 on OpenAI", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["examples/cookbook/01-first-agent/index.mjs"], { env: { OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" } });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, WEATHER);
  assert.match(run.stdout, TOOL);
  assert.match(run.stdout, LIVE);
});

test("recipe 12 on Anthropic", { skip: keySkip("ANTHROPIC_API_KEY") }, () => {
  const run = runCommand("node", ["examples/cookbook/12-approval-gated-ops-agent/index.mjs"], { env: { OMEGA_LIVE_MODEL: "anthropic:claude-sonnet-4-6" } });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^answer: \S/m, "the model answered");
  assert.match(run.stdout, /^ran: /m);
});

test("recipe 01 on a local OpenAI-compatible server (Ollama)", { skip: await ollamaSkip() }, () => {
  const run = runCommand("node", ["examples/cookbook/01-first-agent/index.mjs"], {
    env: { OMEGA_LIVE_MODEL: `openai-compatible:${OLLAMA_MODEL}`, OMEGA_LIVE_BASE_URL: OLLAMA_BASE_URL }
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, WEATHER_LOCAL);
  assert.match(run.stdout, TOOL);
  assert.match(run.stdout, LIVE);
});

const vertex = await vertexEnv();

test("recipe 01 on Vertex AI", { skip: "skip" in vertex ? vertex.skip : undefined }, () => {
  if ("skip" in vertex) return;
  const run = runCommand("node", ["examples/cookbook/01-first-agent/index.mjs"], {
    env: { OMEGA_LIVE_MODEL: "vertex:gemini-3.5-flash", OMEGA_VERTEX_CREDS: vertex.env.OMEGA_VERTEX_CREDS! }
  });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, WEATHER);
  assert.match(run.stdout, TOOL);
  assert.match(run.stdout, LIVE);
});

test("the mixed-provider desk on Groq, Anthropic and OpenAI", { skip: keySkip("GROQ_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/prov/mixed-provider-desk.ts"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^route: /m);
  assert.match(run.stdout, /^ {2}billing: \S/m, "the billing agent answered");
  assert.match(run.stdout, /^one ledger: [1-9]\d* tokens/m, "the shared ledger counted real tokens");
});
