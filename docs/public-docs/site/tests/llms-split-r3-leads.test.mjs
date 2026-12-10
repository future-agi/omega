import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { indexLines } from "../../../../scripts/docs/gates/llms-contract.mjs";
import { buildSite, EXCLUDE, INCLUDES } from "../build.mjs";
import { llmsPages } from "../emit/_llms.mjs";
import { leadSentence, plainInline, toLines } from "../emit/_source.mjs";
import { loadTwinHooks } from "../emit/_twin.mjs";
import { discoverSources, globToRegExp } from "../pages.mjs";
import { build, makeFixture, REAL_ROOT, REPO } from "./_fixture.mjs";

test("inline code in leads keeps placeholders, Markdown characters, and spaces", () => {
  const cases = [
    ["Use **model** `openrouter:<provider>/<model>`.", "Use model `openrouter:<provider>/<model>`."],
    ["Set `--control-plane <url>` via [the CLI](reference/cli.md).", "Set `--control-plane <url>` via the CLI."],
    ["Print `_name_ **value** [key](value)  <tag>`.", "Print `_name_ **value** [key](value)  <tag>`."],
    ["Write **``a `b` **c**``**.", "Write ``a `b` **c**``."]
  ];
  for (const [input, expected] of cases) assert.equal(plainInline(input), expected);
  assert.equal(leadSentence(toLines("# Page\n\nUse `arg. Next` to run. Read on.")), "Use `arg. Next` to run.");
});

test("every inline code span in a real page lead occurs verbatim in its twin body", async () => {
  const sources = await discoverSources({ repoRoot: REAL_ROOT, docsDir: path.join(REAL_ROOT, "docs/public-docs"), includes: INCLUDES });
  const excluded = EXCLUDE.map(globToRegExp);
  const pages = await Promise.all(sources.filter(({ slug, sourcePath }) => !excluded.some((pattern) => pattern.test(slug) || pattern.test(sourcePath)))
    .map(async (source) => ({ ...source, markdown: await readFile(path.join(REAL_ROOT, source.sourcePath), "utf8") })));
  await loadTwinHooks();
  const { body } = llmsPages({ pages, repoRoot: REAL_ROOT, config: { baseUrl: "", repoUrl: REPO, repoRef: "dev" }, gate: null });
  const code = /(?<!`)(`+)(?!`)[\s\S]+?(?<!`)\1(?!`)/g;
  const spans = (text) => [...text.matchAll(code)].map(([span]) => span);
  const shape = (text) => plainInline(text.replace(code, "\u0000")).replace(/\.$/, "");
  const mismatches = new Map();
  let count = 0;
  for (const page of pages) {
    const { lead, text } = body(page);
    const actual = spans(lead);
    count += actual.length;
    if (actual.length === 0) continue;
    // A shortened span may occur elsewhere on the page. Compare against the prose
    // the lead comes from too, lining up the code spans by their surrounding text.
    const leadShape = shape(lead);
    const paragraph = text.split(/\n\s*\n/).find((part) => shape(part).startsWith(leadShape));
    const originals = paragraph && spans(paragraph);
    const different = actual.filter((span, index) => !text.includes(span) || (originals && originals[index] !== span));
    if (different.length > 0) mismatches.set(page.slug, different);
  }
  assert.ok(count > 0, "the real page leads contain inline code");
  assert.deepEqual([...mismatches], [], `${mismatches.size} real page leads have code spans that differ from their twins`);
});

const FALLBACK_PAGES = [
  ["the opening paragraph takes precedence over a description",
    "---\ndescription: Describe the topic.\n---\n\n# Topic\n\nUse `two  spaces`. Read on.\n\n## Details\n\nExpand the topic.\n", "Use `two  spaces`."],
  ["a front matter description takes precedence over later prose",
    "---\ndescription: >-\n  Describe the **topic**.\n  Read on.\n---\n\n# Topic\n\n## Details\n\nExpand the topic.\n", "Describe the topic."],
  ["the first prose paragraph can follow a heading, a quote and a fence",
    "# Topic\n\n> Read the source for provenance.\n\n## Details\n\n- This is a list.\n\n```text\nThis is code.\n```\n\nExpand the topic. Read on.\n", "Expand the topic."],
  ["a quoted paragraph supplies a lead for a page without ordinary prose",
    "# Topic\n\n> Use the main feature\n> with the starter kit. Read on.\n>\n> Another paragraph.\n", "Use the main feature with the starter kit."]
];

test("llms index lead fallback follows the documented source order", async (t) => {
  const slugs = FALLBACK_PAGES.map((_entry, index) => `guides/lead-${index}`);
  const fixture = await makeFixture(t, Object.fromEntries(FALLBACK_PAGES.map(([, markdown], index) => [`docs/public-docs/${slugs[index]}.md`, markdown])));
  const result = await build(fixture, { nav: [{ tab: "Guides", title: "Leads", items: ["index", ...slugs] }] });
  assert.ok(result.written, JSON.stringify(result.problems));
  const text = await readFile(path.join(fixture.out, "llms-guides.txt"), "utf8");
  const leads = new Map(indexLines(text).map(({ href, lead }) => [href, lead]));
  for (const [index, [name, , expected]] of FALLBACK_PAGES.entries()) {
    await t.test(name, () => assert.equal(leads.get(`${slugs[index]}.md`), expected));
  }
});

test("all page lines in real section indexes, llms.txt and llms-omega.txt carry leads", async (t) => {
  const out = await mkdtemp(path.join(os.tmpdir(), "omega-docs-leads-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const result = await buildSite({ repoRoot: REAL_ROOT, out });
  assert.ok(result.written, JSON.stringify(result.problems));
  const sections = (await readdir(out)).filter((file) => /^llms-(?!(?:small|map|omega)\.txt$|full[-.])[^/]+\.txt$/.test(file));
  assert.ok(sections.length > 0, "the real build has section indexes");
  const pages = new Set(result.pages.map(({ slug }) => `${slug}.md`));
  const missing = [];
  for (const file of ["llms.txt", "llms-omega.txt", ...sections]) {
    const entries = indexLines(await readFile(path.join(out, file), "utf8")).filter(({ href }) => pages.has(href));
    if (file !== "llms.txt") assert.ok(entries.length > 0, `${file} lists pages`);
    for (const { href, lead } of entries) if (!lead) missing.push(`${file}: ${href}`);
  }
  assert.deepEqual(missing, [], `${missing.length} real index lines lack leads`);
});

// Pages without an opening paragraph, whose first prose sentence does not say what the page is
// for, take an authored summary from emit/_summaries.mjs (their sources are cited by line
// elsewhere, so the summaries live with the site, not in the sources).
const SUMMARIZED = [
  "tutorials/01-quickstart",
  "tutorials/02-memory",
  "tutorials/03-tools",
  "tutorials/05-harness",
  "contributing/open-core-boundary",
  "contributing/security",
  "contributing/adr/0001-language-and-runtime-backbone"
];

test("pages without an opening paragraph take their authored summary as the index lead", async (t) => {
  const { LEAD_SUMMARIES } = await import("../emit/_summaries.mjs");
  assert.deepEqual(Object.keys(LEAD_SUMMARIES).sort(), [...SUMMARIZED].sort());
  const out = await mkdtemp(path.join(os.tmpdir(), "omega-docs-summarized-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const result = await buildSite({ repoRoot: REAL_ROOT, out });
  assert.ok(result.written, JSON.stringify(result.problems));
  const leads = new Map();
  for (const file of await readdir(out)) {
    if (!/^llms-[\w-]+\.txt$/.test(file) || /^llms-(?:full|small|map)/.test(file)) continue;
    for (const { href, lead } of indexLines(await readFile(path.join(out, file), "utf8"))) if (!leads.has(href)) leads.set(href, lead);
  }
  for (const slug of SUMMARIZED) {
    const page = result.pages.find((candidate) => candidate.slug === slug);
    assert.ok(page, `${slug} is built`);
    // A summary stands in only where the page has no opening paragraph of its own.
    assert.equal(leadSentence(toLines(await readFile(path.join(out, `${slug}.md`), "utf8")), Infinity), "", `${slug} has no opening paragraph`);
    assert.equal(leads.get(`${slug}.md`), LEAD_SUMMARIES[slug], slug);
  }
});
