#!/usr/bin/env node
/**
 * @module connectors/oss-registry/take-bundle
 *
 * Takes a new generation of the shared connector catalog: copies its bundle and OSS emit into a
 * pinned slot, records their hashes in pins.json, and regenerates the outputs. Nothing is written
 * unless the candidate passes every check the generator applies, so a bad copy leaves the tree as
 * it was.
 *
 *   node scripts/connectors/oss-registry/take-bundle.mjs --version <YYYY.MM.DD.N> --bundle-sha256 <hex>
 *     ( --git <gateway checkout> --ref <commit> [--dist <path in that repo>]
 *     | --dir <a copy of the dist directory> )
 *     [--slot current|golden] [--no-generate]
 *
 * A take into `current` also reruns the docs generators that read the generated modules (the MCP
 * catalog table, the recipe tables and the claims), so the pages never lag the catalog.
 *
 * `--version` and `--bundle-sha256` are the values the gateway program publishes for the
 * generation (omega-coordination.md); the take fails when the files disagree with them. `--git`
 * reads with `git show <ref>:<path>`, so the gateway checkout is never written. `--dist` defaults
 * to agentcc-gateway/catalog/connectors/dist; the emit is read from `<dist>/emit/oss-registry.json`,
 * or `<dist>/oss-registry.json` when the directory holds goldens.
 *
 * Exit codes: 0 taken; 2 refused (nothing written).
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readDeny } from "./connectable.mjs";
import { generate, regenerateDocs, writeFiles } from "./generate.mjs";
import { HERE, PINS_FILE, REPO_ROOT, bundleSha256, readPins, sha256 } from "./inputs.mjs";

export const DEFAULT_DIST = "agentcc-gateway/catalog/connectors/dist";

const SCRIPT = "scripts/connectors/oss-registry/take-bundle.mjs";

/** Read the two files from a git ref (never writing the repository) or from a directory. */
export function readSource({ git, ref, dist = DEFAULT_DIST, dir }) {
  const read = (relative) => {
    if (dir !== undefined) {
      const file = path.join(dir, relative);
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    }
    try {
      return execFileSync("git", ["-C", git, "show", `${ref}:${path.posix.join(dist, relative)}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
    } catch {
      return undefined;
    }
  };
  const catalog = read("catalog.json");
  const emitPath = read("emit/oss-registry.json") !== undefined ? "emit/oss-registry.json" : "oss-registry.json";
  const registry = read(emitPath);
  if (catalog === undefined || registry === undefined) {
    throw new Error(`no catalog.json and oss-registry.json at ${dir ?? `${ref}:${dist}`}`);
  }
  const where = dir !== undefined ? { source: `directory ${path.basename(dir)}`, commit: "unknown" } : { source: `${path.basename(path.resolve(git))} ${dist}`, commit: ref };
  return { texts: { "catalog.json": catalog, "oss-registry.json": registry }, emitPath, ...where };
}

/** Check the source against the published version and sha256. Throws on any disagreement. */
export function checkSource(source, { version, bundleSha }) {
  const catalog = JSON.parse(source.texts["catalog.json"]);
  const registry = JSON.parse(source.texts["oss-registry.json"]);
  if (catalog.version !== version) throw new Error(`catalog.json is version ${catalog.version}, not the published ${version}`);
  if (catalog.sha256 !== bundleSha) throw new Error(`catalog.json states sha256 ${catalog.sha256}, not the published ${bundleSha}`);
  const recomputed = bundleSha256(catalog);
  if (recomputed !== bundleSha) throw new Error(`catalog.json's records hash to ${recomputed}, not the published ${bundleSha}`);
  if (registry.bundle?.version !== version || registry.bundle?.sha256 !== bundleSha) {
    throw new Error(`oss-registry.json was written from ${registry.bundle?.version}/${registry.bundle?.sha256}, not ${version}/${bundleSha}`);
  }
}

/** pins.json with the slot's two entries replaced. */
export function nextPins(pins, slot, source, { version, bundleSha }) {
  const files = pins.files.filter((entry) => !entry.path.startsWith(`bundle/${slot}/`));
  for (const file of ["catalog.json", "oss-registry.json"]) {
    const from = file === "catalog.json" ? "catalog.json" : source.emitPath;
    files.push({
      path: `bundle/${slot}/${file}`,
      source: `${source.source}/${from}`,
      commit: source.commit,
      version,
      bundleSha256: bundleSha,
      sha256: sha256(source.texts[file])
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { ...pins, files };
}

/**
 * Take `source` into `slot`. `here` is the generator directory (bundle/, pins.json and, for the
 * `current` slot, registry-deny.json) and `root` the repository the outputs go to; both default to
 * this checkout. A take into `current` applies the deny list, so a generation whose emit no longer
 * lists a denied server is refused until that entry is deleted. `overlay` defaults to overlay.json;
 * the tests pass the overlay that matched the bundle they take. Returns the generate() result.
 */
export function takeBundle(source, { slot = "current", version, bundleSha, here = HERE, root = REPO_ROOT, regenerate = true, overlay }) {
  if (!/^[a-z][a-z0-9-]*$/.test(slot)) throw new Error(`slot ${slot} is not a plain name`);
  checkSource(source, { version, bundleSha });
  const pinsFile = path.join(here, "pins.json");
  const pins = nextPins(readPins(pinsFile), slot, source, { version, bundleSha });
  const scratch = mkdtempSync(path.join(tmpdir(), "om6-take-"));
  let result;
  try {
    const candidate = path.join(scratch, "bundle");
    if (existsSync(path.join(here, "bundle"))) cpSync(path.join(here, "bundle"), candidate, { recursive: true });
    mkdirSync(path.join(candidate, slot), { recursive: true });
    for (const [file, text] of Object.entries(source.texts)) writeFileSync(path.join(candidate, slot, file), text, "utf8");
    const deny = slot === "current" ? readDeny(path.join(here, "registry-deny.json")) : [];
    result = generate({ slot, pins, dir: candidate, deny, ...(overlay === undefined ? {} : { overlay }) });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  mkdirSync(path.join(here, "bundle", slot), { recursive: true });
  for (const [file, text] of Object.entries(source.texts)) writeFileSync(path.join(here, "bundle", slot, file), text, "utf8");
  writeFileSync(pinsFile, `${JSON.stringify(pins, null, 2)}\n`, "utf8");
  if (regenerate && slot === "current") writeFiles(result.files, { root });
  return result;
}

function argValue(argv, name) {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

async function main(argv) {
  const version = argValue(argv, "--version");
  const bundleSha = argValue(argv, "--bundle-sha256");
  const git = argValue(argv, "--git");
  const dir = argValue(argv, "--dir");
  const slot = argValue(argv, "--slot") ?? "current";
  try {
    if (!version || !bundleSha || (git === undefined) === (dir === undefined) || (git !== undefined && !argValue(argv, "--ref"))) {
      throw new Error("usage: --version <v> --bundle-sha256 <hex> (--git <checkout> --ref <commit> [--dist <path>] | --dir <path>) [--slot <name>] [--no-generate]");
    }
    const source = readSource({ git, ref: argValue(argv, "--ref"), dist: argValue(argv, "--dist") ?? DEFAULT_DIST, dir });
    const regenerate = !argv.includes("--no-generate");
    const result = takeBundle(source, { slot, version, bundleSha, regenerate });
    if (regenerate && slot === "current") {
      regenerateDocs(REPO_ROOT, result.catalog.entries.length);
    }
    process.stdout.write(
      `${SCRIPT}: took bundle ${version} into bundle/${slot}: ${result.catalog.entries.length} catalog servers, ` +
        `${result.recipes.recipes.length} recipes, ${result.recipes.skipped.length} skipped\n` +
        `${SCRIPT}: next: pnpm docs:generated-check (it runs the connector-catalog tests and checks), then commit ${path.relative(REPO_ROOT, PINS_FILE)}, bundle/${slot}/ and the generated modules\n`
    );
  } catch (error) {
    process.stderr.write(`${SCRIPT}: refused, nothing written: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
