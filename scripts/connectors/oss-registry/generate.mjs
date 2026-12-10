#!/usr/bin/env node
/**
 * @module connectors/oss-registry/generate
 *
 * Generates OSS Omega's MCP server catalog and the terminal agent's /connect recipes from the
 * pinned shared connector catalog (README.md beside this file).
 *
 *   node scripts/connectors/oss-registry/generate.mjs            write both modules, then rerun the docs
 *                                                               generators that list them
 *   node scripts/connectors/oss-registry/generate.mjs --check    exit 1 when either is stale
 *   [--quiet]                                                   print nothing on success
 *   [--slot <name>]                                             another pinned slot (default current)
 *
 * Exit codes: 0 written or current; 1 stale (--check); 2 an input fails its pin or a rule.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildCatalog } from "./catalog.mjs";
import { readDeny } from "./connectable.mjs";
import { HERE, REPO_ROOT, readPins, readSlot } from "./inputs.mjs";
import { buildRecipes } from "./recipes.mjs";
import { CATALOG_OUTPUT, RECIPES_OUTPUT, renderCatalogModule, renderRecipesModule } from "./render.mjs";

export const OVERLAY_FILE = path.join(HERE, "overlay.json");
/** The docs generators that read the generated modules; writing the modules reruns them. */
export const DOCS_GENERATORS = Object.freeze([
  ["scripts/docs/generators/mcp-catalog.mjs", "--quiet"],
  ["scripts/docs/generators/connector-recipes.mjs", "--quiet"],
  ["scripts/docs/generators/claims.mjs"],
  // The env page lists every `*_API_KEY` the sources name, the recipes' bearer keys included.
  ["scripts/docs/generate-env-reference.mjs"]
]);

/** Pages that state the catalog's size with a `<!-- n: mcp-catalog-servers -->` claim token. */
export const CLAIM_PAGES = Object.freeze(["docs/public-docs/integrations/tools/mcp.md"]);
const CLAIM_TOKEN = /(<!--\s*n:\s*mcp-catalog-servers\s*-->)(.*?)(<!--\s*\/n\s*-->)/g;

/** `text` with every mcp-catalog-servers claim token set to `count`. */
export function syncClaimTokens(text, count) {
  return text.replace(CLAIM_TOKEN, (_match, open, _value, close) => `${open}${count}${close}`);
}

/**
 * Rerun the docs generators so the pages that list the catalogs match the modules, then set the
 * catalog-size claim tokens to the new count (the generated-claims gate checks them).
 */
export function regenerateDocs(root = REPO_ROOT, count) {
  for (const [generator, ...args] of DOCS_GENERATORS) execFileSync(process.execPath, [path.join(root, generator), ...args], { stdio: "inherit" });
  if (count === undefined) return;
  for (const page of CLAIM_PAGES) {
    const file = path.join(root, page);
    const text = readFileSync(file, "utf8");
    const next = syncClaimTokens(text, count);
    if (next !== text) writeFileSync(file, next, "utf8");
  }
}
const SCRIPT = "scripts/connectors/oss-registry/generate.mjs";

/** Read overlay.json. */
export function readOverlay(file = OVERLAY_FILE) {
  const overlay = JSON.parse(readFileSync(file, "utf8"));
  if (overlay.schema !== "omega-oss-connector-overlay/v1") throw new Error(`overlay.json: schema ${overlay.schema}`);
  return overlay;
}

/**
 * Build everything for one slot. Returns `{ slot, catalog, recipes, files }`, where `files` maps
 * each repo-relative output path to its full text. `deny` is registry-deny.json's entries; it
 * applies to the `current` slot (the generation the modules come from) and to no other unless given.
 */
export function generate({ slot = "current", overlay = readOverlay(), pins = readPins(), dir, deny = slot === "current" ? readDeny() : [] } = {}) {
  const input = readSlot(slot, { pins, ...(dir ? { dir } : {}) });
  const catalog = buildCatalog(input, overlay, { deny });
  const recipes = buildRecipes(catalog, overlay);
  const bundle = { version: input.version, sha256: input.bundleSha256 };
  return {
    slot: input,
    catalog,
    recipes,
    files: {
      [CATALOG_OUTPUT]: renderCatalogModule(bundle, catalog.entries, catalog.sources, catalog.absent),
      [RECIPES_OUTPUT]: renderRecipesModule(bundle, recipes.recipes, recipes.withdrawn, recipes.skipped)
    }
  };
}

/** Write `files` under `root`, or with `check` only compare. Returns the paths that differ. */
export function writeFiles(files, { root = REPO_ROOT, check = false } = {}) {
  const stale = [];
  for (const [relative, text] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    const previous = existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
    if (previous === text) continue;
    stale.push(relative);
    if (!check) writeFileSync(absolute, text, "utf8");
  }
  return stale;
}

async function main(argv) {
  const check = argv.includes("--check");
  const quiet = argv.includes("--quiet");
  const slotAt = argv.indexOf("--slot");
  const slot = slotAt >= 0 ? argv[slotAt + 1] : "current";
  let result;
  try {
    result = generate({ slot });
  } catch (error) {
    process.stderr.write(`${SCRIPT}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
    return;
  }
  const stale = writeFiles(result.files, { check });
  const summary =
    `bundle ${result.slot.version}: ${result.catalog.entries.length} catalog servers, ${result.catalog.absent.length} not listed, ` +
    `${result.recipes.recipes.length} recipes, ${result.recipes.skipped.length} skipped, ${result.recipes.withdrawn.length} withdrawn`;
  if (check && stale.length > 0) {
    process.stderr.write(`${SCRIPT}: STALE ${stale.join(", ")}; run node ${SCRIPT} and commit the result\n`);
    process.exitCode = 1;
    return;
  }
  if (!check) regenerateDocs(REPO_ROOT, result.catalog.entries.length);
  if (!quiet) {
    for (const file of Object.keys(result.files)) process.stdout.write(`${SCRIPT}: ${stale.includes(file) ? "written" : "unchanged"} ${file}\n`);
    process.stdout.write(`${SCRIPT}: ${summary}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
