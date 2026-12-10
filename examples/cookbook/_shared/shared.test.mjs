// Tests for the cookbook harness itself. Run: node --test examples/cookbook/_shared/shared.test.mjs
// The model helpers moved to @omega/core/testing, whose behaviour tests are in
// packages/core/src/testing/*.test.ts. These tests check that the cookbook's paths still re-export
// them, and how they behave inside the cookbook runner (node --test, child processes).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as testing from "@omega/core/testing";
import { runAgent } from "@omega/core";
import * as fixtures from "./fixtures.mjs";
import * as model from "./model.mjs";

const { appendJsonLine, isMain, readJsonLines, tempDir } = fixtures;

// Every live switch and setting, and the key variables of the vendors the tests below name.
const LIVE_ENV = [...testing.LIVE_ENV_VARS, "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY"];
// Start every test from a keyless environment; the live-mode tests set what they need.
for (const name of LIVE_ENV) delete process.env[name];
afterEach(() => {
  for (const name of LIVE_ENV) delete process.env[name];
});

test("model.mjs and fixtures.mjs re-export @omega/core/testing: the same functions, nothing else", () => {
  const moved = ["createLiveModel", "functionModel", "isLive", "lastToolOutputs", "LIVE_ENV_VARS", "liveModelName", "liveModelSpec", "liveOrScripted", "scriptedModel", "toolOutputs", "withCallBudget"];
  assert.deepEqual(Object.keys(model).sort(), [...moved].sort());
  for (const name of moved) assert.equal(model[name], testing[name], name);
  assert.equal(fixtures.startFakeOpenAIServer, testing.startFakeOpenAIServer);
  assert.deepEqual(Object.keys(fixtures).sort(), ["appendJsonLine", "isMain", "readJsonLines", "startFakeOpenAIServer", "tempDir"]);
});

test("a recipe's scripted model runs an agent through the re-export", async () => {
  const scripted = model.liveOrScripted({ scripted: { id: "keyless", turns: ["hello from the script"] } });
  assert.equal(model.isLive(), false);
  assert.equal(scripted.id, "keyless");
  const result = await runAgent({ name: "Hi", instructions: "Say hello.", model: scripted.id }, "hi", { providers: [scripted] });
  assert.equal(result.content, "hello from the script");
  assert.equal(scripted.calls, 1);
});

test("under node --test, OMEGA_LIVE_MODEL is ignored", () => {
  assert.notEqual(process.env.NODE_TEST_CONTEXT, undefined, "node --test marks this process");
  process.env.OMEGA_LIVE_MODEL = "openai:gpt-4o-mini";
  process.env.OPENAI_API_KEY = "placeholder";
  assert.equal(model.isLive(), false);
  assert.equal(model.liveModelName(), undefined);
  assert.equal(model.liveOrScripted({ scripted: { id: "still-keyless", turns: ["x"] } }).id, "still-keyless");
});

test("outside node --test, OMEGA_LIVE_MODEL turns live mode on behind the call cap, with no network call", () => {
  const helper = new URL("./model.mjs", import.meta.url).href;
  const script = [
    `const { isLive, liveModelName, liveOrScripted } = await import(${JSON.stringify(helper)});`,
    `const model = liveOrScripted({ scripted: { id: "keyless", turns: ["x"] }, maxCalls: 3, label: "unit" });`,
    `console.log(JSON.stringify({ live: isLive(), name: liveModelName() ?? null, id: model.id, stream: typeof model.stream, calls: model.calls }));`
  ].join("\n");
  const run = (extra) => {
    const env = { ...process.env, ...extra };
    delete env.NODE_TEST_CONTEXT;
    for (const name of LIVE_ENV) if (!(name in extra)) delete env[name];
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: fileURLToPath(new URL("../../..", import.meta.url)), env, encoding: "utf8" });
  };
  const live = run({ OMEGA_LIVE_MODEL: "anthropic:claude-sonnet-4-6", ANTHROPIC_API_KEY: "placeholder" });
  assert.equal(live.status, 0, live.stderr);
  assert.deepEqual(JSON.parse(live.stdout), { live: true, name: "anthropic:claude-sonnet-4-6", id: "anthropic:claude-sonnet-4-6", stream: "undefined", calls: 0 });

  const keyless = run({});
  assert.deepEqual(JSON.parse(keyless.stdout), { live: false, name: null, id: "keyless", stream: "undefined", calls: 0 });

  const missingKey = run({ OMEGA_LIVE_MODEL: "mistral:mistral-large-latest" });
  assert.notEqual(missingKey.status, 0);
  assert.match(missingKey.stderr, /OMEGA_LIVE_MODEL=mistral:mistral-large-latest needs MISTRAL_API_KEY\. Set it, or unset OMEGA_LIVE_MODEL to run keyless\./);
});

test("the spend log names the recipe the runner started", () => {
  const log = join(tempDir(), "spend.jsonl");
  const helper = new URL("./model.mjs", import.meta.url).href;
  const recipe = join(tempDir(), "42-some-recipe");
  const script = [
    `const { scriptedModel, withCallBudget } = await import(${JSON.stringify(helper)});`,
    `const model = withCallBudget(scriptedModel({ id: "inner", turns: ["a"] }));`,
    `await model.generate({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });`
  ].join("\n");
  const env = { ...process.env, OMEGA_LIVE_SPEND_LOG: log };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, join(recipe, "index.mjs")], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readJsonLines(log).map(({ label, model: id, calls }) => ({ label, id, calls })), [{ label: "42-some-recipe", id: "inner", calls: 1 }]);
});

test("tempDir and the JSONL helpers", () => {
  const dir = tempDir("cookbook-unit-");
  assert.ok(existsSync(dir));
  const file = join(dir, "log.jsonl");
  assert.deepEqual(readJsonLines(file), []);
  appendJsonLine(file, { n: 1 });
  appendJsonLine(file, { n: 2 });
  assert.deepEqual(readJsonLines(file), [{ n: 1 }, { n: 2 }]);
});

test("isMain is true for the entry script and false for a module it imported", () => {
  assert.equal(isMain(import.meta.url), true, "node --test runs this file as the entry script");
  assert.equal(isMain(new URL("./fixtures.mjs", import.meta.url).href), false);
});

test("run-all --live runs on the model OMEGA_LIVE_MODEL names, else needs Vertex AI credentials", () => {
  const runAll = fileURLToPath(new URL("../run-all.mjs", import.meta.url));
  const env = { ...process.env };
  for (const name of [...LIVE_ENV, "OMEGA_VERTEX_CREDS", "OMEGA_LIVE_SPEND_LOG"]) delete env[name];
  const neither = spawnSync(process.execPath, [runAll, "--live"], { env, encoding: "utf8" });
  assert.equal(neither.status, 2);
  assert.match(neither.stderr, /set OMEGA_LIVE_MODEL=<vendor>:<model>.*or OMEGA_VERTEX_CREDS/);
  // With a model named, Vertex AI credentials are not needed; the next check (the spend log) stops it.
  const named = spawnSync(process.execPath, [runAll, "--live"], { env: { ...env, OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" }, encoding: "utf8" });
  assert.equal(named.status, 2);
  assert.match(named.stderr, /--live must log every call/);
});
