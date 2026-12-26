/**
 * What test programs say at their end: how many tests failed, and of how many. Only the closing lines of the known programs
 * are read, and all of them are added up, because one command can run several programs or packages. A number anywhere else
 * in an output (`3 errors`) is no number of tests.
 */
export interface TestCounts {
  readonly failed: number;
  /** Tests that ran, without the skipped ones. Undefined when a program names only the failed ones. */
  readonly ran: number | undefined;
  readonly skipped: number;
}

export interface TestOutput {
  /** Undefined when no program says that any test ran. */
  readonly counts: TestCounts | undefined;
  /** Whole files of tests that failed, for example because they could not be loaded. */
  readonly failedFiles: number;
  /** Something else that the tests did not cause failed, and the numbers do not say it: `Errors  1 error`. */
  readonly isBroken: boolean;
  /** The output says that there were no tests. */
  readonly isEmpty: boolean;
  /** The output alone proves that all passed, also when nobody saw how the command ended. */
  readonly provesPass: boolean;
}

/** The numbers stand at the end, and a long output is not read a dozen times. */
const LONGEST = 500_000;

export function readTestOutput(output: string): TestOutput {
  const text = output
    .slice(-LONGEST)
    .replace(/\u001b\[[\d;]*m/gu, "")
    .replace(/\r/gu, "");
  const found = PROGRAMS.map(({ read, names }) => ({ names, counts: read(text) })).filter(
    (one): one is { names: boolean; counts: TestCounts } =>
      one.counts !== undefined && (one.counts.failed > 0 || one.counts.ran !== 0),
  );
  const counts = sum(found.map((one) => one.counts));
  const failedFiles = numbers(text, FILES_FAILED);
  const isBroken = /^[ \t]*Errors[ \t]+[1-9]\d* errors?\b/mu.test(text);
  return {
    counts,
    failedFiles,
    isBroken,
    isEmpty: counts === undefined && NO_TESTS.test(text),
    provesPass:
      counts?.failed === 0 &&
      failedFiles === 0 &&
      !isBroken &&
      found.every(({ names }) => names) &&
      !TROUBLE.test(text) &&
      // vitest and jest count the files that did not load in a line of their own.
      (!TESTS_LINE.test(text) || FILES_LINE.test(text)),
  };
}

const TESTS_LINE = /^(?:[^\n]{0,80}?[:|] )?[ \t]*Tests:?[ \t]+[^\n]*\bpassed\b/mu;
const FILES_LINE = /^[^\n]{0,80}?\bTest (?:Files|Suites:?)[ \t]/mu;
const FILES_FAILED = /^[^\n]{0,80}?\bTest (?:Files|Suites:?)[ \t]+[^\n]*?\b(\d+) failed\b/gmu;
const NO_TESTS =
  /\bno tests? (?:files? )?(?:found|ran|to run)\b|\bcollected 0 items\b|^Ran 0 tests\b|^\S tests 0$/imu;
/** Words of a failure that is not a test. With one of them the numbers alone prove nothing. */
const TROUBLE =
  /^(?:npm (?:ERR!|error)\b|FAIL\b|error(?:\[\w+\])?: |[ \t]*[1-9]\d* errors?\b|[ \t]*Failed(?: Tests| Suites)?[: ])|\bERR_PNPM|\bELIFECYCLE\b|BUILD FAIL(?:URE|ED)|could not compile|\btargets? failed\b|\brun failed\b|failed to (?:run|load|compile|collect)|occurred outside|not a part of any test|does not meet|\bthreshold\b|exit(?:ed with)? (?:code|status) [1-9]|\binterrupted\b|did not run|segmentation fault|core dumped|out of memory|\bfatal error\b|^(?:Killed|Aborted|Terminated)\b/imu;

interface Program {
  readonly read: (text: string) => TestCounts | undefined;
  /** It names failed tests also when there are none, or in the same line: seen without them, none failed. */
  readonly names: boolean;
}

const PROGRAMS: readonly Program[] = [
  // vitest `Tests  2 failed | 12 passed (14)`, jest `Tests:       2 failed, 12 passed, 14 total`.
  {
    names: true,
    read: lines(
      /^(?:[^\n]{0,80}?[:|] )?[ \t]*Tests:?[ \t]+([^\n]*\b(?:passed|failed)\b[^\n]*)$/gmu,
      ([, line]) =>
        counted(
          amount(/(\d+) failed/u, line!),
          amount(/(\d+) passed/u, line!),
          amount(/(\d+) skipped/u, line!),
        ),
    ),
  },
  // node: `# pass 12`, `# fail 2`, `# cancelled 0`; its other form begins with another sign.
  {
    names: true,
    read: (text) => {
      if (!/^\S pass \d+$/mu.test(text) || !/^\S fail \d+$/mu.test(text)) return undefined;
      const failed = numbers(text, /^\S fail (\d+)$/gmu) + numbers(text, /^\S cancelled (\d+)$/gmu);
      const skipped = numbers(text, /^\S skipped (\d+)$/gmu) + numbers(text, /^\S todo (\d+)$/gmu);
      return counted(failed, numbers(text, /^\S pass (\d+)$/gmu), skipped);
    },
  },
  // pytest: `==== 2 failed, 12 passed, 1 warning in 0.12s ====`.
  {
    names: true,
    read: lines(
      /^=*[ ]?(\d+ (?:failed|passed|skipped|errors?)\b[^\n]*) in [\d.]+s\b[^\n]*$/gmu,
      ([, line]) =>
        counted(
          amount(/(\d+) failed/u, line!) + amount(/(\d+) errors?/u, line!),
          amount(/(\d+) passed/u, line!),
          amount(/(\d+) skipped/u, line!),
        ),
    ),
  },
  // cargo: one line for each program that holds tests.
  {
    names: true,
    read: lines(
      /^test result: \w+\. (\d+) passed; (\d+) failed;(?: (\d+) ignored)?/gmu,
      ([, passed, failed, ignored]) =>
        counted(Number(failed), Number(passed), Number(ignored ?? 0)),
    ),
  },
  // Python's unittest: `Ran 14 tests in 0.001s`, then `OK` or `FAILED (failures=2, errors=1)`.
  {
    names: true,
    read: lines(/^Ran (\d+) tests? in [^\n]*\n+(?:OK|FAILED)\b([^\n]*)$/gmu, ([, ran, rest]) => {
      const failed = amount(/failures=(\d+)/u, rest!) + amount(/errors=(\d+)/u, rest!);
      const skipped = amount(/skipped=(\d+)/u, rest!);
      return { failed, ran: Math.max(failed, Number(ran) - skipped), skipped };
    }),
  },
  // rspec: `14 examples, 2 failures, 1 pending`.
  {
    names: true,
    read: lines(/^(\d+) examples?, (\d+) failures?\b(?:, (\d+) pending)?/gmu, (line) => {
      const [all, failed, skipped] = line.slice(1).map((it) => Number(it ?? 0));
      return { failed: failed!, ran: all! - skipped!, skipped: skipped! };
    }),
  },
  // phpunit: `OK (14 tests, 30 assertions)`, `Tests: 14, Assertions: 30, Errors: 1, Failures: 2.`
  {
    names: true,
    read: lines(
      /^(?:OK \((\d+) tests?, |Tests: (\d+), Assertions: )([^\n]*)$/gmu,
      ([, ok, all, rest]) => ({
        failed: amount(/Failures: (\d+)/u, rest!) + amount(/Errors: (\d+)/u, rest!),
        ran: Number(ok ?? all),
        skipped: 0,
      }),
    ),
  },
  // Maven: `Tests run: 14, Failures: 2, Errors: 0, Skipped: 0`; the lines with a time are parts of that.
  {
    names: true,
    read: lines(
      /Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)[ \t]*$/gmu,
      (line) => {
        const [all, failures, errors, skipped] = line.slice(1).map(Number);
        return { failed: failures! + errors!, ran: all! - skipped!, skipped: skipped! };
      },
    ),
  },
  // dotnet: `Failed!  - Failed:     2, Passed:    12, Skipped: 0, Total: 14`, one for each project.
  {
    names: true,
    read: lines(
      /^[ \t]*\w+! +- Failed: +(\d+), Passed: +(\d+), Skipped: +(\d+)/gmu,
      ([, failed, passed, skipped]) => counted(Number(failed), Number(passed), Number(skipped)),
    ),
  },
  // bun: ` 12 pass`, ` 2 fail`; it names the failed ones also when there are none.
  {
    names: true,
    read: (text) =>
      /^[ \t]*\d+ pass$/mu.test(text) && /^[ \t]*\d+ fail$/mu.test(text)
        ? counted(
            numbers(text, /^[ \t]*(\d+) fail$/gmu),
            numbers(text, /^[ \t]*(\d+) pass$/gmu),
            numbers(text, /^[ \t]*(\d+) skip$/gmu),
          )
        : undefined,
  },
  // mocha `12 passing (20ms)`, playwright `12 passed (3.1s)`, ava `12 tests passed`: the failed ones only when there are some.
  {
    names: false,
    read: (text) => {
      const end = String.raw`(?: \([\d.]+\w+\))?$`;
      const passed = new RegExp(
        String.raw`^[ \t]*(\d+) (?:tests? )?(?:passing|passed)${end}`,
        "gmu",
      );
      const failed = new RegExp(
        String.raw`^[ \t]*(\d+) (?:tests? )?(?:failing|failed)${end}`,
        "gmu",
      );
      const [good, bad] = [numbers(text, passed), numbers(text, failed)];
      if (good + bad === 0) return undefined;
      // Nobody knows whether the others are not named or not there.
      return { failed: bad, ran: good === 0 ? undefined : good + bad, skipped: 0 };
    },
  },
  // go: `ok  shop/cart 0.01s`, `--- FAIL: TestTotal (0.00s)`; nobody says how many ran.
  {
    names: false,
    read: (text) => {
      const failed = [...text.matchAll(/^--- FAIL: /gmu)].length;
      const isGood = /^ok +\t?\S+\s+(?:[\d.]+s|\(cached\))/mu.test(text);
      if (failed > 0) return { failed, ran: undefined, skipped: 0 };
      return isGood && !/^FAIL\b/mu.test(text)
        ? { failed: 0, ran: undefined, skipped: 0 }
        : undefined;
    },
  },
];

function counted(failed: number, passed: number, skipped: number): TestCounts {
  return { failed, ran: failed + passed, skipped };
}

function sum(found: readonly TestCounts[]): TestCounts | undefined {
  if (found.length === 0) return undefined;
  return found.reduce((one, other) => ({
    failed: one.failed + other.failed,
    ran: one.ran === undefined || other.ran === undefined ? undefined : one.ran + other.ran,
    skipped: one.skipped + other.skipped,
  }));
}

/** Reads every closing line of a program. */
function lines(
  line: RegExp,
  read: (found: RegExpMatchArray) => TestCounts,
): (text: string) => TestCounts | undefined {
  return (text) => sum([...text.matchAll(line)].map(read));
}

function amount(shape: RegExp, text: string): number {
  return Number(shape.exec(text)?.[1] ?? 0);
}

function numbers(text: string, line: RegExp): number {
  return [...text.matchAll(line)].reduce((all, [, one]) => all + Number(one), 0);
}
