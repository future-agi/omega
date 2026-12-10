/**
 * Read the ONE ledger and state the denominator honestly.
 *
 * The denominator is the FROZEN task set, never a count over the ledger: a task with no ledger row is
 * "never attempted", which is a result and is printed as one.
 *
 * Pass rates are stated ONLY over graded rows. `ungraded` (oracle fail-closed, wall cap, driver error)
 * and `blocked` are excluded from the numerator AND the denominator of a pass rate, and reported
 * separately — a grader that never ran is never a wrong answer.
 */
import { readFileSync, existsSync, writeFileSync } from "node:fs";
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
const taskSet = JSON.parse(readFileSync(resolve(RUN_DIR, "task-set.frozen.json"), "utf8"));
const LEDGER_NAME = process.argv[3] ?? "ledger.jsonl";
const rows = readFileSync(resolve(RUN_DIR, LEDGER_NAME), "utf8")
  .split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l));

const events = rows.filter((r) => r.event !== undefined);
const attempts = rows.filter((r) => r.task_id !== undefined);
const byId = new Map();
for (const r of attempts) byId.set(r.task_id, r); // last row wins; the supervisor writes one per task

const isTui = (t) => t.record?.runtime === "tui-pty-conversation/v1";
const groups = { tui: taskSet.tasks.filter(isTui), bench: taskSet.tasks.filter((t) => !isTui(t)) };

const out = { runDir: RUN_DIR, generatedAt: new Date().toISOString(), events, sections: {} };
for (const [name, tasks] of Object.entries(groups)) {
  const perFamily = {};
  const totals = { selected: tasks.length, neverAttempted: 0, pass: 0, fail: 0, ungraded: 0, blocked: 0, deferred: 0, other: 0 };
  for (const t of tasks) {
    const f = t.family;
    perFamily[f] ??= { selected: 0, neverAttempted: 0, pass: 0, fail: 0, ungraded: 0, blocked: 0, deferred: 0, other: 0, reasons: {} };
    perFamily[f].selected++;
    const row = byId.get(t.task_id);
    if (row === undefined) { perFamily[f].neverAttempted++; totals.neverAttempted++; continue; }
    const v = row.verdict;
    const bucket = v === "pass" ? "pass" : v === "fail" ? "fail" : v === "blocked" ? "blocked" : v === "ungraded" ? "ungraded" : "other";
    perFamily[f][bucket]++;
    totals[bucket]++;
    const key = String(row.reason ?? "").slice(0, 110);
    perFamily[f].reasons[key] = (perFamily[f].reasons[key] ?? 0) + 1;
  }
  const graded = totals.pass + totals.fail;
  out.sections[name] = {
    totals,
    gradedDenominator: graded,
    passRateOverGraded: graded === 0 ? null : Number(((totals.pass / graded) * 100).toFixed(1)),
    perFamily,
  };
}

// H-1: the verdict's headline defect — the literal slash command absent from the retained buffer.
const h1 = [];
const otherFails = [];
for (const r of attempts) {
  if (r.verdict !== "fail") continue;
  const missing = r.checks?.missingIncludesAll ?? [];
  const forbidden = r.checks?.forbiddenPresent ?? [];
  const onlySlash = forbidden.length === 0 && missing.length > 0 && missing.every((m) => String(m).startsWith("/"));
  (onlySlash ? h1 : otherFails).push({ task_id: r.task_id, missing, forbidden });
}
out.h1SlashTraceDefect = { count: h1.length, examples: h1.slice(0, 12), otherFailures: otherFails.length, otherExamples: otherFails.slice(0, 12) };

const durations = attempts.filter((r) => r.durationMs > 0).map((r) => r.durationMs).sort((a, b) => a - b);
const loads = attempts.map((r) => r.loadavg1).filter((v) => typeof v === "number");
out.timing = {
  rowsWithDuration: durations.length,
  medianMs: durations[Math.floor(durations.length / 2)] ?? null,
  p90Ms: durations[Math.floor(durations.length * 0.9)] ?? null,
  maxMs: durations[durations.length - 1] ?? null,
  loadavg1: { min: Math.min(...loads).toFixed(2), max: Math.max(...loads).toFixed(2), mean: (loads.reduce((a, b) => a + b, 0) / loads.length).toFixed(2) },
};
out.buildPins = [...new Set(attempts.map((r) => r.buildRollupSha256))];
out.backends = [...new Set(attempts.map((r) => r.backend))];
out.ledgerRead = LEDGER_NAME;

const path = resolve(RUN_DIR, LEDGER_NAME === "ledger.jsonl" ? "report.json" : "report.reclassified.json");
writeFileSync(path, JSON.stringify(out, null, 1));
console.log(JSON.stringify({
  tui: out.sections.tui.totals, tuiPassRateOverGraded: out.sections.tui.passRateOverGraded,
  bench: out.sections.bench.totals, benchPassRateOverGraded: out.sections.bench.passRateOverGraded,
  h1: out.h1SlashTraceDefect.count, otherFailures: out.h1SlashTraceDefect.otherFailures,
  timing: out.timing, buildPins: out.buildPins, backends: out.backends, events: events.length, report: path, ledgerRead: LEDGER_NAME,
}, null, 1));
