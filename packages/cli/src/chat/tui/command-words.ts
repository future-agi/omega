/**
 * A command of the shell in words, for the rows that a person reads while Omega works and after it: a short one stands as it
 * was typed, a script, a here-document or a long line is named by what it is. The code itself is in the list of steps.
 */
import { cells, oneLine } from "./step-words.js";

export interface CommandWords {
  /** Behind "Running" and "ran": `npm run build`, `a Python script`, `npm ci, npm run build and 2 more commands`. */
  readonly name: string;
  /** `name` is the command as it was typed. */
  readonly typed: boolean;
  /** A short command as it was typed, with its options: for what did not run, because the person may type it. */
  readonly line?: string | undefined;
  /** `name` is only its kind or a part of it: several of these say less than their number. */
  readonly vague: boolean;
  /** It only shows something, `git diff --stat`: "looking at the changes". */
  readonly looksAt?: string | undefined;
  /** Its work is to run tests. */
  readonly tests: boolean;
  /** Nothing behind the test program narrows it down to some of them. */
  readonly allTests: boolean;
  /** How the command ended is how the tests ended: nothing behind them can hide it. */
  readonly endsAsTests: boolean;
  /** One of its commands runs tests, perhaps beside others: `npm run lint && npm test`. */
  readonly testsToo: boolean;
  /** All that its one test command prints at the end is there: no `grep` chooses the lines, and no other tests hide it. */
  readonly showsTests: boolean;
  /** When it ended well, each of its commands did: they are joined by nothing but `&&`. */
  readonly endsAsAll: boolean;
  /** Its last command runs tests: nothing behind them changes a file. */
  readonly testsLast: boolean;
  /** It goes to another folder first. */
  readonly elsewhere: boolean;
  /** `looks`: it only shows or records something. `runs`: it leaves the files of the work as they are. */
  readonly effect: "looks" | "runs" | "canChange";
}

/** A command up to this long stands as it is. */
const SHORT_CELLS = 60;
/** So many programs of a long line are named. */
const NAMED = 2;

const SCRIPTS: readonly (readonly [program: RegExp, what: string])[] = [
  [/^(?:python|py|pypy)[\d.]*$/u, "a Python script"],
  [/^(?:node|nodejs)$/u, "a Node.js script"],
  [/^(?:tsx|ts-node)$/u, "a TypeScript script"],
  [/^deno$/u, "a Deno script"],
  [/^bun$/u, "a Bun script"],
  [/^ruby$/u, "a Ruby script"],
  [/^perl$/u, "a Perl script"],
  [/^php$/u, "a PHP script"],
  [/^lua[\d.]*$/u, "a Lua script"],
  [/^Rscript$/u, "an R script"],
  [/^(?:ba|z|da|fi|k)?sh$/u, "a shell script"],
  [/^osascript$/u, "an AppleScript"],
  [/^(?:powershell|pwsh)(?:\.exe)?$/iu, "a PowerShell script"],
  [/^(?:psql|mysql|mariadb|sqlite3|duckdb)$/u, "a database query"],
];
/** The options behind which these programs take code. */
const CODE_OPTION = /^(?:-[a-zA-Z]*[ceEr]|-p|-pe|-ne|--eval|--print|--command|-Command)$/u;
/** Their value stands behind them, so it is not the file that is run. */
const VALUE_OPTION =
  /^(?:-X|-W|-I|-C|-r|--require|--import|--loader|--experimental-loader|--env-file|--input-type|--allow-\w+)$/u;
const HERE_DOCUMENT = /<<-?\s*(["']?)([A-Za-z_]\w*)\1/u;
const CONTROL_WORD = /^(?:for|while|until|if|case|function|select|\{|\()/u;
/** Behind a pipe these only choose what is seen of the output. */
const FILTERS =
  /^(?:tail|head|grep|egrep|rg|sed|awk|cat|tee|less|more|sort|uniq|wc|cut|tr|column|jq)$/u;
const BEFORE_THE_WORK = /^(?:cd|pushd|popd|set|export|source|\.|true|mkdir|unset|ulimit)$/u;
const PACKAGE_MANAGER = /^(?:npm|pnpm|yarn|bun)$/u;
/** One command that goes on after a failure: of several packages a `tail` shows only the last ones. */
const SEVERAL_RUNS =
  /\s(?:--workspaces|-ws|-r|--recursive|--no-fail-fast|--no-bail|--keep-going)(?=\s|$)|\b(?:turbo|nx|lerna)\b/u;
/** Their next word is a value, not the command. */
const OPTION_WITH_VALUE = /^(?:-w|-C|-F|--workspace|--filter|--prefix|--dir|--cwd)$/u;
const TEST_PROGRAM =
  /^(?:vitest|jest|mocha|ava|pytest|py\.test|nosetests|tox|nox|rspec|phpunit|ctest|bats|karma)$/u;
const TEST_BEHIND =
  /^(?:go|cargo|dotnet|swift|mix|gradle|gradlew|mvn|mvnw|make|deno|bun|playwright|flutter|dart|sbt|zig)$/u;

export function commandWords(command: string): CommandWords {
  const line = oneLine(command);
  if (/^[a-z]:\\/iu.test(line)) return commandWords(command.replaceAll("\\", "/"));
  const as = (name: string, more: Partial<CommandWords> = {}): CommandWords => ({
    name,
    typed: false,
    vague: more.typed !== true,
    tests: false,
    allTests: false,
    endsAsTests: false,
    testsToo: false,
    showsTests: false,
    endsAsAll: false,
    testsLast: false,
    elsewhere: false,
    effect: "canChange",
    ...more,
  });
  if (line === "") return as("a command");
  const parts = partsOf(command.trim());
  const script = scriptIn(command, parts);
  if (script !== undefined) return typeof script === "string" ? as(script) : script;
  if (parts === undefined)
    return cells(line) <= SHORT_CELLS ? as(line, { typed: true, line }) : as("a long command");

  const work = parts.filter(
    ({ words, piped }) =>
      words.length > 0 &&
      !BEFORE_THE_WORK.test(words[0]!) &&
      !(piped && FILTERS.test(baseName(words[0]!))),
  );
  const tests = work.length > 0 && work.every(({ words }) => runsTests(words));
  const allTests = work.some(({ words }) => runsTests(words) && runsAllTests(words));
  const last = parts.at(-1);
  const endsAsTests =
    tests && last === work.at(-1) && parts.every(({ joined }) => joined === "" || joined === "&&");
  const short = cells(line) <= SHORT_CELLS && !command.trim().includes("\n");
  const about = {
    line: short ? line : undefined,
    allTests,
    testsToo: work.some(({ words }) => runsTests(words)),
    showsTests:
      work.filter(({ words }) => runsTests(words)).length === 1 &&
      parts.every(
        ({ words, piped }) => !piped || /^(?:tail|cat|tee)$/u.test(baseName(words[0]!)),
      ) &&
      !(SEVERAL_RUNS.test(line) && parts.some(({ piped }) => piped)),
    endsAsAll: parts.every(({ joined }) => joined === "" || joined === "&&"),
    testsLast: work.length > 0 && runsTests(work.at(-1)!.words),
    elsewhere: parts.some(({ words }) => /^(?:cd|pushd)$/u.test(words[0]!)),
    effect: effectOf(line, parts),
  };
  if (parts.some(({ words }) => CONTROL_WORD.test(words[0] ?? "")))
    return as("a shell script", { testsToo: about.testsToo });
  const looks = new Set(work.map(({ words }) => shows(words)));
  const [looksAt] = looks.size === 1 ? looks : [undefined];
  const isPlainLine =
    !/(?:^|\s)[A-Za-z_]\w*=/u.test(line) &&
    parts.every(({ words }) => words.slice(1).every((word) => !word.startsWith("-")));
  if (short && isPlainLine) return as(line, { ...about, typed: true, tests, endsAsTests, looksAt });
  if (tests) return as("the tests", { ...about, tests, endsAsTests, vague: !short });
  if (short && work.length > 0)
    return as([...new Set(work.map(({ words }) => withoutOptions(words)))].join(" and "), {
      ...about,
      vague: false,
      looksAt,
    });
  const names = [...new Set(work.map(({ words }) => headOfCommand(words)))].filter(
    (name): name is string => name !== undefined,
  );
  if (names.length === 0) return as("a long command", about);
  if (names.length <= NAMED) return as(names.join(" and "), about);
  const more = names.length - NAMED;
  return as(
    `${names.slice(0, NAMED).join(", ")} and ${more} more command${more === 1 ? "" : "s"}`,
    about,
  );
}

/** Code for a program, in the line itself or in a document behind it. */
function scriptIn(
  command: string,
  parts: readonly Part[] | undefined,
): CommandWords | string | undefined {
  const here = HERE_DOCUMENT.exec(command);
  if (here !== null) return hereDocument(command, here);
  for (const { words } of parts ?? []) {
    const program = baseName(words[0] ?? "");
    const what = scriptOf(program);
    if (what === undefined) continue;
    const code = codeIn(program, words);
    if (code === undefined) continue;
    // `bash -lc "npm test"` only wraps an ordinary command.
    if (what === "a shell script" && code !== "" && parts?.length === 1 && !code.includes("\n"))
      return commandWords(code);
    return what;
  }
  return undefined;
}

function hereDocument(command: string, here: RegExpExecArray): CommandWords | string {
  const front = command.slice(0, here.index);
  const [firstLine = ""] = command.slice(here.index + here[0].length).split("\n");
  // What takes the document, or what stands behind it in a pipe: `cat <<EOF | python3 -`.
  const before = partsOf(front)?.at(-1)?.words ?? [];
  const behind = firstLine.trimStart().startsWith("|")
    ? (partsOf(firstLine.trim().slice(1))?.[0]?.words ?? [])
    : [];
  const program = baseName(before[0] ?? "");
  const what = scriptOf(program) ?? scriptOf(baseName(behind[0] ?? ""));
  if (what !== undefined) return what;
  // What comes after the document is the work: `cat > a.py <<PY … PY` and then `python3 a.py`.
  const end = [...command.matchAll(new RegExp(`\\s${here[2]!}(?=\\s|$)`, "gu"))].at(-1);
  const rest =
    end === undefined || end.index <= here.index ? "" : command.slice(end.index + end[0].length);
  if (/^\s*(?:&&|;|\n)?\s*\S/u.test(rest) && rest.trim() !== "")
    return {
      ...commandWords(rest.trim().replace(/^(?:&&|;)\s*/u, "")),
      typed: false,
      vague: true,
      effect: "canChange",
    };
  const file = /(?:^|[\s\d&])>{1,2}\s*(["']?)([\w./~@+-]{1,80})\1/u.exec(front + firstLine)?.[2];
  const target = file ?? (program === "tee" ? before.slice(1).find(isPlain) : undefined);
  if (target !== undefined) return `a command that writes ${target}`;
  return (before.length > 0 ? headOfCommand(before) : undefined) ?? "a script";
}

function scriptOf(program: string): string | undefined {
  const name = program.replace(/\.exe$/iu, "");
  return SCRIPTS.find(([shape]) => shape.test(name))?.[1];
}

/** The code that a program gets in its command line; undefined when it runs a file or something else. */
function codeIn(program: string, words: readonly string[]): string | undefined {
  if (/^deno$/u.test(program) && words[1] === "eval") return words[2] ?? "";
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at]!;
    const inOne = /^--(?:eval|print|command)=(.*)$/su.exec(word)?.[1];
    if (inOne !== undefined) return inOne;
    if (VALUE_OPTION.test(word) && !/^(?:php|ruby|perl)$/u.test(program)) at += 1;
    else if (CODE_OPTION.test(word)) return words[at + 1] ?? "";
    else if (!word.startsWith("-")) return undefined;
  }
  return undefined;
}

interface Part {
  readonly words: readonly string[];
  /** What stands in front of it: `&&`, `|`, `;`; empty for the first one. */
  readonly joined: string;
  readonly piped: boolean;
}

/** The commands of a line, with their words. Undefined when it is not clear where one ends: an open quote, a bracket. */
function partsOf(command: string): readonly Part[] | undefined {
  const parts: Part[] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let joined = "";
  let depth = 0;
  let quote = "";
  const endWord = (): void => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  const endPart = (next: string): void => {
    endWord();
    const own = withoutSettings(words);
    if (own.length > 0) parts.push({ words: own, joined, piped: joined === "|" });
    words = [];
    joined = next;
  };
  for (let at = 0; at < command.length; at += 1) {
    const sign = command[at]!;
    if (quote !== "") {
      if (sign === quote) quote = "";
      else if (sign === "\\" && quote === '"') word += command[(at += 1)] ?? "";
      else word += sign;
      continue;
    }
    if (sign === "'" || sign === '"' || sign === "`") {
      quote = sign;
      started = true;
    } else if (sign === "\\") {
      at += 1;
      if (command[at] !== "\n") {
        word += command[at] ?? "";
        started = true;
      }
    } else if (sign === "$" && command[at + 1] === "(") {
      depth += 1;
      at += 1;
      started = true;
    } else if (depth > 0) {
      if (sign === "(") depth += 1;
      if (sign === ")") depth -= 1;
    } else if (/\s/u.test(sign) && sign !== "\n") endWord();
    else if (sign === "&" && (command[at - 1] === ">" || command[at + 1] === ">")) word += sign;
    else if (/[;&|\n]/u.test(sign)) {
      const twice = command[at + 1] === sign && sign !== "\n" && sign !== ";";
      endPart(twice ? sign + sign : sign);
      if (twice) at += 1;
    } else {
      word += sign;
      started = true;
    }
  }
  endPart("");
  return quote === "" && depth === 0 ? parts : undefined;
}

/** What stands in front of the command that is meant. */
const WRAPPER =
  /^(?:[A-Za-z_]\w*=.*|sudo|doas|env|time|timeout|nice|ionice|stdbuf|nohup|command|exec|npx|bunx|uv|poetry|pipenv)$/su;

/** `A=1 sudo npx vitest` is about `vitest`; where the output goes is no word of the command. */
function withoutSettings(words: readonly string[]): readonly string[] {
  const own = words.filter((word) => !/^\d*>{1,2}|^&>|^<$/u.test(word));
  let from = 0;
  while (from < own.length - 1 && WRAPPER.test(own[from]!)) {
    const wrapper = own[from]!;
    from += 1;
    // `timeout 60`, `nice -n 10`, `sudo -u www`: their own options and numbers.
    while (
      from < own.length - 1 &&
      /^(?:sudo|timeout|nice|env|time|nohup|stdbuf|ionice)$/u.test(wrapper) &&
      /^(?:-|\d)/u.test(own[from]!)
    )
      from += /^-[ugnkshcSp]$/u.test(own[from]!) ? 2 : 1;
  }
  // `uv run pytest`, `poetry run pytest`.
  if (from > 0 && own[from] === "run" && from < own.length - 1) from += 1;
  return own.slice(from);
}

function runsTests(words: readonly string[]): boolean {
  const program = baseName(words[0]!);
  const rest = words.slice(1);
  if (TEST_PROGRAM.test(program)) return true;
  if (/^node$/u.test(program)) return rest.includes("--test");
  if (/^python[\d.]*$/u.test(program))
    return rest[0] === "-m" && /^(?:pytest|unittest)$/u.test(rest[1] ?? "");
  const next = firstCommandWord(rest);
  if (PACKAGE_MANAGER.test(program)) {
    const script = next === "run" || next === "exec" ? firstCommandWord(rest, next) : next;
    if (script !== undefined && TEST_PROGRAM.test(script)) return true;
    if (/^(?:test|t|tst)$|^test[:_-]/u.test(script ?? "")) return true;
  }
  return TEST_BEHIND.test(program) && next === "test";
}

/** `npm test`, `npx vitest run`, `pytest -q`; not `npm test -- login`, `pytest tests/a.py` or `vitest -t name`. */
function runsAllTests(words: readonly string[]): boolean {
  const rest = words
    .slice(1)
    .filter((word) => !/^(?:-q|-v|-s|--silent|--no-coverage|--run|--ci)$/u.test(word));
  return rest.every((word) => /^(?:run|test|t|tst|-m|pytest|unittest|--test)$/u.test(word));
}

/** The first word that is no option and no value of one; behind `after` when that is given. */
function firstCommandWord(words: readonly string[], after?: string): string | undefined {
  let from = after === undefined ? 0 : words.indexOf(after) + 1;
  while (from < words.length && words[from]!.startsWith("-"))
    from += OPTION_WITH_VALUE.test(words[from]!) ? 2 : 1;
  return words[from];
}

/** `git log`, `npm run build`, `ffmpeg`: enough to know which command it is. */
function headOfCommand(words: readonly string[]): string | undefined {
  const program = baseName(words[0]!);
  if (!isPlain(program)) return undefined;
  const next = firstCommandWord(words.slice(1));
  if (next === undefined || !isPlain(next)) return program;
  const isScript = SCRIPTS.some(([shape]) => shape.test(program));
  if (isScript) return `${program} ${next}`;
  if (
    !/^(?:npm|pnpm|yarn|bun|git|docker|cargo|go|make|gh|kubectl|terraform|pip3?|brew)$/u.test(
      program,
    )
  )
    return program;
  const script = next === "run" ? firstCommandWord(words.slice(1), "run") : undefined;
  return [program, next, script].filter((part) => part !== undefined && isPlain(part)).join(" ");
}

const LOOKS =
  /^(?:ls|cat|head|tail|e?grep|rg|wc|file|stat|du|df|tree|pwd|echo|printf|which|type|whoami|date|uname|ps|pgrep|lsof|ss|netstat|sleep|wait|diff|cmp|jq|uniq|cut|tr|column|less|more|test|\[|true|false|kill|pkill|cd|pushd|popd|export|set|unset|ulimit)$/u;
const GIT_LOOKS =
  /^(?:status|diff|log|show|blame|shortlog|reflog|fetch|add|commit|push|remote|rev-parse|ls-files|describe|config)$/u;
/** Scripts of a package that build, check or start something. */
const KEEPS_FILES =
  /^(?:build|compile|lint|typecheck|type-check|check|start|dev|serve|preview)(?::|$)/u;
const WRITES =
  /^(?:--fix\b.*|--write|-i.*|--in-place.*|-delete|-exec(?:dir)?|-o|-O|--output.*|--remote-name)$/u;

/** What the command does to the files of the work, as far as one can tell; `canChange` when one can not. */
function effectOf(line: string, parts: readonly Part[]): CommandWords["effect"] {
  if (/(?<![\d&=-])\d?>{1,2}(?!\s*(?:&|\/dev\/null\b))/u.test(line)) return "canChange";
  const effects = parts.map(({ words }): CommandWords["effect"] => {
    if (runsTests(words)) return "runs";
    const program = baseName(words[0]!);
    const next = firstCommandWord(words.slice(1)) ?? "";
    if (program === "git") return GIT_LOOKS.test(next) ? "looks" : "canChange";
    if (LOOKS.test(program)) return "looks";
    if (words.some((word) => WRITES.test(word))) return "canChange";
    if (/^(?:find|sed|awk|sort)$/u.test(program)) return "looks";
    if (/^(?:curl|tsc|mypy|pyright|eslint)$/u.test(program)) return "runs";
    if (!PACKAGE_MANAGER.test(program)) return "canChange";
    const script = next === "run" ? (firstCommandWord(words, "run") ?? "") : next;
    return KEEPS_FILES.test(script) && !/fix|write|gen|format/u.test(script) ? "runs" : "canChange";
  });
  if (effects.includes("canChange") || effects.length === 0) return "canChange";
  return effects.includes("runs") ? "runs" : "looks";
}

/** What a command of git shows, when it changes nothing. */
function shows(words: readonly string[]): string | undefined {
  if (baseName(words[0]!) !== "git") return undefined;
  const command = firstCommandWord(words.slice(1)) ?? "";
  if (/^(?:diff|status)$/u.test(command)) return "the changes";
  return /^(?:log|show|blame|shortlog|reflog)$/u.test(command) ? "the history" : undefined;
}

/** Programs of which what they are told matters: `rm build`. Their options have no values. */
const ON_FILES = /^(?:rm|mv|cp|mkdir|rmdir|touch|ln|ls|cat|chmod|chown|open)$/u;

function withoutOptions(words: readonly string[]): string {
  if (words.every((word, index) => index === 0 || !word.startsWith("-"))) return words.join(" ");
  if (ON_FILES.test(baseName(words[0]!)))
    return words.filter((word) => !word.startsWith("-")).join(" ");
  return headOfCommand(words) ?? "a command";
}

function baseName(word: string): string {
  return word.split("/").at(-1) ?? word;
}

function isPlain(word: string): boolean {
  return /^[\w.@+:/~-]{1,40}$/u.test(word);
}
