import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DISTRIBUTION_FILE, npmNameMap, validateDistribution } from "./coordinates.mjs";
import { lookupAll } from "./name-lookup.mjs";

const npmOnly = () => JSON.parse(readFileSync(DISTRIBUTION_FILE, "utf8"));

function mockRegistry(t) {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(url));
    return { status: 404 };
  });
  return urls;
}

test("npm-only name lookup does not require PyPI lists or request a Python coordinate", async (t) => {
  const config = npmOnly();
  const urls = mockRegistry(t);
  const result = await lookupAll(validateDistribution(config));
  const npmNames = [...npmNameMap(config).values()];
  assert.ok(result.groups.ours.length === npmNames.length && result.groups.ours.every((entry, index) => entry.registry === "npm" && entry.name === npmNames[index]), "shipped lookups contain exactly the configured npm names");
  assert.ok(result.groups.defensive.length === config.defensive.npm.length && result.groups.defensive.every((entry, index) => entry.name === config.defensive.npm[index]), "defensive npm lookups remain configured");
  const heldNames = ["@omega/cli", "@omega/core", "@omega/sdk"];
  assert.ok(result.groups.thirdParty.length === heldNames.length && result.groups.thirdParty.every((entry, index) => entry.name === heldNames[index]), "held npm names remain checked");
  assert.ok(urls.length > 1, "the mock records actual registry requests");
  assert.ok(urls.every((url) => url.hostname === "registry.npmjs.org"), "an npm-only config makes no PyPI requests");
  assert.ok(urls.every((url) => !url.href.includes("undefined")), "missing PyPI lists never become registry names");
});

function assertSafetyLookups(result, urls, config) {
  const npmNames = [...npmNameMap(config).values()];
  assert.ok(result.groups.ours.length === npmNames.length && result.groups.ours.every((entry, index) => entry.registry === "npm" && entry.name === npmNames[index]), "the shipped-name group contains npm packages only");
  assert.ok(!urls.some((url) => url.hostname === "pypi.org" && url.pathname === "/pypi/example-agents/json"), "no shipped Python coordinate is requested");
  const pypiPaths = urls.filter((url) => url.hostname === "pypi.org").map((url) => url.pathname);
  assert.ok(pypiPaths.length === 2 && pypiPaths[0] === "/pypi/example-agents-sdk/json" && pypiPaths[1] === "/pypi/omega-agents/json", "only defensive and held PyPI names are requested with PEP 503 normalization");
  assert.ok(result.groups.defensive.some((entry) => entry.registry === "pypi" && entry.name === "Example_Agents.SDK"), "defensive PyPI lookup results remain in their group");
  assert.ok(result.groups.thirdParty.some((entry) => entry.registry === "pypi" && entry.name === "Omega_Agents"), "third-party PyPI lookup results remain in their group");
}

const withSafetyNames = () => {
  const config = npmOnly();
  config.defensive.pypi = ["Example_Agents.SDK"];
  config.thirdPartyHeld.pypi = ["Omega_Agents"];
  return config;
};

test("defensive and third-party PyPI lookups remain available without a shipped Python coordinate", async (t) => {
  const config = validateDistribution(withSafetyNames());
  const urls = mockRegistry(t);
  assertSafetyLookups(await lookupAll(config), urls, config);
});

test("lookupAll never requests a legacy shipped Python coordinate even when called without validation", async (t) => {
  const config = withSafetyNames();
  config.names.pypi = "example-agents";
  assert.throws(() => validateDistribution(config), /remove the legacy Python coordinate/, "the public config loader rejects the legacy lookup fixture");
  const urls = mockRegistry(t);
  // Exercise the helper directly: legacy data must not add a shipped PyPI lookup either.
  assertSafetyLookups(await lookupAll(config), urls, config);
});
