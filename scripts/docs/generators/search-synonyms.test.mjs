// Tests for scripts/docs/generators/search-synonyms.mjs and the rules it shares with site search
// (docs/public-docs/site/search/synonyms.mjs).
//
//   node --test scripts/docs/generators/search-synonyms.test.mjs
//
// The rules run on inline pages, each with a known positive and the lines that must not count. The
// generator runs on a fixture checkout, and must list exactly what the site build indexes for the same
// pages. `--check` runs against this repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REPO_ROOT } from "../lib.mjs";
import { renderSynonyms } from "./search-synonyms.mjs";

const SCRIPT = fileURLToPath(new URL("./search-synonyms.mjs", import.meta.url));
const SITE = path.join(REPO_ROOT, "docs", "public-docs", "site");
// build.mjs first: it loads the renderer's registries before the search modules import from them.
const { buildSite, INCLUDES } = await import(pathToFileURL(path.join(SITE, "build.mjs")).href);
const { synonymsFrom } = await import(pathToFileURL(path.join(SITE, "search", "synonyms.mjs")).href);

const page = (slug, markdown, sourcePath = `docs/public-docs/${slug}.md`) => ({ slug, sourcePath, markdown });
const listed = (entries) => entries.map(({ phrase, target, anchor }) => `${phrase} -> ${target}#${anchor}`);

test("glossary: each Also called line names synonyms of the heading above it", () => {
  const glossary = page(
    "reference/glossary",
    [
      "# Glossary",
      "",
      "Also called: not-under-a-term",
      "",
      "## Checkpoint saver",
      "",
      "**Also called:** `checkpointer`, checkpoint store; saver / state saver or none.",
      "",
      "## Team",
      "",
      "- __Also called__: crew",
      "",
      "```md",
      "Also called: inside-a-fence",
      "```",
      "",
      "<!--",
      "Also called: inside-a-comment",
      "-->",
      "",
      "## Team",
      "",
      "Also called — not a label: ignored"
    ].join("\n")
  );
  const other = page("guides/teams", "# Teams\n\n## Crews\n\nAlso called: not-the-glossary\n");
  assert.deepEqual(listed(synonymsFrom([glossary, other])), [
    "checkpoint store -> reference/glossary#checkpoint-saver",
    "checkpointer -> reference/glossary#checkpoint-saver",
    "saver -> reference/glossary#checkpoint-saver",
    "state saver -> reference/glossary#checkpoint-saver",
    "crew -> reference/glossary#team"
  ]);
});

test("concept maps: column 1 is the synonym, the Page column's first link is the target", () => {
  const map = (slug, meta, header, rows) =>
    page(slug, [`# ${slug}`, meta, "", "## Concept map", "", header, "|---|---|---|", ...rows, "", "## Checklist", "", "| A | B | C |", "|---|---|---|", "| Late | x | [x](../../guides/late.md) |"].join("\n"));
  const pages = [
    page("guides/teams", "# Teams\n\n## Handoffs\n"),
    page("guides/late", "# Late\n"),
    page("cookbook/01-crew", "# 01 · Crew\n", "examples/cookbook/01-crew/README.md"),
    map("get-started/migrate/from-crewai", "", "| CrewAI | Omega | Read |", [
      "| Crew | `defineTeam` | [Teams](../../guides/teams.md) |",
      "| **Handoff** | [`handoff`](../../guides/late.md) | [Teams](../../guides/teams.md#handoffs) |",
      "| Flow | none | [Studio](https://example.com/flow) |",
      "| Ghost | none | [Missing](../../guides/missing.md) |",
      "| Recipe | a recipe | [Recipe 01](../../../../examples/cookbook/01-crew/README.md) |"
    ]),
    // Not under get-started/migrate/, but typed as a migration page; no Page header, so the third column.
    map("guides/from-genkit", "<!-- page: type=migration status=ready -->", "| Genkit | Omega | Where |", ["| `defineFlow` | a workflow | [Teams](teams.md) |"]),
    // Neither: its concept map is not read.
    map("guides/why-omega", "", "| Theirs | Omega | Page |", ["| Agent | agent | [Teams](teams.md) |"])
  ];
  assert.deepEqual(listed(synonymsFrom(pages)), [
    "Recipe -> cookbook/01-crew#",
    "Crew -> guides/teams#",
    "defineFlow -> guides/teams#",
    "Handoff -> guides/teams#handoffs"
  ]);
});

test("duplicates keep one copy, whatever order the pages come in", () => {
  const glossary = page("reference/glossary", "# Glossary\n\n## Team\n\nAlso called: crew, Crew\n");
  const forward = synonymsFrom([glossary, page("guides/x", "# X\n")]);
  const backward = synonymsFrom([page("guides/x", "# X\n"), glossary]);
  assert.deepEqual(forward, backward);
  assert.deepEqual(listed(forward), ["Crew -> reference/glossary#team"]);
});

test("the generator lists exactly what the site build indexes, for the same checkout", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-search-synonyms-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    "docs/public-docs/index.md": "# Home\n\nStart here.\n",
    "docs/public-docs/reference/glossary.md": "# Glossary\n\n### Checkpoint saver\n\n**Also called:** checkpointer\n",
    "docs/public-docs/get-started/migrate/from-langgraph.md": [
      "# Migrate from LangGraph",
      "",
      "## Concept map",
      "",
      "| LangGraph | Omega | Page |",
      "|---|---|---|",
      "| Checkpointers | `onEvent` plus `resume` | [Save checkpoints](../../how-to/save-checkpoints.md#resume) |",
      "| Recipes | the cookbook | [Recipe 01](../../../../examples/cookbook/01-hello/README.md) |"
    ].join("\n"),
    "docs/public-docs/how-to/save-checkpoints.md": "# Save checkpoints\n\n## Resume\n\nCall `resume`.\n",
    "examples/cookbook/README.md": "# Cookbook\n",
    "examples/cookbook/01-hello/README.md": "# 01 · Hello\n"
  };
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content, "utf8");
  }
  const generated = JSON.parse(await renderSynonyms(root));
  assert.deepEqual(listed(generated.synonyms), [
    "Recipes -> cookbook/01-hello#",
    "Checkpointers -> how-to/save-checkpoints#resume",
    "checkpointer -> reference/glossary#checkpoint-saver"
  ]);
  assert.equal(generated.synonyms[0].source, "docs/public-docs/get-started/migrate/from-langgraph.md");
  // The fixture has only some of the INCLUDES; the generator skips the missing ones the same way.
  const includes = INCLUDES.filter((include) => existsSync(path.join(root, include.from)));
  const result = await buildSite({ repoRoot: root, out: path.join(root, "_site"), includes });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(synonymsFrom(result.sequence), generated.synonyms);
});

test("--check passes on this repository: scripts/docs/search-synonyms.json is current", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--check"], { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /unchanged scripts\/docs\/search-synonyms\.json/);
});
