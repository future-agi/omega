#!/usr/bin/env node
// Writes the public release text of a release tip, so the snapshot built from it (build-snapshot.mjs,
// byte-identical to the tip's tree) carries the curated release notes and no raw release inputs.
//
//   node scripts/release/public-snapshot/curate-release-text.mjs [--root <dir>]
//
// It runs after the version step, on the release tip's working tree (default: the current
// directory). It:
//   - deletes every Markdown changeset in `.changeset/` except `.changeset/README.md` (config.json
//     and any other non-Markdown file stay);
//   - writes the root CHANGELOG.md and every packages/*/CHANGELOG.md that exists as RELEASE_TEXT_POINTER.
// A second run changes nothing. The snapshot gate `releaseTextGate` (snapshot-gates.mjs) checks the
// result with the same constant.

import { lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_TEXT_POINTER = "# Changelog\n\nRelease notes for this version are published at docs/public-docs/releases/1.0.0.md.\n";

export const CHANGESET_DIRECTORY = ".changeset";
export const CHANGESET_README = "README.md";

/** A changeset the release text drops: a Markdown file in `.changeset/` other than its README. */
export function isRawChangeset(name) {
  return /\.md$/i.test(name) && name !== CHANGESET_README;
}

function entryType(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return "symlink";
    if (stat.isDirectory()) return "directory";
    if (stat.isFile()) return "file";
    return "other";
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

function changelogsOf(directory) {
  const type = entryType(directory);
  if (type !== "directory") return [];
  return readdirSync(directory).filter((name) => /^changelog\.md$/i.test(name));
}

/**
 * Curates the release text under `root`. Returns { deleted, written } as root-relative paths, each
 * sorted; both are empty when the tree already holds the curated text.
 */
export function curateReleaseText(root = process.cwd()) {
  const base = resolve(root);
  const deleted = [];
  const written = [];

  const changesets = join(base, CHANGESET_DIRECTORY);
  if (entryType(changesets) === "directory") {
    for (const name of readdirSync(changesets).sort()) {
      if (!isRawChangeset(name)) continue;
      const path = join(changesets, name);
      if (entryType(path) === "directory") continue;
      rmSync(path, { force: true });
      deleted.push(`${CHANGESET_DIRECTORY}/${name}`);
    }
  }

  const targets = changelogsOf(base);
  const packages = join(base, "packages");
  if (entryType(packages) === "directory") {
    for (const name of readdirSync(packages).sort()) {
      for (const file of changelogsOf(join(packages, name))) targets.push(`packages/${name}/${file}`);
    }
  }
  for (const relative of targets.sort()) {
    const path = join(base, relative);
    const type = entryType(path);
    if (type === "file" && readFileSync(path, "utf8") === RELEASE_TEXT_POINTER) continue;
    // A link or anything else under that name is replaced by a regular file holding the pointer.
    if (type !== "file") rmSync(path, { recursive: true, force: true });
    writeFileSync(path, RELEASE_TEXT_POINTER);
    written.push(relative);
  }
  return { deleted: deleted.sort(), written: written.sort() };
}

export function parseArgs(argv) {
  const options = { root: process.cwd() };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--root") {
      if (argv[index + 1] === undefined) throw new Error("--root needs a value");
      options.root = argv[index + 1];
      index += 1;
    } else throw new Error(`unknown argument ${flag}`);
  }
  return options;
}

function runCli() {
  try {
    const { root } = parseArgs(process.argv.slice(2));
    const { deleted, written } = curateReleaseText(root);
    for (const path of deleted) console.log(`deleted ${path}`);
    for (const path of written) console.log(`wrote ${path}`);
    console.log(`curate-release-text: ${deleted.length + written.length} file(s) changed (${deleted.length} changeset(s) deleted, ${written.length} changelog(s) written) in ${resolve(root)}`);
  } catch (error) {
    console.error(`curate-release-text failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();
