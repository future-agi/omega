/**
 * Search ranking levers: a generated `-options` page ranks below the page that explains the same
 * component when a one-word query matches both equally.
 *
 *   node --test docs/public-docs/site/tests/search-ranking.test.mjs
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { openSearchApi, searchApi } from "../search/json-api.mjs";
import { DEMOTED_PAGES } from "../search/index.mjs";
import { build, makeFixture } from "./_fixture.mjs";

const page = (title, section) => `# ${title}\n<!-- page: type=core-component status=ready -->\n\nA lead.\n\n## ${section}\n\nBody.\n`;

test("an -options page is demoted, so the page that explains the component comes first", async (t) => {
  assert.ok(DEMOTED_PAGES.some((pattern) => pattern.test("components/gizmos-options")));
  assert.ok(!DEMOTED_PAGES.some((pattern) => pattern.test("components/gizmos")));
  const fixture = await makeFixture(t, {
    "docs/public-docs/components/gizmos-options.md": page("Gizmo options", "Gizmo settings"),
    "docs/public-docs/components/gizmos.md": page("Gizmos", "Gizmo settings")
  });
  const nav = [{ tab: "Learn", title: "Components", items: ["index", "components/gizmos-options", "components/gizmos"] }];
  await build(fixture, { nav });
  const api = openSearchApi(JSON.parse(await readFile(path.join(fixture.out, "api", "search.json"), "utf8")));
  const paths = searchApi(api, "gizmo settings", { limit: 5, hits: 1 }).pages.map((result) => result.path);
  assert.deepEqual(paths.slice(0, 2), ["components/gizmos.html", "components/gizmos-options.html"]);
});
