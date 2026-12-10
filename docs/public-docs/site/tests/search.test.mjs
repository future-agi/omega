/**
 * Site search (search/): the tokenizer, the ranking, what a page loads, and the six
 * must-pass cases of the docs v2 spec (section 4.5):
 *   1. `OMEGA_OFFLINE` finds reference/env;
 *   2. `--trace-out` and `emitMedia` return hits;
 *   3. "handler approval" returns what "approval handler" returns;
 *   4. "aproval" returns results;
 *   5. pasting `Unknown model vendor 'ollama'` ranks help/troubleshooting/models-and-keys first;
 *   6. `McpServerNotAllowedError` ranks its error page first.
 * Every case runs the EMITTED `search/engine.js` and index files in a VM, the way a
 * browser runs them, on a fixture with decoy pages that mention the same words. Cases
 * 1-4 run on the real repository too; 5 and 6 name pages that do not exist yet.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { buildSite } from "../build.mjs";
import { buildSearchIndex } from "../search/index.mjs";
import { decodeShard, editDistance, encodePostings, indexView, rank, termShard } from "../search/query.mjs";
import { pageSections } from "../search/sections.mjs";
import { expandWord, queryTerms } from "../search/tokenize.mjs";
import { SCRIPT } from "../shell/index.mjs";
import { build, FENCE, makeFixture, REAL_ROOT } from "./_fixture.mjs";

const PAGE_BUDGET = 500 * 1024;

/** The emitted search, run the way a browser runs it: engine.js, then each index file it asks for. */
function openSearch(out) {
  const context = vm.createContext({});
  context.window = context;
  const engine = readFileSync(path.join(out, "search", "engine.js"), "utf8");
  const session = { bytes: Buffer.byteLength(engine), loaded: [] };
  context.OmegaSearch = {
    inject(src, onError) {
      const file = path.join(out, ...src.split("/"));
      if (!existsSync(file)) return onError();
      session.bytes += statSync(file).size;
      session.loaded.push(src);
      vm.runInContext(readFileSync(file, "utf8"), context, { filename: src });
    }
  };
  vm.runInContext(engine, context, { filename: "search/engine.js" });
  session.search = async (text) => JSON.parse(JSON.stringify(await context.OmegaSearch.search(text)));
  return session;
}

/** One query in a fresh session, so `bytes` counts everything a first search downloads. */
async function search(out, text) {
  const session = openSearch(out);
  const found = await session.search(text);
  return { ...found, bytes: session.bytes, top: found.pages.map((page) => page.path.replace(/\.html$/, "")) };
}

const ranking = (found) => found.result.pages.map((group) => [group.page, group.hits.map((hit) => hit.doc)]);

const SEARCH_TREE = {
  "docs/public-docs/reference/env.md": [
    "# Environment variables",
    "",
    "## Network and updates",
    "",
    "| Variable | What it does |",
    "|---|---|",
    "| `OMEGA_NO_UPDATE_CHECK` | `1` skips the update check. |",
    "| `OMEGA_OFFLINE` | `1` stops the CLI fetching the models.dev model catalog. |",
    "| `OMEGA_MODELS_DEV_REFRESH` | `0` has the same effect as `OMEGA_OFFLINE=1` on the catalog. |"
  ].join("\n"),
  "docs/public-docs/installation.md": "# Installation\n\n## Opt-outs in one place\n\n| Turn off | How |\n|---|---|\n| No models.dev fetch | `OMEGA_OFFLINE=1` |\n",
  // Earlier in the sidebar than reference/env, and the variable opens a list item: it sets it, it does not define it.
  "docs/public-docs/memory/embeddings.md": "# Embeddings\n\n## Turning recall off\n\n- **`OMEGA_OFFLINE=1`** keeps recall lexical, whatever is set.\n",
  "docs/public-docs/deploy/docker.md": ["# Docker", "", "## The CLI image", "", `${FENCE}bash`, "docker run -e OMEGA_OFFLINE=1 omega:latest", FENCE].join("\n"),
  "docs/public-docs/guides/evals.md": [
    "# Evals and release gates",
    "",
    "## omega eval",
    "",
    "| Flag | Default | Effect |",
    "|---|---|---|",
    "| `--trace-out <file>` | none | writes the run's trace events as a JSON array |"
  ].join("\n"),
  "docs/public-docs/guides/tools-and-mcp.md": [
    "# Tools and MCP",
    "",
    "## The fields",
    "",
    "| Field | Meaning |",
    "|---|---|",
    "| `execute(input, context)` | The body. `context` carries `sandbox` and optional `emitMedia`. |",
    "",
    "## Tools from an MCP server",
    "",
    "An id in neither list throws `McpServerNotAllowedError` before any process is spawned.",
    "",
    `${FENCE}ts`,
    "await connectAndRegisterMcpServer(\"notes\", registry); // throws McpServerNotAllowedError",
    FENCE
  ].join("\n"),
  "docs/public-docs/reference/errors/mcp.md": [
    "# MCP errors",
    "",
    "## McpServerNotAllowedError",
    "",
    "Thrown by `connectAndRegisterMcpServer` when the id is in neither the allowlist nor the catalog."
  ].join("\n"),
  "docs/public-docs/guides/approvals-and-permissions.md": [
    "# Approvals and permissions",
    "",
    "## The approval handler",
    "",
    "Your `approveTool` handler answers each approval request with approve or deny.",
    "",
    "## Durable approvals",
    "",
    "Approvals can wait in a queue."
  ].join("\n"),
  "docs/public-docs/concepts.md": "# Concepts\n\nA call that needs approval goes to your handler. With no approval handler, the runtime denies it.\n",
  "CONTRIBUTING.md": "# Contributing\n\n## The approval handler\n\nHow we review changes to the approval handler.\n",
  "docs/public-docs/help/troubleshooting/models-and-keys.md": [
    "# Models and keys",
    "",
    "## Unknown model vendor 'ollama'",
    "",
    "`ollama:`, `lmstudio:` and `vertex:` are not model-string prefixes. For a local server, pass `chatCompletionsModel({ baseUrl })`."
  ].join("\n"),
  "docs/public-docs/guides/models-and-providers.md": [
    "# Models and providers",
    "",
    "## Zero-config vendor:model strings",
    "",
    "- **`ollama:`, `lmstudio:` and `vertex:` are not prefixes.** They throw `Unknown model vendor 'ollama' in 'ollama:llama3.2'. Known: openai, anthropic.`"
  ].join("\n"),
  "docs/public-docs/faq.md": "# FAQ\n\n## Which models can I use?\n\nAny other prefix, including `ollama:`, throws `Unknown model vendor`.\n"
};

test("a term's postings round-trip through their stored string; a stray character is refused", () => {
  // doc 0, neighbours, the largest score (31), and gaps that need two, three and four digits
  const list = [0, 1, 1, 31, 2, 5, 40, 26, 1041, 3, 70000, 12];
  const text = encodePostings(list);
  assert.match(text, /^[0-9A-Za-z_-]+$/, "safe in JSON and a URL, with no separators");
  assert.deepEqual(decodeShard({ term: text }).term, list);
  assert.equal(encodePostings([5, 1]), "b1", "5 x 32 + 1 = 161: the digits 5 (+32 = b) and 1");
  assert.deepEqual(decodeShard({ term: "" }).term, []);
  assert.throws(() => decodeShard({ term: "1,2" }), /not a digit/);
});

test("words are indexed whole and split; a query keeps each word whole", () => {
  assert.deepEqual(expandWord("--trace-out"), ["--trace-out", "trace-out", "trace", "out"]);
  assert.deepEqual(expandWord("OMEGA_OFFLINE"), ["omega_offline", "omega", "offline"]);
  assert.deepEqual(expandWord("emitMedia"), ["emitmedia", "emit", "media"]);
  assert.deepEqual(expandWord("McpServerNotAllowedError"), ["mcpservernotallowederror", "mcp", "server", "allowed", "error"]);
  assert.deepEqual(expandWord("app.runtime.run"), ["app.runtime.run", "runtime.run", "app", "runtime", "run"]);
  assert.deepEqual(expandWord("record_id"), ["record_id", "record", "id"]);
  assert.deepEqual(queryTerms("Unknown model vendor 'ollama'"), ["unknown", "model", "vendor", "ollama"]);
  assert.deepEqual(queryTerms("the OMEGA_OFFLINE=1 flag, the --trace-out flag"), ["omega_offline", "flag", "--trace-out"]);
  assert.equal(editDistance("aproval", "approval", 1), 1);
  assert.equal(editDistance("approvla", "approval", 1), 1, "swapping two neighbours is one edit");
  assert.equal(editDistance("aprvl", "approval", 2), 3, "over the limit reports limit + 1");
});

test("a table row or list item defines the name its code opens with, but an environment assignment defines nothing", () => {
  const markdown = [
    "# Settings",
    "",
    "- **`OMEGA_OFFLINE=1`** keeps recall lexical.",
    "- `HOME=/tmp` in the container.",
    "- `OMEGA_EMBEDDER` names the provider.",
    "",
    "| Attribute | Pill |",
    "|---|---|",
    "| `requires=hosted` | Needs a hosted server |"
  ].join("\n");
  const [intro] = pageSections({ markdown, title: "Settings", headings: [] });
  assert.deepEqual(intro.fields.defs, ["OMEGA_EMBEDDER", "requires", "hosted"]);
  assert.ok(intro.fields.idents.includes("OMEGA_OFFLINE"), "the assignment is still an identifier");
});

test("the six must-pass cases, run by the emitted engine against decoy pages", async (t) => {
  const fixture = await makeFixture(t, SEARCH_TREE);
  const result = await build(fixture);
  assert.deepEqual(result.problems, []);
  const out = fixture.out;

  const offline = await search(out, "OMEGA_OFFLINE");
  assert.equal(offline.top[0], "reference/env", `OMEGA_OFFLINE ranked ${offline.top.join(", ")}`);
  assert.ok(offline.top.includes("installation") && offline.top.includes("deploy/docker"), "the decoys match too, lower");
  assert.ok(offline.top.includes("memory/embeddings"), "the list item that sets the variable matches too, lower");

  for (const text of ["--trace-out", "emitMedia"]) {
    const found = await search(out, text);
    assert.ok(found.pages.length > 0, `${text} returned nothing`);
  }
  assert.equal((await search(out, "--trace-out")).pages[0].hits[0].path, "guides/evals.html#omega-eval");
  assert.equal((await search(out, "emitMedia")).pages[0].hits[0].path, "guides/tools-and-mcp.html#the-fields");

  const forward = await search(out, "handler approval");
  const backward = await search(out, "approval handler");
  assert.ok(forward.pages.length >= 3);
  assert.deepEqual(ranking(forward), ranking(backward));
  assert.equal(forward.pages[0].hits[0].path, "guides/approvals-and-permissions.html#the-approval-handler");
  assert.ok(forward.top.indexOf("contributing/index") > forward.top.indexOf("guides/approvals-and-permissions"), "contributing pages rank lower");

  const typo = await search(out, "aproval");
  assert.ok(typo.pages.length > 0, "aproval returned nothing");
  assert.ok(typo.result.words[0].tokens.includes("approval"));

  const pasted = await search(out, "Unknown model vendor 'ollama'");
  assert.equal(pasted.top[0], "help/troubleshooting/models-and-keys", `the error ranked ${pasted.top.join(", ")}`);
  assert.ok(pasted.top.includes("guides/models-and-providers"), "the decoy that quotes the whole error still matches");

  const error = await search(out, "McpServerNotAllowedError");
  assert.equal(error.top[0], "reference/errors/mcp", `the error class ranked ${error.top.join(", ")}`);
  assert.ok(error.top.includes("guides/tools-and-mcp"));
});

test("the browser engine ranks exactly as the build-side modules do", async (t) => {
  const fixture = await makeFixture(t, SEARCH_TREE);
  const result = await build(fixture);
  const index = buildSearchIndex(result);
  const view = indexView(index.meta, (key) => decodeShard(index.shards.get(key)));
  for (const text of ["OMEGA_OFFLINE", "handler approval", "aproval", "Unknown model vendor 'ollama'", "appro", "approval zzzqqq"]) {
    const found = await search(fixture.out, text);
    assert.deepEqual(found.result, JSON.parse(JSON.stringify(rank(view, text))), text);
  }
});

test("no results: close matches, then Troubleshooting and FAQ", async (t) => {
  const fixture = await makeFixture(t, SEARCH_TREE);
  await build(fixture);
  const partial = await search(fixture.out, "approval zzzqqq");
  assert.equal(partial.result.complete, false);
  assert.ok(partial.pages.length > 0, "the pages matching most words come back");
  assert.deepEqual(partial.help, [["Troubleshooting", "troubleshooting.html"], ["FAQ", "faq.html"]]);
  const none = await search(fixture.out, "zzzqqq");
  assert.deepEqual(none.pages, []);
});

test("a page loads no search: the index and engine load when a reader opens search", async (t) => {
  const fixture = await makeFixture(t, SEARCH_TREE);
  await build(fixture);
  const html = await readFile(path.join(fixture.out, "guides", "tools-and-mcp.html"), "utf8");
  assert.doesNotMatch(html, /(?:src|href)="[^"]*search\/|OMEGA_SEARCH_INDEX/, "a page loads a search file");
  assert.match(html, /<button class="search-pill" type="button" data-omega-search /, "the header pill opens search");
  assert.doesNotMatch(html, /search-index/, "a page links no search index");
  assert.equal(existsSync(path.join(fixture.out, "search-index.js")), false, "the old eager index is gone");
  assert.match(SCRIPT, /'search\/engine\.js'/, "the site script loads the engine on demand");
  const engine = await readFile(path.join(fixture.out, "search", "engine.js"), "utf8");
  assert.doesNotThrow(() => new vm.Script(engine));
  assert.doesNotMatch(engine, /^\s*(import|export)\b/m);
  const files = await readdir(path.join(fixture.out, "search"));
  assert.ok(files.includes("meta.js") && files.some((name) => /^t-.+\.js$/.test(name)) && files.includes("d-0.js"));
  const tooling = JSON.parse(await readFile(path.join(fixture.out, "search-index.json"), "utf8"));
  assert.ok(tooling.some((entry) => entry.u === "reference/env.html#network-and-updates" && entry.p.endsWith("Environment variables")));
});

test("REAL REPO: every heading is a search entry, cases 1-4 pass, and a first search stays under 500 KB", async (t) => {
  const out = await mkdtemp(path.join(os.tmpdir(), "omega-docs-search-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  // keepGoing: a broken link elsewhere in the tree is the link gate's failure, not search's.
  const result = await buildSite({ repoRoot: REAL_ROOT, out, keepGoing: true });
  assert.equal(result.written, true);
  for (const page of result.sequence) {
    const ids = new Set(pageSections(page).map((section) => section.id));
    const missing = page.headings.filter((heading) => heading.depth >= 2 && !ids.has(heading.id)).map((heading) => heading.text);
    assert.deepEqual(missing, [], `${page.slug}: headings with no search entry`);
  }

  const index = buildSearchIndex(result);
  for (const [page, rows] of index.pageDocs.entries()) {
    rows.forEach(([heading], offset) => {
      const doc = index.meta.pages[page][3] + offset;
      for (const term of queryTerms(heading)) {
        const postings = decodeShard({ [term]: index.shards.get(termShard(index.meta, term))?.[term] ?? [] })[term];
        assert.ok(postings.some((value, at) => at % 2 === 0 && value === doc), `"${heading}" does not find itself by "${term}"`);
      }
    });
  }

  const offline = await search(out, "OMEGA_OFFLINE");
  assert.equal(offline.top[0], "reference/env", `OMEGA_OFFLINE ranked ${offline.top.slice(0, 5).join(", ")}`);
  for (const text of ["--trace-out", "emitMedia", "aproval"]) assert.ok((await search(out, text)).pages.length > 0, text);
  assert.deepEqual(ranking(await search(out, "handler approval")), ranking(await search(out, "approval handler")));

  const cases = ["OMEGA_OFFLINE", "--trace-out", "emitMedia", "handler approval", "aproval", "Unknown model vendor 'ollama'"];
  for (const text of [...cases, "McpServerNotAllowedError", "result record memory context"]) {
    const { bytes } = await search(out, text);
    assert.ok(bytes < PAGE_BUDGET, `"${text}" downloads ${bytes} bytes before its first results`);
  }
});
