// Synthetic receipts here are tests, never publication evidence.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { publicationSummary } from "../emit/_publication.mjs";
import { orientation } from "../emit/llms.mjs";
import { loadDistribution, publishedNpmName } from "../../../../scripts/release/coordinates.mjs";

const distribution = loadDistribution();
const names = [distribution.ship.cli, ...distribution.ship.libraries].map((name) => publishedNpmName(distribution, name));
const receipt = (name) => ({ package: name, version: "0.1.0", registry: "https://registry.example.test", publishedAt: "2026-10-30T12:00:00Z" });
function fixture(t, receipts) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-agent-publication-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "release"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true, version: "0.1.0" }));
  writeFileSync(path.join(root, "release/distribution.json"), JSON.stringify(distribution));
  if (receipts !== undefined) writeFileSync(path.join(root, "release/npm-publish-receipts.json"), JSON.stringify({ version: 1, receipts }));
  return root;
}
const text = (root, prerelease) => orientation({ repoRoot: root, config: {} }, {
  findPage: () => null, docVersion: "fixture", prerelease, keyless: null
}, []).join("\n");

test("missing and empty receipts do not claim unpublished or infer availability from version", (t) => {
  for (const receipts of [undefined, []]) {
    const root = fixture(t, receipts);
    assert.deepEqual(publicationSummary(root), { received: 0, expected: names.length });
    assert.match(text(root, true), /no publication receipts/);
    assert.doesNotMatch(text(root, true), /not published|not on npm|build it from source/);
    assert.equal(text(root, true), text(root, false));
  }
});
test("published major-zero packages with private workspace manifests use matching receipts", (t) => {
  const root = fixture(t, names.map(receipt));
  assert.deepEqual(publicationSummary(root), { received: names.length, expected: names.length });
  assert.match(text(root, true), new RegExp(`record ${names.length} of ${names.length} shipped npm packages`));
  assert.equal(text(root, true), text(root, false));
});
test("partial, stale and workspace-name receipts never imply the full ship set", (t) => {
  const root = fixture(t, [receipt(names[0]), receipt(distribution.ship.cli), receipt("@old-scope/omega")]);
  assert.deepEqual(publicationSummary(root), { received: 1, expected: names.length });
  assert.match(text(root, true), new RegExp(`record 1 of ${names.length}`));
});
test("malformed and duplicate receipts fail through the shared validator", (t) => {
  for (const receipts of [[receipt(names[0]), receipt(names[0])], [{ ...receipt(names[0]), version: "latest" }]]) {
    assert.throws(() => publicationSummary(fixture(t, receipts)), /duplicate|invalid/);
  }
  const root = fixture(t, []);
  writeFileSync(path.join(root, "release/npm-publish-receipts.json"), "not json");
  assert.throws(() => publicationSummary(root), /cannot read receipts/);
});
test("rules distinguish application installs and workspace resolution without publication promises", () => {
  const rules = readFileSync(new URL("../../_agents/rules.md", import.meta.url), "utf8");
  assert.doesNotMatch(rules, /not on npm|does not resolve by name until|not published/);
  assert.match(rules, /publication does not create workspace links/);
});
