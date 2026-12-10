import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadDistribution, publishedNpmName } from "../../../../scripts/release/coordinates.mjs";
import { scanMarkdown } from "../../../../scripts/check-public-docs.mjs";
import { budgetWords, parseMeta } from "../../../../scripts/docs/gates/_page.mjs";

const root = new URL("../../../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const page = read("docs/public-docs/get-started/start.md");
const dist = loadDistribution(fileURLToPath(new URL("release/distribution.json", root)));

test("start page names the release coordinates without renaming checkout imports", () => {
  for (const name of ["core", "agent-harness", "cli", "sdk", "gateway"]) {
    assert.ok(page.includes(`\`${publishedNpmName(dist, `@omega/${name}`)}${name === "agent-harness" ? "/agents" : ""}\``), name);
  }
  assert.doesNotMatch(page, /Python spec authoring|omega_agents|futureagi-omega/);
  assert.match(page, /These release coordinates identify Omega's published `@future-agi` npm packages\. You can also build from source by following \[Installation\]\(installation\.md\)\./);
  assert.match(page, /`packages\/studio`, `packages\/agent-server` and `packages\/hub`; they are not published separately/);
  // The published scope is @future-agi; the retired @futureagi spelling must not reappear.
  assert.doesNotMatch(page, /@futureagi\//);
});

test("start page separates the five TypeScript entry points", () => {
  for (const entry of ["runAgent", "createOmegaAgent", "omega web", "omega dev", "omega serve"]) {
    assert.ok(page.includes(`\`${entry}\``), entry);
  }
  assert.match(page, /Studio project's `\/studio\/v1` API/);
  assert.match(page, /not the inference gateway/);
  assert.match(page, /Managed inference, deployment and platform services have separate availability/);
  assert.match(page, /deploy\/embed-in-a-node-server\.md/);
  assert.match(page, /components\/omega-agents\.md/);
  assert.match(page, /\]\(coding-agents\.md\)/);
});

test("start page adds no unchecked snippets or links requiring public repository access", () => {
  assert.equal(scanMarkdown(page).fences.length, 0, "link checked examples rather than duplicate unchecked commands");
  assert.doesNotMatch(page, /\]\([^)]*\.(?:ts|mjs|py)(?:#|\))/);
});

test("all edited landing pages stay within their prose budgets", () => {
  for (const file of ["docs/public-docs/get-started/start.md", "docs/public-docs/get-started/index.md", "docs/public-docs/index.md"]) {
    const text = read(file);
    const lines = text.split("\n");
    assert.equal(parseMeta(lines).values.type, "landing");
    assert.ok(budgetWords({ lines, scan: scanMarkdown(text) }) <= 400, `${file} exceeds the 400-word budget`);
  }
});

test("home, Getting Started and the start-here navigation reach the chooser", () => {
  assert.match(read("docs/public-docs/index.md"), /\]\(get-started\/start\.md\)/);
  assert.match(read("docs/public-docs/get-started/index.md"), /\]\(start\.md\)/);
  assert.match(read("docs/public-docs/site/nav/get-started.mjs"), /under\("get-started\/", \["start", "installation"/);
});
