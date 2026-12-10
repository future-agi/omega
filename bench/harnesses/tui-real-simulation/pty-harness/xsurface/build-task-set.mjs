/**
 * Build the ONE cross-surface task set, deterministically, once.
 *
 *   node build-task-set.mjs [--out <path>]
 *
 * Every surface lane (tui / managed / browser) runs THIS file, so the three are comparable.
 * If the output already exists this refuses to regenerate — first writer wins, and the
 * rename is atomic, so two lanes racing cannot produce two different sets.
 *
 * COMPOSITION (stated in the manifest, not inferred by readers):
 *   - all 138 `tui-*` records from `pty-harness/corpus-release-200.json` — "the TUI-specific tasks in full"
 *   - PER_FAMILY (3) records from EACH of the 14 families in `.omega/bench/tui-corpus-10k/corpus-10k.json`
 *   => 138 + 42 = 180 records.
 *
 * SIZING, and the contradiction in the brief, recorded rather than hidden: the brief asks for the
 * TUI-specific tasks IN FULL (138) *and* every-family coverage *and* "about ninety minutes at
 * ~20 tasks/hour/worker" (= 30 tasks for one worker, 120 for four). Those cannot all hold. TUI
 * records are 90s-capped and mostly settle in seconds, so 138 of them is nowhere near 138/20 hours;
 * the benchmark rows are the slow ones, which is why the per-family quota is small. 180 is the
 * smallest set that satisfies both mandated coverage rules.
 *
 * SELECTION is one function, used for every family, with no RNG: rank by
 * sha256(SEED + ":" + id) ascending and take the first N. Same seed, same corpus => same set,
 * on any machine, in any lane, forever. There is exactly one sharding function in this campaign
 * (this one) and exactly one ledger, because the last campaign had two of each and could not
 * state a denominator (RELEASE-READINESS-200.md §1.3).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
// The repo this script lives in — derived, so a clone anywhere works.
const OMEGA = REPO_ROOT;
const CORPUS_10K = join(OMEGA, ".omega/bench/tui-corpus-10k/corpus-10k.json");
const CORPUS_200 = join(OMEGA, "bench/harnesses/tui-real-simulation/pty-harness/corpus-release-200.json");
const DEFAULT_OUT = join(OMEGA, ".omega/bench/cross-surface/task-set.json");

export const SEED = "omega-cross-surface-2026-08-19";
export const PER_FAMILY = 3;

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const fileSha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** THE sharding function. Deterministic, seed-stable, family-agnostic. */
export function rank(id) {
  return sha256(`${SEED}:${id}`);
}
export function pick(records, n) {
  return [...records].sort((a, b) => (rank(a.id) < rank(b.id) ? -1 : rank(a.id) > rank(b.id) ? 1 : 0)).slice(0, n);
}

const outArgIndex = process.argv.indexOf("--out");
const OUT = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : DEFAULT_OUT;

if (existsSync(OUT)) {
  const existing = JSON.parse(readFileSync(OUT, "utf8"));
  console.log(JSON.stringify({ ok: true, reused: true, out: OUT, size: existing.tasks.length, seed: existing.manifest?.seed }, null, 1));
  process.exit(0);
}

const sha10k = fileSha(CORPUS_10K);
const sha200 = fileSha(CORPUS_200);
const c10k = JSON.parse(readFileSync(CORPUS_10K, "utf8"));
const c200 = JSON.parse(readFileSync(CORPUS_200, "utf8"));

const tuiRecords = c200.filter((t) => String(t.family).startsWith("tui"));
const byFamily = new Map();
for (const t of c10k) {
  const f = String(t.family);
  if (!byFamily.has(f)) byFamily.set(f, []);
  byFamily.get(f).push(t);
}
const families = [...byFamily.keys()].sort();

/**
 * Families this HOST cannot run, declared BEFORE the campaign so their rows enter the ledger as
 * `blocked` with a reason rather than being discovered by crashing (or silently dropped from the
 * denominator). Reasons are quoted from the harness's own findings, not guessed.
 */
export const HOST_BLOCKED = {
  "swe-bench": "blocked_host: per-task `conda create` needs ~1.9GiB RSS; the colima VM has ~0.9GiB free, and the resulting OOM is GLOBAL (it has previously killed the operator's postgres/clickhouse). stratified-shard.mjs: \"Exclude them ... do not 'fix' it by retrying.\"",
  "swe-bench-verified": "blocked_host: same conda/OOM wall as swe-bench (stratified-shard.mjs).",
  appworld: "blocked_corpus: corpus builder reports 0 runnable records for this family (`--runnable` yields zero) — stratified-shard.mjs GRADEABLE_FAMILIES note.",
  assistantbench: "blocked_corpus: 0 runnable records (same note).",
  spider2: "blocked_corpus: 0 runnable records (same note).",
};

const selected = [];
for (const family of families) {
  for (const t of pick(byFamily.get(family), PER_FAMILY)) {
    selected.push({
      id: t.id,
      family,
      origin: "corpus-10k",
      surfaces: ["tui", "managed", "browser"],
      hostBlocked: HOST_BLOCKED[family] ?? null,
      record: t,
    });
  }
}
for (const t of tuiRecords) {
  selected.push({
    id: t.id,
    family: String(t.family),
    origin: "corpus-release-200",
    // TUI-screen assertions over a real PTY. A non-terminal surface has no screen to assert on and
    // must record these as `not_applicable`, NOT as a fail and NOT as a silent drop.
    surfaces: ["tui"],
    hostBlocked: null,
    record: t,
  });
}

const perFamily = {};
for (const t of selected) perFamily[t.family] = (perFamily[t.family] ?? 0) + 1;

const doc = {
  kind: "omega-cross-surface-task-set/v1",
  manifest: {
    builtAt: new Date().toISOString(),
    builder: "pty-harness/xsurface/build-task-set.mjs",
    seed: SEED,
    shardingFunction: "sha256(seed + ':' + id) ascending, take N — ONE function for every family and every surface",
    perFamilyQuota: PER_FAMILY,
    sources: {
      "corpus-10k": { path: CORPUS_10K, sha256: sha10k, records: c10k.length, families: families.length },
      "corpus-release-200": { path: CORPUS_200, sha256: sha200, records: c200.length, tuiRecords: tuiRecords.length },
    },
    composition: {
      total: selected.length,
      tuiSpecific: tuiRecords.length,
      benchmark: selected.length - tuiRecords.length,
      perFamily,
    },
    hostBlockedFamilies: HOST_BLOCKED,
    notTheFullCorpus:
      "This is a STRATIFIED SAMPLE of 180 records. corpus-10k.json holds 10,145. No number derived from this set may be described as a corpus-10k result.",
  },
  tasks: selected,
};

mkdirSync(dirname(OUT), { recursive: true });
const tmp = `${OUT}.tmp-${process.pid}`;
writeFileSync(tmp, JSON.stringify(doc, null, 1));
if (existsSync(OUT)) {
  console.log(JSON.stringify({ ok: true, reused: true, raced: true, out: OUT }, null, 1));
  process.exit(0);
}
renameSync(tmp, OUT);
console.log(JSON.stringify({ ok: true, out: OUT, total: selected.length, perFamily, sha10k, sha200 }, null, 1));
