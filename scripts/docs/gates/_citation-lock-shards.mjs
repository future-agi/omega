#!/usr/bin/env node
/**
 * @module gates/_citation-lock-shards
 *
 * The citation lock, one file per page (spec 4.4 "Citation lock sharding", 6.1): packets that
 * write different pages at the same time in one worktree never rewrite the same lock file.
 *
 *   docs/citations.lock/<page path>.json     e.g. docs/citations.lock/docs/public-docs/faq.md.json
 *
 * Each shard has the single-file lock's schema, `{ "version": 1, "about": ..., "docs": { "<page>":
 * {...} } }`, holding exactly its own page, and the same serialisation; merged, the shards are the
 * single-file lock entry for entry. scripts/check-public-docs.mjs reads and writes them in place of
 * `docs/citations.lock.json` whenever the `docs/citations.lock/` directory exists (or `--lock-file`
 * names a directory); a tree without it keeps the single file. Both at once is an error.
 * `--update-lock` rewrites the shards of the pages it re-records and deletes the shard of a page
 * that no longer has citations (or, on a full run, is no longer scanned).
 *
 * A page that moves keeps its entries only if its shard moves with it: rename the shard file and
 * the page key inside it (spec CR5.4), e.g. with `node scripts/docs/gates/_rekey.mjs <old>=<new>`.
 *
 * Migration from the single file, verified before the source is removed:
 *
 *   node scripts/docs/gates/_citation-lock-shards.mjs --from docs/citations.lock.json --to docs/citations.lock [--remove-source]
 *
 * It writes the shards, reads them back, and refuses (exit 1) unless the merged shards equal the
 * source entry for entry and re-serialise to the source byte for byte.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const DEFAULT_LOCK_DIR = "docs/citations.lock";

/** The lock location to use when none is given: the shard directory if it exists, else `file`. */
export function defaultCitationLock(root, file) {
  return isShardedLock(root, DEFAULT_LOCK_DIR) ? DEFAULT_LOCK_DIR : file;
}

/** Whether `lockPath` is a shard directory (an existing directory, or a path ending in `/`). */
export function isShardedLock(root, lockPath) {
  if (lockPath.endsWith("/")) return true;
  try {
    return statSync(path.resolve(root, lockPath)).isDirectory();
  } catch {
    return false;
  }
}

function shardFiles(directory, relative = "") {
  const out = [];
  let entries = [];
  try {
    entries = readdirSync(path.join(directory, relative), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...shardFiles(directory, child));
    else if (entry.isFile() && entry.name.endsWith(".json")) out.push(child);
  }
  return out.sort();
}

/** The merged lock `{ exists, file, docs }`, or `{ exists, file, error }` naming the bad shard. */
export function readShardedLock(root, lockDir, version) {
  const file = lockDir.replace(/\/+$/, "");
  const directory = path.resolve(root, file);
  if (!existsSync(directory)) return { exists: false, file };
  if (existsSync(`${directory}.json`)) return { exists: true, file, error: `and ${file}.json both exist; the lock is one or the other (delete ${file}.json after sharding it)` };
  const docs = {};
  for (const shard of shardFiles(directory)) {
    const page = shard.replace(/\.json$/, "");
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path.join(directory, shard), "utf8"));
    } catch (error) {
      return { exists: true, file, error: `shard ${shard} is not JSON (${error.message})` };
    }
    const pages = parsed?.docs && typeof parsed.docs === "object" && !Array.isArray(parsed.docs) ? Object.keys(parsed.docs) : null;
    if (parsed?.version !== version || !pages) return { exists: true, file, error: `shard ${shard} is not a version ${version} citation lock` };
    if (pages.length !== 1 || pages[0] !== page) return { exists: true, file, error: `shard ${shard} must hold exactly the page ${page} (it holds ${pages.join(", ") || "none"}); a moved page's shard moves with it` };
    docs[page] = parsed.docs[page];
  }
  return { exists: true, file, docs };
}

/**
 * Write one shard per page with entries and delete the shards of pages with none. With `only` (the
 * pages a `--paths` run re-recorded), touch those pages' shards and nothing else: another packet
 * may be writing its own shards at the same moment, and a stale snapshot of them must never be
 * written back or swept away. Without it (a full run), every shard is rewritten and shards of
 * pages no longer in `docs` are removed.
 */
export function writeShardedLock(root, lockDir, docs, serialize, only = null) {
  const directory = path.resolve(root, lockDir.replace(/\/+$/, ""));
  mkdirSync(directory, { recursive: true });
  const pages = only ? [...only].sort() : Object.keys(docs).sort();
  const keep = new Set();
  for (const page of pages) {
    const shard = `${page}.json`;
    const target = path.join(directory, shard);
    if (Object.keys(docs[page] ?? {}).length === 0) {
      if (only && existsSync(target)) removeShard(directory, shard);
      continue;
    }
    keep.add(shard);
    const text = serialize({ [page]: docs[page] });
    if (!existsSync(target) || readFileSync(target, "utf8") !== text) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
  }
  if (only) return;
  for (const shard of shardFiles(directory)) if (!keep.has(shard)) removeShard(directory, shard);
}

function removeShard(directory, shard) {
  unlinkSync(path.join(directory, shard));
  for (let parent = path.dirname(path.join(directory, shard)); parent !== directory && readdirSync(parent).length === 0; parent = path.dirname(parent)) rmdirSync(parent);
}

async function main(argv) {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const from = value("--from");
  const to = value("--to");
  if (!from || !to) {
    process.stderr.write("usage: node scripts/docs/gates/_citation-lock-shards.mjs --from <lock.json> --to <dir> [--root <repo>] [--remove-source]\n");
    return 2;
  }
  const root = path.resolve(value("--root") ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "../../.."));
  const checker = await import(pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../check-public-docs.mjs")).href);
  const source = readFileSync(path.resolve(root, from), "utf8");
  const original = JSON.parse(source);
  if (existsSync(path.resolve(root, to))) {
    process.stderr.write(`${to} already exists\n`);
    return 2;
  }
  writeShardedLock(root, `${to}/`, original.docs, checker.serializeCitationLock);
  const merged = mergeShards(root, to);
  const count = (docs) => Object.values(docs).reduce((sum, page) => sum + Object.values(page).reduce((inner, entries) => inner + entries.length, 0), 0);
  const equal = isDeepStrictEqual(merged, original.docs);
  const bytes = checker.serializeCitationLock(merged) === source;
  process.stdout.write(
    `${to}: ${Object.keys(merged).length} shard(s), ${count(merged)} entries; source: ${Object.keys(original.docs).length} page(s), ${count(original.docs)} entries; ` +
      `equal entry for entry: ${equal}; re-serialised byte for byte: ${bytes}\n`
  );
  if (!equal || !bytes) return 1;
  if (!argv.includes("--remove-source")) return 0;
  unlinkSync(path.resolve(root, from));
  const strict = readShardedLock(root, to, checker.CITATION_LOCK_VERSION);
  if (strict.error || !isDeepStrictEqual(strict.docs, original.docs)) {
    process.stderr.write(`shards do not read back: ${strict.error ?? "entries differ"}\n`);
    return 1;
  }
  process.stdout.write(`removed ${from}; the checker now reads ${to}/\n`);
  return 0;
}

/** Every shard's page entries, merged, without the checks readShardedLock makes (the source may still exist). */
function mergeShards(root, to) {
  const directory = path.resolve(root, to);
  const docs = {};
  for (const shard of shardFiles(directory)) Object.assign(docs, JSON.parse(readFileSync(path.join(directory, shard), "utf8")).docs);
  return docs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}
