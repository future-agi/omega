import assert from "node:assert/strict";
import test from "node:test";
import { buildContext, capabilityCell, fillPage, probeAll, probeModelsDevPrefix, readSupport } from "./provider-matrix.mjs";

const probe = (overrides = {}) => ({
  supports: ["text", "image"],
  toolResultMedia: [],
  streams: true,
  honorsMaxOutputTokens: true,
  billing: "paid",
  ...overrides
});
const support = (assertions) => ({ routes: [{ id: "r", label: "`r:`" }], assertions });
const assertion = (capability, expect, extra = {}) => ({ route: "r", capability, expect, ...extra, test: { file: "t.ts", title: `r ${capability}` } });

test("a cell is yes only when a test asserts it; a declared capability with no test is partial", () => {
  assert.equal(capabilityCell(support([assertion("image-input", "yes")]), probe(), "r", "image-input"), "yes");
  assert.equal(capabilityCell(support([]), probe(), "r", "image-input"), "partial — declared, no replay test");
  assert.equal(capabilityCell(support([]), probe(), "r", "file-input"), "no", "not declared, not tested");
  assert.equal(capabilityCell(support([]), probe(), "r", "usage"), "—", "neither declared nor tested");
  assert.equal(capabilityCell(support([assertion("usage", "no", { note: "reports none" })]), probe(), "r", "usage"), "no — reports none");
});

test("a test that contradicts a declaration fails generation", () => {
  assert.throws(() => capabilityCell(support([assertion("file-input", "yes")]), probe(), "r", "file-input"), /does not declare it/);
  assert.throws(() => capabilityCell(support([assertion("streaming", "no")]), probe(), "r", "streaming"), /declares it/);
  assert.throws(() => capabilityCell(support([assertion("usage", "yes"), assertion("usage", "no")]), probe(), "r", "usage"), /2 usage assertions/);
});

test("text reads yes only when a tool-call, streaming or output-cap test passes on the route", () => {
  assert.equal(capabilityCell(support([assertion("tool-calls", "yes")]), probe(), "r", "text"), "yes");
  assert.equal(capabilityCell(support([assertion("usage", "yes")]), probe(), "r", "text"), "partial — declared, no replay test");
});

test("regions are refilled in place, twice gives the same page, and malformed regions fail", async () => {
  const context = await buildContext();
  const page = "docs/public-docs/integrations/models/index.md";
  const text = ["# X", "<!-- provider-matrix: glance openai -->", "stale", "<!-- /provider-matrix -->", "after"].join("\n");
  const once = fillPage(context, page, text);
  assert.equal(fillPage(context, page, once), once);
  assert.match(once, /\| Capability \| `openai:` \|/);
  assert.doesNotMatch(once, /stale/);
  assert.ok(once.endsWith("<!-- /provider-matrix -->\nafter"));
  assert.throws(() => fillPage(context, page, "<!-- provider-matrix: routes -->\nno end"), /not closed/);
  assert.throws(() => fillPage(context, page, "<!-- /provider-matrix -->"), /closes nothing/);
  assert.throws(() => fillPage(context, page, "<!-- provider-matrix: nope -->\n<!-- /provider-matrix -->"), /unknown provider-matrix region/);
  assert.throws(() => fillPage(context, page, "<!-- provider-matrix: glance nosuch -->\n<!-- /provider-matrix -->"), /route 'nosuch'/);
});

test("the probes read endpoints and key variables from the code, and aliases must probe the same", async () => {
  const { core, probes } = await buildContext();
  assert.equal(probes.get("openai").url, "https://api.openai.com/v1/responses");
  assert.equal(probes.get("anthropic").keyVar, "ANTHROPIC_API_KEY");
  assert.equal(probes.get("anthropic").keyHeader, "x-api-key");
  assert.equal(probes.get("google").keyVar, "GEMINI_API_KEY");
  assert.equal(probes.get("echo").url, null, "echo sends no request");
  const real = readSupport();
  const wrong = { ...real, routes: real.routes.map((route) => (route.id === "claude" ? { ...route, aliasOf: "google" } : route)) };
  await assert.rejects(probeAll(core, wrong), /claude is declared an alias of google, but its className differs/);
});

test("the models.dev regions list every catalog id once: routed with the request a probe sent, or refused with the reason", async () => {
  const context = await buildContext();
  const { core } = context;
  const page = "docs/public-docs/integrations/models/models-dev.md";
  const text = ["<!-- provider-matrix: models-dev-routes -->", "<!-- /provider-matrix -->", "<!-- provider-matrix: models-dev-refused -->", "<!-- /provider-matrix -->"].join("\n");
  const filled = fillPage(context, page, text);
  const prefixes = [...filled.matchAll(/^\| `([^`]+):` \|/gm)].map((match) => match[1]);
  assert.deepEqual([...prefixes].sort(), core.MODELS_DEV_PROVIDERS.map((provider) => provider.id).sort(), "each id appears in exactly one table");
  assert.match(filled, /\| `minimax:` \| [^|]+ \| Anthropic Messages \| `https:\/\/api\.minimax\.io\/anthropic\/v1\/messages` \| `MINIMAX_API_KEY` as `x-api-key` \| models\.dev \|/);
  assert.match(filled, /`https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/<CLOUDFLARE_ACCOUNT_ID>\/ai\/v1\/chat\/completions`/);
  assert.match(filled, /\| `zai:` \| [^|]+ \| Chat Completions \| [^|]+ \| `ZHIPU_API_KEY`, then `ZAI_API_KEY` as `authorization: Bearer` \| models\.dev \|/);
  assert.match(filled, /\| `deepseek:` \| [^|]+ \| Chat Completions \| `https:\/\/api\.deepseek\.com\/v1\/chat\/completions` \| [^|]+ \| Omega's `deepseek:` route \|/);
  assert.match(filled, /\| `azure:` \| Azure \| Chat Completions, on Azure's deployment URL \| `<endpoint>\/openai\/deployments\/<deployment>\/chat\/completions` \| `AZURE_OPENAI_API_KEY` as `api-key` \| Omega's `azure:` route \|/);
  assert.match(filled, /\| `azure-cognitive-services:` \| Azure Cognitive Services \| `@ai-sdk\/azure` \| speaks the protocol of @ai-sdk\/azure/);
  assert.match(filled, /\| `echo:` \| [^|]+ \| [^|]+ \| Reserved: /);
  const probe = await probeModelsDevPrefix(core, core.MODELS_DEV_PROVIDERS.find((provider) => provider.id === "togetherai"));
  assert.equal(probe.url, "https://api.together.xyz/v1/chat/completions");
  assert.equal(probe.keyVar, "TOGETHER_API_KEY");
});

test("the native-routes region lists every native-protocol prefix with its page and variables, from the code", async () => {
  const context = await buildContext();
  const page = "docs/public-docs/integrations/models/index.md";
  const filled = fillPage(context, page, "<!-- provider-matrix: native-routes -->\n<!-- /provider-matrix -->");
  const vendors = context.core.NATIVE_PROTOCOL_VENDOR_INFO.map((info) => info.vendor);
  assert.deepEqual(vendors, ["cohere", "sap-ai-core", "vertex-anthropic", "watsonx"]);
  for (const info of context.core.NATIVE_PROTOCOL_VENDOR_INFO) {
    const pageName = info.vendor === "vertex-anthropic" ? "claude-on-vertex" : info.vendor;
    const row = filled.split("\n").find((line) => line.startsWith(`| [\`${info.vendor}:\`](${pageName}.md) |`));
    assert.ok(row, `${info.vendor} row`);
    assert.ok(row.includes(`\`${info.providerClass}\``) && row.includes(info.wire), `${info.vendor} class and wire`);
    for (const name of [...info.requiredEnv.flat(), ...info.optionalEnv]) assert.ok(row.includes(`\`${name}\``), `${info.vendor} row names ${name}`);
  }
  assert.match(filled, /\| \[`watsonx:`\]\(watsonx\.md\) \| `WatsonxChatProvider` \| watsonx\.ai text chat \| `https:\/\/us-south\.ml\.cloud\.ibm\.com` \| `WATSONX_AI_APIKEY` and `WATSONX_AI_PROJECT_ID`; also `WATSONX_AI_URL` \|/);
  const orphan = { ...context, core: { NATIVE_PROTOCOL_VENDOR_INFO: [{ vendor: "nosuch", providerClass: "X", wire: "X", requiredEnv: [["X_KEY"]], optionalEnv: [] }] } };
  assert.throws(() => fillPage(orphan, page, "<!-- provider-matrix: native-routes -->\n<!-- /provider-matrix -->"), /nosuch.*has no page/);
});
