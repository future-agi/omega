/**
 * Stratified shard selection for the corpus-10k campaign.
 *
 * WHY THIS EXISTS. `select-batch.mjs` samples the runnable pool uniformly. That pool is
 * 31% BFCL and 28% SWE-bench, so any prefix of a uniform sample is dominated by two
 * families and the first reportable numbers would say almost nothing about the other
 * nine. A campaign that is read before it finishes must be stratified at selection time,
 * not re-balanced afterwards.
 *
 * WHAT IT DOES. Delegates every selection decision to `select-batch.mjs` itself — once
 * per family, with `--runnable` and `--skip-attempted` intact — and then round-robin
 * interleaves the per-family results. Nothing here re-implements a runnability predicate,
 * a fingerprint, or a resume rule; if `select-batch` refuses a task, this refuses it too.
 *
 * Consequences of the round-robin: (a) every prefix of the emitted shard is as balanced
 * as the remaining supply allows, so early per-family denominators grow together;
 * (b) small families (toolathlon 14, terminal-bench 88) exhaust early and simply drop
 * out of later cycles rather than being over-sampled.
 *
 * usage:
 *   node stratified-shard.mjs --corpus <path> --runs-dir <path> [--quota N] [--seed N]
 *                             [--families a,b,c] [--exclude-families x,y]
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SELECT_BATCH = resolve(here, "select-batch.mjs");

/**
 * The families that are BOTH harness-selectable and gradeable today.
 *
 * tau2-telecom WAS absent because its grader could not run: the pinned checkout's `.venv`
 * had been created but never synced, so `uv run --no-sync` raised `ModuleNotFoundError:
 * No module named 'tau2'`. Resolved 2026-07-26 by `uv sync --frozen` against the committed
 * uv.lock — the checkout stays at TAU2_PINNED_COMMIT and no pin was touched — after which
 * `node --test tau2-bridge.test.mjs` passes 5/5. That was the documented re-admission bar.
 *
 * appworld / assistantbench / spider2 are absent because `--runnable` already yields zero
 * for them; listing them would only produce empty groups.
 *
 * swe-bench / swe-bench-verified remain listed and selectable, but be aware they cannot
 * currently COMPLETE on this host: their per-task `conda create` needs ~1.9GiB RSS and the
 * colima VM has ~0.9GiB free beside the operator's 25 long-running containers, so the
 * setup is OOM-killed. Worse, the kill is a GLOBAL oom (not cgroup-scoped) and has taken
 * down the operator's postgres and clickhouse containers. Exclude them with
 * `--exclude-families` until the VM has more memory; do not "fix" it by retrying.
 */
export const GRADEABLE_FAMILIES = Object.freeze([
  "bfcl",
  "swe-bench",
  "swe-bench-verified",
  "bigcodebench",
  "evalplus",
  "browsecomp",
  "webvoyager",
  "webarena",
  "terminal-bench",
  "toolathlon",
  "tau2-telecom",
]);

/**
 * Round-robin merge. Pure, so the ordering guarantee is testable without a corpus,
 * without select-batch, and without Docker.
 *
 * Groups are consumed in the order given; a group that runs dry is skipped in later
 * cycles rather than padded, so the result length is always the sum of the inputs and no
 * task is duplicated or dropped.
 */
export function interleaveByFamily(groups) {
  const lists = groups.map((group) => (Array.isArray(group) ? group.slice() : []));
  const longest = lists.reduce((max, list) => Math.max(max, list.length), 0);
  const merged = [];
  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) {
      if (index < list.length) merged.push(list[index]);
    }
  }
  return merged;
}

function parseArgs(argv) {
  const options = {
    corpus: "",
    runsDir: "",
    quota: 25,
    seed: 1,
    families: [...GRADEABLE_FAMILIES],
    exclude: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      return String(argv[index] ?? "");
    };
    if (arg === "--corpus") options.corpus = next();
    else if (arg === "--runs-dir") options.runsDir = next();
    else if (arg === "--quota") options.quota = Number(next());
    else if (arg === "--seed") options.seed = Number(next());
    else if (arg === "--families") options.families = next().split(",").map((f) => f.trim()).filter(Boolean);
    else if (arg === "--exclude-families") options.exclude = next().split(",").map((f) => f.trim()).filter(Boolean);
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!options.corpus) throw new Error("--corpus is required");
  if (!options.runsDir) throw new Error("--runs-dir is required");
  if (!Number.isSafeInteger(options.quota) || options.quota < 1) throw new Error("--quota must be a positive integer");
  if (!Number.isSafeInteger(options.seed) || options.seed < 0) throw new Error("--seed must be a non-negative integer");
  const excluded = new Set(options.exclude);
  options.families = options.families.filter((family) => !excluded.has(family));
  if (options.families.length === 0) throw new Error("no families left to select");
  return options;
}

export function selectFamily(family, options, run = spawnSync) {
  const args = [
    SELECT_BATCH,
    String(options.seed),
    String(options.quota),
    options.corpus,
    "--spec",
    "--runnable",
    "--family",
    family,
    "--skip-attempted",
    options.runsDir,
  ];
  const result = run(process.execPath, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`select-batch failed for ${family}: ${String(result.stderr || "").trim().slice(-2000)}`);
  }
  const parsed = JSON.parse(String(result.stdout || "[]"));
  if (!Array.isArray(parsed)) throw new Error(`select-batch returned a non-array for ${family}`);
  return parsed;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const groups = [];
  for (const family of options.families) {
    const tasks = selectFamily(family, options);
    process.stderr.write(`${family}: ${tasks.length}\n`);
    groups.push(tasks);
  }
  const merged = interleaveByFamily(groups);
  process.stderr.write(`stratified shard: ${merged.length} tasks across ${options.families.length} families\n`);
  process.stdout.write(`${JSON.stringify(merged, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
