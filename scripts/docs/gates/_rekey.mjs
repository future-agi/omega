#!/usr/bin/env node
/**
 * @module gates/_rekey
 *
 * Re-key moved pages in the two page-keyed files, as the same change as the `git mv` (spec CR5.4):
 * the G1 baseline (`scripts/docs/gates/baseline.json`) and the sharded citation lock
 * (`docs/citations.lock/<page>.json`). A mechanical rename: entries keep their counts and hashes,
 * nothing is re-recorded, and a page that is already a key refuses the rename (exit 1), so two
 * pages are never merged by accident.
 *
 *   node scripts/docs/gates/_rekey.mjs docs/public-docs/guides/memory.md=docs/public-docs/components/long-term-memory.md [...]
 *   node scripts/docs/gates/_rekey.mjs --root <repo> --dry-run old.md=new.md
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BASELINE, readBaseline, serializeBaseline } from "./_baseline.mjs";
import { DEFAULT_LOCK_DIR } from "./_citation-lock-shards.mjs";

export function rekey(root, pairs, { dryRun = false } = {}) {
  const done = [];
  const baseline = readBaseline(root, DEFAULT_BASELINE);
  if (baseline.error) throw new Error(`${DEFAULT_BASELINE} ${baseline.error}`);
  const files = { ...baseline.files };
  for (const [from, to] of pairs) {
    if (Object.hasOwn(files, from)) {
      if (Object.hasOwn(files, to)) throw new Error(`${DEFAULT_BASELINE} already has ${to}; not merging it with ${from}`);
      files[to] = files[from];
      delete files[from];
      done.push(`baseline: ${from} -> ${to}`);
    }
    const shard = path.join(root, DEFAULT_LOCK_DIR, `${from}.json`);
    if (existsSync(shard)) {
      const target = path.join(root, DEFAULT_LOCK_DIR, `${to}.json`);
      if (existsSync(target)) throw new Error(`${DEFAULT_LOCK_DIR}/${to}.json already exists; not merging it with ${from}`);
      const text = readFileSync(shard, "utf8");
      const renamed = text.replace(`    ${JSON.stringify(from)}: {`, `    ${JSON.stringify(to)}: {`);
      if (renamed === text) throw new Error(`${DEFAULT_LOCK_DIR}/${from}.json does not hold the page key ${from}`);
      if (!dryRun) {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, renamed);
        unlinkSync(shard);
        const stop = path.join(root, DEFAULT_LOCK_DIR);
        for (let parent = path.dirname(shard); parent !== stop && readdirSync(parent).length === 0; parent = path.dirname(parent)) rmdirSync(parent);
      }
      done.push(`lock: ${from} -> ${to}`);
    }
  }
  if (!dryRun && baseline.exists) writeFileSync(path.join(root, DEFAULT_BASELINE), serializeBaseline(files, baseline.recorded));
  return done;
}

function main(argv) {
  const rootAt = argv.indexOf("--root");
  const root = path.resolve(rootAt === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..") : argv[rootAt + 1]);
  const pairs = argv.filter((argument, index) => argument.includes("=") && argv[index - 1] !== "--root").map((pair) => pair.split("="));
  if (pairs.length === 0 || pairs.some((pair) => pair.length !== 2 || !pair[0] || !pair[1])) {
    process.stderr.write("usage: node scripts/docs/gates/_rekey.mjs [--root <repo>] [--dry-run] <old page>=<new page> ...\n");
    return 2;
  }
  try {
    for (const line of rekey(root, pairs, { dryRun: argv.includes("--dry-run") })) process.stdout.write(`${line}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
