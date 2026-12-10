// Every workspace package that declares engines.node declares the support matrix floor, shipped or not:
// a private package that runs TypeScript through Node's type stripping needs the same floor as the libraries.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { REPO_ROOT, SUPPORT_MATRIX_FILE, readJson } from "./lib/policy.mjs";

function declaredEngines() {
  const declared = [];
  for (const entry of readdirSync(path.join(REPO_ROOT, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(REPO_ROOT, "packages", entry.name, "package.json");
    let manifest;
    try { manifest = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
    if (manifest.engines?.node !== undefined) declared.push({ name: manifest.name ?? entry.name, node: manifest.engines.node });
  }
  return declared.sort((a, b) => a.name.localeCompare(b.name));
}

test("every packages/*/package.json that declares engines.node declares the support matrix floor", () => {
  const floor = readJson(REPO_ROOT, SUPPORT_MATRIX_FILE).node.floor;
  const declared = declaredEngines();
  assert.ok(declared.length >= 8, `the packages that declare engines.node were found (${declared.length})`);
  assert.deepEqual(declared.filter((entry) => entry.node !== `>=${floor}`).map((entry) => `${entry.name} declares ${entry.node}`), [], `each must equal >=${floor}`);
});

test("the support matrix floor is a full major.minor.patch version", () => {
  assert.match(readJson(REPO_ROOT, SUPPORT_MATRIX_FILE).node.floor, /^\d+\.\d+\.\d+$/u);
});
