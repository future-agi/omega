#!/usr/bin/env node
// Generate packages/core/src/published-names.ts from release/distribution.json.
//
//   node scripts/release/generate-published-names.mjs           # write the module
//   node scripts/release/generate-published-names.mjs --check   # exit 1 when it is stale
//
// Core writes npm install guidance into a user's project. Never use a third-party-held workspace
// name. Core exports no Python package coordinate. Core cannot read
// release/distribution.json at run
// time (the config does not ship), so the names it needs are generated into its source from that one
// config value. `test:release` runs the check; build-release.mjs refuses a stale module, and a core
// build that predates it (assertBuiltPublishedNames).

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, docsUrl, loadDistribution, publishedNpmName } from "./coordinates.mjs";

export const MODULE_PATH = path.join("packages", "core", "src", "published-names.ts");
export const BUILT_PATH = path.join("packages", "core", "dist", "published-names.js");

/** The values the module exports, keyed by export name. */
export function publishedNameValues(dist) {
  return {
    OMEGA_PUBLISHED_CORE_PACKAGE: publishedNpmName(dist, "@omega/core"),
    OMEGA_PUBLISHED_DOCS_URL: docsUrl(dist)
  };
}

/** The module's source text for `dist`. */
export function renderPublishedNames(dist) {
  const values = publishedNameValues(dist);
  return [
    "/**",
    " * The names Omega is published under, for text core writes into a user's project.",
    " *",
    " * Generated from release/distribution.json by scripts/release/generate-published-names.mjs; do not",
    " * edit. Change the config and run the script. The workspace package names are internal only: on the",
    " * public registries they belong to third parties, so no install guidance may use them.",
    " */",
    "",
    "/** The published name of Omega's core library on npm. */",
    `export const OMEGA_PUBLISHED_CORE_PACKAGE = ${JSON.stringify(values.OMEGA_PUBLISHED_CORE_PACKAGE)};`,
    "",
    "/** Omega's public documentation. */",
    `export const OMEGA_PUBLISHED_DOCS_URL = ${JSON.stringify(values.OMEGA_PUBLISHED_DOCS_URL)};`,
    ""
  ].join("\n");
}

/** Is the in-tree module what `dist` generates? */
export async function checkPublishedNames(dist, repoRoot = REPO_ROOT) {
  const file = path.join(repoRoot, MODULE_PATH);
  const current = await readFile(file, "utf8").catch(() => undefined);
  return { file, fresh: current === renderPublishedNames(dist) };
}

/**
 * Refuse a release whose core source or core build disagrees with the config: a stale module, or a
 * dist built before it was regenerated, would ship the old names inside the core library and the CLI.
 */
export async function assertBuiltPublishedNames(dist, repoRoot = REPO_ROOT) {
  const source = await checkPublishedNames(dist, repoRoot);
  if (!source.fresh) {
    throw new Error(`${MODULE_PATH} does not match the release config; run node scripts/release/generate-published-names.mjs, then rebuild core`);
  }
  const built = path.join(repoRoot, BUILT_PATH);
  let exported;
  try {
    // A fresh query per import, so a rebuilt module is never served from the ESM cache.
    exported = await import(`${pathToFileURL(built).href}?at=${randomUUID()}`);
  } catch (error) {
    throw new Error(`${BUILT_PATH} is missing or does not load (${error.message}); build core first`);
  }
  const expected = publishedNameValues(dist);
  const stale = Object.keys(expected).filter((name) => exported[name] !== expected[name]);
  if (stale.length > 0) throw new Error(`${BUILT_PATH} predates the release config (${stale.join(", ")}); rebuild core, then the CLI bundle`);
}

async function main() {
  const { values } = parseArgs({ options: { check: { type: "boolean", default: false }, config: { type: "string" }, repo: { type: "string" } } });
  const dist = loadDistribution(values.config ?? DISTRIBUTION_FILE);
  const repoRoot = values.repo ? path.resolve(values.repo) : REPO_ROOT;
  if (values.check) {
    const { file, fresh } = await checkPublishedNames(dist, repoRoot);
    if (!fresh) {
      console.error(`${path.relative(repoRoot, file)} is stale; run node scripts/release/generate-published-names.mjs`);
      process.exitCode = 1;
      return;
    }
    console.log(`${path.relative(repoRoot, file)} matches release/distribution.json`);
    return;
  }
  await writeFile(path.join(repoRoot, MODULE_PATH), renderPublishedNames(dist));
  console.log(`wrote ${MODULE_PATH}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
