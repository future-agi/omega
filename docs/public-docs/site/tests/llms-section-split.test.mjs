/**
 * The llms tree when a single section's titles exceed the index byte cap.
 * Check the reported sizes, the files on disk and the links between them.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { CAPS } from "../emit/_llms.mjs";
import { BASE_TREE, build, makeFixture } from "./_fixture.mjs";

const ABSOLUTE = "https://docs.example.com/omega";
const BASE = new URL(`${ABSOLUTE}/`);
const META = "<!-- page: type=how-to status=ready evidence=ci requires=hosted applies-to=sdk,cli -->";
const isSectionIndex = (name) => /^llms-[\w-]+\.txt$/.test(name) && !/^llms-(?:full|small|map|omega)/.test(name);
const isIndex = (name) => name === "llms.txt" || isSectionIndex(name);

function outputPath(href) {
  const url = new URL(href, BASE);
  if (url.origin === BASE.origin && url.pathname.startsWith(BASE.pathname)) return url.pathname.slice(BASE.pathname.length);
  return "";
}

/** A fixture of 95 long-titled guides in one tab, in two sidebar groups, plus `extra` NAV entries and files. */
async function guidesSite(t, { extraNav = [], extraFiles = {} } = {}) {
  const overrides = Object.fromEntries(Object.keys(BASE_TREE).map((file) => [file, null]));
  const guides = Array.from({ length: 95 }, (_, i) => `guides/guide-${i + 1}`);
  // Titles alone exceed the cap, so the site index also needs to link to more pages.
  const longTitle = "Configure documentation workspaces and review exported guides ".repeat(9).trimEnd();
  for (const [i, slug] of guides.entries()) {
    overrides[`docs/public-docs/${slug}.md`] = `# Guide ${i + 1} — ${longTitle}\n${META}\n\nThis guide explains how to configure a documentation workspace.\n`;
  }
  overrides["docs/public-docs/index.md"] = `# Welcome\n${META}\n\nBrowse the documentation guides by topic.\n`;
  Object.assign(overrides, extraFiles);
  const fixture = await makeFixture(t, overrides);
  const nav = [
    { tab: "Start", title: "Overview", items: ["index"] },
    { tab: "Guides", title: "Configuration", items: guides.slice(0, 48) },
    { tab: "Guides", title: "Publishing", items: guides.slice(48) },
    ...extraNav
  ];
  const result = await build(fixture, { nav, includes: [], baseUrl: ABSOLUTE });
  assert.ok(result.written, JSON.stringify(result.problems));
  return { fixture, result, guides };
}

/** Every llms index file within its cap, every page in `slugs` reachable from llms.txt, none listed twice. */
async function assertIndexTree(fixture, slugs) {
  const output = (file) => readFile(path.join(fixture.out, file), "utf8");
  const { agentOutputs } = JSON.parse(await output("docs-quality.json"));
  const limit = CAPS["llms.txt"];
  for (const [file, { bytes, cap }] of Object.entries(agentOutputs.files)) {
    if (!isIndex(file)) continue;
    assert.equal(cap, limit, `docs-quality.json: ${file} (${bytes} bytes) should have a ${limit}-byte cap`);
    assert.ok(bytes <= cap, `docs-quality.json: ${file} is ${bytes} bytes, over its ${cap}-byte cap`);
  }
  const indexFiles = (await readdir(fixture.out)).filter(isIndex);
  for (const file of indexFiles) {
    const bytes = Buffer.byteLength(await output(file), "utf8");
    assert.ok(bytes <= limit, `${file} on disk is ${bytes} bytes, over its ${limit}-byte cap`);
  }

  const queue = ["llms.txt"];
  const seenIndexes = new Set(queue);
  const reachedTwins = new Set();
  const sectionCounts = new Map();
  for (const file of queue) {
    const text = await output(file);
    for (const [, href] of text.matchAll(/\[(?:[^\]\\\r\n]|\\.)+\]\((\S+?)\)/g)) {
      const target = outputPath(href);
      if (!isSectionIndex(target) || seenIndexes.has(target)) continue;
      seenIndexes.add(target);
      queue.push(target);
    }
    for (const [, href] of text.matchAll(/^- \[(?:[^\]\\]|\\.)+\]\((\S+?)\)/gm)) {
      const twin = outputPath(href);
      if (!twin.endsWith(".md")) continue;
      reachedTwins.add(twin);
      if (file !== "llms.txt") sectionCounts.set(twin, (sectionCounts.get(twin) ?? 0) + 1);
    }
  }
  for (const slug of slugs) {
    assert.ok(reachedTwins.has(`${slug}.md`), `${slug}.md is not reachable from llms.txt`);
  }
  for (const file of indexFiles) {
    assert.ok(seenIndexes.has(file), `${file} is not reachable from llms.txt`);
  }
  for (const [twin, count] of sectionCounts) {
    assert.ok(count <= 1, `${twin} is listed ${count} times across the section indexes`);
  }
  return { output, indexFiles };
}

test("llms index files: a 95-page section is split into parts under the llms.txt cap, every page reachable from llms.txt", async (t) => {
  const { fixture, result, guides } = await guidesSite(t);
  const expectedSlugs = ["index", ...guides];
  assert.deepEqual(result.sequence.map((page) => page.slug).sort(), expectedSlugs.slice().sort());
  await assertIndexTree(fixture, expectedSlugs);
});

test("llms index files: a part's numbered name that is another tab's index takes a -part-N name", async (t) => {
  const { fixture, guides } = await guidesSite(t, {
    extraNav: [{ tab: "Guides 2", title: "More", items: ["more"] }],
    extraFiles: { "docs/public-docs/more.md": `# More\n${META}\n\nThe second guides tab.\n` }
  });
  const { output, indexFiles } = await assertIndexTree(fixture, ["index", "more", ...guides]);
  assert.ok(indexFiles.includes("llms-guides-part-2.txt"), indexFiles.join(", "));
  assert.match(await output("llms-guides-2.txt"), /\(https:\/\/docs\.example\.com\/omega\/more\.md\)/);
  assert.match(await output("llms.txt"), /Index: \[llms-guides\.txt\]\([^)]+\) \(\d+ pages\), \[llms-guides-part-2\.txt\]/);
});
