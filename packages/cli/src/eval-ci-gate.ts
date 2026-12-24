/**
 * `omega eval` as a CI gate: `--fail-on-regression` (split exit codes) and `--junit <path>` (a JUnit XML report).
 *
 * Without `--fail-on-regression` the exit codes are as before: `omega eval` exits 0 when the suite passed and 1
 * otherwise, and `omega eval runs compare` exits 0 whatever changed. With it, both commands use one table:
 *
 * - 0: the gate passed.
 * - 1: a judged case failed (`omega eval`), or a case that passed in run A, or is new in run B, failed in run B (`compare`).
 * - 2: a usage or configuration error: a bad flag, a spec or suite that cannot be read, an unknown run id, an eval
 *   store that cannot be read, or a JUnit report that cannot be written.
 * - 3: the run errored: a case's run threw (a model or provider error), so it was not judged. This is an
 *   infrastructure problem, not a test failure; a failed case outranks it, so 3 means nothing judged failed.
 */
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvalSuiteResult } from "@omega/core";
import { OmegaCliUsageError, isOmegaCliUsageError } from "./cli-strict-flags.js";
import { ownField } from "./own-fields.js";

/** The exit codes `--fail-on-regression` gives `omega eval` and `omega eval runs compare`. */
export const EVAL_GATE_EXIT_CODES = Object.freeze({ passed: 0, failed: 1, usage: 2, errored: 3 } as const);

type EvalCaseOutcome = EvalSuiteResult["caseResults"][number];
type EvalTurnOutcome = NonNullable<EvalCaseOutcome["turnResults"]>[number];

/** How a case reads in a gate. */
export type EvalCaseStatus = "passed" | "failed" | "errored";

/**
 * Whether a case errored: its run threw, so it was not judged. A repeated case (`--repeats` above 1) errored only when
 * every one of its runs threw; one judged run makes it read failed or passed, as `omega eval` prints it.
 */
export function evalCaseErrored(caseResult: EvalCaseOutcome): boolean {
  if (ownField(caseResult, "repeats") === undefined) return evalRunErrored(caseResult);
  const samples = ownField(caseResult, "samples");
  return samples !== undefined && samples.length > 0 && samples.every(evalRunErrored);
}

/** A case's gate status: errored, else passed or failed. */
export function evalCaseStatus(caseResult: EvalCaseOutcome): EvalCaseStatus {
  return evalCaseErrored(caseResult) ? "errored" : caseResult.passed ? "passed" : "failed";
}

/** The exit code of `omega eval`: 0 or 1 as before, or the gate's table with `--fail-on-regression`. */
export function evalSuiteExitCode(result: EvalSuiteResult, failOnRegression: boolean): number {
  if (!failOnRegression) return result.passed ? 0 : 1;
  return EVAL_GATE_EXIT_CODES[evalSuiteStatus(result)];
}

/** The exit code of `omega eval runs compare`: 0 as before, or the gate's table with `--fail-on-regression`. */
export function evalCompareExitCode(counts: { readonly regressed: number; readonly errored: number }, failOnRegression: boolean): number {
  if (!failOnRegression) return 0;
  if (counts.regressed > 0) return verdictCode(EVAL_GATE_EXIT_CODES.failed);
  if (counts.errored > 0) return EVAL_GATE_EXIT_CODES.errored;
  return EVAL_GATE_EXIT_CODES.passed;
}

/** The conversation turn a case result stands for: the first errored turn, else the first failed one. */
function representativeTurn(caseResult: EvalCaseOutcome): EvalTurnOutcome | undefined {
  const turns = ownField(caseResult, "turnResults");
  if (turns === undefined) return undefined;
  return turns.find((turn) => ownField(turn, "error") !== undefined) ?? turns.find((turn) => !turn.passed);
}

/** `turn 2 of 3: ` for a conversation case, else empty. */
function turnPrefix(caseResult: EvalCaseOutcome): string {
  const turns = ownField(caseResult, "turnResults");
  const turn = representativeTurn(caseResult);
  return turns === undefined || turn === undefined ? "" : `turn ${turn.turn} of ${turns.length}: `;
}

/** ` at turn 2 of 3` for a conversation case: the turn that errored first, as the case line names it; else empty. */
export function evalErroredTurnLabel(caseResult: EvalCaseOutcome): string {
  const turns = ownField(caseResult, "turnResults");
  const turn = representativeTurn(caseResult);
  return turns === undefined || turn === undefined ? "" : ` at turn ${turn.turn} of ${turns.length}`;
}

/** Why a case errored: its run's error, on a conversation with the turn that errored first. */
export function evalCaseErrorMessage(caseResult: EvalCaseOutcome): string {
  const turn = representativeTurn(caseResult);
  const error = (turn !== undefined ? ownField(turn, "error") : undefined) ?? ownField(caseResult, "error") ?? "the run failed";
  return `${turnPrefix(caseResult)}${error}`;
}

/** Why a case failed: each failed required judge (else each failed judge) as `<id>: <reason>`, or its score. */
export function evalCaseFailureMessage(caseResult: EvalCaseOutcome): string {
  const judged = evalCaseJudgedFailure(caseResult);
  const repeats = ownField(caseResult, "repeats");
  const runs = repeats === undefined ? "" : ` (runs passed ${repeats.passedRuns}/${repeats.runs})`;
  // A repeated case with errored runs and no judged failure: the errored runs are why it did not pass.
  if (judged === undefined) return `${evalCaseErrorMessage(caseResult)}${runs}`;
  const turn = representativeTurn(judged);
  const judges = (turn ?? judged).judgeResults.filter((judge) => !judge.passed);
  const required = judges.filter((judge) => judge.required);
  const reasons = (required.length > 0 ? required : judges).map((judge) => `${judge.id}: ${judge.reason}`).join("; ");
  return `${turnPrefix(judged)}${reasons || `score ${(turn ?? judged).score.toFixed(3)} is below the pass threshold`}${runs}`;
}

/** One testcase of a JUnit report. */
export interface JunitTestCase {
  readonly name: string;
  readonly outcome: "passed" | "failure" | "error" | "skipped";
  /** The `type` attribute of the failure, error or skipped element. */
  readonly type?: string;
  /** The one-line message: the judge reason, or the error. */
  readonly message?: string;
  /** Text for the testcase's `system-out`. */
  readonly output?: string;
}

/** A JUnit report: one suite of test cases, with properties. */
export interface JunitReport {
  readonly name: string;
  readonly cases: readonly JunitTestCase[];
  readonly properties?: Readonly<Record<string, string>>;
}

// XML 1.0 has no escape for these, so they become U+FFFD: C0 controls other than tab, newline and carriage return, lone
// surrogates, and U+FFFE and U+FFFF.
const XML_INVALID = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const XML_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;", "\t": "&#9;", "\n": "&#10;", "\r": "&#13;"
});

/** `text` safe inside an XML attribute value or element: markup characters escaped, characters XML forbids replaced. */
export function escapeXml(text: string): string {
  return text.replace(XML_INVALID, "\uFFFD").replace(/[&<>"'\t\n\r]/gu, (char) => XML_ESCAPES[char]!);
}

/** The report as JUnit XML (the shape GitHub, GitLab and Jenkins test reporters read). */
export function junitXml(report: JunitReport): string {
  const count = (outcome: JunitTestCase["outcome"]) => report.cases.filter((entry) => entry.outcome === outcome).length;
  const totals = `tests="${report.cases.length}" failures="${count("failure")}" errors="${count("error")}" skipped="${count("skipped")}"`;
  const name = escapeXml(report.name);
  const properties = Object.entries(report.properties ?? {});
  const lines = [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    `<testsuites name="${name}" ${totals}>`,
    `  <testsuite name="${name}" ${totals}>`,
    ...(properties.length > 0 ? [
      "    <properties>",
      ...properties.map(([key, value]) => `      <property name="${escapeXml(key)}" value="${escapeXml(value)}"/>`),
      "    </properties>"
    ] : []),
    ...report.cases.flatMap((entry) => {
      const open = `    <testcase classname="${name}" name="${escapeXml(entry.name)}"`;
      const out = entry.output === undefined ? [] : [`      <system-out>${escapeXml(entry.output)}</system-out>`];
      if (entry.outcome === "passed" && out.length === 0) return [`${open}/>`];
      const element = entry.outcome === "passed" ? [] : [`      <${entry.outcome}${entry.type === undefined ? "" : ` type="${escapeXml(entry.type)}"`}${entry.message === undefined ? "" : ` message="${escapeXml(entry.message)}"`}/>`];
      return [`${open}>`, ...element, ...out, "    </testcase>"];
    }),
    "  </testsuite>",
    "</testsuites>"
  ];
  return `${lines.join("\n")}\n`;
}

/** The JUnit report of one `omega eval` suite run; `mask` masks every case message (an error can echo a key). */
export function evalSuiteJunit(result: EvalSuiteResult, mask: (text: string) => string): JunitReport {
  return {
    name: result.id,
    properties: { passedCases: String(result.passedCases), score: result.score.toFixed(3) },
    cases: result.caseResults.map((caseResult): JunitTestCase => {
      const status = evalCaseStatus(caseResult);
      if (status === "errored") return { name: caseResult.id, outcome: "error", type: "errored", message: mask(evalCaseErrorMessage(caseResult)) };
      if (status === "failed") return { name: caseResult.id, outcome: "failure", type: "failed", message: mask(evalCaseFailureMessage(caseResult)) };
      return { name: caseResult.id, outcome: "passed" };
    })
  };
}

/** `report` with `mask` applied to every string it carries: names, messages, output and properties. */
export function maskJunitReport(report: JunitReport, mask: (text: string) => string): JunitReport {
  const maskOptional = (text: string | undefined) => text === undefined ? undefined : mask(text);
  return {
    name: mask(report.name),
    properties: Object.fromEntries(Object.entries(report.properties ?? {}).map(([key, value]) => [mask(key), mask(value)])),
    cases: report.cases.map((entry): JunitTestCase => {
      const type = maskOptional(entry.type), message = maskOptional(entry.message), output = maskOptional(entry.output);
      return { name: mask(entry.name), outcome: entry.outcome, ...(type !== undefined ? { type } : {}), ...(message !== undefined ? { message } : {}), ...(output !== undefined ? { output } : {}) };
    })
  };
}

/**
 * Writes the report to `file`, creating its directory, with `mask` over every string; a path that cannot be written,
 * or that is one of `protectedPaths` (the eval store, the spec or the suite), is a usage error (exit 2).
 */
export async function writeJunitReport(file: string, report: JunitReport, mask: (text: string) => string = (text) => text, protectedPaths: readonly string[] = []): Promise<void> {
  const target = await realOrResolved(file);
  for (const protectedPath of protectedPaths) {
    if (target === await realOrResolved(protectedPath)) {
      throw new EvalJunitWriteError(`--junit names ${protectedPath}, which the command reads; choose another path so it is kept.`,
        { code: "EVAL_JUNIT_PATH_PROTECTED", cause: `--junit names ${protectedPath}, which the command reads.`, next: "Choose another --junit path so that file is kept." });
    }
  }
  report = maskJunitReport(report, mask);
  try {
    await mkdir(path.dirname(path.resolve(file)), { recursive: true });
    await writeFile(file, junitXml(report), "utf8");
  } catch (error) {
    const code = ownField(error as { readonly code?: string }, "code");
    const cause = `--junit could not write ${file}${typeof code === "string" ? ` (${code})` : ""}.`;
    const next = "Check that its directory can be created and written, then re-run.";
    throw new EvalJunitWriteError(`${cause} ${next}`, { code: "EVAL_JUNIT_WRITE_FAILED", cause, next });
  }
}

/** The position of `flag` before a bare `--`, or -1. */
function flagIndex(args: readonly string[], flag: string): number {
  for (const [index, arg] of args.entries()) {
    if (arg === "--") return -1;
    if (arg === flag) return index;
  }
  return -1;
}

/** The real path of `file` when it exists (a symlink resolved), else its resolved path. */
async function realOrResolved(file: string): Promise<string> {
  try { return await realpath(file); } catch { return path.resolve(file); }
}

/** Whether `flag` is given before a bare `--`. */
function hasFlag(args: readonly string[], flag: string): boolean {
  return flagIndex(args, flag) !== -1;
}

/** The value after `flag`, before a bare `--`. */
function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = flagIndex(args, flag);
  return index === -1 ? undefined : args[index + 1];
}

/**
 * The last step of `omega eval`: writes `--junit` when given, then returns the exit code. `mask` is the mask the text
 * and JSON output use for case errors.
 */
export async function finishEvalSuiteRun(args: readonly string[], result: EvalSuiteResult, mask: (text: string) => string): Promise<number> {
  const junit = valueAfter(args, "--junit");
  if (junit !== undefined) {
    const read = ["--spec", "--suite", "--eval-store"].flatMap((flag) => valueAfter(args, flag) ?? []);
    await writeJunitReport(junit, evalSuiteJunit(result, mask), mask, [...read, ...(hasFlag(args, "--record-run") ? [".omega/evals.json"] : [])]);
  }
  const code = evalSuiteExitCode(result, hasFlag(args, "--fail-on-regression")); return evalSuiteStatus(result) === "failed" ? verdictCode(code) : code; // a run that errored was not judged
}

/**
 * Runs `omega eval`. With `--fail-on-regression`, an error thrown before any case is judged (a spec or suite that cannot
 * be read or parsed, an agent the runtime refuses, an invalid judge) becomes a usage error, so the bin exits 2 instead
 * of 1. Without the flag a thrown error is passed on as it is.
 */
export async function runGatedEval(args: readonly string[], run: () => Promise<number>): Promise<number> {
  if (!hasFlag(args, "--fail-on-regression")) return run();
  try {
    return await run();
  } catch (error) {
    if (isOmegaCliUsageError(error)) throw error;
    const usage = new OmegaCliUsageError(error instanceof Error ? error.message : String(error));
    Object.defineProperty(usage, "cause", { value: error, enumerable: false, writable: true, configurable: true });
    throw usage;
  }
}

/**
 * The result whose judges a failed case reports. A repeated case (`--repeats` above 1) reports its first run that was
 * judged and failed, as an errored run was not judged; undefined when its only failed runs errored. Any other case is
 * its own result.
 */
export function evalCaseJudgedFailure(caseResult: EvalCaseOutcome): EvalCaseOutcome | undefined {
  const samples = ownField(caseResult, "samples");
  if (ownField(caseResult, "repeats") === undefined || samples === undefined) return caseResult;
  return samples.find((sample) => !evalRunErrored(sample) && !sample.passed);
}

/**
 * Whether one run of a case threw: its own `error`, or on a conversation a turn's. A stored conversation can carry the
 * turn's error with no top-level one, and it reads errored as a fresh run does.
 */
function evalRunErrored(result: EvalCaseOutcome): boolean {
  if (ownField(result, "error") !== undefined) return true;
  const turns = ownField(result, "turnResults");
  return turns !== undefined && turns.some((turn) => ownField(turn, "error") !== undefined);
}

/**
 * The suite's status, one table for the gate's exit code and for the text and JSON output: failed when a judged case
 * failed, else errored when a case errored and was not judged, else passed.
 */
export function evalSuiteStatus(result: EvalSuiteResult): EvalCaseStatus {
  const statuses = result.caseResults.map(evalCaseStatus);
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("errored")) return "errored";
  return "passed";
}

/** A refusal in the CLI's envelope: a stable code, one sentence on the cause, one on what to do next. */
export interface EvalRefusal {
  readonly code: string;
  readonly cause: string;
  readonly next: string;
}

/** Writes `refusal` with `write`: `{ code, cause, next }` as one JSON line with `json`, else the cause, then `Next: <next>`. */
export function writeEvalRefusal(write: (text: string) => void, json: boolean, refusal: EvalRefusal): void {
  write(json ? `${JSON.stringify({ code: refusal.code, cause: refusal.cause, next: refusal.next })}\n` : `${refusal.cause}\nNext: ${refusal.next}\n`);
}

/** A `--junit` report that could not be written: a usage error (exit 2) that carries its envelope too. */
export class EvalJunitWriteError extends OmegaCliUsageError {
  constructor(message: string, readonly refusal: EvalRefusal) {
    super(message);
  }
}

/** The envelope of a `--junit` write error, or undefined for any other error. */
export function evalJunitRefusal(error: unknown): EvalRefusal | undefined {
  return error instanceof EvalJunitWriteError ? error.refusal : undefined;
}
import { verdictCode } from "./telemetry/exit-reason.js";
