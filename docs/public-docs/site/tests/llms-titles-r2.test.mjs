import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { NAV } from "../nav/index.mjs";
import { globToRegExp, resolveNav } from "../pages.mjs";
import { BASE_TREE, build, makeFixture } from "./_fixture.mjs";

const PAIRS = [
  ["Quickstart", ["get-started/quickstart", "Start here"], ["reference/memory/00-quickstart", "Memory chapters"]],
  ["Deploy", ["deploy/index", "deploy/index"], ["help/troubleshooting/deploy", "Troubleshooting"]],
  ["Memory", ["memory/index", "memory/index"], ["help/troubleshooting/memory", "Troubleshooting"]],
  ["Self-improvement", ["concepts/self-improvement", "Concepts"], ["production/self-improvement", "Production"]],
  ["Slack", ["integrations/tools/slack", "Tools & MCP"], ["integrations/channels/slack", "Channels"]],
  ["Supabase", ["integrations/tools/supabase", "Tools & MCP"], ["integrations/memory/supabase", "Relational and SQL"]],
  ["CLI reference", ["reference/cli/index", "CLI, reference/cli/index"], ["reference/cli", "CLI, reference/cli"]]
];

async function titlesFixture(t, titles, nav = NAV) {
  const overrides = Object.fromEntries(Object.keys(BASE_TREE).map((file) => [file, null]));
  for (const [slug, title] of Object.entries({ index: "Welcome", ...titles })) {
    overrides[`docs/public-docs/${slug}.md`] = `# ${title}\n`;
  }
  const fixture = await makeFixture(t, overrides);
  const result = await build(fixture, { nav, includes: [] });
  assert.ok(result.written, JSON.stringify(result.problems));
  return { fixture, site: { ...result, shell: { groups: result.groups } } };
}

const pairTitles = (pairs) => Object.fromEntries(pairs.flatMap(([title, ...entries]) => entries.map(([slug]) => [slug, title])));
const normalize = (title) => title.trim().replace(/\s+/g, " ").toLowerCase();

test("index titles use the innermost sidebar group to distinguish duplicate page titles", async (t) => {
  const { indexTitle } = await import("../emit/_titles.mjs");
  const { site } = await titlesFixture(t, pairTitles(PAIRS));
  const titles = new Map(site.sequence.map((page) => [page.slug, indexTitle(site, page)]));
  assert.equal(titles.get("index"), "Welcome");
  for (const [title, ...entries] of PAIRS) {
    for (const [slug, qualifier] of entries) assert.equal(titles.get(slug), `${title} (${qualifier})`, slug);
  }
});

test("index titles stay distinct across same-named groups and reserve unique bare titles", async (t) => {
  const { indexTitle } = await import("../emit/_titles.mjs");
  const { site } = await titlesFixture(t, {
    "guide/a": "Setup Guide",
    "guide/b": "setup   guide",
    "reference/c": "SETUP GUIDE",
    "reference/d": "Setup Guide (Topics, guide/a)"
  }, [
    { tab: "Start", title: "Overview", items: ["index"] },
    { tab: "Guides", title: "Topics", items: ["guide/a", "guide/b"] },
    { tab: "Reference", title: "Topics", items: ["reference/c", "reference/d"] }
  ]);
  const titles = new Map(site.sequence.map((page) => [page.slug, indexTitle(site, page)]));
  assert.equal(titles.get("reference/d"), "Setup Guide (Topics, guide/a)");
  for (const slug of ["guide/a", "guide/b", "reference/c"]) assert.ok(titles.get(slug).includes(slug), slug);
  assert.equal(new Set([...titles.values()].map(normalize)).size, site.sequence.length);
});

test("WIRED: the main and tab indexes write qualified Quickstart link titles", async (t) => {
  const { fixture } = await titlesFixture(t, pairTitles(PAIRS.slice(0, 1)));
  const [main, start, reference] = await Promise.all(
    ["llms.txt", "llms-get-started.txt", "llms-reference.txt"].map((file) => readFile(path.join(fixture.out, file), "utf8"))
  );
  for (const [slug, qualifier, tab] of [
    ["get-started/quickstart", "Start here", start],
    ["reference/memory/00-quickstart", "Memory chapters", reference]
  ]) {
    const link = `- [Quickstart (${qualifier})](${slug}.md)`;
    assert.ok(main.includes(link), `llms.txt: ${link}`);
    assert.ok(tab.includes(link), `tab index: ${link}`);
  }
});

test("the trace functions guide is placed under How-to → Evals & observability", () => {
  const slug = "how-to/observability/trace-your-own-functions";
  const group = NAV.find(({ tab, title }) => tab === "How-to" && title === "Evals & observability");
  const { groups, more } = resolveNav(NAV, [{ slug, title: "Trace your own functions" }, { slug: "index", title: "Overview" }]);
  assert.deepEqual(more.map((page) => page.slug), []);
  assert.ok(group.items.some((item) => {
    const pattern = typeof item === "string" ? item : item.page;
    return pattern && globToRegExp(pattern).test(slug);
  }));
  assert.ok(groups.find(({ tab, title }) => tab === "How-to" && title === group.title).items.some(({ page }) => page.slug === slug));
});
