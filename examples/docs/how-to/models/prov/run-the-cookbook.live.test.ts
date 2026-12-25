// Run the cookbook on your provider, live: the page's commands, each on the model it names.
// The Ollama and Vertex AI runs need no vendor key; the OpenAI, Anthropic and three-vendor runs need
// that vendor's key and bill its account, so each is skipped until its key is set.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { type CommandRun, OLLAMA_BASE_URL, OLLAMA_MODEL, keySkip, ollamaSkip, runCommand, vertexEnv } from "../../../_shared/live-command.ts";

const WEATHER = /^answer: .*sunny.*24/im;
// A 3B local model calls the tool reliably but sometimes garbles the number in its answer
// ("2 mgC", "2 inches" in 2 of 5 runs), so the Ollama run checks the tool line and "sunny" only.
const WEATHER_LOCAL = /^answer: .*sunny/im;
const TOOL = /^tool get_weather ok=true/m;
// Only a live model reports usage; the scripted model the recipe falls back to prints no usage line.
const LIVE = /^usage: \{"inputTokens":\d+/m;

test("recipe 01 on OpenAI", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["examples/cookbook/01-first-agent/index.mjs"], { env: { OMEGA_LIVE_MODEL: "openai:gpt-6-luna" } });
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

// Recipe 23 caps its live run at two calls, one per turn. Before its agent turned working memory off,
// gpt-4o-mini called `update_working_memory` on turn 1 and the cap refused turn 2 (exit 1). Both
// routes to the README's example model are checked: OpenAI's own and OpenRouter's.
const SESSION_MEMORY = "examples/cookbook/23-session-memory-assistant/index.mjs";
function assertSessionMemoryRun(run: CommandRun): void {
  assert.equal(run.code, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /Live call budget/);
  assert.match(run.stdout, /^ {2}recalled 0, stored 2 \(scope session\)$/m);
  // A live answer that repeats turn 1's word for word is stored once, so turn 2 may store 1 record.
  assert.match(run.stdout, /^ {2}recalled 2, stored [12] \(scope session\)$/m);
  assert.match(run.stdout.split("When does my flight leave")[1] ?? "", /07:40/, "turn 2 answers from memory");
  assert.match(run.stdout, /^memory file: [34] records, all in session trip-1: true$/m);
}

test("recipe 23 on OpenAI", { skip: keySkip("OPENAI_API_KEY") }, () => {
  assertSessionMemoryRun(runCommand("node", [SESSION_MEMORY], { env: { OMEGA_LIVE_MODEL: "openai:gpt-6-luna" } }));
});

test("recipe 23 on OpenRouter", { skip: keySkip("OPENROUTER_API_KEY") }, () => {
  assertSessionMemoryRun(runCommand("node", [SESSION_MEMORY], { env: { OMEGA_LIVE_MODEL: "openrouter:openai/gpt-4o-mini" } }));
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
