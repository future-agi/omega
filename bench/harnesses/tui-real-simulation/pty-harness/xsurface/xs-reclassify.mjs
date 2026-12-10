/**
 * Re-classify the BENCHMARK rows from the retained oracle evidence, as a DERIVED ledger.
 *
 * WHY. The live supervisor classified a benchmark row from `summary.taskOk`. That field conflates two
 * different questions, and a measured row proved it: `bfcl-live_multiple-492` has
 *   oracle: { pass: true, checks: [{ id: "ast_checker", pass: true }], evidence: { evaluated: true } }
 * and yet `summary.taskOk: false`, because `summary.reason` is `provider-error` and the run carried
 * `warnings: ["error-surfaced-waived-by-oracle"]`. The official BFCL AST checker said the answer was
 * RIGHT; the harness said the attempt was unhealthy. Banking that as a capability FAIL would report a
 * provider blip as a wrong answer — the same misattribution class as
 * `environment-blocked`-that-was-really-budget.
 *
 * It also picks the LAST attempt: a `deferred` row is retried once (attempt-2), and reading whichever
 * `result.json` a directory walk happened to hit first is not a rule.
 *
 * The original ledger is NEVER edited — append-only is the point of it. This writes a second file and
 * every row cites the original verdict it revises, so both are readable side by side.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));


/**
 * REPO ROOT, derived — never a personal absolute path.
 *
 * These paths used to be typed out as `/Users/<someone>/Documents/...`, which fails
 * `check:repository-hygiene` (`personal-absolute-path`) and, worse, made the script silently
 * unrunnable for anyone else: the default run dir pointed into a home directory that does not
 * exist on their machine. This file already knows where it is; derive from that.
 */
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
const DEFAULT_RUN_DIR = resolve(REPO_ROOT, ".omega/bench/cross-surface/tui-run");
const RUN_DIR = process.argv[2] ?? process.env.OMEGA_XSURFACE_RUN_DIR ?? DEFAULT_RUN_DIR;
const rows = readFileSync(resolve(RUN_DIR, "ledger.jsonl"), "utf8")
  .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

/** The highest-numbered `attempt-N/result.json` for a task, or undefined. */
function latestResult(taskId) {
  const root = resolve(RUN_DIR, "bench-attempts", taskId);
  if (!existsSync(root)) return undefined;
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3 || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, e.name);
      if (e.isDirectory() && e.name !== ".private") {
        const m = /^attempt-(\d+)$/u.exec(e.name);
        if (m !== null && existsSync(resolve(full, "result.json"))) found.push({ n: Number(m[1]), path: resolve(full, "result.json") });
        walk(full, depth + 1);
      }
    }
  };
  walk(root, 0);
  if (found.length === 0) return undefined;
  found.sort((a, b) => b.n - a.n);
  try { return { attempt: found[0].n, value: JSON.parse(readFileSync(found[0].path, "utf8")), path: found[0].path }; }
  catch { return undefined; }
}


/**
 * A grader counts as NOT HAVING RUN only on POSITIVE evidence that it did not.
 *
 * The first version of this asked `evidence.evaluated !== true`, which is wrong in the flattering
 * direction: browsecomp's oracle omits that field entirely (its evidence is just
 * `{referenceValuesRedacted: true}`), so four genuine `pass: false` verdicts were silently laundered
 * into "ungraded". Absence of a field is not evidence of absence of a run.
 */
function oracleFailedClosed(oracle) {
  if (oracle.evidence?.failClosed === true) return true;
  if (oracle.evidence?.evaluated === false) return true;
  if (Array.isArray(oracle.checks) && oracle.checks.some((c) => /_ran$/u.test(String(c?.id ?? "")) && c?.pass !== true)) return true;
  return false;
}

const out = [];
let revised = 0;
for (const row of rows) {
  if (row.task_id === undefined || row.origin !== "corpus-10k" || row.preDeclared === true) { out.push(row); continue; }
  const latest = latestResult(row.task_id);
  const res = latest?.value?.results?.[0];
  const oracle = res?.oracle ?? null;
  let verdict = row.verdict;
  let reason = row.reason;
  if (res === undefined) {
    verdict = row.verdict === "blocked" ? "blocked" : "ungraded";
    reason = row.verdict === "blocked" ? row.reason : `no-retained-result-json:${row.reason}`;
  } else if (oracle === null) {
    // No oracle at all means the attempt never reached grading — an ENVIRONMENT block, and the harness
    // names which one. `blocked` with that reason is more informative than a bare `ungraded`, and the
    // brief asks for exactly this: record it blocked WITH the reason, never drop it.
    verdict = "blocked";
    reason = `blocked_env:${String(res.summary?.reason ?? res.campaign?.failure_kind ?? "unknown")}`;
  } else if (oracleFailedClosed(oracle)) {
    verdict = "ungraded";
    reason = `oracle-fail-closed:${oracle.kind ?? "unknown"}:${String(res.summary?.reason ?? "")}`;
  } else {
    // THE ORACLE IS THE VERDICT. summary.taskOk is the harness's health opinion, kept beside it.
    verdict = oracle.pass === true ? "pass" : "fail";
    reason = `oracle:${oracle.kind}:pass=${oracle.pass === true}`;
  }
  if (verdict !== row.verdict) revised++;
  out.push({
    ...row, verdict, reason,
    reclassified: true,
    revisedFrom: verdict !== row.verdict ? { verdict: row.verdict, reason: row.reason } : undefined,
    oracleKind: oracle?.kind ?? null,
    oraclePass: oracle?.pass ?? null,
    oracleEvaluated: oracle?.evidence?.evaluated ?? null,
    harnessTaskOk: res?.summary?.taskOk ?? null,
    harnessReason: res?.summary?.reason ?? null,
    harnessFailureKind: res?.campaign?.failure_kind ?? null,
    providerAtRun: res?.campaign?.provider ?? null,
    attemptUsed: latest?.attempt ?? null,
  });
}
const path = resolve(RUN_DIR, "ledger.reclassified.jsonl");
writeFileSync(path, out.map((r) => JSON.stringify(r)).join("\n") + "\n");
console.log(JSON.stringify({ rows: out.length, revised, path }, null, 1));
