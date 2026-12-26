/**
 * Whether the work of a run is tested, for the row that stays below the answer: `tests pass`, `tests fail: 2 of 14`, `not
 * tested`. Only the steps say it, the commands and what the test program printed. What the agent says of it is never asked.
 */
import type { DoneStep, Run } from "./run-state.js";
import { capital } from "./run-reached.js";
import { saysWhy } from "./failure-reason.js";
import { count, isFileWork, onlyLooks, plural } from "./step-words.js";
import { readTestOutput, type TestCounts } from "./test-counts.js";

/** One run of the tests. */
interface TestRun {
  /** Undefined when a pipe hid how it ended and no number was printed. */
  readonly passed: boolean | undefined;
  readonly counts: TestCounts | undefined;
  /** Files of tests that failed as a whole, when no test in the others did. */
  readonly failedFiles: number;
  /** The program found no tests. */
  readonly isEmpty: boolean;
  /** How the command ended was seen; otherwise only what it printed says how the tests ended. */
  readonly isSeen: boolean;
  /** Nothing narrowed it down to some of the tests. */
  readonly all: boolean;
  readonly call: string;
  readonly name: string;
  /** Something was changed before it in this run. */
  readonly afterChange: boolean;
  /** Why the command failed, when its output says so. */
  readonly why: string | undefined;
}

export interface OpenFailure {
  readonly step: DoneStep;
  changedSince: boolean;
}

/** Commands that say whether the work holds: what failed there stays open, also when other commands ran after it. */
const CHECKS =
  /\b(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:build|compile|lint|typecheck|type-check|check)(?::[\w:-]+)?|(?:go|cargo|dotnet|mvn|mvnw|gradle|gradlew) (?:build|check|vet|clippy|compile|package)|tsc|eslint|mypy|pyright)(?![\w-])/gu;

/** Ends a command that runs beside the chat. To read what one printed is not the same: that can be the result of other tests. */
export const STOPS_A_JOB = /(?:^|:)shell_kill$/iu;

export interface Proof {
  tests: TestRun | undefined;
  /** Tests that failed, until the same command or all tests pass. */
  failed: TestRun | undefined;
  /** The fewest tests that were skipped when some failed. */
  skippedThen: number | undefined;
  /** What came after the last tests and can have changed what they looked at. */
  since: "change" | "step" | undefined;
  changed: boolean;
  /** The last command since the last change that ran something and ended well. */
  ran: string | undefined;
  /** Since the last change somebody else worked, who may have tested it: a helper, a connected tool. */
  others: boolean;
  /** How many commands ran tests. */
  times: number;
  /** Builds, checks and connected tools that failed and did not work later, by their name. */
  readonly notDone: Map<string, OpenFailure>;
}

export function noProof(): Proof {
  return {
    tests: undefined,
    failed: undefined,
    skippedThen: undefined,
    since: undefined,
    changed: false,
    ran: undefined,
    others: false,
    times: 0,
    notDone: new Map(),
  };
}

/** `output` is all that the step printed, `exitedWell` that its exit code was seen and is 0. */
export function noteProof(
  proof: Proof,
  name: string,
  done: DoneStep,
  output: string,
  exitedWell: boolean,
): void {
  const { kind, end, command } = done;
  if (end.state === "notRun") return;
  if (isFileWork(kind)) {
    if (end.state === "failed") return;
    proof.changed = true;
    for (const open of proof.notDone.values()) open.changedSince = true;
    proof.since = "change";
    proof.ran = undefined;
    proof.others = false;
    return;
  }
  if (kind !== "run" || command === undefined) {
    if (onlyLooks(name)) return;
    if (!STOPS_A_JOB.test(name)) proof.since ??= "step";
    proof.others = true;
    noteOpen(proof, [done.about.split(" · ")[0]!], done);
    return;
  }
  noteOpen(proof, command.name.match(CHECKS) ?? [], done);
  if (command.testsToo && end.state !== "cut") {
    const tests: TestRun = {
      ...resultOf(done, output, exitedWell),
      all: command.allTests && !command.elsewhere,
      call: done.call ?? done.about,
      // The script in front of them did not fail: the row speaks of the tests.
      name:
        end.state === "failed" && command.failsAsTests && !command.tests ? THE_TESTS : command.name,
      afterChange: proof.changed,
      why: whyFailed(done),
    };
    proof.times += 1;
    if (tests.passed === false) {
      proof.failed = tests;
      proof.skippedThen = Math.min(proof.skippedThen ?? Infinity, tests.counts?.skipped ?? 0);
    } else if (tests.passed && ranAgain(tests, proof.failed)) proof.failed = undefined;
    proof.tests = tests;
    proof.since = command.changesAfterTests ? "step" : undefined;
    return;
  }
  if (command.effect === "canChange" || end.state === "cut") proof.since ??= "step";
  if (command.effect === "looks" || end.state !== "ok") return;
  // Of a build or a check behind a pipe nobody knows how it ended.
  const isSeen = command.endsAsAll && exitedWell;
  const isCheck = command.name.match(CHECKS) !== null;
  proof.ran = `${command.name}${isCheck && !isSeen ? ", result not seen" : ""}`;
}

function noteOpen(proof: Proof, names: readonly string[], step: DoneStep): void {
  for (const name of names) {
    if (step.end.state !== "cut") proof.notDone.delete(name);
    if (step.end.state === "failed") proof.notDone.set(name, { step, changedSince: false });
  }
}

function resultOf(
  { end, command }: DoneStep,
  output: string,
  exitedWell: boolean,
): Pick<TestRun, "passed" | "counts" | "failedFiles" | "isEmpty" | "isSeen"> {
  const all = readTestOutput(output);
  const { counts, failedFiles, isBroken, provesPass } =
    all.counts === undefined ? readTestOutput(`${output}\n${end.tail.join("\n")}`) : all;
  const isSeen = end.state === "ok" && command?.endShowsTests === true && exitedWell;
  const nothing = {
    passed: undefined,
    counts: undefined,
    failedFiles: 0,
    isEmpty: false,
    isSeen,
  };
  if (counts !== undefined && counts.failed > 0) return { ...nothing, passed: false, counts };
  if (failedFiles > 0 || isBroken) return { ...nothing, passed: false, failedFiles };
  const {
    endShowsTests = false,
    showsTests = false,
    testsLast = false,
    tests = false,
  } = command ?? {};
  if (end.state === "failed") {
    // No test failed, but the program did: too little was covered, or it broke off.
    if (counts === undefined || tests || (testsLast && endShowsTests))
      return { ...nothing, passed: false };
    // `npm test && npm run build`: the tests were over when the other one began.
    return endShowsTests ? { ...nothing, passed: true, counts } : nothing;
  }
  if (all.isEmpty) return { ...nothing, isEmpty: true };
  if (isSeen || (showsTests && provesPass)) return { ...nothing, passed: true, counts };
  return nothing;
}

/** Whether all that failed ran again: the same command, or all tests and no fewer than then. */
function ranAgain(tests: TestRun, failed: TestRun | undefined): boolean {
  if (failed === undefined || failed.call === tests.call) return true;
  if (!tests.all || tests.isSeen) return tests.all;
  const [now, then] = [tests.counts?.ran, failed.counts?.ran];
  return now !== undefined && then !== undefined && now >= then;
}

/** What command-words.ts calls a long command that runs tests. */
const THE_TESTS = "the tests";

/** `1 test fails`, `2 test files fail`. */
function fails(many: number, one: string): string {
  return `${plural(many, one)} ${many === 1 ? "fails" : "fail"}`;
}

export interface Tested {
  readonly text: string;
  readonly failed: boolean;
  /** The command, when it is this failure that the words are about. */
  readonly call?: string | undefined;
  /** Why it failed, when no number says it: goes behind the words as far as there is room. */
  readonly why?: string | undefined;
}

/** Of an output this short the last line is taken when none says why. */
const SHORT_OUTPUT_LINES = 5;

/** Words of a line that says itself that something is wrong. The last line of a server that was stopped says where it listens. */
const SAYS_WRONG =
  /\b(?:can(?:not|['’]t)|could(?: not|n['’]t)|not (?:found|a|an|in|allowed|permitted|supported|recognized|defined|exist)|no (?:such|module|space|rule)|does(?: not|n['’]t)|unable|denied|refused|rejected|forbidden|unauthorized|missing|invalid|illegal|unknown|unexpected|unsupported|unrecognized|expected|required|requires|must|already (?:exists|in use)|timed out|exceeded|too (?:many|few|long|large)|fatal|abort(?:ed|ing)?|conflict|usage)\b|\*{3}|^\W*error: /iu;
const SOUNDS_GOOD =
  /^\d|\b(?:0 \w+|copied|ready|done|succe\w+|restart|the expected|as expected|no (?:\w+ )?(?:errors?|problems?|conflicts?))\b/iu;

/** npm ends with where and what it ran, and the reason stands above. */
const NPM_ABOUT_ITSELF =
  /^\W*npm (?:error|ERR!)(?:\s*$|\s+(?:code|errno|path|workspace|location|command|cwd|syscall|signal|A complete log)\b)/u;

/** Why a command failed in the words of its output, without the name of the error: `Cannot find package 'left-pad'`. */
export function whyFailed({ kind, end }: DoneStep): string | undefined {
  if (end.state !== "failed" || end.result === "" || end.result === "without output")
    return undefined;
  if (kind !== "run") return end.result;
  if (NPM_ABOUT_ITSELF.test(end.result)) return undefined;
  const why = end.result
    .replace(
      /^[\s✖✗✘×●*>|-]*(?:npm (?:error|ERR!) (?:enoent |notarget )?)?(?:(?:Uncaught )?\w*(?:Error|error|ERROR)(?: ?\[\w+\]| [A-Z]+\d+)?: )?/u,
      "",
    )
    .trim();
  const isWhy =
    saysWhy(end.result) ||
    /^it (?:took|was|crashed)\b/u.test(why) ||
    ((end.lines ?? 0) <= SHORT_OUTPUT_LINES &&
      SAYS_WRONG.test(end.result) &&
      !SOUNDS_GOOD.test(why));
  // One word such as `error` is no reason.
  return isWhy && /\S\s+\S/u.test(why) ? why : undefined;
}

/** What the row says of the tests; undefined when there is nothing to test, or when nobody can know. */
export function testedWords(run: Run): Tested | undefined {
  const { tests, failed, since, ran, others } = run.proof;
  if (tests === undefined || (since === "change" && !tests.afterChange)) {
    if (!run.files.holdsCode || run.agentsAtWork || others) return undefined;
    return { text: ran === undefined ? "not tested" : `ran ${ran}`, failed: false };
  }
  const { counts, passed, name, call } = tests;
  const before =
    since === undefined ? "" : ` before the last ${since === "change" ? "change" : "step"}`;
  if (passed === undefined && failed !== undefined)
    return { text: `${failed.name} failed`, failed: true, call: failed.call };
  if (passed === undefined) {
    const words = tests.isEmpty
      ? "no tests found"
      : before === ""
        ? "tests ran, result not seen"
        : `tests ran${before}`;
    return { text: words, failed: false };
  }
  if (!passed) {
    const text =
      before !== "" && (counts !== undefined || name === THE_TESTS)
        ? `tests failed${before}`
        : counts === undefined
          ? tests.failedFiles > 0
            ? fails(tests.failedFiles, "test file")
            : `${name === THE_TESTS ? "tests" : name} failed${before}`
          : counts.ran === undefined
            ? fails(counts.failed, "test")
            : `tests fail: ${counts.failed} of ${counts.ran}`;
    const isNamed = before === "" && counts === undefined && tests.failedFiles === 0;
    return { text, failed: true, call, why: isNamed ? tests.why : undefined };
  }
  const rest = failed === undefined ? "" : ", not all ran again";
  if (counts === undefined) return { text: `${name} ended well${before}${rest}`, failed: false };
  // Who skips what fails gets no `tests pass`.
  const isMuchSkipped =
    counts.skipped > Math.min(run.proof.skippedThen ?? Infinity, counts.ran ?? Infinity);
  const skipped = isMuchSkipped ? `, ${count(counts.skipped)} skipped` : "";
  // Of a folder with several packages the end of the output can show the last one only: then the number that was read.
  const what =
    tests.all && tests.isSeen && !isMuchSkipped
      ? "tests"
      : counts.ran === undefined
        ? "some tests"
        : plural(counts.ran, "test");
  const verb = before !== "" ? "passed" : what === "1 test" ? "passes" : "pass";
  return { text: `${what} ${verb}${before}${skipped}${rest}`, failed: false };
}

/** The whole row when nothing was changed: `npm test failed · 2 of 14 tests`. */
export function failedTestsRow(run: Run): string | undefined {
  const { tests, since } = run.proof;
  if (tests?.passed !== false || since !== undefined) return undefined;
  const { counts, name, failedFiles } = tests;
  const many =
    counts === undefined
      ? failedFiles > 0
        ? ` · ${plural(failedFiles, "test file")}`
        : ""
      : counts.ran === undefined
        ? ` · ${plural(counts.failed, "test")}`
        : ` · ${counts.failed} of ${name === THE_TESTS ? counts.ran : plural(counts.ran, "test")}`;
  return `${commandAtStart(name)} failed${many}`;
}

/** `The tests`, `A Python script`; a command keeps its letters: `npm test`. */
export function commandAtStart(name: string): string {
  return /^(?:the|an?) /u.test(name) ? capital(name) : name;
}

/**
 * The row that stays, when the second look found something that is still open: no check mark, and no word that the tests
 * pass. How long it took and what was changed stays. Empty when nothing else stood there.
 */
export function besideStillOpen(row: string): string {
  const [first = "", ...more] = row.split("\n");
  const rest = first
    .replace(/^✓ /u, "")
    .replace(
      /(?:^| · )(?:(?:some |[\d,]+ )?tests? pass(?:es)?|[^·]+ ended well)(?:, [\d,]+ skipped)?(?:, not all ran again)?$/iu,
      "",
    );
  return [rest, ...more].filter((line) => line !== "").join("\n");
}
