import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, assertSilent, assertWarnsThenBlocks } from "./_fixture-a4.mjs";
import { indexGaps, synonymTargets, unbuiltSources } from "./orphans.mjs";
import { BASE_URL } from "./_site.mjs";

const LOOSE = "docs/public-docs/guides/loose.md";

test("orphans: the clean fixture passes (every page in NAV, sitemap, llms.txt and search; every source built)", (t) => {
  assertSilent(a4Tree(t), "orphans");
});

test("orphans: a page the NAV skips and a synonym with no target warn, and fail --release (known positive)", (t) => {
  const root = a4Tree(t, {
    [LOOSE]: "# Loose page\n\nA page no NAV entry names.\n",
    "docs/public-docs/AGENTS.md": "# Rules for docs agents\n\nNot a page (A4.9).\n",
    "docs/public-docs/_templates/how-to.md": "# Template\n\nSkipped: an underscore directory.\n",
    "scripts/docs/search-synonyms.json": JSON.stringify({ synonyms: [{ term: "retry", targets: ["how-to/retry#steps", "how-to/retry#no-such-anchor", "gone/page#x"] }] }, null, 2)
  });
  const found = assertWarnsThenBlocks(root, "orphans");
  assert.deepEqual(found, [
    [LOOSE, "orphan-not-in-nav", "nav"],
    ["scripts/docs/search-synonyms.json", "synonym-target-missing", "gone/page#x"],
    ["scripts/docs/search-synonyms.json", "synonym-target-missing", "how-to/retry#no-such-anchor"]
  ]);
});

test("orphans: synonym targets are read from any string of the form <slug>#<anchor>", () => {
  assert.deepEqual(
    synonymTargets({ a: ["x/y#z", "plain words", { to: "p.html#q" }], b: "no-anchor" }).map((entry) => `${entry.at}=${entry.target}`),
    ["$.a[0]=x/y#z", "$.a[2].to=p.html#q"]
  );
});

test("orphans: a source that builds no page is unbuilt unless the build excludes it, EXCLUDE names it, or the builder's rule does", () => {
  const files = ["docs/public-docs/a.md", "docs/public-docs/b.md", "docs/public-docs/c.md", "docs/public-docs/d.md", "docs/public-docs/AGENTS.md"];
  const unbuilt = unbuiltSources({
    files,
    built: new Set(["docs/public-docs/a.md"]),
    excluded: new Set(["docs/public-docs/b.md"]),
    patterns: [/^docs\/public-docs\/c\.md$/],
    ruledOut: (file) => file.endsWith("/AGENTS.md")
  });
  assert.deepEqual(unbuilt, ["docs/public-docs/d.md"]);
});

test("orphans: a page missing from the sitemap, llms.txt or the search index is reported for each", () => {
  const files = {
    "sitemap.xml": `<urlset><url><loc>${BASE_URL}/a.html</loc></url></urlset>`,
    "llms.txt": `## Start\n\n- [A](${BASE_URL}/a.md): Use when a. [ci]\n`,
    "search-index.json": JSON.stringify([{ u: "a.html#x" }, { u: "b.html" }])
  };
  const gaps = indexGaps({ baseUrl: BASE_URL, more: ["b"], file: (relative) => files[relative] ?? null });
  assert.deepEqual(gaps.of({ slug: "a" }), []);
  assert.deepEqual(
    gaps.of({ slug: "b" }).map((gap) => gap.code),
    ["orphan-not-in-nav", "orphan-not-in-sitemap", "orphan-not-in-llms"]
  );
  assert.deepEqual(gaps.of({ slug: "c" }).map((gap) => gap.key), ["sitemap", "llms", "search"]);
});
