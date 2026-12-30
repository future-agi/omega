import { writeFile } from "node:fs/promises";
import type { EvalRegistry, EvalRunRecord, EvalSuiteRecord } from "@omega/core";
import { DEFAULT_EVAL_RUN_STORE, withEvalRegistry } from "./eval-registry-store.js";
import { evalCaseErrored, evalCaseErrorMessage, evalCaseFailureMessage, evalCompareExitCode, evalJunitRefusal, writeEvalRefusal, writeJunitReport, type EvalRefusal, type JunitReport, type JunitTestCase } from "./eval-ci-gate.js";
import { isOmegaCliUsageError } from "./cli-strict-flags.js";
import { maskEchoedValue, redactWithKnownValues } from "./environment-variable-name.js";
import { ownField, regExpTest } from "./own-fields.js";

export const EVAL_HISTORY_USAGE = [
  "omega eval runs list [--suite <suiteId>] [--limit <n 1..1000>] [--offset <n>] [--eval-store <path>] [--json]",
  "omega eval runs get <runId> [--eval-store <path>] [--json]",
  "omega eval runs export [--suite <suiteId>] [--format jsonl] [--out <new file>] [--eval-store <path>]",
  "omega eval runs compare <runA> <runB> [--eval-store <path>] [--json] [--fail-on-regression] [--junit <path>]",
  "omega eval suites list [--eval-store <path>] [--json]",
  "omega eval suites get <recordId|suiteId> [--eval-store <path>] [--json]"
];
function summary(run: EvalRunRecord) {
  return { id: run.id, suiteId: run.suiteId, suiteVersion: ownField(run, "suiteVersion"),
    passedCases: run.passedCases, totalCases: run.passedCases + run.failedCases,
    score: ownField(run, "score"), createdAt: run.createdAt, label: ownField(run, "label") };
}
function runLine(run: EvalRunRecord): string {
  const row = summary(run);
  return `${row.id}  ${row.suiteId} v${row.suiteVersion ?? "?"}  ${row.passedCases}/${row.totalCases}${row.score === undefined ? "" : `  score ${row.score}`}  ${row.createdAt}${row.label === undefined ? "" : `  label ${cutForDisplay(printable(row.label), 80)}`}`;
}
function suiteLine(suite: EvalSuiteRecord): string {
  return `${suite.id}  ${suite.suiteId} v${suite.version}  ${ownField(suite, "name") ?? ""}  ${suite.createdAt}`;
}
function validId(id: string | undefined, label: string): void {
  if (!id || id.length > 200 || regExpTest(/[\\/\s]/u, id)) throw new Error(`${label} needs an id of 1..200 characters without slashes or whitespace.`);
}
/**
 * The cases of runs A and B, paired by id and, for an id given more than once, by its place among the cases of that id:
 * the second `dup` in A with the second `dup` in B. A's order first, then the cases only B has.
 */
function pairCases(a: EvalRunRecord, b: EvalRunRecord): Array<{ id: string; occurrence: number; x: CaseOutcome | undefined; y: CaseOutcome | undefined }> {
  const keyed = (run: EvalRunRecord) => {
    const seen = new Map<string, number>();
    return new Map(run.result.caseResults.map((item) => {
      const occurrence = (seen.get(item.id) ?? 0) + 1;
      seen.set(item.id, occurrence);
      return [`${occurrence}\u0000${item.id}`, { id: item.id, occurrence, item }] as const;
    }));
  };
  const left = keyed(a), right = keyed(b);
  return [...new Set([...left.keys(), ...right.keys()])].map((key) => {
    const entry = (left.get(key) ?? right.get(key))!;
    return { id: entry.id, occurrence: entry.occurrence, x: left.get(key)?.item, y: right.get(key)?.item };
  });
}
/** A compared case's name in the text and JUnit output: its id, with `#<n>` from the second case of that id on. */
function caseLabel(item: { readonly id: string; readonly occurrence?: number }): string {
  return item.occurrence === undefined ? item.id : `${item.id} #${item.occurrence}`;
}
function compareRuns(a: EvalRunRecord, b: EvalRunRecord) {
  const counts = { fixed: 0, regressed: 0, scoreChanged: 0, unchanged: 0, onlyInA: 0, onlyInB: 0, errored: 0 };
  const side = (item: CaseOutcome | undefined) => item ? { passed: item.passed, score: item.score, ...(evalCaseErrored(item) ? { errored: true as const } : {}) } : null;
  const cases = pairCases(a, b).map(({ id, occurrence, x, y }) => {
    let change: string;
    // A case that errored in B was not judged there: it reads errored, not as a fix, a regression or a new case.
    if (!y) { change = "only in A"; counts.onlyInA++; }
    else if (evalCaseErrored(y)) { change = "errored"; counts.errored++; }
    // A case new in B that failed there is a regression for the gate (exit 1); one that passed is only in B.
    else if (!x) { if (y.passed) { change = "only in B"; counts.onlyInB++; } else { change = "new in B: failed"; counts.regressed++; } }
    else if (!x.passed && y.passed) { change = "fixed"; counts.fixed++; }
    else if (x.passed && !y.passed) { change = "regressed"; counts.regressed++; }
    else if (x.score !== y.score) { change = "changed score"; counts.scoreChanged++; }
    else { change = "unchanged"; counts.unchanged++; }
    return { id, ...(occurrence > 1 ? { occurrence } : {}), a: side(x), b: side(y), change };
  });
  return { a: summary(a), b: summary(b), cases, counts };
}
type CaseOutcome = EvalRunRecord["result"]["caseResults"][number];
/** The compare as a JUnit report: a failure per regressed case or case new in B that failed, an error per case that errored in B, skipped for a case only in A. */
function comparisonJunit(a: EvalRunRecord, b: EvalRunRecord, result: ReturnType<typeof compareRuns>): JunitReport {
  const pairs = pairCases(a, b);
  const verdict = (item: { passed: boolean; score: number; errored?: boolean } | null) => item === null ? "absent" : item.errored ? "errored" : `${item.passed ? "passed" : "failed"}, score ${item.score}`;
  return {
    name: b.suiteId,
    properties: { runA: a.id, runB: b.id, regressed: String(result.counts.regressed), errored: String(result.counts.errored) },
    cases: result.cases.map((item, index): JunitTestCase => {
      const output = `${item.change}: A ${verdict(item.a)}; B ${verdict(item.b)}`;
      const y = pairs[index]?.y, name = caseLabel(item);
      if (item.change === "regressed" && y) return { name, outcome: "failure", type: "regressed", message: redactWithKnownValues(`passed in A, failed in B: ${evalCaseFailureMessage(y)}`), output };
      if (item.change === "new in B: failed" && y) return { name, outcome: "failure", type: "new in B", message: redactWithKnownValues(`not in A, failed in B: ${evalCaseFailureMessage(y)}`), output };
      if (item.change === "errored" && y) return { name, outcome: "error", type: "errored", message: redactWithKnownValues(evalCaseErrorMessage(y)), output };
      if (item.change === "only in A") return { name, outcome: "skipped", type: "only in A", message: "the case is not in run B", output };
      return { name, outcome: "passed", output };
    })
  };
}
function comparisonText(a: EvalRunRecord, b: EvalRunRecord, result: ReturnType<typeof compareRuns>): string {
  const verdict = (item: { passed: boolean; score: number; errored?: boolean } | null) => item ? item.errored ? "ERRORED" : `${item.passed ? "PASS" : "FAIL"} score ${item.score}` : "-";
  const { counts } = result;
  const warning = a.suiteId === b.suiteId ? "" : `warning: comparing different suites: ${a.suiteId} and ${b.suiteId}.\n`;
  const rows = result.cases.filter((item) => item.change !== "unchanged")
    .map((item) => `${caseLabel(item)}  A ${verdict(item.a)}  B ${verdict(item.b)}  ${item.change}\n`).join("");
  return `${warning}A ${runLine(a)}\nB ${runLine(b)}\nscore delta (B - A): ${b.score - a.score}\n${rows}`
    + `fixed: ${counts.fixed}, regressed: ${counts.regressed}, score changed: ${counts.scoreChanged}, unchanged: ${counts.unchanged}, only in A: ${counts.onlyInA}, only in B: ${counts.onlyInB}${counts.errored > 0 ? `, errored: ${counts.errored}` : ""}\n`;
}

/** Read-only history over either supported eval registry; validation precedes opening it. */
export async function evalHistoryCommand(args: readonly string[], io: { readonly stdout?: (text: string) => void; readonly stderr?: (text: string) => void } = {}): Promise<number> {
  const out = (ownField(io, "stdout") as ((text: string) => void) | undefined) ?? ((text: string) => void process.stdout.write(text));
  const err = (ownField(io, "stderr") as ((text: string) => void) | undefined) ?? ((text: string) => void process.stderr.write(text));
  const [kind, action] = args;
  if (kind === undefined || kind === "help" || args.includes("--help") || args.includes("-h")) {
    out(`${EVAL_HISTORY_USAGE.join("\n")}\nget and compare take a run's id, or its --label when no other run has it.\nDefault store: ${DEFAULT_EVAL_RUN_STORE} (.sqlite also supported).\n`);
    return 0;
  }
  const flags = new Map<string, string>();
  const ids: string[] = [];
  let limit: number | undefined;
  let offset = 0;
  try {
    if ((kind !== "runs" && kind !== "suites") || !["list", "get", ...(kind === "runs" ? ["export", "compare"] : [])].includes(action ?? "")) throw new Error("Use eval runs list|get|export|compare or eval suites list|get.");
    const allowed = ["--eval-store", ...(action !== "export" ? ["--json"] : ["--format", "--out"]), ...(action === "compare" ? ["--fail-on-regression", "--junit"] : []),
      ...(kind === "runs" && (action === "list" || action === "export") ? ["--suite"] : []), ...(kind === "runs" && action === "list" ? ["--limit", "--offset"] : [])];
    for (let i = 2; i < args.length; i++) {
      const token = args[i]!;
      if (token === "--") { ids.push(...args.slice(i + 1)); break; } // the end of the options: the rest are ids
      if (!token.startsWith("--")) { ids.push(token); continue; }
      const equals = token.indexOf("="), flag = equals > 0 ? token.slice(0, equals) : token; // --flag=value or --flag value
      if (!allowed.includes(flag) || flags.has(flag)) throw new Error(`Unknown, unsupported or repeated option ${flag}.`);
      const isSwitch = flag === "--json" || flag === "--fail-on-regression";
      if (isSwitch && equals > 0) throw new Error(`${flag} takes no value.`);
      const value = isSwitch ? "true" : equals > 0 ? token.slice(equals + 1) : args[++i];
      if (!value || (equals < 0 && value.startsWith("--"))) throw new Error(`${flag} needs a value.`);
      flags.set(flag, value);
    }
    if (action === "compare") {
      if (ids.length !== 2) throw new Error("compare needs exactly two ids.");
      validId(ids[0], "compare runA");
      validId(ids[1], "compare runB");
    } else if (action === "get") {
      if (ids.length !== 1) throw new Error("get needs exactly one id.");
      validId(ids[0], "get");
    } else if (ids.length) throw new Error("Unexpected positional argument.");
    if (flags.has("--suite")) validId(flags.get("--suite"), "--suite");
    for (const flag of ["--limit", "--offset"]) {
      const raw = flags.get(flag);
      if (raw === undefined) continue;
      const value = Number(raw), min = flag === "--limit" ? 1 : 0, max = flag === "--limit" ? 1000 : Number.MAX_SAFE_INTEGER;
      if (!regExpTest(/^\d+$/, raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${flag} must be an integer from ${min} to ${max}.`);
      if (flag === "--limit") limit = value; else offset = value;
    }
    if (flags.has("--format") && flags.get("--format") !== "jsonl") throw new Error("--format must be jsonl.");
  } catch (error) {
    out(`error: ${error instanceof Error ? error.message : "Invalid eval history arguments."}\n`);
    return 2;
  }
  const store = flags.get("--eval-store") ?? DEFAULT_EVAL_RUN_STORE;
  const json = flags.has("--json");
  // --fail-on-regression (compare only): an unknown run or an unreadable store is a config error, exit 2, not 1.
  const notFound = flags.has("--fail-on-regression") ? 2 : 1;
  try {
    return await withEvalRegistry(store, async (registry) => {
      if (kind === "suites") {
        if (action === "list") {
          const suites = await registry.listSuites();
          out(json ? `${JSON.stringify({ store, suites })}\n` : `${suites.map(suiteLine).join("\n") || "(no eval suites)"}\n`);
        } else {
          const suite = await registry.getSuite(ids[0]!) ?? await registry.latestSuite(ids[0]!);
          if (!suite) { out(`No eval suite ${ids[0]} in ${store}.\n`); return 1; }
          out(json ? `${JSON.stringify({ store, suite })}\n` : `${suiteLine(suite)}\n`);
        }
        return 0;
      }
      if (action === "compare") {
        const a = await findRun(registry, ids[0]!, store);
        if (typeof a === "string") { out(a); return notFound; }
        const b = await findRun(registry, ids[1]!, store);
        if (typeof b === "string") { out(b); return notFound; }
        const result = compareRuns(a, b);
        out(json ? `${JSON.stringify(result)}\n` : comparisonText(a, b, result));
        const junit = flags.get("--junit");
        if (junit !== undefined) {
          try { await writeJunitReport(junit, comparisonJunit(a, b, result), (text) => maskEchoedValue(redactWithKnownValues(text)), [store]); }
          catch (error) {
            // --json keeps stdout to the compare JSON: the refusal goes to stderr as { code, cause, next }.
            if (json) { writeEvalRefusal(err, true, evalJunitRefusal(error) ?? JUNIT_WRITE_REFUSAL); return 2; }
            out(`error: ${isOmegaCliUsageError(error) ? error.message : "--junit could not be written."}\n`); return 2;
          }
        }
        return evalCompareExitCode(result.counts, flags.has("--fail-on-regression"));
      }
      if (action === "get") {
        const run = await findRun(registry, ids[0]!, store);
        if (typeof run === "string") { out(run); return 1; }
        out(json ? `${JSON.stringify({ store, run })}\n` : `${runLine(run)}\n${run.result.caseResults.map((item) => `${item.id}  ${item.passed ? "PASS" : "FAIL"}\n`).join("")}`);
        return 0;
      }
      const all = await registry.listRuns(flags.get("--suite"));
      all.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (action === "export") {
        const text = all.map((run) => `${JSON.stringify(run)}\n`).join("");
        const destination = flags.get("--out");
        if (destination === undefined) out(text);
        else {
          try { await writeFile(destination, text, { encoding: "utf8", flag: "wx" }); }
          catch { out("error: --out could not create a new file; existing paths are never overwritten.\n"); return 2; }
        }
        return 0;
      }
      const runs = all.slice(offset, limit === undefined ? undefined : offset + limit);
      out(json ? `${JSON.stringify({ store, runs: runs.map(summary) })}\n` : `${runs.map(runLine).join("\n") || "(no eval runs)"}\n`);
      const remaining = all.length - offset - runs.length;
      if (!json && limit !== undefined && remaining > 0) out(`${remaining} more; use --offset ${offset + runs.length}\n`);
      return 0;
    });
  } catch {
    out("error: could not read eval history; check --eval-store and its contents.\n");
    return notFound;
  }
}

/** The envelope for a `--junit` error that carries none of its own. */
const JUNIT_WRITE_REFUSAL: EvalRefusal = Object.freeze({
  code: "EVAL_JUNIT_WRITE_FAILED",
  cause: "--junit could not be written.",
  next: "Check that the --junit path can be created and written, then re-run."
});
/** The run `name` names: its id, or the label only one run has. Else why there is none, for the user. */
async function findRun(registry: EvalRegistry, name: string, store: string): Promise<EvalRunRecord | string> {
  const byId = await registry.getRun(name);
  if (byId) return byId;
  const labelled = (await registry.listRuns()).filter((run) => ownField(run, "label") === name);
  if (labelled.length > 1) return `${labelled.length} eval runs in ${store} have the label ${name}. Give the id of one: ${labelled.slice(0, 5).map((run) => run.id).join(", ")}${labelled.length > 5 ? ", ..." : ""}.\n`;
  return labelled[0] ?? `No eval run ${name} in ${store}.\n`;
}
// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { cutForDisplay } from "./display-cut.js";
import { printable } from "./runs-cost.js";
