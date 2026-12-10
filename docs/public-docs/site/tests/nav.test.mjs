/**
 * The site's real NAV (nav/): the Docs v2 shape of spec 2.2 and 6.2 (packet S1), and the redirect
 * map that goes with the pages it moved. Reads this repository and writes nothing.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { EXCLUDE, INCLUDES, NAV } from "../build.mjs";
import { recipes } from "../nav/_lib.mjs";
import { discoverSources, globToRegExp, resolveNav } from "../pages.mjs";
import { REDIRECTS } from "../redirects.mjs";
import { REAL_ROOT } from "./_fixture.mjs";

const TABS = ["Get started", "Guides", "How-to", "Integrations", "Examples", "Reference", "Help"];

async function realPages() {
  const sources = await discoverSources({ repoRoot: REAL_ROOT, docsDir: path.join(REAL_ROOT, "docs", "public-docs"), includes: INCLUDES });
  const excluded = EXCLUDE.map(globToRegExp);
  return sources.filter((source) => !excluded.some((pattern) => pattern.test(source.slug) || pattern.test(source.sourcePath))).map((source) => ({ ...source, title: source.slug }));
}

/** Levels below the tab: 1 for a group of pages, 2 when it holds nested groups, and so on. */
const levels = (items) => 1 + Math.max(0, ...items.filter((item) => item.items).map((item) => levels(item.items)));

test("NAV: seven tabs in order, every group names its tab, at most two sidebar levels under a tab", () => {
  assert.ok(NAV.every((group) => TABS.includes(group.tab)), `every NAV group has a tab key, one of: ${TABS.join(", ")}`);
  const order = [...new Set(NAV.map((group) => group.tab))];
  assert.deepEqual(order, TABS);
  for (const group of NAV) assert.ok(levels(group.items) <= 2, `${group.tab} › ${group.title} nests groups more than one level deep`);
  const titles = NAV.map((group) => `${group.tab} › ${group.title}`);
  assert.equal(new Set(titles).size, titles.length, "two groups in one tab share a title");
});

test("REAL REPO: every tab has pages, and the sidebar stays within two levels once NAV meets the pages", async () => {
  const { groups, more } = resolveNav(NAV, await realPages());
  assert.deepEqual(more, [], "pages would land under More");
  for (const tab of TABS) {
    const pages = groups.filter((group) => group.tab === tab).flatMap(function flat(group) {
      return group.items.flatMap((item) => (item.items ? flat(item) : [item.page]));
    });
    assert.ok(pages.length > 0, `the ${tab} tab has no pages`);
  }
  for (const group of groups) assert.ok(levels(group.items) <= 2, `${group.title} renders more than two levels`);
});

test("REAL REPO: each recipe sits in exactly one cookbook range, A to H", async () => {
  const folders = readdirSync(path.join(REAL_ROOT, "examples", "cookbook"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{2}-[a-z0-9-]+$/.test(entry.name))
    .map((entry) => entry.name);
  const cookbook = NAV.find((group) => group.tab === "Examples" && group.title === "Cookbook");
  const ranges = cookbook.items.filter((item) => item.items);
  assert.deepEqual(ranges.map((range) => range.title.slice(0, 1)), ["A", "B", "C", "D", "E", "F", "G", "H"]);
  for (const folder of folders) {
    const holders = ranges.filter((range) => range.items.some((glob) => globToRegExp(glob).test(`cookbook/${folder}`)));
    assert.equal(holders.length, 1, `cookbook/${folder} is in ${holders.length} ranges`);
  }
  const { groups } = resolveNav(NAV, await realPages());
  const placed = groups.find((group) => group.title === "Cookbook").items;
  assert.ok(placed.filter((item) => !item.items).every((item) => item.page.slug === "cookbook/index"), "a recipe fell through to the cookbook catch-all");
});

test("recipes() lists one glob per two-digit recipe number, ends included", () => {
  assert.deepEqual(recipes("08", "11"), ["cookbook/08-*", "cookbook/09-*", "cookbook/10-*", "cookbook/11-*"]);
  assert.ok(globToRegExp(recipes("01", "01")[0]).test("cookbook/01-first-agent"));
  assert.ok(!globToRegExp(recipes("01", "01")[0]).test("cookbook/010-x/y"));
});

test("REAL REPO: every published slug still builds or redirects, and no redirect shadows a page", async () => {
  const published = JSON.parse(readFileSync(path.join(REAL_ROOT, "docs", "public-docs", "site", "published-slugs.json"), "utf8")).slugs;
  const slugs = published.map((entry) => (typeof entry === "string" ? entry : entry.slug));
  const built = new Set((await realPages()).map((page) => page.slug));
  const lost = slugs.filter((slug) => !built.has(slug) && !Object.hasOwn(REDIRECTS, slug));
  assert.deepEqual(lost, [], "published slugs with no page and no redirect");
  const shadowing = Object.keys(REDIRECTS).filter((slug) => built.has(slug));
  assert.deepEqual(shadowing, [], "a redirect for a slug that still builds would overwrite its page");
  const unpublished = Object.keys(REDIRECTS).filter((slug) => !slugs.includes(slug));
  assert.deepEqual(unpublished, [], "a redirect for a slug that was never published");
});
