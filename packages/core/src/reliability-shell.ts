/**
 * What a shell command line does, as far as the reliability guard has to know: which of its parts checks the work (a test,
 * a build, a type check, a lint), which changes files, and whether its exit code can be trusted. It reads the text only;
 * nothing is run and no file is looked at. A line it cannot read is an ordinary program, never a failed check.
 */

/** Longest command text that is looked at. A longer one is an ordinary program. */
const MAX_COMMAND_CHARS = 8_000;

export type ShellStep =
  /** A test, build, type check or lint. `family` is the runner, so a later pass of the same runner answers a failure. */
  | { readonly kind: "check"; readonly family: string }
  /** Writes a file. `paths` are the words that can name it. */
  | { readonly kind: "change"; readonly paths: readonly string[] }
  /** Only looks, prints, waits or sets something up: it proves nothing about a change. */
  | { readonly kind: "idle" }
  /** Runs something else. Its success shows that the thing runs. */
  | { readonly kind: "program" };

export interface ShellPlan {
  readonly steps: readonly ShellStep[];
  /** Position in `steps` of the last check, or -1. */
  readonly lastCheck: number;
  /** The exit code may belong to something behind the last check, as in `pytest | tail` or `pytest || true`. */
  readonly masked: boolean;
}

interface Segment {
  readonly words: string[];
  readonly writes: string[];
  /** The operator behind the segment; empty at the end of the line. */
  next: "" | "&&" | "||" | ";" | "|";
}

const NOTHING: ShellPlan = { steps: [], lastCheck: -1, masked: false };

/** Takes the bodies of here-documents out, line by line: they are data, not commands. */
function withoutHeredocs(command: string): string {
  if (!command.includes("<<")) return command;
  const kept: string[] = [];
  let end: string | undefined;
  for (const line of command.split("\n")) {
    if (end !== undefined) {
      if (line.trim() === end) end = undefined;
      continue;
    }
    const start = /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/u.exec(line);
    kept.push(start === null ? line : line.replace(start[0], " "));
    if (start !== null) end = start[2];
  }
  return kept.join("\n");
}

function segmentsOf(command: string): Segment[] {
  const text = withoutHeredocs(command);
  const segments: Segment[] = [];
  let current: Segment = { words: [], writes: [], next: "" };
  let word = "";
  let inWord = false;
  let writing = false;
  const endWord = (): void => {
    if (inWord) (writing ? current.writes : current.words).push(word);
    if (inWord) writing = false;
    word = "";
    inWord = false;
  };
  const endSegment = (next: Segment["next"]): void => {
    endWord();
    writing = false;
    if (current.words.length === 0 && current.writes.length === 0) return;
    current.next = next;
    segments.push(current);
    current = { words: [], writes: [], next: "" };
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\\") {
      if (text[index + 1] === "\n") endWord();
      else {
        word += text[index + 1] ?? "";
        inWord = true;
      }
      index += 1;
    } else if (char === "'" || char === '"') {
      inWord = true;
      for (index += 1; index < text.length && text[index] !== char; index += 1) {
        if (char === '"' && text[index] === "\\") index += 1;
        word += text[index] ?? "";
      }
    } else if (char === "$" && text[index + 1] === "(") {
      // A command substitution belongs to its word.
      let depth = 0;
      inWord = true;
      for (; index < text.length; index += 1) {
        word += text[index]!;
        if (text[index] === "(") depth += 1;
        else if (text[index] === ")" && (depth -= 1) === 0) break;
      }
    } else if (char === "#" && !inWord) {
      while (index + 1 < text.length && text[index + 1] !== "\n") index += 1;
    } else if (char === ">") {
      if (/^\d+$/u.test(word)) {
        word = "";
        inWord = false;
      }
      endWord();
      if (text[index + 1] === ">") index += 1;
      if (text[index + 1] === "&") {
        // `2>&1` joins two streams and writes no file.
        index += 1;
        while (/[\d-]/u.test(text[index + 1] ?? "")) index += 1;
      } else writing = true;
    } else if (char === "&" && text[index + 1] === ">") {
      endWord();
    } else if (char === "&" || char === "|") {
      const doubled = text[index + 1] === char;
      endSegment(doubled ? (char === "&" ? "&&" : "||") : char === "|" ? "|" : ";");
      if (doubled || (char === "|" && text[index + 1] === "&")) index += 1;
    } else if (char === ";" || char === "\n") endSegment(";");
    else if (char === " " || char === "\t" || char === "\r" || char === "(" || char === ")")
      endWord();
    else {
      word += char;
      inWord = true;
    }
  }
  endSegment("");
  return segments;
}

const names = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const SHELLS = names("sh bash zsh dash ksh");
const WRAPPERS = names(
  "env time nohup sudo command exec nice stdbuf xvfb-run then do else if while !",
);
const RUN_THROUGH = names("uv poetry pipenv hatch rye pdm bundle");
const PACKAGE_MANAGERS = names("npm pnpm yarn bun");
const PACKAGE_RUNNERS = names("npx bunx pnpx");
const PACKAGE_VALUE_FLAGS = names("--filter -F --prefix -C --dir --cwd --workspace");
/** Programs that are a check whatever their arguments are. */
const CHECKERS = names(
  "pytest py.test vitest jest mocha ava tox nox unittest rspec phpunit ctest bats " +
    "tsc vue-tsc eslint biome ruff mypy pyright flake8 pylint shellcheck golangci-lint rubocop hadolint yamllint ansible-lint " +
    "ninja webpack rollup gcc g++ clang clang++ cc c++ javac rustc swiftc py_compile compileall",
);
/** Programs that are a check with one of these words. */
const CHECKING_WORDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["go", names("test build vet")],
  ["cargo", names("test nextest build check clippy")],
  ["dotnet", names("test build")],
  ["deno", names("test check lint")],
  ["mix", names("test compile")],
  ["swift", names("test build")],
  ["bazel", names("test build")],
  ["mvn", names("test verify package compile install")],
  ["mvnw", names("test verify package compile install")],
  ["gradle", names("test check build assemble")],
  ["gradlew", names("test check build assemble")],
  ["terraform", names("validate plan")],
  ["helm", names("lint template")],
  ["docker", names("build")],
  ["playwright", names("test")],
  ["cypress", names("run")],
  ["vite", names("build")],
  ["next", names("build lint")],
  ["cmake", names("--build")],
  ["node", names("--test --check")],
  ["ansible-playbook", names("--check --syntax-check")],
  ["prettier", names("--check -c")],
  ["black", names("--check")],
  ["nginx", names("-t")],
  ["php", names("-l")],
  ["ruby", names("-c")],
  ["bash", names("-n")],
  ["sh", names("-n")],
]);
const BUILD_TOOLS = names("make gmake just");
const BUILD_TOOL_SETUP = /^(?:clean|install|uninstall|help|deps|dev|run|start|serve)$/u;
const IDLE = names(
  "ls pwd cat head tail echo printf which type env whoami id date uname stat wc file tree cd pushd popd grep egrep fgrep rg ag " +
    "find fd sed awk less more diff cmp sort uniq cut tr jq yq xxd od basename dirname realpath readlink du df ps top sleep wait " +
    "mkdir rmdir touch chmod chown ln rm export set unset source . true false : test [ kill pkill git gh pip pip3 apt apt-get brew " +
    "apk yum dnf fi done esac",
);
const FILE_WRITERS = names("tee mv cp truncate dd install");
const SCRIPT_CHECK =
  /(?:^|[:_.-])(?:tests?|spec|e2e|unit|build|compile|bundle|type-?check|types|tsc|lint|check|verify|validate)(?:$|[:_.-])/u;
const PACKAGE_SETUP =
  /^(?:install|i|ci|add|remove|rm|uninstall|update|upgrade|init|link|config|info|view|ls|list|why|outdated|publish|pack|version|cache|store)$/u;

const baseName = (word: string): string => word.slice(word.lastIndexOf("/") + 1);
const flagless = (words: readonly string[]): string[] =>
  words.filter((word) => !word.startsWith("-") && !word.startsWith("+"));

/** The program a line really starts: without variables set in front of it, `timeout 60`, `npx`, `uv run`, `python -m`. */
function unwrapped(words: readonly string[]): readonly string[] {
  let rest = words;
  for (let round = 0; round < 8 && rest.length > 0; round += 1) {
    const program = baseName(rest[0]!);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(rest[0]!) || WRAPPERS.has(program)) rest = rest.slice(1);
    else if (program === "timeout" || program === "gtimeout") {
      const duration = rest.findIndex(
        (word, index) =>
          index > 0 && /^\d+(?:\.\d+)?[smhd]?$/u.test(word) && !/^-[ks]$/u.test(rest[index - 1]!),
      );
      rest = duration < 0 ? [] : rest.slice(duration + 1);
    } else if (PACKAGE_RUNNERS.has(program)) {
      const start = rest.findIndex((word, index) => index > 0 && !word.startsWith("-"));
      rest = start < 0 ? [] : rest.slice(start);
    } else if (
      (RUN_THROUGH.has(program) && rest[1] === "run") ||
      (program === "bundle" && rest[1] === "exec")
    )
      rest = rest.slice(2);
    else if (/^python[\d.]*$/u.test(program) && rest[1] === "-m") rest = rest.slice(2);
    else break;
  }
  return rest;
}

function packageStep(words: readonly string[]): ShellStep {
  const named: string[] = [];
  for (let index = 1; index < words.length && words[index] !== "--"; index += 1) {
    const word = words[index]!;
    if (PACKAGE_VALUE_FLAGS.has(word)) index += 1;
    else if (!word.startsWith("-")) {
      if (named.length === 0 && (word === "exec" || word === "dlx" || word === "x"))
        return stepOf(
          words.slice(index + 1).filter((next) => next !== "--"),
          [],
        );
      named.push(word);
    }
  }
  const first = named[0];
  if (first === undefined || PACKAGE_SETUP.test(first)) return { kind: "idle" };
  const script =
    first === "run" || first === "run-script" ? named[1] : first === "t" ? "test" : first;
  if (script === undefined) return { kind: "idle" };
  return SCRIPT_CHECK.test(script)
    ? { kind: "check", family: `script:${script.split(":")[0]}` }
    : { kind: "program" };
}

function stepOf(raw: readonly string[], writes: readonly string[]): ShellStep {
  const words = unwrapped(raw);
  const program = baseName(words[0] ?? "");
  const written = writes.filter(
    (path) => path !== "/dev/null" && !/^\/(?:private\/)?tmp\//u.test(path),
  );
  const edits =
    FILE_WRITERS.has(program) ||
    ((program === "sed" || program === "perl") &&
      words.some((word) => /^-[a-zA-Z]*i/u.test(word) || word === "--in-place")) ||
    program === "patch" ||
    (program === "git" && /^(?:apply|am)$/u.test(flagless(words.slice(1))[0] ?? ""));
  // A log file named behind a test run is output of the run, not work that needs a check of its own.
  const check = checkFamily(program, words);
  if (check !== undefined) return check;
  if (edits || written.length > 0) {
    const patched = program === "patch" || program === "git";
    return {
      kind: "change",
      paths: patched
        ? ["patch.diff-target"]
        : [...written, ...(edits ? flagless(words.slice(1)) : [])],
    };
  }
  return program === "" || IDLE.has(program) ? { kind: "idle" } : { kind: "program" };
}

function checkFamily(program: string, words: readonly string[]): ShellStep | undefined {
  if (words.some((word, index) => index > 0 && /^(?:--version|--help|-h|-V)$/u.test(word)))
    return { kind: "idle" };
  if (PACKAGE_MANAGERS.has(program)) return packageStep(words);
  if (CHECKERS.has(program)) return { kind: "check", family: program };
  if (BUILD_TOOLS.has(program)) {
    const target = flagless(words.slice(1)).find((word) => !word.includes("=")) ?? "";
    return BUILD_TOOL_SETUP.test(target)
      ? { kind: "program" }
      : { kind: "check", family: `make:${target}` };
  }
  const checking = CHECKING_WORDS.get(program);
  // A flag counts only in front of the script's own arguments; a word counts as the first one that is not a flag.
  const found =
    checking === undefined ? undefined : words.slice(1, 4).find((word) => checking.has(word));
  return found === undefined ? undefined : { kind: "check", family: `${program}:${found}` };
}

/** Reads a command line into its steps. */
export function readShellCommand(command: string, depth = 0): ShellPlan {
  if (command.length > MAX_COMMAND_CHARS)
    return { steps: [{ kind: "program" }], lastCheck: -1, masked: false };
  const steps: ShellStep[] = [];
  const operators: Segment["next"][] = [];
  let pipefail = false;
  let stopsOnError = false;
  let innerMasked = false;
  for (const segment of segmentsOf(command)) {
    const words = unwrapped(segment.words);
    if (words[0] === "set") {
      if (words.includes("pipefail")) pipefail = true;
      if (words.some((word) => /^-[a-z]*e/u.test(word))) stopsOnError = true;
    }
    const flag = SHELLS.has(baseName(words[0] ?? ""))
      ? words.findIndex((word) => /^-[a-z]*c$/u.test(word))
      : -1;
    const script = flag < 0 ? undefined : words[flag + 1];
    if (script !== undefined && depth < 2) {
      const inner = readShellCommand(script, depth + 1);
      if (inner.masked) innerMasked = true;
      for (const step of inner.steps) {
        steps.push(step);
        operators.push("&&");
      }
      if (inner.steps.length > 0) operators[operators.length - 1] = segment.next;
      continue;
    }
    steps.push(stepOf(segment.words, segment.writes));
    operators.push(segment.next);
  }
  if (steps.length === 0) return NOTHING;
  const lastCheck = steps.map((step) => step.kind).lastIndexOf("check");
  const behind = lastCheck < 0 ? [] : operators.slice(lastCheck, -1);
  const masked =
    innerMasked ||
    behind.some(
      (next) => next === "||" || (next === "|" && !pipefail) || (next === ";" && !stopsOnError),
    );
  return { steps, lastCheck, masked: lastCheck >= 0 && masked };
}

/**
 * One command line for all spellings that run the same thing: spaces do not count, nor does what only shortens or hides
 * the output (`2>&1`, `| tail -50`, `|| true`, `; echo $?`).
 */
export function sameCommandText(command: string): string {
  if (command.length > MAX_COMMAND_CHARS) return command;
  let text = command.trim().replace(/\s+/gu, " ");
  for (;;) {
    const shorter = text
      .replace(/ ?2>&1$/u, "")
      .replace(/ ?\| ?(?:tail|head|cat)(?: -{0,2}[A-Za-z0-9=]+)*$/u, "")
      .replace(/ ?(?:\|\||;) ?(?:true|:)$/u, "")
      .replace(/ ?; ?echo [^;|&]*\$\?[^;|&]*$/u, "");
    if (shorter === text) return text;
    text = shorter;
  }
}
