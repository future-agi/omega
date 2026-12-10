#!/usr/bin/env node
/**
 * @module generators/api-json
 *
 * The static JSON API of the docs site (docs spec A4.6 item 4, A4.10 generator `api-json.mjs`):
 * `api/pages.json`, `api/symbols.json`, `api/options/*.json`, `api/examples.json` and
 * `api/errors.json`, plus the discovery files beside them (`.well-known/skills/index.json`,
 * `.well-known/agent-skills/index.json`, `.well-known/ai-catalog.json`).
 *
 * The files are EMITTED INTO THE SITE, never committed: the site builder writes them from the
 * same pages as the HTML (docs/public-docs/site/emit/api-json.mjs, with its data in
 * emit/_api.mjs). So this generator has no file to compare with. What `--check` proves instead
 * is that the current tree builds them and that each one has its documented shape
 * (docs/public-docs/site/emit/_shapes.mjs): it builds the site into a fresh temporary
 * directory, parses every JSON file under `api/` and `.well-known/`, checks each against its
 * shape, and deletes the directory. It writes nothing in the repository.
 *
 *   node scripts/docs/generators/api-json.mjs            build, check, and print what was built
 *   node scripts/docs/generators/api-json.mjs --check    the same, quiet unless something is wrong
 *   [--root <dir>]                                       check another tree (a fixture)
 *
 * Exit codes: 0 every file has its shape; 1 a file is missing, unparseable or off its shape;
 * 2 bad arguments or a build that fails.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SITE = path.join(TOOL_ROOT, "docs/public-docs/site");
/** Files every build writes; a build without one of them is wrong even if the rest check out. */
export const REQUIRED = ["api/pages.json", "api/symbols.json", "api/examples.json", "api/errors.json", "api/options/index.json", ".well-known/ai-catalog.json"];

/** Every `.json` path under `directory`, `/`-separated and relative to `root`. */
function jsonFiles(root, directory) {
  let entries = [];
  try {
    entries = readdirSync(path.join(root, directory), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const child = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return jsonFiles(root, child);
    return entry.isFile() && entry.name.endsWith(".json") ? [child] : [];
  });
}

/**
 * Build the tree at `root` into a temporary directory and check its JSON outputs.
 *
 * @returns {Promise<{ files: Array<{ path: string, bytes: number }>, problems: string[] }>}
 */
export async function checkApiJson({ root = TOOL_ROOT } = {}) {
  // Imported here, never at the top: the builder's registries discover their modules with a
  // top-level await, which must not run inside this module's own static imports (Node 22).
  const { buildSite } = await import(pathToFileURL(path.join(SITE, "build.mjs")).href);
  const { checkShape, shapeOf } = await import(pathToFileURL(path.join(SITE, "emit/_shapes.mjs")).href);
  const out = mkdtempSync(path.join(os.tmpdir(), "omega-api-json-"));
  try {
    const result = await buildSite({ repoRoot: root, out, keepGoing: true });
    if (!result.written) throw new Error("the site build wrote nothing");
    const problems = [];
    const files = [];
    const paths = [...jsonFiles(out, "api"), ...jsonFiles(out, ".well-known")].sort();
    for (const required of REQUIRED) if (!paths.includes(required)) problems.push(`${required}: not written`);
    for (const file of paths) {
      const text = readFileSync(path.join(out, ...file.split("/")), "utf8");
      files.push({ path: file, bytes: Buffer.byteLength(text, "utf8") });
      let value;
      try {
        value = JSON.parse(text);
      } catch (error) {
        problems.push(`${file}: not JSON (${error.message})`);
        continue;
      }
      const shape = shapeOf(file);
      if (!shape) {
        problems.push(`${file}: no documented shape in emit/_shapes.mjs`);
        continue;
      }
      for (const problem of checkShape(shape, value)) problems.push(`${file}: ${problem}`);
    }
    return { files, problems };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  let check = false;
  let root = TOOL_ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--check") check = true;
    else if (argv[index] === "--root" && argv[index + 1]) root = path.resolve(argv[(index += 1)]);
    else {
      process.stderr.write(`unknown argument: ${argv[index]}\nusage: node scripts/docs/generators/api-json.mjs [--check] [--root <dir>]\n`);
      return 2;
    }
  }
  let report;
  try {
    report = await checkApiJson({ root });
  } catch (error) {
    process.stderr.write(`api-json: the site did not build: ${error?.message ?? error}\n`);
    return 2;
  }
  if (report.problems.length > 0) {
    process.stderr.write(`api-json: ${report.problems.length} problem(s):\n${report.problems.map((problem) => `  ${problem}`).join("\n")}\n`);
    return 1;
  }
  if (!check) {
    const bytes = report.files.reduce((total, file) => total + file.bytes, 0);
    process.stdout.write(`api-json: ${report.files.length} JSON files built and checked (${bytes} bytes); nothing written to the repository\n`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
