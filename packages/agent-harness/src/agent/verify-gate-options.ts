/**
 * The runner options the strict verify gate (`verify-gate.ts`) knows when it reads a compound line word by word.
 *
 * An option is here when it chooses which tests run, or changes what is printed, and never decides whether a failure
 * counts. One that loads other code or other settings (`pytest -c`, `-p plugin`), skips the run (`--collect-only`,
 * `make -n`, `cargo test --no-run`) or runs another program (`go test -exec`) is not, so the line is no check.
 */
export interface RunnerOptions {
  /** Options without a value. */
  readonly flags: readonly string[];
  /** Short options that may stand in one word: `-xvs`. */
  readonly letters?: Accepts;
  /** Options with a value (`--tb=short`, `--maxfail 2`, `-n4`), and what the value may be. */
  readonly values?: ReadonlyMap<string, Accepts>;
}

/** Whether an option may have this value. */
type Accepts = (value: string) => boolean;
const like =
  (shape: RegExp): Accepts =>
  (value) =>
    shape.test(value);
/** One of some words. */
const among =
  (...words: readonly string[]): Accepts =>
  (value) =>
    words.includes(value);

const NUMBER = like(/^\d+$/u);
const NAME = like(/^[\w.@/:-]+$/u);
/** A test selection such as `"a and not (b or c)"`: words, never something a shell or a runner would run. */
const SELECTION = like(/^[\w .()[\]|^$*+?:,=/@#'-]+$/u);

export const PYTEST_OPTIONS: RunnerOptions = {
  flags: [
    "--quiet",
    "--verbose",
    "--exitfirst",
    "--showlocals",
    "--no-header",
    "--no-summary",
    "--disable-warnings",
    "--disable-pytest-warnings",
    "--lf",
    "--last-failed",
    "--ff",
    "--failed-first",
    "--nf",
    "--new-first",
    "--sw",
    "--stepwise",
    "--strict",
    "--strict-markers",
    "--strict-config",
    "--full-trace",
    "--cov",
    "--no-cov",
  ],
  letters: like(/^-(?:[qvxsl]+|r[A-Za-z]+)$/u),
  values: new Map([
    ["-k", SELECTION],
    ["-m", SELECTION],
    ["-n", like(/^(?:\d+|auto|logical)$/u)],
    ["--numprocesses", like(/^(?:\d+|auto|logical)$/u)],
    ["--dist", like(/^[a-z]+$/u)],
    ["--tb", among("auto", "long", "short", "line", "native", "no")],
    ["--maxfail", NUMBER],
    ["--durations", NUMBER],
    ["--verbosity", like(/^-?\d+$/u)],
    ["--timeout", NUMBER],
    ["--color", among("yes", "no", "auto")],
    ["--capture", among("no", "sys", "fd", "tee-sys")],
    ["--show-capture", like(/^[a-z]+$/u)],
    ["--import-mode", among("prepend", "append", "importlib")],
    ["-p", like(/^no:[\w.-]+$/u)],
    ["-W", like(/^[\w.:]+$/u)],
    ["--deselect", SELECTION],
    ["--ignore", NAME],
    ["--cov", NAME],
    ["--cov-report", NAME],
  ]),
};

export const UNITTEST_OPTIONS: RunnerOptions = {
  flags: ["--verbose", "--quiet", "--failfast", "--buffer", "--catch", "--locals"],
  letters: like(/^-[vqfbc]+$/u),
  values: new Map([["-k", like(/^[\w.*]+$/u)]]),
};

export const UNITTEST_DISCOVER_OPTIONS: RunnerOptions = {
  flags: UNITTEST_OPTIONS.flags,
  letters: UNITTEST_OPTIONS.letters!,
  values: new Map([
    ["-k", like(/^[\w.*]+$/u)],
    ["-p", like(/^[\w.*?-]+$/u)],
    ["--pattern", like(/^[\w.*?-]+$/u)],
  ]),
};

export const CARGO_OPTIONS: RunnerOptions = {
  flags: [
    "--quiet",
    "--verbose",
    "--release",
    "-r",
    "--workspace",
    "--all",
    "--all-features",
    "--all-targets",
    "--no-default-features",
    "--lib",
    "--bins",
    "--tests",
    "--examples",
    "--doc",
    "--no-fail-fast",
    "--locked",
    "--offline",
    "--frozen",
  ],
  letters: like(/^-(?:q|v+)$/u),
  values: new Map([
    ["-p", NAME],
    ["--package", NAME],
    ["--test", NAME],
    ["--bin", NAME],
    ["--example", NAME],
    ["-F", like(/^[\w,/ -]+$/u)],
    ["--features", like(/^[\w,/ -]+$/u)],
    ["-j", NUMBER],
    ["--jobs", NUMBER],
    ["--profile", NAME],
    ["--color", among("always", "never", "auto")],
  ]),
};

/** What may follow `cargo test ... --`. */
export const CARGO_TEST_BINARY_OPTIONS: RunnerOptions = {
  flags: [
    "--nocapture",
    "--no-capture",
    "--show-output",
    "--exact",
    "--ignored",
    "--include-ignored",
    "--quiet",
  ],
  letters: like(/^-q$/u),
  values: new Map([
    ["--test-threads", NUMBER],
    ["--skip", NAME],
  ]),
};

export const GO_OPTIONS: RunnerOptions = {
  flags: ["-v", "-race", "-short", "-failfast", "-cover", "-a"],
  values: new Map([
    ["-count", like(/^[1-9]\d*$/u)],
    ["-run", SELECTION],
    ["-skip", SELECTION],
    ["-timeout", like(/^[\dhms.]+$/u)],
    ["-p", NUMBER],
    ["-parallel", NUMBER],
    ["-cpu", like(/^[\d,]+$/u)],
    ["-tags", like(/^[\w,]+$/u)],
    ["-covermode", like(/^[a-z]+$/u)],
    ["-shuffle", like(/^(?:on|off|\d+)$/u)],
    ["-vet", like(/^[a-z,]+$/u)],
  ]),
};

export const VITEST_OPTIONS: RunnerOptions = {
  flags: ["--run", "--silent", "--no-color", "--no-coverage", "--coverage", "--bail"],
  values: new Map([
    ["--reporter", like(/^[\w-]+$/u)],
    ["-t", SELECTION],
    ["--testNamePattern", SELECTION],
    ["--project", NAME],
    ["--testTimeout", NUMBER],
    ["--maxWorkers", NUMBER],
    ["--pool", like(/^[a-zA-Z]+$/u)],
  ]),
};

export const JEST_OPTIONS: RunnerOptions = {
  flags: [
    "--ci",
    "--silent",
    "--runInBand",
    "-i",
    "--verbose",
    "--coverage",
    "--no-coverage",
    "--watchAll=false",
    "--forceExit",
    "--detectOpenHandles",
    "--colors",
  ],
  values: new Map([
    ["-t", SELECTION],
    ["--testNamePattern", SELECTION],
    ["--testPathPattern", SELECTION],
    ["--maxWorkers", like(/^[\w%]+$/u)],
    ["-w", like(/^[\w%]+$/u)],
    ["--testTimeout", NUMBER],
  ]),
};

/** Names whose value cannot change which program runs, how the shell starts, or whether a failure counts. */
export const PLAIN_ENVIRONMENT: ReadonlySet<string> = new Set([
  "NODE_ENV",
  "FORCE_COLOR",
  "CARGO_TERM_COLOR",
  "PYTHONWARNINGS",
  "DJANGO_SETTINGS_MODULE",
  "OMP_NUM_THREADS",
  "MPLBACKEND",
  "GOMAXPROCS",
  "CGO_ENABLED",
  "RUST_LOG",
  "COLUMNS",
]);

/**
 * Whether every word is an option of `options` or a word `other` accepts. A value that does not match refuses, and so
 * does an option this does not know.
 */
export function optionsKnown(
  words: readonly string[],
  options: RunnerOptions,
  other: (word: string) => boolean,
): boolean {
  const values = options.values ?? new Map<string, Accepts>();
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (!word.startsWith("-") || word === "-") {
      if (!other(word)) return false;
      continue;
    }
    if (options.flags.includes(word) || options.letters?.(word) === true) continue;
    const equals = word.indexOf("=");
    if (equals > 0) {
      if (values.get(word.slice(0, equals))?.(word.slice(equals + 1)) !== true) return false;
      continue;
    }
    const accepts = values.get(word);
    if (accepts !== undefined) {
      index += 1;
      if (!accepts(words[index] ?? "")) return false;
      continue;
    }
    // `-n4`, `-kname`: the value of a one-letter option in the same word.
    if (word.startsWith("--") || values.get(word.slice(0, 2))?.(word.slice(2)) !== true)
      return false;
  }
  return true;
}
