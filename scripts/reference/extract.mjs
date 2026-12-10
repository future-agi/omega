#!/usr/bin/env node
/**
 * Reference extraction driver (design section 3.1).
 *
 *   node scripts/reference/extract.mjs                    write docs/api-surface/** (manifests + coverage baseline)
 *   node scripts/reference/extract.mjs --check            fail when the committed manifests or baseline are stale
 *   node scripts/reference/extract.mjs --out DIR          also write the full shards to DIR/<language>/<package>.json
 *   node scripts/reference/extract.mjs --coverage-report FILE.md
 *   --usage-ranking FILE.json   undocumented symbols ranked by importing files (by symbol id)
 *   --packages a,b   restrict to packages      --language typescript,python   restrict extractors
 *   --allow-regress  let the coverage baseline go up
 *   --commit SHA     record SHA (40 hex) as the source commit instead of asking git (a tree without .git)
 *
 * Extractors live in scripts/reference/<ts|python|cli|http>/index.mjs and export `language` and
 * `extract({ repoRoot, packages?, commit? })` returning `{ language, shards, stats?, surfaceFiles?, outFiles?, undocumented? }`:
 * shards become manifests under docs/api-surface/<language>/ (and full shards under --out); `surfaceFiles`
 * ([{ path, text }], relative to docs/api-surface) are written and checked like manifests; `outFiles` go to --out
 * only; `undocumented` ({ "<language>:<slug>": n }) joins the coverage ratchet.
 *
 * An extractor may also export `availability({ repoRoot })`:
 *   { ok: true }               run it
 *   { notApplicable: reason }  this repository has nothing for it (a note; its manifests would be orphans)
 *   { skip: reason }           an optional local tool is missing (python without griffe): printed as SKIPPED,
 *                              its committed manifests and baseline entries are kept as they are, exit status unchanged
 *   { error: reason }          a problem (exit 1); its manifests are kept as they are
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { baselineText, coverageCounts, isDocumented, manifestPath, manifestText } from "./model/manifest.mjs";
import { shardText, writeIfChanged } from "./model/io.mjs";
import { validateShard } from "./model/validate.mjs";
import { coverageReport } from "./coverage.mjs";
import { rankUndocumented, scanImports } from "./usages/imports.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const EXTRACTORS = ["ts", "python", "cli", "http"];

function parseArgs(argv) {
  const args = { check: false, list: (v) => v?.split(",").filter(Boolean) };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[(i += 1)];
    if (a === "--check") args.check = true;
    else if (a === "--allow-regress") args.allowRegress = true;
    else if (a === "--out") args.out = path.resolve(next());
    else if (a === "--api-surface") args.apiSurface = path.resolve(next());
    else if (a === "--coverage-report") args.coverageReport = path.resolve(next());
    else if (a === "--usage-ranking") args.usageRanking = path.resolve(next());
    else if (a === "--packages") args.packages = args.list(next());
    else if (a === "--language") args.language = args.list(next());
    else if (a === "--repo-root") args.repoRoot = path.resolve(next());
    else if (a === "--commit") {
      const sha = next();
      if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("--commit needs a full 40-hex commit");
      args.commit = sha;
    }
    else throw new Error(`Unknown argument ${a}`);
  }
  return args;
}

async function discover(only) {
  const found = [];
  for (const dir of EXTRACTORS) {
    const file = path.join(HERE, dir, "index.mjs");
    if (!existsSync(file)) continue;
    const mod = await import(pathToFileURL(file).href);
    if (typeof mod.extract !== "function") continue;
    if (only && !only.includes(mod.language ?? dir)) continue;
    found.push(mod);
  }
  return found;
}

export async function run(argv) {
  const args = parseArgs(argv);
  const repoRoot = args.repoRoot ?? REPO_ROOT;
  const apiSurface = args.apiSurface ?? path.join(repoRoot, "docs", "api-surface");
  const baselineFile = path.join(apiSurface, "coverage-baseline.json");
  const problems = [];
  const shards = [];
  const surfaceFiles = [];
  const outFiles = [];
  const extraUndocumented = {};
  // Languages whose committed manifests and baseline entries stay as they are (skipped or failed to run).
  const kept = new Set();
  const skipped = [];
  for (const mod of await discover(args.language)) {
    const avail = mod.availability?.({ repoRoot }) ?? { ok: true };
    if (avail.notApplicable) {
      console.log(`reference: ${mod.language} not applicable: ${avail.notApplicable}`);
      continue;
    }
    if (avail.skip || avail.error) {
      kept.add(mod.language);
      if (avail.error) problems.push(`${mod.language}: ${avail.error}`);
      else {
        skipped.push(mod.language);
        console.log(`reference: SKIPPED ${mod.language}: ${avail.skip}`);
      }
      continue;
    }
    const result = await mod.extract({ repoRoot, packages: args.packages, commit: args.commit });
    shards.push(...(result.shards ?? []));
    surfaceFiles.push(...(result.surfaceFiles ?? []));
    outFiles.push(...(result.outFiles ?? []));
    Object.assign(extraUndocumented, result.undocumented ?? {});
    if (result.stats) console.log(`${mod.language}: ${JSON.stringify(result.stats)}`);
  }
  for (const shard of shards) {
    const errors = validateShard(shard);
    if (errors.length > 0) problems.push(`${shard.package.id}: schema: ${errors.slice(0, 3).join("; ")}`);
    const seen = new Map();
    for (const s of shard.symbols) {
      const key = s.id.toLowerCase();
      if (seen.has(key)) problems.push(`${shard.package.id}: route collision ${seen.get(key)} / ${s.id}`);
      seen.set(key, s.id);
    }
  }
  if (args.out && !args.check) {
    for (const shard of shards) writeIfChanged(path.join(args.out, shard.package.language, `${shard.package.slug}.json`), shardText(shard));
    for (const file of outFiles) writeIfChanged(path.join(args.out, file.path), file.text);
  }
  if (args.usageRanking) {
    const ranked = rankUndocumented(shards, scanImports(repoRoot), isDocumented);
    writeIfChanged(args.usageRanking, `${JSON.stringify(ranked, null, 1)}\n`);
  }
  if (args.coverageReport) writeIfChanged(args.coverageReport, coverageReport(shards));

  // Manifests.
  const wanted = new Map(shards.map((s) => [manifestPath(apiSurface, s), manifestText(s)]));
  for (const file of surfaceFiles) wanted.set(path.join(apiSurface, file.path), file.text);
  const stale = [];
  for (const [file, text] of wanted) {
    const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (current !== text) stale.push(path.relative(repoRoot, file));
  }
  const fullRun = !args.packages && !args.language;
  const orphans = [];
  if (fullRun && existsSync(apiSurface)) {
    for (const lang of readdirSync(apiSurface, { withFileTypes: true }).filter((d) => d.isDirectory() && !kept.has(d.name))) {
      for (const f of readdirSync(path.join(apiSurface, lang.name))) {
        const full = path.join(apiSurface, lang.name, f);
        if (f.endsWith(".json") && !wanted.has(full)) orphans.push(full);
      }
    }
  }

  // Coverage ratchet.
  const current = { ...coverageCounts(shards), ...extraUndocumented };
  const previous = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, "utf8")).undocumented ?? {} : {};
  const raised = Object.entries(current).filter(([id, n]) => previous[id] !== undefined && n > previous[id]);
  const keptEntries = Object.fromEntries(Object.entries(previous).filter(([id]) => kept.has(id.split(":")[0])));
  const merged = fullRun ? { ...keptEntries, ...current } : { ...previous, ...current };
  if (args.check) {
    for (const file of stale) problems.push(`${file} is stale: run node scripts/reference/extract.mjs`);
    for (const file of orphans) problems.push(`${path.relative(repoRoot, file)} has no matching package: run node scripts/reference/extract.mjs`);
    for (const [id, n] of raised) problems.push(`${id}: undocumented exports went up (${previous[id]} -> ${n})`);
    const expected = baselineText(merged);
    if (!existsSync(baselineFile) || readFileSync(baselineFile, "utf8") !== expected) {
      if (raised.length === 0) problems.push("docs/api-surface/coverage-baseline.json is stale: run node scripts/reference/extract.mjs");
    }
  } else {
    if (raised.length > 0 && !args.allowRegress) {
      for (const [id, n] of raised) problems.push(`${id}: undocumented exports went up (${previous[id]} -> ${n}); document them or pass --allow-regress`);
    } else {
      for (const [file, text] of wanted) writeIfChanged(file, text);
      for (const file of orphans) rmSync(file);
      writeIfChanged(baselineFile, baselineText(merged));
    }
  }
  for (const p of problems) console.error(`reference: ${p}`);
  const total = shards.reduce((n, s) => n + s.symbols.length, 0);
  const skipNote = skipped.length > 0 ? `; SKIPPED ${skipped.join(", ")} (committed manifests not checked)` : "";
  console.log(`reference: ${shards.length} packages, ${total} symbols, ${surfaceFiles.length} surface file(s), ${problems.length} problem(s)${args.check ? " (check)" : ""}${skipNote}`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run(process.argv.slice(2)).then((code) => process.exit(code), (error) => { console.error(error); process.exit(2); });
}
