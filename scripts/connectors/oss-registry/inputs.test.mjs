/**
 * Pins, input integrity and the registry namespace: every pinned copy must equal its pin, a copy
 * that differs fails, and no file of this generator but namespace.mjs spells the namespace.
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HERE, REPO_ROOT, bundleSha256, readPins, readSlot, serverProblems, sha256 } from "./inputs.mjs";
import { REGISTRY_NAMESPACE, checkRegistryNames, foreignRegistryNames } from "./namespace.mjs";
import { CATALOG_OUTPUT, RECIPES_OUTPUT } from "./render.mjs";

/** A copy of bundle/ in a temp dir, so a test can corrupt it. */
function bundleCopy() {
  const dir = mkdtempSync(path.join(tmpdir(), "om6-inputs-"));
  cpSync(path.join(HERE, "bundle"), dir, { recursive: true });
  return dir;
}

test("every pinned copy hashes to its pin, and both slots load", () => {
  const pins = readPins();
  for (const pin of pins.files) {
    assert.equal(sha256(readFileSync(path.join(HERE, pin.path), "utf8")), pin.sha256, pin.path);
  }
  const current = readSlot("current");
  const golden = readSlot("golden");
  assert.equal(current.version, "2026.11.16.2");
  assert.equal(current.bundleSha256, "43b83a08413de8913ffdfbeaaa7b4c1d342c2608f9e430d40671609a33efd1b4");
  assert.equal(golden.bundleSha256, "05a7e38e92d6ba294c1d90fea01c935d9302139b41f3e652d45712e8b91894c9");
  assert.equal(current.registry.servers.length, 89);
  assert.equal(golden.registry.servers.length, 6);
});

test("the current slot is the 2026.11.16.2 generation, with the pinned directory-take hashes and provenance", () => {
  const byPath = Object.fromEntries(readPins().files.map((pin) => [pin.path, pin]));
  assert.equal(byPath["bundle/current/catalog.json"].sha256, "17c029b48fd094180db8ff38152434a3cb98e18a27c0a0784b767df23e6f7ade");
  assert.equal(byPath["bundle/current/oss-registry.json"].sha256, "03a6f2bf5ba6f946d48777f6a2cf10073cda8a8d55331720f1034f94579271c7");
  assert.equal(byPath["bundle/current/catalog.json"].source, "directory dist/catalog.json");
  assert.equal(byPath["bundle/current/oss-registry.json"].source, "directory dist/emit/oss-registry.json");
  for (const path of ["bundle/current/catalog.json", "bundle/current/oss-registry.json"]) {
    assert.equal(byPath[path].commit, "unknown", `${path}: the directory take records no source-repository commit`);
    assert.equal(byPath[path].version, "2026.11.16.2", path);
    assert.equal(byPath[path].bundleSha256, "43b83a08413de8913ffdfbeaaa7b4c1d342c2608f9e430d40671609a33efd1b4", path);
  }
  for (const path of ["bundle/golden/catalog.json", "bundle/golden/oss-registry.json"]) assert.equal(byPath[path].commit, "61f5f6a941", `${path}: the goldens are unchanged since`);
  const current = readSlot("current");
  assert.equal(current.catalog.sourceCommit, "b60e4c74cc31eb1b346f287837bba4ad1f33d5ce");
  assert.equal(bundleSha256(current.catalog), current.bundleSha256, "the records hash to the published bundle sha256");
});

test("the frozen inputs keep the sha256 values the catalog freeze published", () => {
  const byPath = Object.fromEntries(readPins().files.map((pin) => [pin.path, pin.sha256]));
  assert.equal(byPath["bundle/golden/catalog.json"], "1fc7b1739ff6c88ac53ead864530bc60eddb46c3a5fd158820b508edfdfd1c4d");
  assert.equal(byPath["bundle/golden/oss-registry.json"], "2531880515499bf36ab440b3acf8c9af563ed4582646fbd079d8792dd5ccd9ed");
});

test("a copy that differs from its pin fails, naming the file", () => {
  const dir = bundleCopy();
  try {
    const file = path.join(dir, "golden", "oss-registry.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("Issues, projects and cycles.", "Issues and projects."), "utf8");
    assert.throws(() => readSlot("golden", { dir }), /bundle\/golden\/oss-registry\.json: sha256 [0-9a-f]{64} differs from its pin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bundle whose records do not hash to its stated sha256 fails even when re-pinned", () => {
  const dir = bundleCopy();
  try {
    const file = path.join(dir, "golden", "catalog.json");
    const bundle = JSON.parse(readFileSync(file, "utf8"));
    bundle.apps[0].description = "Edited after the build.";
    const text = `${JSON.stringify(bundle, null, 2)}\n`;
    writeFileSync(file, text, "utf8");
    const pins = readPins();
    pins.files.find((pin) => pin.path === "bundle/golden/catalog.json").sha256 = sha256(text);
    assert.throws(() => readSlot("golden", { dir, pins }), /records hash to [0-9a-f]{64}, not the stated 05a7e38e/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bundle sha256 recomputes from the records (gateway dist README algorithm)", () => {
  const golden = JSON.parse(readFileSync(path.join(HERE, "bundle", "golden", "catalog.json"), "utf8"));
  assert.equal(bundleSha256(golden), golden.sha256);
  assert.equal(bundleSha256({ apps: [], providers: [], platforms: [] }), "437967fd1fe611bf1b0a2d139017250492694aa168cb9027e4d11986f101b83b");
});

test("an emitted server outside the McpCatalogServer format is refused", () => {
  const ok = { id: "x-one", name: "X", description: "d", transport: "http", url: "https://x.example/mcp", trusted: false, auth: "oauth", hosted: true, tags: [] };
  assert.deepEqual(serverProblems(ok), []);
  assert.match(serverProblems({ ...ok, clientId: "abc" }).join(), /unknown key clientId/);
  assert.match(serverProblems({ ...ok, url: "https://{host}/mcp" }).join(), /variables/);
  assert.match(serverProblems({ ...ok, id: "X" }).join(), /id is not/);
  assert.match(serverProblems({ ...ok, auth: "basic" }).join(), /auth is not/);
  assert.match(serverProblems({ ...ok, transport: "stdio", command: "npx", args: [] }).join(), /stdio with url or auth/);
});

test("registry names: only the company's own names are checked, and only the namespace passes", () => {
  const label = REGISTRY_NAMESPACE.split(".").at(-1);
  const otherSpelling = ["io", label].join(".");
  assert.deepEqual(foreignRegistryNames({ name: `${REGISTRY_NAMESPACE}/gmail` }), []);
  assert.deepEqual(foreignRegistryNames({ upstream: { registry: { name: "app.linear/linear" } } }), []);
  assert.deepEqual(foreignRegistryNames({ name: "GitHub", registryName: "GitHub" }), []);
  assert.deepEqual(foreignRegistryNames({ servers: [{ name: `${otherSpelling}/gmail` }] }), [{ path: "$.servers[0].name", name: `${otherSpelling}/gmail` }]);
  assert.throws(() => checkRegistryNames({ registryName: `${otherSpelling}/x` }, "fixture"), /fixture: registry names must be under/);
});

test("the namespace literal is spelled only in namespace.mjs", () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(HERE);
  files.push(path.join(REPO_ROOT, CATALOG_OUTPUT), path.join(REPO_ROOT, RECIPES_OUTPUT));
  const spelled = files.filter((file) => readFileSync(file, "utf8").includes(REGISTRY_NAMESPACE)).map((file) => path.relative(HERE, file));
  assert.deepEqual(spelled, ["namespace.mjs"]);
});
