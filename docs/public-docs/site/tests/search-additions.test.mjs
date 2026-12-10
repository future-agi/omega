/**
 * Search additions (docs v2 A4.11, packet B9), part 1: option entries, synonyms,
 * alternative phrasings, and the five new must-pass cases:
 *   1. `checkpointer` ranks how-to/workflows/save-checkpoints-to-your-own-store in the top 3;
 *   2. `RunAgentOptions.maxTurns` ranks the fields row first;
 *   3. `crew` returns orchestration/handoffs-and-teams;
 *   4. `migrate from mastra` ranks get-started/migrate/from-mastra first;
 *   5. `mcp server for docs` ranks get-started/coding-agents first.
 * The pages they name do not exist yet, so the cases run on the fixture in
 * tests/_search-additions.mjs, with decoys, as tests/search.test.mjs does.
 *
 * Ranking parity (A4.2 P11): for the six spec 4.5 cases and the five above, the site's
 * engine, search/query.mjs in Node and the JSON API (`api/search.json` through
 * search/json-api.mjs) return the same ranking, and `search-index.json` holds the first
 * hit. Part 2, tests/search-menu.test.mjs, covers facets, the command menu and loading.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import "../build.mjs";
import { phrasings, rankAll } from "../search/alternatives.mjs";
import { buildSearchIndex } from "../search/index.mjs";
import { openSearchApi, SEARCH_API_PATH, SEARCH_API_VERSION, searchApi } from "../search/json-api.mjs";
import { optionEntries } from "../search/options-entries.mjs";
import { rank } from "../search/query.mjs";
import { SYNONYM_SCORE, alsoCalledNames, synonymsFrom } from "../search/synonyms.mjs";
import { A4_CASES, SPEC_CASES, extendedSite, nodeView, openSearch, ranking } from "./_search-additions.mjs";

test("option entries: one per fields row, named Type.field, previewing type and default", async (t) => {
  const { result, index } = await extendedSite(t);
  const page = result.sequence.find((candidate) => candidate.slug === "components/agents");
  const rows = index.pageDocs[result.sequence.indexOf(page)];
  const entries = rows.filter(([heading]) => heading.includes("."));
  assert.deepEqual(entries, [
    ["RunAgentOptions.maxTurns", "run-options", "Run options", "number · default 10 · The most model turns before the run stops."],
    ["RunAgentOptions.signal", "run-options", "Run options", "AbortSignal · Cancels the run."]
  ]);
  assert.equal(index.optionEntries, 2, "an index-signature row and a region inside a fence are not entries");
  const withRowIds = optionEntries({ ...page, html: `${page.html}<tr id="RunAgentOptions.maxTurns"></tr>` });
  assert.deepEqual(
    withRowIds.map((entry) => entry.id),
    ["RunAgentOptions.maxTurns", "run-options"],
    "a row that has its own anchor is linked to it"
  );
  const scores = withRowIds[0].scores;
  assert.equal(scores.get("runagentoptions.maxturns"), 8);
  assert.equal(scores.get("turns"), 9, "a name part the description also uses");
  assert.equal(scores.get("runagentoptions"), 5);
  assert.equal(scores.has("agent"), false, "the type's camelCase parts are not indexed");
});

test("synonyms come from the glossary's Also called lines and the migration concept maps", async (t) => {
  const { result, index } = await extendedSite(t);
  const found = synonymsFrom(result.sequence).map(({ phrase, target, anchor }) => `${phrase} -> ${target}#${anchor}`);
  assert.deepEqual(found, [
    "Subgraphs -> get-started/migrate/from-langgraph#what-has-no-equivalent",
    "createTool -> guides/tools-and-mcp#",
    "Task -> guides/workflows#",
    "StateGraph -> guides/workflows#nodes",
    "Checkpointers (MemorySaver) -> how-to/workflows/save-checkpoints-to-your-own-store#",
    "Crew -> orchestration/handoffs-and-teams#",
    "checkpoint store -> reference/glossary#checkpoint-saver",
    "checkpointer -> reference/glossary#checkpoint-saver",
    "crew -> reference/glossary#team",
    "squad -> reference/glossary#team"
  ]);
  assert.deepEqual(index.missingSynonyms, [], "every target is a built page and heading");
  for (const synonym of index.synonyms) {
    const page = result.sequence.find((candidate) => candidate.slug === synonym.target);
    assert.ok(synonym.anchor === "" || page.headings.some((heading) => heading.id === synonym.anchor), `${synonym.target}#${synonym.anchor}`);
  }
  assert.deepEqual(alsoCalledNames("`checkpointer`, checkpoint store; saver / \"state saver\" or none."), ["checkpointer", "checkpoint store", "saver", "state saver"]);
});

test("the A4.11 must-pass cases, run by the emitted engine against decoys", async (t) => {
  const { out } = await extendedSite(t);
  const search = (text) => openSearch(out).search(text);

  const checkpointer = await search("checkpointer");
  assert.ok(
    checkpointer.top.slice(0, 3).includes("how-to/workflows/save-checkpoints-to-your-own-store"),
    `checkpointer ranked ${checkpointer.top.join(", ")}`
  );

  const option = await search("RunAgentOptions.maxTurns");
  assert.equal(option.top[0], "components/agents", `RunAgentOptions.maxTurns ranked ${option.top.join(", ")}`);
  assert.equal(option.pages[0].hits[0].title, "RunAgentOptions.maxTurns");
  assert.ok(option.top.includes("guides/agents-and-specs"), "the page that only mentions it matches too, lower");

  const crew = await search("crew");
  assert.ok(crew.top.includes("orchestration/handoffs-and-teams"), `crew returned ${crew.top.join(", ")}`);
  assert.ok(
    crew.top.indexOf("guides/society") < crew.top.indexOf("orchestration/handoffs-and-teams"),
    "an exact identifier match ranks above a synonym match"
  );

  const mastra = await search("migrate from mastra");
  assert.equal(mastra.top[0], "get-started/migrate/from-mastra", `migrate from mastra ranked ${mastra.top.join(", ")}`);
  assert.ok(mastra.top.includes("guides/why-omega"));

  const mcp = await search("mcp server for docs");
  assert.equal(mcp.top[0], "get-started/coding-agents", `mcp server for docs ranked ${mcp.top.join(", ")}`);
  assert.ok(mcp.top.includes("deploy/docker"));
});

test("a synonym raises its words on the target section to SYNONYM_SCORE, never past a stronger field", async (t) => {
  const { result, index } = await extendedSite(t);
  const base = buildSearchIndex(result);
  const view = nodeView(index);
  const baseView = nodeView(base);
  // Option entries shift the doc numbers of later pages, so each index numbers its own docs.
  const docOf = (someIndex, slug, offset) => someIndex.meta.pages[result.sequence.findIndex((page) => page.slug === slug)][3] + offset;
  const scoreOf = (someIndex, someView, term, slug, offset) => {
    const doc = docOf(someIndex, slug, offset);
    const postings = someView.vocab(term.slice(0, 2))?.[term] ?? [];
    for (let at = 0; at < postings.length; at += 2) if (postings[at] === doc) return postings[at + 1];
    return 0;
  };
  const handoffs = "orchestration/handoffs-and-teams";
  assert.equal(scoreOf(base, baseView, "crew", handoffs, 0), 0);
  assert.equal(scoreOf(index, view, "crew", handoffs, 0), SYNONYM_SCORE);
  const glossary = "reference/glossary";
  assert.equal(index.pageDocs[result.sequence.findIndex((page) => page.slug === glossary)][2][0], "Team");
  assert.equal(scoreOf(base, baseView, "crew", glossary, 2), 1, "the Also called line is body text");
  assert.equal(scoreOf(index, view, "crew", glossary, 2), SYNONYM_SCORE);
  assert.ok(scoreOf(base, baseView, "team", glossary, 2) > SYNONYM_SCORE);
  assert.equal(scoreOf(index, view, "team", glossary, 2), scoreOf(base, baseView, "team", glossary, 2), "a word the section scores higher keeps its score");
});

test("ranking parity: the site's engine, query.mjs in Node, and the JSON API rank alike", async (t) => {
  const { out, index } = await extendedSite(t);
  const view = nodeView(index);
  const api = openSearchApi(JSON.parse(await readFile(path.join(out, ...SEARCH_API_PATH.split("/")), "utf8")));
  const tooling = JSON.parse(await readFile(path.join(out, "search-index.json"), "utf8")).map((entry) => entry.u);
  for (const text of [...SPEC_CASES, ...A4_CASES, "appro", "approval zzzqqq"]) {
    const site = await openSearch(out).search(text);
    const expected = JSON.parse(JSON.stringify(rank(view, text)));
    assert.deepEqual(site.result, expected, `site vs Node: ${text}`);
    assert.deepEqual(ranking(rankAll(api.view, text)), ranking(expected), `JSON API vs Node: ${text}`);
    const fromApi = searchApi(api, text);
    assert.deepEqual(
      fromApi.pages.map((page) => [page.path, page.hits.map((hit) => hit.path)]),
      site.pages.map((page) => [page.path, page.hits.map((hit) => hit.path)]),
      `JSON API vs site results: ${text}`
    );
    if (site.pages.length > 0) assert.ok(tooling.includes(site.pages[0].hits[0].path), `search-index.json lacks ${site.pages[0].hits[0].path}`);
  }
  const offline = await openSearch(out).search("OMEGA_OFFLINE");
  assert.equal(offline.top[0], "reference/env", "the spec 4.5 cases still pass with the additions");
  const pasted = await openSearch(out).search("Unknown model vendor 'ollama'");
  assert.equal(pasted.top[0], "help/troubleshooting/models-and-keys");
  const error = await openSearch(out).search("McpServerNotAllowedError");
  assert.equal(error.top[0], "reference/errors/mcp");
});

test("alternative phrasings: at most three, merged by best score; the query alone is rank()'s result", async (t) => {
  const { index } = await extendedSite(t);
  const view = nodeView(index);
  assert.deepEqual(phrasings("crew", ["Crew ", "", "team agents", "squad", "handoff", "extra"]), ["crew", "team agents", "squad", "handoff"]);
  assert.deepEqual(ranking(rankAll(view, "crew")), ranking(rank(view, "crew")));
  assert.deepEqual(ranking(rankAll(view, "crew", [])), ranking(rank(view, "crew")));

  const merged = rankAll(view, "crew", ["run several agents as a team"]);
  const alone = [rank(view, "crew"), rank(view, "run several agents as a team")];
  const best = new Map();
  for (const result of alone) for (const group of result.pages) best.set(group.page, Math.max(best.get(group.page) ?? 0, group.score));
  assert.deepEqual(new Map(merged.pages.map((group) => [group.page, group.score])), best);
  assert.ok(merged.pages.every((group, at) => at === 0 || merged.pages[at - 1].score >= group.score), "best first");

  const rescued = rankAll(view, "zzzqqq crew", ["checkpointer"]);
  assert.equal(rescued.complete, true, "a complete alternative wins over a partial query");
  assert.deepEqual(ranking(rescued), ranking(rank(view, "checkpointer")));
  const api = openSearchApi(JSON.parse(JSON.stringify({ v: SEARCH_API_VERSION, meta: index.meta, shards: Object.fromEntries(index.shards), docs: index.pageDocs, facets: index.extra })));
  assert.equal(searchApi(api, "zzzqqq crew", { alternatives: ["checkpointer"] }).pages[0].path, rank(view, "checkpointer").pages.length ? index.meta.pages[rank(view, "checkpointer").pages[0].page][1] : undefined);
});

