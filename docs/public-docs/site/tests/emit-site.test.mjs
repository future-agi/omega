/**
 * The site outputs in emit/: redirect stubs, sitemap.xml, robots.txt and the head tags
 * that need an absolute base URL, the changelog feed, and docs-quality.json.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 *   node --test docs/public-docs/site/emit.test.mjs    (the emit tests alone)
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { runnerFor } from "../emit/docs-quality.mjs";
import { build, FENCE, makeFixture, read, REPO } from "./_fixture.mjs";

const ABSOLUTE = "https://docs.example.com/omega";
const output = (fixture, file) => readFile(path.join(fixture.out, ...file.split("/")), "utf8");

/** Where a redirect stub's inline script sends a visitor who arrives with `hash`. */
function forward(stub, hash) {
  const script = /<script>\n([\s\S]*?)<\/script>/.exec(stub)?.[1];
  assert.ok(script, "the stub has an inline script");
  let target = null;
  vm.runInNewContext(script, { location: { hash, replace: (url) => (target = url) } });
  return target;
}

test("redirect stubs forward the old #fragment through the per-anchor map", async (t) => {
  const fixture = await makeFixture(t);
  const redirects = {
    "old/agents": "guides/agents#repeated-1",
    moved: { to: "installation", anchors: { legacy: "guides/integrations/gateway#setup", same: "#installation" } }
  };
  const result = await build(fixture, { redirects });
  assert.equal(result.redirects, 2);

  const moved = await output(fixture, "moved.html");
  assert.equal(forward(moved, "#legacy"), "guides/integrations/gateway.html#setup");
  assert.equal(forward(moved, "#same"), "installation.html#installation");
  assert.equal(forward(moved, "#kept-anchor"), "installation.html#kept-anchor");
  assert.equal(forward(moved, "#constructor"), "installation.html#constructor");
  assert.equal(forward(moved, ""), "installation.html");
  assert.match(moved, /<meta name="robots" content="noindex">/);
  assert.match(moved, /<link rel="canonical" href="installation\.html">/);
  assert.match(moved, /<noscript><meta http-equiv="refresh" content="0; url=installation\.html"><\/noscript>/);
  assert.match(moved, /moved to <a href="installation\.html">Installation<\/a>/);

  const old = await output(fixture, "old/agents.html");
  assert.equal(forward(old, ""), "../guides/agents.html#repeated-1");
  assert.equal(forward(old, "#repeated"), "../guides/agents.html#repeated");

  const absolute = await makeFixture(t);
  await build(absolute, { baseUrl: ABSOLUTE, redirects });
  const stub = await output(absolute, "old/agents.html");
  assert.match(stub, new RegExp(`<link rel="canonical" href="${ABSOLUTE}/guides/agents\\.html">`));
  assert.equal(forward(stub, ""), `${ABSOLUTE}/guides/agents.html#repeated-1`);

  const quality = JSON.parse(await output(fixture, "docs-quality.json"));
  assert.equal(quality.totals.redirects, 2);
});

test("a bad redirect fails the build before anything is written, and the output stays reusable", async (t) => {
  const fixture = await makeFixture(t);
  const cases = [
    [{ "guides/agents": "index" }, /guides\/agents: that page still builds/],
    [{ gone: "nowhere" }, /gone -> nowhere: no page nowhere on the site/],
    [{ gone: "index#missing" }, /gone -> index#missing: no heading #missing on index/],
    [{ "../escape": "index" }, /"\.\.\/escape": an old slug is a site path/],
    [{ "old.html": "index" }, /"old\.html": an old slug is a site path/],
    [{ gone: { to: "index", anchors: { a: "#nope" } } }, /gone#a -> #nope: no heading #nope on index/],
    [{ gone: { to: "index", anchors: ["x"] } }, /gone: anchors must map/],
    [{ gone: 42 }, /gone: an entry is/]
  ];
  for (const [redirects, reason] of cases) {
    await assert.rejects(build(fixture, { redirects }), reason, JSON.stringify(redirects));
    assert.deepEqual(await readdir(fixture.out), [], "nothing is written when a redirect is bad");
  }
  assert.equal((await build(fixture)).written, true);
});

test("sitemap.xml, canonical links and og:image need an absolute base URL; robots.txt is always written", async (t) => {
  const relative = await makeFixture(t, { "docs/public-docs/_assets/og-image.png": "an image\n" });
  await build(relative);
  assert.equal(existsSync(path.join(relative.out, "sitemap.xml")), false);
  assert.equal(existsSync(path.join(relative.out, "og-image.png")), false);
  assert.equal(await output(relative, "robots.txt"), "User-agent: *\nAllow: /\n\n# Every page as Markdown, indexed for coding agents: /llms.txt\n");
  assert.doesNotMatch(await read(relative, "index"), /canonical|og:image|og:url/);
  assert.match(await read(relative, "404"), /<meta name="robots" content="noindex">\n<\/head>/);

  const rooted = await makeFixture(t);
  await build(rooted, { baseUrl: "/omega" });
  assert.equal(existsSync(path.join(rooted.out, "sitemap.xml")), false);
  assert.match(await read(rooted, "guides/agents"), /<link rel="alternate" type="text\/markdown" href="\/omega\/guides\/agents\.md">/);
  assert.doesNotMatch(await read(rooted, "guides/agents"), /canonical/);

  const absolute = await makeFixture(t, { "docs/public-docs/_assets/og-image.png": "an image\n" });
  const result = await build(absolute, { baseUrl: ABSOLUTE });
  const sitemap = await output(absolute, "sitemap.xml");
  const locations = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  assert.deepEqual(locations, result.sequence.map((page) => `${ABSOLUTE}/${page.slug}.html`));
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">\n/);
  assert.equal(
    await output(absolute, "robots.txt"),
    `User-agent: *\nAllow: /\n\nSitemap: ${ABSOLUTE}/sitemap.xml\n\n# Every page as Markdown, indexed for coding agents: ${ABSOLUTE}/llms.txt\n`
  );
  const html = await read(absolute, "guides/agents");
  assert.match(html, new RegExp(`<link rel="canonical" href="${ABSOLUTE}/guides/agents\\.html">`));
  assert.match(html, new RegExp(`<meta property="og:url" content="${ABSOLUTE}/guides/agents\\.html">`));
  assert.match(html, new RegExp(`<meta property="og:image" content="${ABSOLUTE}/og-image\\.png">`));
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  assert.equal(await output(absolute, "og-image.png"), "an image\n");
  assert.doesNotMatch(await read(absolute, "404"), /canonical/);
});

test("changelog.atom holds the changelog's dated entries, and only a site with a changelog gets one", async (t) => {
  const fixture = await makeFixture(t, {
    "CHANGELOG.md": [
      "# Changelog",
      "",
      "What changed, newest first.",
      "",
      "## 2026-09-24 · Markdown twins",
      "",
      "Every page has a [Markdown twin](docs/public-docs/installation.md) & an index.",
      "",
      "## Unreleased notes",
      "",
      "Not an entry.",
      "",
      "## 2026-02-30",
      "",
      "Not a real date.",
      "",
      "## 2026-09-20",
      "",
      "The first entry."
    ].join("\n")
  });
  await build(fixture);
  const atom = await output(fixture, "changelog.atom");
  const entries = [...atom.matchAll(/<entry>[\s\S]*?<\/entry>/g)].map((match) => match[0]);
  assert.equal(entries.length, 2);
  assert.match(atom, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">\n/);
  assert.match(atom, /\n {2}<updated>2026-09-24T00:00:00Z<\/updated>\n/);
  const source = `${REPO}/blob/dev/CHANGELOG.md`;
  assert.match(atom, new RegExp(`\\n {2}<id>${source}</id>\\n`));
  assert.match(entries[0], /<title>2026-09-24 · Markdown twins<\/title>/);
  assert.match(entries[0], new RegExp(`<id>${source}#2026-09-24--markdown-twins</id>`));
  assert.match(entries[0], /<link rel="alternate" type="text\/html" href="help\/changelog\.html#2026-09-24--markdown-twins"\/>/);
  assert.match(entries[0], /<content type="html" xml:base="help\/changelog\.html">&lt;p&gt;Every page has a &lt;a href=&quot;\.\.\/installation\.html&quot;&gt;Markdown twin&lt;\/a&gt; &amp;amp; an index\.&lt;\/p&gt;<\/content>/);
  assert.match(entries[1], /<updated>2026-09-20T00:00:00Z<\/updated>/);
  assert.match(await read(fixture, "help/changelog"), /<link rel="alternate" type="application\/atom\+xml" title="Omega Developer Docs: Changelog" href="\.\.\/changelog\.atom">/);
  assert.match(await read(fixture, "index"), /<link rel="alternate" type="application\/atom\+xml" [^>]*href="changelog\.atom">/);

  const absolute = await makeFixture(t, { "CHANGELOG.md": "# Changelog\n\n## 2026-09-24\n\nOne entry.\n" });
  await build(absolute, { baseUrl: ABSOLUTE });
  const absoluteAtom = await output(absolute, "changelog.atom");
  assert.match(absoluteAtom, new RegExp(`<id>${ABSOLUTE}/help/changelog\\.html#2026-09-24</id>`));
  assert.match(absoluteAtom, new RegExp(`<link rel="self" type="application/atom\\+xml" href="${ABSOLUTE}/changelog\\.atom"/>`));

  const none = await makeFixture(t);
  await build(none);
  assert.equal(existsSync(path.join(none.out, "changelog.atom")), false);
  assert.doesNotMatch(await read(none, "index"), /application\/atom\+xml/);
});

test("docs-quality.json counts pages by type and status, stubs, budgets, tested includes and visible citations", async (t) => {
  const words = (count) => Array.from({ length: count }, (_, index) => `word${index}`).join(" ");
  const fixture = await makeFixture(t, {
    "examples/cookbook/02-recipe/README.md": "# 02 · Recipe\n\nA recipe.\n",
    "examples/cookbook/02-recipe/index.mjs": "export const recipe = 2;\n",
    "docs/public-docs/how-to/retry.md": [
      "# Retry a call",
      "<!-- page: type=how-to status=stub backed-by=examples/cookbook/02-recipe evidence=ci -->",
      "",
      `${words(850)}, see packages/x/src/file.ts:1 for why.`,
      "",
      "## Options",
      "",
      words(500),
      "",
      "## Steps",
      "",
      "<!-- include: examples/cookbook/02-recipe/index.mjs -->",
      `${FENCE}js`,
      "export const recipe = 2;",
      FENCE,
      "",
      "<!-- include: packages/x/src/file.ts#L1-L1 -->",
      `${FENCE}ts`,
      "export const a = 1;",
      FENCE,
      "",
      `${FENCE}ts`,
      "inline();",
      FENCE,
      "",
      "<details><summary>Source</summary>",
      "",
      "- packages/x/src/file.ts:2",
      "",
      "</details>"
    ].join("\n"),
    "docs/public-docs/help/troubleshooting.md": [
      "# Troubleshooting",
      "<!-- page: type=troubleshooting status=ready -->",
      "",
      "## First error",
      "",
      words(140),
      "",
      "## Second error",
      "",
      words(140),
      "",
      `${FENCE}mermaid title="Two steps"`,
      "flowchart LR",
      "  A --> B",
      FENCE
    ].join("\n")
  });
  await build(fixture);
  const quality = JSON.parse(await output(fixture, "docs-quality.json"));
  const bySlug = new Map(quality.pages.map((page) => [page.slug, page]));

  assert.equal(quality.version, 1);
  assert.equal(quality.byType["how-to"], 1);
  assert.equal(quality.byType.troubleshooting, 1);
  assert.equal(quality.byType.none, quality.totals.pages - 2);
  assert.deepEqual(quality.byTypeAndStatus["how-to"], { stub: 1 });
  assert.deepEqual(quality.stubs, ["how-to/retry"]);
  assert.deepEqual(quality.overBudget, [{ slug: "how-to/retry", type: "how-to", words: bySlug.get("how-to/retry").words, budget: 800 }]);
  assert.ok(bySlug.get("how-to/retry").words > 800 && bySlug.get("how-to/retry").words < 1000, "the ## Options section is not counted");
  assert.equal(bySlug.get("help/troubleshooting").budget, 300);
  assert.equal(bySlug.get("help/troubleshooting").overBudget, false);

  const retry = bySlug.get("how-to/retry");
  assert.equal(retry.evidence, "ci");
  assert.equal(retry.backedBy, "examples/cookbook/02-recipe");
  assert.deepEqual(retry.code, {
    fences: 3,
    codeFences: 3,
    codeFencesIncluded: 2,
    included: 2,
    includedAndTested: 1,
    includedComparison: 0,
    verifiedBy: 0,
    outputOf: 0,
    diagrams: 0,
    other: 1
  });
  assert.deepEqual(retry.untestedIncludes, ["packages/x/src/file.ts"]);
  assert.deepEqual(retry.citations, { visible: 1, inDetails: 1 });
  assert.equal(bySlug.get("help/troubleshooting").code.diagrams, 1);
  assert.deepEqual(quality.howTosPerRecipe, { "examples/cookbook/02-recipe": ["how-to/retry"] });
  assert.equal(quality.code.includedShare, Math.round((quality.code.codeFencesIncluded / quality.code.codeFences) * 10000) / 10000);
});

test("runnerFor names the CI runner of an included file the way the include-tested rule does", async (t) => {
  const fixture = await makeFixture(t);
  const files = {
    "examples/docs/how-to/retry.ts": "",
    "examples/docs/how-to/retry.test.ts": "",
    "examples/docs/untested/alone.ts": ""
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(fixture.root, file)), { recursive: true });
    await writeFile(path.join(fixture.root, file), content);
  }
  assert.equal(runnerFor("examples/cookbook/01-hello/index.mjs", fixture.root), "docs:cookbooks");
  assert.equal(runnerFor("examples/cookbook/_shared/model.mjs", fixture.root), null);
  assert.equal(runnerFor("docs/developer-guide/examples/demo.mjs", fixture.root), "check:guide-examples");
  assert.equal(runnerFor("examples/docs/how-to/retry.ts", fixture.root), "docs:snippets");
  assert.equal(runnerFor("examples/docs/untested/alone.ts", fixture.root), null);
  assert.equal(runnerFor("examples/docs/migrate/langchain/before/agent.ts", fixture.root), "comparison");
  assert.equal(runnerFor("packages/x/src/file.ts", fixture.root), null);
});
