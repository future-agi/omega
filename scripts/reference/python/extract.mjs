#!/usr/bin/env node
/**
 * Python extractor: statically read distributions supplied with --config.
 *
 *   node scripts/reference/python/extract.mjs --out <dir> [--check] [--config distributions.json] [--package <name>]
 *
 * The driver contract is `extract({ repoRoot, packages?, out, check })`. Code is read statically by griffe
 * (never imported), so fetched third-party source cannot run. The Python used is $REFERENCE_PYTHON, then
 * `python3`; it needs the packages in requirements.txt (pip install --require-hashes -r requirements.txt).
 *
 * A distribution config is { package, slug, name, searchPath (repo-relative), surface? ("all" | "root-all"),
 * pyproject?, readme?, group?, edition?, registry?, docstringStyle?, source: { id, repo, commit, ref? } }.
 * Each distribution is loaded on its own search path, so namespace packages that share `fi` never merge.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { coverage, writeShards } from "../cli/shard-io.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** No Python distribution is shipped by this repository. Explicit --config inputs remain supported. */
export function omegaDistributions() { return []; }

export function pythonCommand() {
  return process.env.REFERENCE_PYTHON || "python3";
}

export function runGriffe({ repoRoot, distributions }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-ref-py-"));
  try {
    const config = path.join(dir, "config.json");
    const result = path.join(dir, "result.json");
    writeFileSync(config, JSON.stringify({ repoRoot, distributions }), "utf8");
    // -I: ignore PYTHON* variables and the user site; the script directory is added by extract.py itself.
    const run = spawnSync(pythonCommand(), ["-I", "-B", path.join(HERE, "extract.py"), config, result], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: dir, PYTHONDONTWRITEBYTECODE: "1", PYTHONWARNINGS: "ignore" }
    });
    if (run.status !== 0) {
      const hint = /No module named 'griffe'/.test(run.stderr)
        ? "\ngriffe is missing: python3 -m venv .venv && .venv/bin/pip install --require-hashes -r scripts/reference/python/requirements.txt, then set REFERENCE_PYTHON=.venv/bin/python"
        : "";
      throw new Error(`python extractor failed (status ${run.status}): ${run.stderr.split("\n").filter((l) => !/Warning|pattern=/.test(l)).slice(-8).join("\n")}${hint}`);
    }
    return JSON.parse(readFileSync(result, "utf8")).shards;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function extract({ repoRoot, packages, out, check = false, distributions, commit } = {}) {
  // Supplied distributions carry their own source commits.
  let dists = distributions ?? omegaDistributions();
  if (packages?.length) dists = dists.filter((d) => packages.includes(d.slug) || packages.includes(d.name));
  const shards = dists.length ? runGriffe({ repoRoot, distributions: dists }) : [];
  const result = writeShards({ out, shards, check });
  return { ...result, shards, coverage: Object.fromEntries(shards.map((s) => [s.package.slug, coverage(s)])) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const out = value("--out");
  if (!out) {
    process.stderr.write("usage: extract.mjs --out <dir> [--check] [--config distributions.json] [--package <slug>]\n");
    process.exit(2);
  }
  const repoRoot = path.resolve(HERE, "..", "..", "..");
  const configPath = value("--config");
  const config = configPath ? JSON.parse(readFileSync(configPath, "utf8")) : undefined;
  const result = await extract({
    repoRoot: config?.repoRoot ? path.resolve(config.repoRoot) : repoRoot,
    out: path.resolve(out),
    check: args.includes("--check"),
    packages: value("--package") ? [value("--package")] : undefined,
    distributions: config?.distributions
  });
  for (const s of result.shards) {
    const c = result.coverage[s.package.slug];
    process.stdout.write(`python:${s.package.slug}: ${c.symbols} symbols, ${c.members} members, ${c.undocumented} undocumented\n`);
  }
  if (result.stale.length > 0) {
    for (const item of result.stale) process.stderr.write(`STALE ${item.file}: ${item.reason}\n`);
    process.exit(1);
  }
}
