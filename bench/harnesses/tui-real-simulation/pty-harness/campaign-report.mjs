/**
 * Per-benchmark reporting for the corpus-10k campaign.
 *
 * WHY THIS EXISTS. A campaign that is read before it finishes needs a reader that cannot
 * accidentally produce the one number nobody is allowed to quote. Three rules are enforced
 * here in code rather than left to the person writing the summary:
 *
 *   1. NEVER blend. There is no aggregate pass rate in this output, not even as a
 *      convenience field. Every rate carries its own family denominator.
 *   2. Grader provenance travels WITH the number. A family whose grader we wrote is
 *      labelled OURS on the same row as its rate, so a row cannot be lifted out of context
 *      and read as an official benchmark score.
 *   3. Non-terminal is first-class. Attempts that never produced a graded verdict are
 *      counted and reported separately, and are NOT in the pass-rate denominator — a
 *      crashed attempt is not a failed attempt, and folding the two silently flatters the
 *      pass rate exactly when the harness is least healthy.
 *
 * Reads the append-only campaign stream and the in-flight shard result together, so
 * numbers are current mid-run. Later records win on duplicate task ids.
 *
 * usage: node campaign-report.mjs <runDir> [--json]
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Grader provenance per family. The distinction is the whole point of the table, so it is
 * a hard map: a family with no entry is reported UNKNOWN rather than assumed official.
 *
 *   OFFICIAL — the upstream scorer itself, imported and pinned, not reimplemented.
 *   PORT     — our reimplementation of a published scorer. Not an official score.
 *   OURS     — our own scorer. The official version is an LLM/GPT-4V judge that we cannot
 *              run. Ours are deterministic and strictly harsher, so they cannot inflate a
 *              result, but they are NOT the benchmark's own number and may never be
 *              reported as one.
 */
export const GRADER_PROVENANCE = Object.freeze({
  "bfcl": { class: "OFFICIAL", grader: "bfcl_eval ast_checker" },
  "swe-bench": { class: "OFFICIAL", grader: "official hidden tests, pinned harness" },
  "swe-bench-verified": { class: "OFFICIAL", grader: "official hidden tests, pinned harness" },
  "terminal-bench": { class: "OFFICIAL", grader: "upstream tests/test.sh" },
  "bigcodebench": { class: "OFFICIAL", grader: "upstream row unittest TestCases" },
  "evalplus": { class: "OFFICIAL", grader: "evalplus tests" },
  "livecodebench": { class: "OFFICIAL", grader: "byte-identical official run_test" },
  "toolathlon": { class: "OFFICIAL", grader: "upstream evaluation/main.py" },
  "spider2": { class: "PORT", grader: "port of official scorer" },
  "webarena": { class: "PORT", grader: "partial port; fuzzy_match refused (needs LLM judge)" },
  "browsecomp": { class: "OURS", grader: "deterministic exact-match (official is an LLM judge)" },
  "webvoyager": { class: "OURS", grader: "deterministic golden-answer match (official is GPT-4V)" },
  "tau2-telecom": { class: "OURS", grader: "deterministic env/action assertions (official is an LLM judge)" },
});

export function provenanceFor(family) {
  return GRADER_PROVENANCE[family] ?? { class: "UNKNOWN", grader: "unmapped family — do not report" };
}

/**
 * True when the attempt's REQUIRED domain oracle actually RAN and recorded a verdict.
 *
 * VERDICT-BLIND BY CONSTRUCTION, and that is the entire point. This predicate reads
 * `oracle.pass` only for its TYPE — never for its value — and reads no other field that is
 * correlated with the verdict. Admission to the denominator is a question about the GRADER
 * ("did it run?"), never about the ANSWER ("did it win?").
 *
 * WHAT THIS REPLACED, AND WHY. Until 2026-07-27 this function also required a non-empty
 * `row.answer` — but only on the failing branch, because `oracle.pass === true` short-circuited
 * above it. The doc comment claimed the rule was "deliberately symmetric". It was not, and the
 * asymmetry was not cosmetic: the campaign stream writes `row.answer` ONLY when an answer exists
 * (measured on the live run: 93 rows carry the key, 93 of those are non-empty, 0 are empty), so
 * for an attempt that produced nothing the second clause was unreachable-false and the rule
 * degenerated to `admit iff the oracle passed`. That is selection on outcome. Measured cost on
 * the live campaign: 1 empty-answer PASS admitted, 15 empty-answer FAILs dropped (browsecomp 9,
 * bfcl 2, swe-bench 1, swe-bench-verified 1, tau2-telecom 1, webarena 1). Since the numerators
 * were identical either way, the asymmetry could only ever SHRINK the denominator, so it was
 * mathematically incapable of lowering a rate — every published number was biased upward.
 * browsecomp's oracle-pass alone read 3/6 (50.0%) when the honest figure was 3/15 (20.0%).
 *
 * The three guards below are the reporter's definition of "a verdict was produced", and none of
 * them can see which way the verdict went:
 *   - `required !== true`   — no domain oracle was owed for this attempt, so nothing graded it.
 *   - `pass` not a boolean  — no verdict was recorded at all.
 *   - `evidence.evaluated === false` — the evaluator says in its own record that it did not
 *     evaluate. Every producer that emits this pairs it with `failClosed: true` (see
 *     bfcl-evaluator.mjs, webarena-official-evaluator.mjs, webvoyager-evaluator.mjs,
 *     appworld-environment.mjs); a fail-closed placeholder is not a measurement.
 *
 * Rule 3 still holds and is unweakened: an attempt the oracle never graded is NON-TERMINAL and is
 * reported separately, never in a pass denominator. What is no longer permitted is deciding that
 * question by looking at the score. Note the direction of the correction — admitting the empty
 * ones makes the reported rate DROP as the harness gets sicker, which is the honest direction;
 * the previous rule made it rise, which is the failure mode rule 3 exists to prevent.
 *
 * Keeps the genuine win the old rule was reaching for: `swebench-django__django-16657` wrote a
 * 2 824-byte patch that passes the official hidden tests with an empty chat answer, and is still
 * admitted here — now because its official grader RAN, not because it happened to win.
 */
export function oracleVerdictRecorded(row) {
  const oracle = row?.oracle;
  if (oracle?.required !== true) return false;
  if (typeof oracle.pass !== "boolean") return false;
  if (oracle.evidence?.evaluated === false) return false;
  return true;
}

/**
 * An attempt is NON-TERMINAL when the harness never reached a graded verdict: the task did
 * not execute, the evaluator did not run, or the turn never settled over work no grader ever saw.
 *
 * An unsettled turn is a surface defect, not automatically an absence of measurement: see
 * `oracleVerdictRecorded`. When a grader did run, the attempt keeps its verdict — pass OR fail —
 * and stays visible as `gradedUnsettled` rather than vanishing from both numerator and denominator.
 */
export function isNonTerminal(row) {
  const campaign = row?.campaign ?? {};
  const summary = row?.summary ?? {};
  if (campaign.executed === false) return true;
  if (campaign.evaluator_ran === false) return true;
  if (summary.settled === false) return !oracleVerdictRecorded(row);
  return false;
}

export function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** Later records win, so an in-flight shard supersedes an earlier partial record. */
export function dedupeById(rows) {
  const byId = new Map();
  for (const row of rows) {
    const id = row?.id;
    if (typeof id !== "string" || id.length === 0) continue;
    byId.set(id, row);
  }
  return [...byId.values()];
}

export function aggregate(rows) {
  const families = new Map();
  for (const row of dedupeById(rows)) {
    const family = String(row.family ?? "unknown");
    if (!families.has(family)) {
      families.set(family, {
        family, attempts: 0, graded: 0, taskPass: 0, oraclePass: 0, nonTerminal: 0, gradedUnsettled: 0, environmentBlocked: 0, reasons: {},
      });
    }
    const bucket = families.get(family);
    bucket.attempts += 1;
    if (isNonTerminal(row)) {
      bucket.nonTerminal += 1;
      continue;
    }
    bucket.graded += 1;
    // An attempt admitted to the denominator despite a turn that never settled. Counted so the
    // surface defect stays visible even though the official verdict is what scores it.
    if (row.summary?.settled === false) bucket.gradedUnsettled += 1;
    if (row.summary?.taskOk === true) bucket.taskPass += 1;
    if (row.oracle?.pass === true) bucket.oraclePass += 1;
    const reason = String(row.summary?.reason ?? "unknown");
    bucket.reasons[reason] = (bucket.reasons[reason] ?? 0) + 1;
    // Attempts where an origin served an anti-bot / CAPTCHA wall instead of the page. Counted, never
    // subtracted: see the reporting note where this total is printed.
    if (row.summary?.environmentBlocked !== undefined) bucket.environmentBlocked += 1;
  }
  return [...families.values()]
    .map((bucket) => ({ ...bucket, provenance: provenanceFor(bucket.family) }))
    .sort((a, b) => a.family.localeCompare(b.family));
}

function rate(numerator, denominator) {
  if (denominator === 0) return "n/a";
  return `${numerator}/${denominator} (${((numerator / denominator) * 100).toFixed(1)}%)`;
}

export function formatTable(buckets) {
  const lines = [];
  lines.push("| benchmark | grader | task-pass | oracle-pass | non-terminal | attempts |");
  lines.push("|---|---|---|---|---|---|");
  for (const b of buckets) {
    const label = b.provenance.class === "OFFICIAL" ? "OFFICIAL" : `${b.provenance.class} — not an official score`;
    lines.push(
      `| ${b.family} | ${label} | ${rate(b.taskPass, b.graded)} | ${rate(b.oraclePass, b.graded)} | ${rate(b.nonTerminal, b.attempts)} | ${b.attempts} |`,
    );
  }
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const runDir = resolve(args.find((a) => !a.startsWith("--")) ?? ".");
  // PREFER THE PRIVATE LEDGER, exactly as `select-batch --skip-attempted` does.
  //
  // The campaign writes results twice: `runs/result.json` (public mirror) and
  // `runs/.private/result.json` (authoritative, 0600). `select-batch` reads the private copy and
  // says why in its own comment — the public mirror "records the same attempts but its evidence does
  // not verify". This reporter read ONLY the public copy, so the selector and the report were
  // reading different files and could disagree the moment either was edited.
  //
  // That is not hypothetical. On 2026-08-21, 21 rows contaminated by a broken browser were
  // quarantined from the public copy; the next shard carried all 21 straight back from the private
  // ledger, because that is the one that is actually consulted. Selection and reporting must agree
  // on which ledger is the truth.
  //
  // The fallback keeps published/sanitised run directories working, where `.private` is absent by
  // design.
  const privateResults = resolve(runDir, "runs/.private/result.json");
  const publicResults = resolve(runDir, "runs/result.json");
  const resultsPath = existsSync(privateResults) ? privateResults : publicResults;
  const rows = [
    ...readJsonl(resolve(runDir, "attempts.jsonl")),
    ...(existsSync(resultsPath)
      ? JSON.parse(readFileSync(resultsPath, "utf8")).results ?? []
      : []),
  ];
  const buckets = aggregate(rows);
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(buckets, null, 2)}\n`);
    return;
  }
  const attempts = buckets.reduce((sum, b) => sum + b.attempts, 0);
  const nonTerminal = buckets.reduce((sum, b) => sum + b.nonTerminal, 0);
  const gradedUnsettled = buckets.reduce((sum, b) => sum + b.gradedUnsettled, 0);
  process.stdout.write(`${formatTable(buckets)}\n\n`);
  process.stdout.write(`attempts: ${attempts} across ${buckets.length} families\n`);
  process.stdout.write(`non-terminal: ${rate(nonTerminal, attempts)} (campaign-wide, reported separately by rule)\n`);
  const environmentBlocked = buckets.reduce((sum, b) => sum + b.environmentBlocked, 0);
  if (environmentBlocked > 0) {
    // Printed as a COUNT beside the rates, deliberately NOT removed from any denominator.
    //
    // The whole reason this classification exists is that a run the web refused to serve was
    // arithmetically indistinguishable from a run the model got wrong. Naming it fixes that. But
    // silently shrinking the denominator would fix it in the direction that flatters us, and would
    // reward detecting walls generously — the same failure mode rule 3 exists to prevent for
    // non-terminal attempts. So the number is stated, and what to do with it is left to the reader.
    process.stdout.write(
      `environment-blocked: ${environmentBlocked} of ${attempts} (an origin served an anti-bot wall; ` +
      `still counted as failures above, reported here so a capability claim can state its own denominator)\n`,
    );
  }
  if (gradedUnsettled > 0) {
    process.stdout.write(
      `graded despite an unsettled turn: ${gradedUnsettled} (official verdict scored them; the surface defect is real and separate)\n`,
    );
  }
  process.stdout.write(`NOTE: no blended pass rate is emitted. Quote rows with their denominators and grader class.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
