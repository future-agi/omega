/**
 * Checks on the REAL repository, not a fixture. They write nothing.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { EXCLUDE, INCLUDES, NAV } from "../build.mjs";
import { discoverSources, globToRegExp, resolveNav } from "../pages.mjs";
import { REAL_ROOT } from "./_fixture.mjs";

// The two checks below read the REAL repository, not a fixture, and write nothing. They hold the
// sidebar and the cookbook index to the pages that exist, so a new page cannot quietly land under
// "More", a planned page cannot quietly vanish, and a new recipe folder cannot go unlisted.
test("REAL REPO: every page has a sidebar place, and every page NAV names exists", async () => {
  const sources = await discoverSources({ repoRoot: REAL_ROOT, docsDir: path.join(REAL_ROOT, "docs", "public-docs"), includes: INCLUDES });
  const excluded = EXCLUDE.map(globToRegExp);
  const pages = sources
    .filter((source) => !excluded.some((pattern) => pattern.test(source.slug) || pattern.test(source.sourcePath)))
    .map((source) => ({ ...source, title: source.slug }));
  const { missing, more } = resolveNav(NAV, pages);
  assert.deepEqual(missing, [], "NAV names pages that do not exist; write them or take them out of NAV in build.mjs");
  assert.deepEqual(
    more.map((page) => page.slug),
    [],
    "pages would land under \"More\"; add them to NAV in build.mjs, or to EXCLUDE to keep them off the site"
  );
});

test("REAL REPO: the cookbook index lists every recipe folder once, under its own number and title", () => {
  const cookbook = path.join(REAL_ROOT, "examples", "cookbook");
  const folders = readdirSync(cookbook, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{2}-[a-z0-9-]+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert.ok(folders.length > 0, "no recipe folders found");
  const index = readFileSync(path.join(cookbook, "README.md"), "utf8");
  const rows = [...index.matchAll(/^\| \[(\d{2}) · ([^\]]+)\]\((\d{2}-[a-z0-9-]+)\/README\.md\) \|/gm)];
  assert.deepEqual(rows.map((row) => row[3]).sort(), folders, "every folder needs exactly one row in examples/cookbook/README.md");
  for (const [, number, title, folder] of rows) {
    const heading = readFileSync(path.join(cookbook, folder, "README.md"), "utf8").match(/^# (.+)$/m)?.[1];
    assert.equal(number, folder.slice(0, 2), `${folder}: the row's number`);
    assert.ok(heading?.startsWith(`${number} · ${title}`), `${folder}: the row says "${number} · ${title}", the page's title is "${heading}"`);
  }
});
