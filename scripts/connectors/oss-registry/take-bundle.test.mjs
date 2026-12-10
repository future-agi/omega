/**
 * Taking a new bundle is one command: it copies, pins and regenerates when the files match the
 * published version and sha256, and refuses with nothing written when they do not.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readOverlay } from "./generate.mjs";
import { HERE, readPins, readSlot, sha256 } from "./inputs.mjs";
import { CATALOG_OUTPUT, RECIPES_OUTPUT } from "./render.mjs";
import { readSource, takeBundle } from "./take-bundle.mjs";

const GOLDEN_SHA = "05a7e38e92d6ba294c1d90fea01c935d9302139b41f3e652d45712e8b91894c9";
const VERSION = "2026.10.20.0";

function goldenOverlay() {
  // The overlay as it matched bundle 2026.10.20.0.
  const overlay = structuredClone(readOverlay());
  overlay.recipeExclusions = overlay.recipeExclusions.filter((entry) => entry.id !== "notion");
  for (const id of ["github-remote", "linear", "notion"]) overlay.servers.find((server) => server.id === id).auth = "oauth";
  return overlay;
}

/** A scratch generator dir (bundle/ + pins.json + deny list), a scratch output root, and a dist dir laid out like the gateway's. */
function scratch() {
  const base = mkdtempSync(path.join(tmpdir(), "om6-take-test-"));
  const here = path.join(base, "gen");
  mkdirSync(here);
  cpSync(path.join(HERE, "bundle"), path.join(here, "bundle"), { recursive: true });
  cpSync(path.join(HERE, "pins.json"), path.join(here, "pins.json"));
  cpSync(path.join(HERE, "registry-deny.json"), path.join(here, "registry-deny.json"));
  const root = path.join(base, "repo");
  for (const relative of [CATALOG_OUTPUT, RECIPES_OUTPUT]) mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  const dist = path.join(base, "dist");
  mkdirSync(path.join(dist, "emit"), { recursive: true });
  cpSync(path.join(HERE, "bundle", "golden", "catalog.json"), path.join(dist, "catalog.json"));
  cpSync(path.join(HERE, "bundle", "golden", "oss-registry.json"), path.join(dist, "emit", "oss-registry.json"));
  return { base, here, root, dist };
}

/** Empty the scratch deny list, including any synthetic entries a test installs. */
function clearDeny(here) {
  const file = path.join(here, "registry-deny.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), servers: [] }), "utf8");
}

test("taking a bundle into current copies, pins and regenerates", () => {
  const { base, here, root, dist } = scratch();
  try {
    clearDeny(here);
    const result = takeBundle(readSource({ dir: dist }), { version: VERSION, bundleSha: GOLDEN_SHA, here, root, overlay: goldenOverlay() });
    assert.equal(result.catalog.entries.length, 12);
    const pins = readPins(path.join(here, "pins.json"));
    const pin = pins.files.find((entry) => entry.path === "bundle/current/oss-registry.json");
    assert.equal(pin.bundleSha256, GOLDEN_SHA);
    assert.equal(pin.source, "directory dist/emit/oss-registry.json");
    assert.equal(pin.sha256, sha256(readFileSync(path.join(here, "bundle", "current", "oss-registry.json"), "utf8")));
    assert.equal(readSlot("current", { pins, dir: path.join(here, "bundle") }).bundleSha256, GOLDEN_SHA);
    assert.match(readFileSync(path.join(root, CATALOG_OUTPUT), "utf8"), /id: "stripe"/);
    assert.match(readFileSync(path.join(root, RECIPES_OUTPUT), "utf8"), /id: "stripe"/);
    assert.match(readFileSync(path.join(root, CATALOG_OUTPUT), "utf8"), /id: "close"/);
    assert.match(readFileSync(path.join(root, RECIPES_OUTPUT), "utf8"), /id: "close"/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a take whose emit no longer lists a denied server is refused, nothing written, until that entry is deleted", () => {
  const { base, here, root, dist } = scratch();
  try {
    // The live deny list is empty; seed a current emitted id absent from the golden candidate.
    const denyFile = path.join(here, "registry-deny.json");
    writeFileSync(denyFile, JSON.stringify({ ...JSON.parse(readFileSync(denyFile, "utf8")), servers: [{
      id: "neon",
      rule: "dynamic-registration-only",
      reason: "Synthetic take-refusal fixture, not a claim about Neon's current sign-in.",
      source: "https://mcp.neon.tech/.well-known/oauth-authorization-server",
      checked: "2026-11-16"
    }] }), "utf8");
    const before = readFileSync(path.join(here, "pins.json"), "utf8");
    assert.throws(
      () => takeBundle(readSource({ dir: dist }), { version: VERSION, bundleSha: GOLDEN_SHA, here, root, overlay: goldenOverlay() }),
      /registry-deny\.json: the emit of bundle 2026\.10\.20\.0 does not list neon; delete that entry/
    );
    assert.equal(readFileSync(path.join(here, "pins.json"), "utf8"), before);
    assert.equal(existsSync(path.join(root, CATALOG_OUTPUT)), false);
    clearDeny(here);
    assert.doesNotThrow(() => takeBundle(readSource({ dir: dist }), { version: VERSION, bundleSha: GOLDEN_SHA, here, root, overlay: goldenOverlay() }));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a sha256 or version that differs from the published one is refused, nothing written", () => {
  const { base, here, root, dist } = scratch();
  try {
    const before = readFileSync(path.join(here, "pins.json"), "utf8");
    const source = readSource({ dir: dist });
    assert.throws(() => takeBundle(source, { version: VERSION, bundleSha: "0".repeat(64), here, root, overlay: goldenOverlay() }), /states sha256 05a7e38e.*not the published 0{64}/);
    assert.throws(() => takeBundle(source, { version: "2026.10.21.0", bundleSha: GOLDEN_SHA, here, root, overlay: goldenOverlay() }), /version 2026\.10\.20\.0, not the published 2026\.10\.21\.0/);
    assert.equal(readFileSync(path.join(here, "pins.json"), "utf8"), before);
    assert.equal(existsSync(path.join(root, CATALOG_OUTPUT)), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a bundle the generator rejects (a community publisher) is refused before anything is written", () => {
  const { base, here, root, dist } = scratch();
  try {
    const file = path.join(dist, "catalog.json");
    const bundle = JSON.parse(readFileSync(file, "utf8"));
    bundle.providers.find((provider) => provider.id === "stripe-mcp").publisher = "community";
    const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
    bundle.sha256 = sha256(JSON.stringify(sortKeys({ apps: bundle.apps, providers: bundle.providers, platforms: bundle.platforms })));
    writeFileSync(file, JSON.stringify(bundle), "utf8");
    const registryFile = path.join(dist, "emit", "oss-registry.json");
    const registry = JSON.parse(readFileSync(registryFile, "utf8"));
    registry.bundle.sha256 = bundle.sha256;
    writeFileSync(registryFile, JSON.stringify(registry), "utf8");
    const before = readFileSync(path.join(here, "pins.json"), "utf8");
    clearDeny(here);
    assert.throws(() => takeBundle(readSource({ dir: dist }), { version: VERSION, bundleSha: bundle.sha256, here, root, overlay: goldenOverlay() }), /publisher community is not allowed/);
    assert.equal(readFileSync(path.join(here, "pins.json"), "utf8"), before);
    assert.equal(readFileSync(path.join(here, "bundle", "current", "catalog.json"), "utf8"), readFileSync(path.join(HERE, "bundle", "current", "catalog.json"), "utf8"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the command line refuses incomplete arguments with exit 2", () => {
  const run = spawnSync(process.execPath, [path.join(HERE, "take-bundle.mjs"), "--version", VERSION], { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /refused, nothing written: usage:/);
});
