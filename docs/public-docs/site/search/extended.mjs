/**
 * @module search/extended
 *
 * The search index with the docs v2 A4.11 additions, and the files the additions add to
 * the site. Build time only.
 *
 * buildExtendedSearchIndex({ sequence, groups, config }) returns what search/index.mjs's
 * buildSearchIndex returns ({ meta, shards, pageDocs, docCount }), in the same format and
 * built the same way, so search/files.mjs writes it and search/query.mjs ranks it
 * unchanged. It adds:
 *   - option entries (search/options-entries.mjs): after each page's heading sections,
 *     inside the page's own run of docs, because query.mjs finds a doc's page by number;
 *   - synonyms (search/synonyms.mjs): each raises its words on its target section;
 *   - `extra`: the facet data (search/facets.mjs) and the command menu
 *     (search/commands.mjs) for `search/x-data.js`;
 *   - `synonyms`, `missingSynonyms` (targets with no such page or section, which the
 *     orphans gate reports) and `optionEntries` (how many rows became entries).
 * With no fields regions and no synonyms, meta, shards and pageDocs equal
 * buildSearchIndex's exactly (tests/search-additions.test.mjs checks the real repository).
 *
 * extraSearchFiles(index) lists the files the additions write, as [path, content] with
 * paths from the site root:
 *   search/extra.js   the browser code (search/facets.mjs, search/commands.mjs and
 *                     search/extra.js in one classic script). The build fails when it is
 *                     over EXTRA_CHUNK_BUDGET (spec E10);
 *   search/x-data.js  `extra`, as `OmegaSearch.add("x-data", …)`;
 *   api/search.json   the whole index as JSON (search/json-api.mjs).
 *
 * withSearchAdditions(searchFiles(index), index) is the whole list the search emitter
 * writes: search/files.mjs's files, with EXTRA_LOADER appended to `search/engine.js`,
 * then extraSearchFiles(index). EXTRA_LOADER makes the first OmegaSearch.open load
 * `search/extra.js`, so the additions cost a page nothing until a reader opens search,
 * and no site script part changes.
 *
 * Wiring: emit/search-index.mjs builds with buildExtendedSearchIndex({ sequence, groups,
 * config }) in place of buildSearchIndex, and writes withSearchAdditions(searchFiles(index),
 * index) in place of searchFiles(index).
 */

import { readFileSync } from "node:fs";
import { parsePageMeta } from "../blocks/directives/page.mjs";
import { browserSource } from "./engine.mjs";
import { scriptJson } from "./files.mjs";
import { DEMOTED_PAGES, HELP_PAGES, INDEX_VERSION, scoreTerms, shardPostings } from "./index.mjs";
import { SEARCH_API_PATH, searchApiText } from "./json-api.mjs";
import { optionEntries } from "./options-entries.mjs";
import { pageSections } from "./sections.mjs";
import { SYNONYM_SCORE, synonymsFrom, synonymTerms } from "./synonyms.mjs";

/** The files of `search/extra.js`, in order; the .mjs ones import nothing. */
export const EXTRA_SOURCES = ["facets.mjs", "commands.mjs", "extra.js"];

/** The most `search/extra.js` may weigh: code loaded on first use is capped at 8 KB a chunk (spec E10). */
export const EXTRA_CHUNK_BUDGET = 8 * 1024;

const TYPE_LABELS = {
  landing: "Landing",
  concept: "Concept",
  "core-component": "Component",
  "how-to": "How-to",
  tutorial: "Tutorial",
  recipe: "Recipe",
  integration: "Integration",
  reference: "Reference",
  troubleshooting: "Troubleshooting",
  migration: "Migration",
  meta: "Meta"
};
const EVIDENCE_LABELS = {
  ci: "Tested in CI",
  "ci-replay": "CI replay",
  daemon: "Tested by hand",
  "fake-live": "Fake + key-gated smoke",
  unit: "Unit tests only",
  none: "No tested example"
};
const APPLIES_LABELS = { sdk: "SDK", cli: "CLI", chat: "Chat", web: "Web", gateway: "Gateway" };

/** Command-menu pages: the label, then the slugs it may have (the first that exists wins). */
const HELP_COMMANDS = [
  ["Changelog", ["help/changelog", "changelog"]],
  ["Known issues", ["help/known-issues", "known-issues"]],
  ["Deprecations", ["help/deprecations", "deprecations"]]
];
const MCP_SETUP_PAGES = ["get-started/coding-agents"];

const titled = (value) => value.charAt(0).toUpperCase() + value.slice(1).replace(/-/g, " ");

/** Each page's tab: its top-level sidebar group's `tab`, else the group's title (search/index.mjs does the same for breadcrumbs). */
function pageTabs(groups) {
  const tabs = new Map();
  const walk = (items, tab) => {
    for (const item of items) {
      if (item.items) walk(item.items, tab);
      else tabs.set(item.page.slug, tab);
    }
  };
  for (const group of groups) walk(group.items, group.tab ?? group.title);
  return tabs;
}

function firstSlug(items) {
  for (const item of items) {
    const slug = item.items ? firstSlug(item.items) : item.page.slug;
    if (slug) return slug;
  }
  return null;
}

/** The facet data of search/facets.mjs, from the sidebar and each page's line-2 metadata. */
export function facetData(sequence, groups) {
  const tabs = pageTabs(groups);
  const facets = [
    ["Tab", [], []],
    ["Type", [], []],
    ["Evidence", [], []],
    ["Applies to", [], []]
  ];
  const labelOf = [(value) => value, (value) => TYPE_LABELS[value] ?? titled(value), (value) => EVIDENCE_LABELS[value] ?? titled(value), (value) => APPLIES_LABELS[value] ?? value];
  const indexOf = (facet, value) => {
    const values = facets[facet][2];
    let at = values.indexOf(value);
    if (at < 0) {
      at = values.push(value) - 1;
      facets[facet][1].push(labelOf[facet](value));
    }
    return at;
  };
  const one = (facet, value) => (typeof value === "string" && value !== "" ? indexOf(facet, value) : -1);
  const pages = sequence.map((page) => {
    const meta = parsePageMeta(page.markdown) ?? {};
    const applies = typeof meta["applies-to"] === "string" ? meta["applies-to"].split(",").map((value) => value.trim()).filter(Boolean) : [];
    return [one(0, tabs.get(page.slug) ?? ""), one(1, meta.type), one(2, meta.evidence), ...new Set(applies.map((value) => indexOf(3, value)))];
  });
  return { facets, pages };
}

/**
 * The command menu of search/commands.mjs: a jump to the first page of each tab, the
 * help pages that exist, "Report a docs problem" with `config.repoPublic` (the
 * `--repo-public` build flag), and the two coding-agent commands.
 */
export function commandData(sequence, groups, config = {}) {
  const slugs = new Set(sequence.map((page) => page.slug));
  const commands = [];
  const tabs = new Set();
  for (const group of groups) {
    const tab = group.tab ?? group.title;
    const first = firstSlug(group.items);
    if (!first || tabs.has(tab) || (!group.tab && group.title === "More")) continue;
    tabs.add(tab);
    commands.push(["Go to", tab, "go", `${first}.html`]);
  }
  for (const [label, candidates] of HELP_COMMANDS) {
    const slug = candidates.find((candidate) => slugs.has(candidate));
    if (slug) commands.push(["Help", label, "go", `${slug}.html`]);
  }
  if (config.repoPublic === true && config.repoUrl) {
    commands.push(["Help", "Report a docs problem", "issue", `${config.repoUrl.replace(/\/+$/, "")}/issues/new?title=${encodeURIComponent("Docs: ")}`]);
  }
  commands.push(["Coding agents", "Copy llms.txt URL", "copy", "llms.txt"]);
  const mcp = MCP_SETUP_PAGES.find((slug) => slugs.has(slug));
  if (mcp) commands.push(["Coding agents", "Set up the docs MCP", "go", `${mcp}.html`]);
  return { commands, llms: "llms.txt", mcp: mcp ? `${mcp}.html` : "" };
}

/**
 * Build the index with the additions, from the rendered pages in sidebar order.
 *
 * @param {{ sequence: any[], groups: any[], config?: { repoUrl?: string, repoPublic?: boolean } }} site
 */
export function buildExtendedSearchIndex({ sequence, groups, config = {} }) {
  const tabs = pageTabs(groups);
  const slugs = new Set(sequence.map((page) => page.slug));
  const synonyms = synonymsFrom(sequence);
  const byTarget = new Map();
  for (const synonym of synonyms) byTarget.set(synonym.target, [...(byTarget.get(synonym.target) ?? []), synonym]);
  const missingSynonyms = synonyms.filter((synonym) => !slugs.has(synonym.target));

  const pages = [];
  const pageDocs = [];
  const postings = new Map();
  let doc = 0;
  let optionCount = 0;
  for (const page of sequence) {
    const demoted = DEMOTED_PAGES.some((pattern) => pattern.test(page.slug)) ? 1 : 0;
    pages.push([page.title, `${page.slug}.html`, tabs.get(page.slug) ?? "", doc, demoted]);
    const sections = pageSections(page);
    const options = optionEntries(page);
    optionCount += options.length;
    const entries = [...sections, ...options];
    const scored = entries.map((entry) => entry.scores ?? scoreTerms(entry.fields));
    for (const synonym of byTarget.get(page.slug) ?? []) {
      const at = sections.findIndex((section) => section.id === synonym.anchor);
      if (at < 0) {
        missingSynonyms.push(synonym);
        continue;
      }
      for (const term of synonymTerms(synonym.phrase)) if (!(scored[at].get(term) >= SYNONYM_SCORE)) scored[at].set(term, SYNONYM_SCORE);
    }
    const rows = [];
    entries.forEach((entry, offset) => {
      for (const [term, score] of scored[offset]) {
        let list = postings.get(term);
        if (!list) postings.set(term, (list = []));
        list.push(doc, score);
      }
      rows.push([entry.heading, entry.id, entry.parents.at(-1) ?? "", entry.lead]);
      doc += 1;
    });
    pageDocs.push(rows);
  }

  const { shards, split } = shardPostings(postings);
  const help = HELP_PAGES.flatMap(([label, candidates]) => {
    const slug = candidates.find((candidate) => slugs.has(candidate));
    return slug ? [[label, `${slug}.html`]] : [];
  });
  const meta = { v: INDEX_VERSION, docs: doc, shards: [...shards.keys()], split, pages, help };
  const extra = { v: 1, ...facetData(sequence, groups), ...commandData(sequence, groups, config) };
  return { meta, shards, pageDocs, docCount: doc, extra, synonyms, missingSynonyms, optionEntries: optionCount };
}

/** The text of `search/extra.js`. */
export function extraScript() {
  const parts = EXTRA_SOURCES.map((name) => browserSource(readFileSync(new URL(name, import.meta.url), "utf8"), name));
  return `/* Omega docs search additions. Source: docs/public-docs/site/search/ */\n(function () {\n"use strict";\n${parts.join("")}})();\n`;
}

/** `[path, content]` for every file the additions write, paths from the site root. */
export function extraSearchFiles(index) {
  const chunk = extraScript();
  const bytes = Buffer.byteLength(chunk, "utf8");
  if (bytes > EXTRA_CHUNK_BUDGET) throw new Error(`search/extra.js is ${bytes} bytes, over its ${EXTRA_CHUNK_BUDGET}-byte budget (docs v2 E10)`);
  return [
    ["search/extra.js", chunk],
    ["search/x-data.js", `OmegaSearch.add("x-data",${scriptJson(index.extra)});\n`],
    [SEARCH_API_PATH, searchApiText(index)]
  ];
}

/**
 * Appended to `search/engine.js`: the first OmegaSearch.open (search/client.js) also
 * loads `search/extra.js`, through the engine's own OmegaSearch.inject. A page therefore
 * loads no byte of the additions before a reader opens search.
 */
export const EXTRA_LOADER =
  "(function(){var S=window.OmegaSearch,open=S&&S.open,done=false;if(!open)return;" +
  'S.open=function(q,f){open(q,f);if(!done){done=true;S.inject((window.OMEGA_ROOT||"")+"search/extra.js",function(){});}};})();\n';

/** search/files.mjs's `files` with the additions: EXTRA_LOADER on `search/engine.js`, then extraSearchFiles(index). */
export function withSearchAdditions(files, index) {
  if (!files.some(([path]) => path === "search/engine.js")) throw new Error("search: no search/engine.js to load search/extra.js from");
  return [...files.map(([path, content]) => [path, path === "search/engine.js" ? content + EXTRA_LOADER : content]), ...extraSearchFiles(index)];
}
