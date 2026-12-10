/**
 * scripts/docs/generators/skill-references.mjs: the skill's reference files match their data, and
 * the parsers fail loudly on input they cannot read.
 *
 *   node --test scripts/docs/generators/skill-references.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HANDLE_METHODS, buildOutputs, docsModels, nativeVendorRoutes, providersPage, sdkExportsPage, vendorRoutes } from "./skill-references.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRIPT = path.join(REPO, "scripts/docs/generators/skill-references.mjs");
const core = await import("@omega/core");

test("the committed reference files are what the generator writes (--check)", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--check"], { cwd: REPO, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
});

test("every vendor route in models.ts reaches providers.md, with its key variable", () => {
  const routes = vendorRoutes(readFileSync(path.join(REPO, "packages/core/src/models.ts"), "utf8"));
  const prefixes = routes.map((route) => route.prefix);
  for (const prefix of ["openai", "anthropic", "claude", "google", "gemini", "groq", "openrouter", "xai", "grok", "deepseek", "mistral", "bedrock"]) {
    assert.ok(prefixes.includes(prefix), `route ${prefix} was read`);
  }
  const page = buildOutputs(core)["providers.md"];
  for (const route of routes) assert.ok(page.includes(`| \`${route.prefix}:\` |`) && page.includes(`\`${route.keyEnv}\``), `${route.prefix} row`);
  assert.match(
    page,
    /\| `bedrock:` \| Amazon Bedrock Converse \(SigV4-signed\) \| `https:\/\/bedrock-runtime\.<region>\.amazonaws\.com` \| `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, or `AWS_BEARER_TOKEN_BEDROCK` \| `bedrock:us\.anthropic\.claude-sonnet-4-5-20250929-v1:0` \|/
  );
});

test("every native-protocol vendor reaches providers.md, with every variable it reads", () => {
  const page = buildOutputs(core)["providers.md"];
  assert.deepEqual(core.NATIVE_PROTOCOL_VENDOR_INFO.map((info) => info.vendor), ["cohere", "sap-ai-core", "vertex-anthropic", "watsonx"]);
  for (const info of core.NATIVE_PROTOCOL_VENDOR_INFO) {
    const row = page.split("\n").find((line) => line.startsWith(`| \`${info.vendor}:\` |`));
    assert.ok(row, `${info.vendor} row`);
    assert.ok(row.includes(info.wire), `${info.vendor} wire`);
    for (const name of info.requiredEnv.flat()) assert.ok(row.includes(`\`${name}\``), `${info.vendor} row names ${name}`);
    for (const name of info.optionalEnv) assert.ok(page.includes(`\`${name}\``), `${info.vendor}: ${name} is listed`);
  }
  assert.match(page, /\| `watsonx:` \| watsonx\.ai text chat \| `https:\/\/us-south\.ml\.cloud\.ibm\.com` \| `WATSONX_AI_APIKEY` and `WATSONX_AI_PROJECT_ID` \|/);
  assert.match(page, /\| `cohere:` \| Cohere v2 Chat \| `https:\/\/api\.cohere\.com` \| `COHERE_API_KEY` or `CO_API_KEY` \|/);
  assert.ok(page.includes("`createOllamaChatProvider`"), "Not prefixes names the native Ollama provider");
});

test("a native vendor with no variables, or none in the table, fails instead of writing a bare row", () => {
  assert.throws(() => nativeVendorRoutes({ NATIVE_PROTOCOL_VENDOR_INFO: [{ vendor: "x", wire: "X", requiredEnv: [], optionalEnv: [] }] }), /reads no variable/);
  assert.throws(() => nativeVendorRoutes({}), /NATIVE_PROTOCOL_VENDOR_INFO/);
});

test("sdk-exports.md marks the names that need a hosted server and sends the bare harness functions to the handle", () => {
  const page = sdkExportsPage(
    {
      sdk: [
        { name: "runAgent", kind: "function", from: "@omega/core", summary: "Run one agent." },
        { name: "HostedThing", kind: "class", from: "./hosted.js", summary: null },
        { name: "defineSociety", kind: "function", from: "@omega/core/harness-os-sdk", summary: "Admit a society." }
      ]
    },
    { exports: { HostedThing: "hosted" } }
  );
  assert.match(page, /\| `HostedThing` \| class \| `@omega\/sdk` \| hosted server \| No doc comment yet\. \|/);
  // The internal product name is never what a reader sees.
  assert.doesNotMatch(page, /omega-e{2}/);
  assert.match(page, /\| `runAgent` \| function \| `@omega\/core` \|  \| Run one agent\. \|/);
  assert.match(page, /`harness\.defineSociety\(\.\.\.\)`/);
  assert.equal(HANDLE_METHODS.size, 4);
});

test("sdk-exports.md has no Needs column and no badge note when no name needs a hosted server", () => {
  const exportsJson = {
    sdk: [
      { name: "runAgent", kind: "function", from: "@omega/core", summary: "Run one agent." },
      { name: "tool", kind: "function", from: "@omega/core", summary: "Define a tool." }
    ],
    sdkSubpaths: [{ importPath: "@omega/sdk/testing", summary: "Fixtures." }]
  };
  for (const eeJson of [{ exports: {}, subpaths: {} }, {}]) {
    const page = sdkExportsPage(exportsJson, eeJson);
    assert.doesNotMatch(page, /hosted server/);
    assert.doesNotMatch(page, /\| Needs \|/);
    assert.match(page, /^\| Name \| Kind \| Defined in \| Summary \|$/m);
    assert.match(page, /^\| `runAgent` \| function \| `@omega\/core` \| Run one agent\. \|$/m);
    assert.match(page, /^\| Import path \| Summary \|$/m);
    assert.match(page, /^\| `@omega\/sdk\/testing` \| Fixtures\. \|$/m);
  }
  // One badged subpath is enough to bring the column and the note back.
  const badged = sdkExportsPage(exportsJson, { exports: {}, subpaths: { "./testing": "hosted" } });
  assert.match(badged, /^\| `@omega\/sdk\/testing` \| hosted server \| Fixtures\. \|$/m);
  assert.match(badged, /^\| `runAgent` \| function \| `@omega\/core` \|  \| Run one agent\. \|$/m);
  assert.match(badged, /^A name marked "hosted server" talks to a hosted Omega server/m);
});

test("known positives: unreadable inputs throw instead of writing an empty table", () => {
  assert.throws(() => vendorRoutes("const MODEL_VENDOR_ROUTES: Record<string, unknown> = {};\n"), /no routes read/);
  assert.throws(() => vendorRoutes("const OTHER = {};\n"), /not found/);
  assert.throws(() => docsModels("export const MODELS = {} as const;\nexport const MODEL_KEY_ENV = Object.freeze({});\n"), /empty/);
  assert.throws(() => sdkExportsPage({ sdk: [] }, {}), /no `sdk` entries/);
  assert.throws(() => providersPage([{ prefix: "x", baseUrl: "u", keyEnv: "K", wire: "carrier-pigeon" }], { models: {}, keys: {} }), /unknown route kind/);
});
