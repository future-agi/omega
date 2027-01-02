/**
 * What a test runner's own output says about a run, for the strict verify gate (`verify-gate.ts`): the closing summary lines
 * of pytest, unittest, tox, node:test, Jest, Vitest, Mocha, CTest, Go and Cargo.
 *
 * When the call's exit code is the runner's own, a summary only has to show that a test ran. When the shell line hides the
 * exit code (`pytest | tail -5`), the summary is all there is, so {@link reportedPasses} also asks that the line that would
 * name a failure cannot have been cut away.
 */
import type { ShellOutputView } from "@omega/core";

const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
export const lineList = (text: string): string[] =>
  text
    .replace(CSI, "")
    .split("\n")
    .map((line) => line.replace(/(?<![ \t\r])[ \t\r]+$/u, ""));
export const nonEmpty = (lines: readonly string[]): string[] => lines.filter((line) => line !== "");
// A term's word may have more than one word (`1 subtests passed`); such a term is never one of a passing run's.
const PYTEST_SUMMARY =
  /^(?:=+ )?(\d+ [a-z]+(?: [a-z]+)*(?:, \d+ [a-z]+(?: [a-z]+)*)*) in \d+(?:\.\d+)?s(?: \(\d+:\d{2}:\d{2}\))?(?: =+)?$/u;
const UNITTEST_RAN = /^Ran (\d+) tests? in \d+(?:\.\d+)?s$/u;
const UNITTEST_OK = /^OK(?: \((.*)\))?$/u;
// The words a pytest summary of a passing run may count; any other word (failed, error, errors, rerun, ...) is a failure.
const PYTEST_CLEAN_WORDS = new Set([
  "passed",
  "skipped",
  "deselected",
  "xfailed",
  "xpassed",
  "warning",
  "warnings",
]);
export const TOX_DONE = /^ *congratulations :\) \(\d+(?:\.\d+)?(?:s| seconds)\)$/u;

/**
 * The terms of a pytest summary line: the passed count and whether every word is one of a passing run, each at most
 * once; undefined for another line.
 */
function pytestTerms(
  line: string,
): { readonly passed: number; readonly clean: boolean } | undefined {
  const match = PYTEST_SUMMARY.exec(line);
  if (match === null) return undefined;
  let passed = 0,
    clean = true;
  const words = new Set<string>();
  for (const term of match[1]!.split(", ")) {
    const space = term.indexOf(" ");
    const word = term.slice(space + 1);
    if (!PYTEST_CLEAN_WORDS.has(word) || words.has(word)) clean = false;
    words.add(word);
    if (word === "passed") passed = Number(term.slice(0, space));
  }
  return { passed, clean };
}
/** A pytest summary line with at least one passed test and only the words of a passing run. */
export function pytestPassed(line: string): boolean {
  const terms = pytestTerms(line);
  return terms !== undefined && terms.clean && terms.passed >= 1;
}
/** A pytest summary line that counts a failure, an error or any word outside a passing run's. */
export function pytestFailed(line: string): boolean {
  const terms = pytestTerms(line);
  return terms !== undefined && !terms.clean;
}
/**
 * `Ran n test(s) in Ns` followed by `OK` or `OK (skipped=n, expected failures=n)`, with at least one test that was
 * neither skipped nor an expected failure. Any other key, or a list that does not parse, does not count.
 */
export function unittestPassed(ranLine: string, okLine: string): boolean {
  const ran = UNITTEST_RAN.exec(ranLine);
  const ok = UNITTEST_OK.exec(okLine);
  if (ran === null || ok === null) return false;
  let counted = Number(ran[1]);
  if (ok[1] !== undefined) {
    for (const item of ok[1].split(", ")) {
      const key = /^(?:skipped|expected failures)=(\d+)$/u.exec(item);
      if (key === null) return false;
      counted -= Number(key[1]);
    }
  }
  return counted >= 1;
}
/** A unittest result (see {@link unittestPassed}) on two consecutive non-empty lines. */
export function unittestOk(lines: readonly string[]): boolean {
  const text = nonEmpty(lines);
  for (let i = 0; i + 1 < text.length; i += 1)
    if (unittestPassed(text[i]!, text[i + 1]!)) return true;
  return false;
}
/** The node:test summary: `# pass n` (n >= 1) and `# fail 0`, or the same two lines in the spec reporter's U+2139 form. */
export function nodeTestOk(lines: readonly string[]): boolean {
  for (const mark of ["# ", "\u2139 "]) {
    const pass = lines
      .map((line) => new RegExp(`^${mark}pass (\\d+)$`, "u").exec(line))
      .find((match) => match !== null);
    if (
      pass !== undefined &&
      pass !== null &&
      Number(pass[1]) >= 1 &&
      lines.includes(`${mark}fail 0`)
    )
      return true;
  }
  return false;
}
/** Go test summary: `ok <pkg> ...` or `PASS` with no `FAIL` line (`[no test files]` alone does not pass). */
export function goTestOk(lines: readonly string[]): boolean {
  if (lines.some((line) => /^FAIL(?:\s|$)/u.test(line))) return false;
  return lines.some((line) => /^ok\s+\S+/u.test(line) || line === "PASS");
}
/** Cargo test summary: `test result: ok. N passed; 0 failed` with N >= 1 and no failed block. */
export function cargoTestOk(lines: readonly string[]): boolean {
  if (lines.some((line) => /^test result:\s*FAILED\./u.test(line))) return false;
  return lines.some((line) =>
    /^test result:\s*ok\.\s+[1-9]\d*\s+passed;\s+0\s+failed\b/u.test(line),
  );
}
/** Common JS/TS and CTest summaries (Vitest, Jest, Mocha, CTest) with >=1 passing test and 0 failures. */
export function jsOrCtestOk(lines: readonly string[]): boolean {
  const vitest = lines.some(
    (line) =>
      /^\s*Tests\s+(?:[1-9]\d*\s+passed\b|.*\b[1-9]\d*\s+passed\b)/u.test(line) &&
      !/\bfailed\b/u.test(line),
  );
  const jest = lines.some(
    (line) => /^\s*Tests:\s+(?:.*\b)?[1-9]\d*\s+passed\b/u.test(line) && !/\bfailed\b/u.test(line),
  );
  const mocha =
    lines.some((line) => /^\s*[1-9]\d*\s+passing\b/u.test(line)) &&
    !lines.some((line) => /^\s*[1-9]\d*\s+failing\b/u.test(line));
  const ctest = lines.some((line) =>
    /\b100%\s+tests\s+passed,\s+0\s+tests\s+failed\s+out\s+of\s+[1-9]\d*\b/u.test(line),
  );
  return vitest || jest || mocha || ctest;
}

// ── A run whose exit code the shell line hides ───────────────────────────────────────────────────────────────────────

/** The kind of runner a matched check is: it picks the evidence that is read. */
export type CheckKind =
  "pytest" | "unittest" | "pyfile" | "tox" | "script" | "go" | "cargo" | "jstest" | "typecheck";

/** What one runner's report looks like when only the output is left to judge by. */
interface Report {
  /** How many runs that passed the lines report. Each needs the lines that would name a failure too, so a cut one is 0. */
  readonly passes: (lines: readonly string[]) => number;
  /** Whether a line reports a failure. */
  readonly failed: (line: string) => boolean;
  /** Whether `| grep` can leave out the line that names a failure and still show the passing ones. */
  readonly picking: "safe" | "hides failures";
}

const like =
  (shape: RegExp) =>
  (line: string): boolean =>
    shape.test(line);
const count = (lines: readonly string[], shape: RegExp): number => lines.filter(like(shape)).length;

const REPORTS = {
  // One line counts passes and failures together. A run that ends before it starts prints `ERROR: ...` and no such line.
  pytest: {
    passes: (lines) => lines.filter(pytestPassed).length,
    failed: like(/^ERROR: |^INTERNALERROR>|^!{3,} .+ !{3,}$|^(?:FAIL|ERROR:?) .*\bcoverage\b/iu),
    picking: "safe",
  },
  unittest: {
    passes: (lines) => {
      const text = nonEmpty(lines);
      return text.filter((line, index) => unittestPassed(line, text[index + 1] ?? "")).length;
    },
    failed: like(/^FAILED(?: \(|$)/u),
    picking: "safe",
  },
  tox: {
    passes: (lines) => (lines.some(pytestPassed) ? count(lines, TOX_DONE) : 0),
    failed: like(/^ *evaluation failed :\(/u),
    picking: "safe",
  },
  // node:test ends with 1 for a cancelled test too, which `# fail 0` does not count.
  node: {
    passes: (lines) =>
      ["# ", "\u2139 "].filter(
        (mark) =>
          lines.some((line) => line.startsWith(`${mark}pass `) && /[1-9]/u.test(line)) &&
          lines.includes(`${mark}fail 0`) &&
          lines.includes(`${mark}cancelled 0`),
      ).length,
    failed: like(/^(?:#|\u2139) (?:fail|cancelled) [1-9]/u),
    picking: "safe",
  },
  // A file that does not load is counted by the file line only, so both lines have to be there.
  jest: {
    passes: (lines) =>
      Math.min(
        count(lines, /^\s*Test Suites:\s.*\b[1-9]\d* passed\b/u),
        count(lines, /^\s*Tests:\s.*\b[1-9]\d* passed\b/u),
      ),
    failed: like(/^\s*(?:Test Suites|Tests):\s.*\b[1-9]\d* failed\b|^\s*Jest: .*\bthreshold\b/u),
    picking: "safe",
  },
  // `Errors  1 error` stands between the counts and the duration.
  vitest: {
    passes: (lines) =>
      Math.min(
        count(lines, /^\s*Test Files\s.*\b[1-9]\d* passed\b/u),
        count(lines, /^\s*Tests\s.*\b[1-9]\d* passed\b/u),
        count(lines, /^\s*Duration\s/u),
      ),
    failed: like(
      /^\s*(?:Test Files|Tests)\s.*\b[1-9]\d* failed\b|^\s*Errors\s+[1-9]\d* errors?\b|^\s*ERROR: Coverage\b/u,
    ),
    picking: "hides failures",
  },
  mocha: {
    passes: (lines) => count(lines, /^\s*[1-9]\d* passing\b/u),
    failed: like(/^\s*[1-9]\d* failing\b/u),
    picking: "hides failures",
  },
  ctest: {
    passes: (lines) => count(lines, /^\s*100% tests passed, 0 tests failed out of [1-9]\d*\b/u),
    failed: like(/^\s*\d+% tests passed, [1-9]\d* tests failed\b/u),
    picking: "safe",
  },
  // One line for each package; a run with a failure ends with `FAIL`.
  go: {
    passes: (lines) =>
      lines.some((line) => /^ok\s+\S+/u.test(line) && !line.includes("[no tests to run]")) ? 1 : 0,
    failed: like(/^(?:FAIL(?:\s|$)|--- FAIL:|panic: )/u),
    picking: "hides failures",
  },
  cargo: {
    passes: (lines) => (cargoTestOk(lines) ? 1 : 0),
    failed: like(/^test result:\s*FAILED\.|^error(?:\[E\d+\])?: /u),
    picking: "hides failures",
  },
} as const satisfies Record<string, Report>;

const PYTHON_REPORTS: readonly Report[] = [REPORTS.pytest, REPORTS.unittest];
const REPORTS_OF: Readonly<Record<CheckKind, readonly Report[]>> = {
  pytest: [REPORTS.pytest],
  unittest: [REPORTS.unittest],
  pyfile: [REPORTS.unittest],
  tox: [REPORTS.tox],
  go: [REPORTS.go],
  cargo: [REPORTS.cargo],
  jstest: [REPORTS.jest, REPORTS.vitest],
  script: [
    ...PYTHON_REPORTS,
    REPORTS.node,
    REPORTS.jest,
    REPORTS.vitest,
    REPORTS.mocha,
    REPORTS.ctest,
    REPORTS.go,
    REPORTS.cargo,
  ],
  typecheck: [],
};

/** What a shell, npm, pnpm, yarn, make or Python prints when what it started failed or was not there. */
const START_OR_SCRIPT_FAILED =
  /^npm (?:ERR!|error)(?:\s|$)|^\s*ELIFECYCLE\b|^\s*ERR_PNPM|^error Command failed\b|^g?make(?:\[\d+\])?: (?:\*\*\*|.*\(ignored\)$)|: (?:command )?not found$|: No module named |: No such file or directory$/u;

/**
 * How many runs that passed `lines` report for a check of `kind` whose exit code the line hides, or `"failed"` when a line
 * reports a failure. `view` says what a filter may have left out: a report counts only when the line that would name a
 * failure would be among the lines too.
 */
export function reportedPasses(
  kind: CheckKind,
  lines: readonly string[],
  view: ShellOutputView,
): number | "failed" {
  const reports = REPORTS_OF[kind];
  if (
    lines.some(
      (line) =>
        pytestFailed(line) ||
        START_OR_SCRIPT_FAILED.test(line) ||
        reports.some((report) => report.failed(line)),
    )
  )
    return "failed";
  if (view.stream === undefined || view.rewritten === true) return 0;
  // `| head -20` cut nothing when it shows fewer lines than that.
  if (
    view.head !== undefined &&
    (lines.at(-1) === "" ? lines.length - 1 : lines.length) >= view.head
  )
    return 0;
  return reports
    .filter((report) => view.picked !== true || report.picking === "safe")
    .reduce((sum, report) => sum + report.passes(lines), 0);
}

/** Whether some lines, such as the text an `echo` prints, read as the report of a run that passed. */
export function readsAsPass(lines: readonly string[]): boolean {
  return (
    [...REPORTS_OF.script, REPORTS.tox].some((report) => report.passes(lines) > 0) ||
    lines.some((line) => /^\s*Tests:?\s.*\bpassed\b|^PASS$/u.test(line))
  );
}
