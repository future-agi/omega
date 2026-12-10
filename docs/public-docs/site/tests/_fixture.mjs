/**
 * The fixture every builder test builds: a small repository (a docs tree with
 * subdirectories, plus the directories and files the default INCLUDES render in
 * place), written to a temporary directory and built with the real NAV.
 *
 * Not a test file (no `.test.mjs`), so build.test.mjs does not run it on its own.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSite, EXCLUDE } from "../build.mjs";

const SITE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The builder's CLI entry point, for tests that run it as CI does. */
export const BUILD = path.join(SITE_DIR, "build.mjs");
export const REPO = "https://github.com/future-agi/omega";
/** The repository these sources live in, for the tests that read it instead of a fixture. */
export const REAL_ROOT = path.resolve(SITE_DIR, "..", "..", "..");

export const FENCE = "```";
export const BASE_TREE = {
  "docs/public-docs/index.md": [
    "# Welcome",
    "",
    "The fixture overview.",
    "",
    "## Start",
    "",
    "- [Agents guide](guides/agents.md)",
    "- [Gateway setup](guides/integrations/gateway.md#setup)",
    "- [Cookbook](cookbook/index.md)",
    "- [First tutorial](../developer-guide/01-first.md)",
    "- [Memory overview](../memory/README.md#memory-overview)",
    "- [Memory directory](../memory/)",
    "- [A source line](../../packages/x/src/file.ts#L2)",
    "- [Examples directory](../../examples/)",
    "- [This site's builder](site/README.md)",
    "- [This heading](#start)",
    "- [Elsewhere](https://example.com/page.md)"
  ].join("\n"),
  "docs/public-docs/installation.md": "# Installation\n\nBuild from source.\n",
  "docs/public-docs/evidence-and-receipts.md": "# Evidence and receipts\n",
  "docs/public-docs/troubleshooting.md": "# Troubleshooting\n",
  "docs/public-docs/stray.md": "# A stray page\n\nNot in NAV.\n",
  "docs/public-docs/internal-notes.md": "# Internal notes\n\nNever published.\n",
  "docs/public-docs/guides/agents.md": [
    "# Agents and specs",
    "",
    "Back to [the overview](../index.md#welcome), on to the [hello recipe](../cookbook/01-hello.md),",
    "and down to [the record id field](../../memory/01-model.md#the-record_id-field).",
    "",
    "## Repeated",
    "",
    "## Repeated",
    "",
    "The [second one](#repeated-1) has GitHub's suffix."
  ].join("\n"),
  "docs/public-docs/guides/integrations/gateway.md": "# Gateway\n\n## Setup\n\nSee [agents](../agents.md) and [docker](../../deploy/docker.md).\n",
  "docs/public-docs/cookbook/index.md": "# Cookbook\n\n[Hello](01-hello.md), [two](02-two.md) and [ten](10-ten.md).\n",
  "docs/public-docs/cookbook/01-hello.md": [
    "# 01 · Hello",
    "",
    "<!-- include: examples/cookbook/01-hello/index.mjs#L1-L2 -->",
    `${FENCE}js`,
    "const one = 1;",
    "const two = 2;",
    FENCE,
    "",
    "<!-- verified-by: examples/cookbook/01-hello/index.test.mjs -->",
    `${FENCE}bash`,
    "node index.mjs",
    FENCE
  ].join("\n"),
  "docs/public-docs/cookbook/02-two.md": "# 02 · Two\n",
  "docs/public-docs/cookbook/10-ten.md": "# 10 · Ten\n",
  "docs/public-docs/deploy/docker.md": "# Docker\n",
  "docs/public-docs/reference/cli.md": "# CLI\n\n## Commands\n",
  "docs/public-docs/site/README.md": "# The documentation site\n\nBack to the [overview](../index.md).\n",
  "docs/developer-guide/README.md": "# Developer guide\n\nStart with [the first chapter](./01-first.md).\n",
  "docs/developer-guide/01-first.md": [
    "# 1 · First — a subtitle the sidebar leaves out",
    "",
    "Next: [the second chapter](./02-second.md). Memory: [the reference](../memory/).",
    "Code: [the demo](./examples/demo.mjs). Boundary: [open core](../OPEN-CORE-BOUNDARY.md).",
    "Public: [installation](../public-docs/installation.md)."
  ].join("\n"),
  "docs/developer-guide/02-second.md": "# 2 · Second\n",
  "docs/developer-guide/examples/demo.mjs": "console.log('demo');\n",
  "docs/memory/README.md": "# Memory\n\n## Memory overview\n\nRead [the model](01-model.md).\n",
  "docs/memory/01-model.md": "# 1. The model\n\n## The `record_id` field\n\nBack to the [README](README.md) and the [agents guide](../public-docs/guides/agents.md).\n",
  "docs/OPEN-CORE-BOUNDARY.md": "# Open-core boundary\n",
  "docs/adr/0001-first.md": "# ADR 0001: First decision\n",
  "CONTRIBUTING.md": "# Contributing\n\nSee [the architecture](ARCHITECTURE.md) and [security](SECURITY.md).\n",
  "ARCHITECTURE.md": "# Architecture\n",
  "SECURITY.md": "# Security\n",
  // INCLUDES renders CHANGELOG.md as help/changelog; with no dated entry the site writes no feed.
  "CHANGELOG.md": "# Changelog\n\nNo dated entries yet.\n",
  "packages/x/src/file.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
  "examples/README.md": "# Examples\n",
  "examples/cookbook/01-hello/index.mjs": "const one = 1;\nconst two = 2;\nconsole.log(one + two);\n",
  "examples/cookbook/01-hello/index.test.mjs": "// test\n"
};

export async function makeFixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-docs-site-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = { ...BASE_TREE, ...overrides };
  for (const [relative, content] of Object.entries(tree)) {
    if (content === null) continue;
    const file = path.join(root, ...relative.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  return { root, out: path.join(root, "_site") };
}

export const build = (fixture, options = {}) =>
  buildSite({ repoRoot: fixture.root, out: fixture.out, exclude: [...EXCLUDE, "internal-notes"], ...options });

export const read = (fixture, slug) => readFile(path.join(fixture.out, ...`${slug}.html`.split("/")), "utf8");

/** The hrefs of the links written in a page's source, in order (heading self-anchors left out). */
export async function articleHrefs(fixture, slug) {
  const html = await read(fixture, slug);
  const article = html.slice(html.indexOf("<article>"), html.indexOf("</article>")).replace(/<a class="anchor" href="[^"]*"/g, "");
  return [...article.matchAll(/href="([^"]*)"/g)].map((match) => match[1].replaceAll("&amp;", "&"));
}

export function outline(items) {
  return items.map((item) => (item.items ? { [item.title]: outline(item.items) } : item.page.slug));
}
