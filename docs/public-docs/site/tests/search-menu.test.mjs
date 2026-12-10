/**
 * Search additions (docs v2 A4.11, packet B9), part 2: facets with result counts, the
 * command menu, "Ask your coding agent", and how the additions load: nothing on page
 * load, one chunk of at most 8 KB when a reader opens search. Last, on the real
 * repository: with no fields regions and no synonyms, the extended index is exactly
 * search/index.mjs's. Part 1 is tests/search-additions.test.mjs; the fixture is in
 * tests/_search-additions.mjs.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { buildSite } from "../build.mjs";
import { askPrompt, commandItems } from "../search/commands.mjs";
import { buildExtendedSearchIndex, commandData, EXTRA_CHUNK_BUDGET, EXTRA_LOADER, extraScript, withSearchAdditions } from "../search/extended.mjs";
import { facetCounts } from "../search/facets.mjs";
import { searchFiles } from "../search/files.mjs";
import { buildSearchIndex } from "../search/index.mjs";
import { openSearchApi, SEARCH_API_PATH, searchApi } from "../search/json-api.mjs";
import { rank } from "../search/query.mjs";
import { SCRIPT } from "../shell/index.mjs";
import { REAL_ROOT, REPO } from "./_fixture.mjs";
import { extendedSite, nodeView, openSearch, tabOf } from "./_search-additions.mjs";

test("facets: tab, page type, evidence and applies-to, with counts; the site and the JSON API filter alike", async (t) => {
  const { out, index, result } = await extendedSite(t);
  assert.deepEqual(index.extra.facets.map(([name]) => name), ["Tab", "Type", "Evidence", "Applies to"]);
  const agents = result.sequence.findIndex((page) => page.slug === "components/agents");
  const [tab, type, evidence, ...applies] = index.extra.pages[agents];
  assert.equal(index.extra.facets[0][1][tab], tabOf(result.groups, "components/agents"));
  assert.equal(index.extra.facets[1][1][type], "Component");
  assert.equal(index.extra.facets[2][1][evidence], "Tested in CI");
  assert.deepEqual(applies.map((value) => index.extra.facets[3][1][value]), ["SDK"]);

  const view = nodeView(index);
  const pages = rank(view, "agents").pages.map((group) => group.page);
  const counts = new Map(facetCounts(index.extra, pages, [-1, -1, -1, -1]));
  const typeCounts = new Map(counts.get(1).map(([value, count]) => [index.extra.facets[1][2][value], count]));
  assert.equal(typeCounts.get("core-component"), 2, "components/agents and orchestration/handoffs-and-teams");
  const componentType = index.extra.facets[1][2].indexOf("core-component");

  const session = openSearch(out, { extra: true });
  const plain = await openSearch(out).search("agents");
  assert.deepEqual(await session.search("agents"), plain, "with no dialog, extra.js leaves OmegaSearch.search alone");
  const filtered = await session.filtered("agents", [-1, componentType, -1, -1]);
  const paths = filtered.pages.map((page) => page.path);
  assert.deepEqual(paths.sort(), ["components/agents.html", "orchestration/handoffs-and-teams.html"]);
  const api = openSearchApi(JSON.parse(await readFile(path.join(out, ...SEARCH_API_PATH.split("/")), "utf8")));
  assert.deepEqual(searchApi(api, "agents", { filter: { type: "core-component" } }).pages.map((page) => page.path).sort(), paths);
  assert.deepEqual(searchApi(api, "agents", { filter: { type: "Component", appliesTo: "cli" } }).pages.map((page) => page.path), ["orchestration/handoffs-and-teams.html"]);
  assert.deepEqual(searchApi(api, "agents", { filter: { type: "no-such-type" } }).pages, [], "an unknown value matches nothing");
  assert.deepEqual(searchApi(api, "agents", { filter: { type: "how-to" } }).pages, []);
  const first = searchApi(api, "checkpointer", { filter: { evidence: "ci" } }).pages[0];
  const howTo = "how-to/workflows/save-checkpoints-to-your-own-store";
  assert.equal(first.path, `${howTo}.html`);
  assert.deepEqual(first.facets, { tab: tabOf(result.groups, howTo), type: "how-to", evidence: "ci", appliesTo: ["sdk"] });
});

test("the command menu: tab jumps, help pages, llms.txt, the MCP setup, and Report only with --repo-public", async (t) => {
  const { result, index } = await extendedSite(t);
  const rows = index.extra.commands;
  const tabs = rows.filter(([group]) => group === "Go to").map(([, label, , value]) => `${label} ${value}`);
  const firstGroup = result.groups[0];
  assert.equal(tabs[0], `${firstGroup.tab ?? firstGroup.title} ${result.sequence[0].slug}.html`, "a tab jump opens the tab's first page");
  const named = [...new Set(result.groups.filter((group) => group.tab || group.title !== "More").map((group) => group.tab ?? group.title))];
  assert.deepEqual(tabs.map((line) => line.slice(0, line.lastIndexOf(" "))), named, "one jump per tab, and none to the catch-all More group");
  assert.deepEqual(rows.slice(-2), [
    ["Coding agents", "Copy llms.txt URL", "copy", "llms.txt"],
    ["Coding agents", "Set up the docs MCP", "go", "get-started/coding-agents.html"]
  ]);
  assert.ok(!rows.some(([, label]) => label === "Report a docs problem"), "no Report link without --repo-public");
  // The fixture's CHANGELOG.md builds as help/changelog (INCLUDES); it has no known-issues or deprecations page.
  assert.deepEqual(rows.find(([, label]) => label === "Changelog"), ["Help", "Changelog", "go", "help/changelog.html"], "a help page that exists has a command");
  assert.ok(!rows.some(([, label]) => label === "Deprecations"), "a help page that does not exist has no command");

  const publicBuild = commandData(result.sequence, result.groups, { repoUrl: REPO, repoPublic: true }).commands;
  const report = publicBuild.find(([, label]) => label === "Report a docs problem");
  assert.deepEqual(report, ["Help", "Report a docs problem", "issue", `${REPO}/issues/new?title=Docs%3A%20`]);
  const items = commandItems(publicBuild, (value) => `https://docs.example/${value}`, "https://docs.example/guides/evals.html");
  const issue = items.find((item) => item.label === "Report a docs problem");
  assert.equal(issue.external, true);
  assert.match(issue.href, /&body=Page%3A%20https%3A%2F%2Fdocs\.example%2Fguides%2Fevals\.html/);
  assert.equal(items.find((item) => item.label === "Copy llms.txt URL").copy, "https://docs.example/llms.txt");

  const prompt = askPrompt("  resume a paused run  ", "https://docs.example/llms.txt", "https://docs.example/get-started/coding-agents.html");
  assert.match(prompt, /: resume a paused run\n/);
  assert.match(prompt, /Docs index: https:\/\/docs\.example\/llms\.txt/);
  assert.match(prompt, /node scripts\/docs\/mcp\/server\.mjs .*setup: https:\/\/docs\.example\/get-started\/coding-agents\.html/);
  assert.doesNotMatch(askPrompt("x", "llms.txt", ""), /setup:/);
});

test("the additions load when search opens, not before: 0 bytes on page load, one chunk within 8 KB", async (t) => {
  const { out, fixture } = await extendedSite(t);
  const html = await readFile(path.join(fixture.out, "components", "agents.html"), "utf8");
  assert.doesNotMatch(html, /extra\.js|x-data|api\/search/, "a page names no search-additions file");
  assert.doesNotMatch(SCRIPT, /extra\.js/, "the site script does not load the additions");

  const chunk = await readFile(path.join(out, "search", "extra.js"), "utf8");
  assert.equal(chunk, extraScript());
  assert.ok(Buffer.byteLength(chunk) <= EXTRA_CHUNK_BUDGET, `search/extra.js is ${Buffer.byteLength(chunk)} bytes`);
  assert.doesNotThrow(() => new vm.Script(chunk));
  assert.doesNotMatch(chunk, /^\s*(import|export)\b/m);
  const engine = await readFile(path.join(out, "search", "engine.js"), "utf8");
  assert.ok(engine.endsWith(EXTRA_LOADER), "the engine ends with the loader");

  // The loader: the first OmegaSearch.open also loads search/extra.js, once.
  const context = vm.createContext({});
  context.window = context;
  const calls = { open: [], inject: [] };
  context.OmegaSearch = { open: (text) => calls.open.push(text), inject: (src) => calls.inject.push(src) };
  context.OMEGA_ROOT = "../";
  vm.runInContext(EXTRA_LOADER, context);
  context.OmegaSearch.open("a");
  context.OmegaSearch.open("b");
  assert.deepEqual(calls, { open: ["a", "b"], inject: ["../search/extra.js"] });

  const session = openSearch(out);
  await session.search("crew");
  assert.ok(!session.loaded.some((file) => /extra|x-data/.test(file)), "a search alone loads no additions file");
});

test("REAL REPO: with no fields regions or synonyms, the extended index is search/index.mjs's own", async (t) => {
  const out = await mkdtemp(path.join(os.tmpdir(), "omega-docs-search-extra-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  // keepGoing: a broken link elsewhere in the tree is the link gate's failure, not search's.
  const result = await buildSite({ repoRoot: REAL_ROOT, out, keepGoing: true });
  const base = buildSearchIndex(result);
  const index = buildExtendedSearchIndex({ sequence: result.sequence, groups: result.groups, config: { repoUrl: REPO } });
  assert.deepEqual(index.missingSynonyms, []);
  assert.deepEqual(
    index.meta.pages.map(([title, path, crumb, , demoted]) => [title, path, crumb, demoted]),
    base.meta.pages.map(([title, path, crumb, , demoted]) => [title, path, crumb, demoted])
  );
  index.pageDocs.forEach((rows, page) => assert.deepEqual(rows.slice(0, base.pageDocs[page].length), base.pageDocs[page]));
  if (index.optionEntries === 0 && index.synonyms.length === 0) {
    assert.deepEqual(index.meta, base.meta);
    assert.deepEqual(index.shards, base.shards);
  }
  const files = withSearchAdditions(searchFiles(index), index);
  const size = (name) => Buffer.byteLength(files.find(([file]) => file === name)[1]);
  assert.ok(size("search/extra.js") <= EXTRA_CHUNK_BUDGET);
  assert.ok(size("search/x-data.js") < 32 * 1024, `search/x-data.js is ${size("search/x-data.js")} bytes`);
  assert.doesNotThrow(() => openSearchApi(JSON.parse(files.find(([file]) => file === SEARCH_API_PATH)[1])));
});
