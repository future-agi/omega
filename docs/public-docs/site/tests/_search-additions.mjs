/**
 * The fixture and helpers the search-additions tests share (docs v2 A4.11, packet B9):
 * tests/search-additions.test.mjs and tests/search-menu.test.mjs. Not a test file (no
 * `.test.mjs`), so build.test.mjs does not run it on its own.
 *
 * The fixture holds the pages the five A4.11 must-pass cases name, which do not exist in
 * the repository yet, the six spec 4.5 cases, and a decoy for each. extendedSite() builds
 * it, then writes the search files the way emit/search-index.mjs writes them once it is
 * wired to search/extended.mjs (withSearchAdditions). openSearch() runs the EMITTED
 * `search/engine.js` in a VM, the way a browser runs it.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { buildExtendedSearchIndex, withSearchAdditions } from "../search/extended.mjs";
import { searchFiles } from "../search/files.mjs";
import { decodeShard, indexView } from "../search/query.mjs";
import { build, FENCE, makeFixture, REPO } from "./_fixture.mjs";

export const TREE = {
  // The six spec 4.5 cases, with their decoys (tests/search.test.mjs has the full set).
  "docs/public-docs/reference/env.md": "# Environment variables\n\n## Network\n\n| Variable | What it does |\n|---|---|\n| `OMEGA_OFFLINE` | `1` stops the catalog fetch. |\n",
  "docs/public-docs/installation.md": "# Installation\n\n## Opt-outs\n\n| Turn off | How |\n|---|---|\n| The catalog fetch | `OMEGA_OFFLINE=1` |\n",
  "docs/public-docs/guides/evals.md": "# Evals\n\n## omega eval\n\n| Flag | Effect |\n|---|---|\n| `--trace-out <file>` | writes the trace events |\n",
  "docs/public-docs/guides/tools-and-mcp.md": [
    "# Tools and MCP",
    "",
    "## The fields",
    "",
    "| Field | Meaning |",
    "|---|---|",
    "| `execute(input, context)` | `context` carries optional `emitMedia`. |",
    "",
    "## Tools from an MCP server",
    "",
    "An id in neither list throws `McpServerNotAllowedError`."
  ].join("\n"),
  "docs/public-docs/reference/errors/mcp.md": "# MCP errors\n\n## McpServerNotAllowedError\n\nThrown when the id is in neither the allowlist nor the catalog.\n",
  "docs/public-docs/guides/approvals-and-permissions.md": "# Approvals\n\n## The approval handler\n\nYour `approveTool` handler answers each approval request.\n",
  "docs/public-docs/concepts.md": "# Concepts\n\nA call that needs approval goes to your handler.\n",
  "docs/public-docs/help/troubleshooting/models-and-keys.md": "# Models and keys\n\n## Unknown model vendor 'ollama'\n\n`ollama:` is not a model-string prefix.\n",
  "docs/public-docs/guides/models-and-providers.md": "# Models and providers\n\n## Vendor strings\n\n- **`ollama:` is not a prefix.** It throws `Unknown model vendor 'ollama'`.\n",
  "docs/public-docs/faq.md": "# FAQ\n\n## Which models can I use?\n\nAny other prefix, including `ollama:`, throws `Unknown model vendor`.\n",

  // A4.11: the glossary and the concept maps declare synonyms.
  "docs/public-docs/reference/glossary.md": [
    "# Glossary",
    "<!-- page: type=meta status=ready -->",
    "",
    "### Checkpoint saver",
    "",
    "An awaited `onEvent` handler that writes each workflow checkpoint to your own store.",
    "",
    "**Also called:** checkpointer, checkpoint store.",
    "",
    "### Team",
    "",
    "Agents that `defineTeam` runs together.",
    "",
    "- **Also called**: crew; squad",
    "",
    `${FENCE}md`,
    "Also called: not-a-synonym",
    FENCE
  ].join("\n"),
  "docs/public-docs/get-started/migrate/from-langgraph.md": [
    "# Migrate from LangGraph",
    "<!-- page: type=migration status=ready -->",
    "",
    "Port one working path at a time.",
    "",
    "## Concept map",
    "",
    "| LangGraph | Omega | Page | Checked on |",
    "|---|---|---|---|",
    "| Checkpointers (`MemorySaver`) | an awaited `onEvent` saver, then `resume` | [Save checkpoints](../../how-to/workflows/save-checkpoints-to-your-own-store.md) | 2026-09-24 |",
    "| `StateGraph` | `defineWorkflow` | [Workflows](../../guides/workflows.md#nodes) | 2026-09-24 |",
    "| Subgraphs | none yet | [No equivalent yet](#what-has-no-equivalent) | 2026-09-24 |",
    "| Studio | none | [LangGraph Studio](https://example.com/studio) | 2026-09-24 |",
    "",
    "## What has no equivalent",
    "",
    "Subgraphs."
  ].join("\n"),
  "docs/public-docs/get-started/migrate/from-crewai.md": [
    "# Migrate from CrewAI",
    "<!-- page: type=migration status=ready -->",
    "",
    "## Concept map",
    "",
    "| CrewAI | Omega | Read |",
    "|---|---|---|",
    "| Crew | `defineTeam` plus `runWorkflow` | [Handoffs and teams](../../orchestration/handoffs-and-teams.md) |",
    "| Task | a workflow node | [Workflows](../../guides/workflows.md) |"
  ].join("\n"),
  "docs/public-docs/get-started/migrate/from-mastra.md": [
    "# Migrate from Mastra",
    "<!-- page: type=migration status=ready -->",
    "",
    "Move a Mastra agent and its tools to Omega.",
    "",
    "## Concept map",
    "",
    "| Mastra | Omega | Page |",
    "|---|---|---|",
    "| `createTool` | `tool()` | [Tools and MCP](../../guides/tools-and-mcp.md) |"
  ].join("\n"),
  "docs/public-docs/guides/why-omega.md": "# Why Omega\n\n## Coming from Mastra\n\nTeams that migrate from Mastra keep their tool code.\n",
  "docs/public-docs/guides/workflows.md": "# Workflows\n\n## Nodes\n\nA workflow is a graph of nodes.\n",
  "docs/public-docs/how-to/workflows/save-checkpoints-to-your-own-store.md": [
    "# Save checkpoints to your own store",
    "<!-- page: type=how-to status=ready evidence=ci applies-to=sdk -->",
    "",
    "Pass an awaited `onEvent` handler that writes each checkpoint event, then call `resume` with the stored state."
  ].join("\n"),
  "docs/public-docs/orchestration/handoffs-and-teams.md": [
    "# Handoffs and teams",
    "<!-- page: type=core-component status=ready evidence=ci applies-to=sdk,cli -->",
    "",
    "Hand a conversation from one agent to another, or run several agents as a team.",
    "",
    "## Teams",
    "",
    "`defineTeam` runs agents together."
  ].join("\n"),
  // Decoy: `crew` as an identifier outranks the synonym.
  "docs/public-docs/guides/society.md": "# Society\n\n## The team variable\n\nThe cookbook names the team `crew`, and passes it to `runWorkflow`.\n",
  "docs/public-docs/get-started/coding-agents.md": [
    "# Coding agents",
    "<!-- page: type=meta status=ready applies-to=sdk,cli -->",
    "",
    "Use these docs from Claude Code, Cursor or Codex.",
    "",
    "## Set up the docs MCP server",
    "",
    "Run the local docs MCP server from your checkout: `node scripts/docs/mcp/server.mjs`."
  ].join("\n"),
  "docs/public-docs/deploy/docker.md": ["# Docker", "", "## The CLI image", "", `${FENCE}bash`, "docker run -e OMEGA_OFFLINE=1 omega:latest", FENCE, "", "## Serve the docs", "", "An MCP server can read the docs from the image."].join("\n"),
  "docs/public-docs/components/agents.md": [
    "# Agents",
    "<!-- page: type=core-component status=ready evidence=ci applies-to=sdk -->",
    "",
    "Define an agent and run it.",
    "",
    "## Run options",
    "",
    "<!-- fields: RunAgentOptions -->",
    "| Name | Type | Required | Default | Description |",
    "| --- | --- | --- | --- | --- |",
    "| `maxTurns` | `number` | No | `10` | The most model turns before the run stops. |",
    "| `signal` | `AbortSignal` | No | — | Cancels the run. |",
    "| `[key: string]` | `unknown` | No | — | Extra fields. |",
    "<!-- /fields -->",
    "",
    "## Writing a table by hand",
    "",
    `${FENCE}md`,
    "<!-- fields: FakeOptions -->",
    "| Name | Type |",
    "| --- | --- |",
    "| `ghost` | `string` |",
    "<!-- /fields -->",
    FENCE
  ].join("\n"),
  "docs/public-docs/guides/agents-and-specs.md": "# Agents and specs\n\n## Limits\n\nSet `RunAgentOptions.maxTurns` to cap the loop.\n"
};

export const SPEC_CASES = ["OMEGA_OFFLINE", "--trace-out", "emitMedia", "handler approval", "aproval", "Unknown model vendor 'ollama'", "McpServerNotAllowedError"];
export const A4_CASES = ["checkpointer", "RunAgentOptions.maxTurns", "crew", "migrate from mastra", "mcp server for docs"];

/** A fixture built, then its search files written the way the wired emitter writes them. */
export async function extendedSite(t, config = {}) {
  const fixture = await makeFixture(t, TREE);
  const result = await build(fixture);
  assert.deepEqual(result.problems, []);
  const index = buildExtendedSearchIndex({ sequence: result.sequence, groups: result.groups, config: { repoUrl: REPO, ...config } });
  for (const [file, content] of withSearchAdditions(searchFiles(index), index)) {
    const target = path.join(fixture.out, ...file.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return { fixture, result, index, out: fixture.out };
}

/** The emitted search, run the way a browser runs it; `extra` also runs search/extra.js (no DOM: its dialog part stays off). */
export function openSearch(out, { extra = false } = {}) {
  const context = vm.createContext({});
  context.window = context;
  const session = { bytes: 0, loaded: [] };
  const run = (file, name) => {
    session.bytes += statSync(file).size;
    vm.runInContext(readFileSync(file, "utf8"), context, { filename: name });
  };
  context.OmegaSearch = {
    inject(src, onError) {
      const file = path.join(out, ...src.split("/"));
      if (!existsSync(file)) return onError();
      session.loaded.push(src);
      run(file, src);
    }
  };
  run(path.join(out, "search", "engine.js"), "search/engine.js");
  if (extra) run(path.join(out, "search", "extra.js"), "search/extra.js");
  const plain = (value) => JSON.parse(JSON.stringify(value));
  session.search = async (text) => {
    const found = plain(await context.OmegaSearch.search(text));
    return { ...found, top: found.pages.map((page) => page.path.replace(/\.html$/, "")) };
  };
  session.filtered = async (text, selected) => plain(await context.OmegaSearch.filtered(text, selected));
  return session;
}

/** The tab a page sits under: its top-level group's `tab`, else the group's title (whatever NAV is today). */
export function tabOf(groups, slug) {
  const has = (items) => items.some((item) => (item.items ? has(item.items) : item.page.slug === slug));
  const group = groups.find((candidate) => has(candidate.items));
  return group ? (group.tab ?? group.title) : "";
}

export const nodeView = (index) => indexView(index.meta, (key) => (index.shards.has(key) ? decodeShard(index.shards.get(key)) : null));
export const ranking = (result) => result.pages.map((group) => [group.page, group.score, group.hits.map((hit) => [hit.doc, hit.score])]);
