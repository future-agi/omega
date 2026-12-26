/**
 * Which script or tool a command starts, however it is written: `npm t`, `npm run test` and `CI=1 npm test` are one
 * family. The lists are closed: a program, a word or an option that is not named here has no family, and its command
 * can only be allowed word for word. This file reads files of the folder and starts nothing.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import {
  exists,
  isFolder,
  namesOfPattern,
  objectionToPath,
  placeIn,
  realPlace,
  type LineChange,
  type OpenFolder,
} from "./looking-commands.js";
import { GIT_COMMANDS } from "./git-work-card.js";
import type { PlainCommand, PlainWord } from "./plain-command-line.js";
import { whatTextSends } from "./script-text.js";

export interface CommandFamily {
  readonly name: string;
  /** The real folder it runs in. */
  readonly place: string;
  /** The folder a yes to it is for: its own, or with an option for a package of the project (`-w`, `--filter`) the folder of the line. */
  readonly yesFor: string;
  /** The real files and folders its words name. */
  readonly names: readonly string[];
  /** The files that say what it runs, from its folder up to the open one, and their text as one short print. */
  readonly definitions: readonly string[];
  /** The names such a file can have, there or not. */
  readonly reads: readonly string[];
  readonly print: string;
  /** What it runs, when the project says it in one line (`vitest run`), and the file that says it. */
  readonly runs?: { readonly text: string; readonly file: string };
  /** All that the project itself writes for it, each text with the folder it runs in: scripts with the ones they call, the rows of a make target. */
  readonly starts?: readonly {
    readonly text: string;
    readonly dir: string;
    /** The rows of a shell file. It has loops and variables as a rule, so its words decide alone. */
    readonly isFile?: true;
  }[];
  /** Not all of that could be read: another shell runs it, or a part of a Makefile that is only known when make has read it. */
  readonly isPartlyRead?: true;
  /** What Omega changes in the line when it runs: `npx` never downloads. */
  readonly changes: readonly LineChange[];
  /** The line's words without the starter in front (`npx vitest` is rated as `vitest`). */
  readonly ratedWithout?: { readonly start: number; readonly end: number };
}

/** Why a command has no family. `act`: the word that says it publishes, sends or deletes something. */
export interface NoFamily {
  readonly why: string;
  readonly act?: string;
  /** The program reaches another computer, or works where Omega cannot hold it. */
  readonly far?: string;
  /** The whole sentence for the card, where the word or the program does not say it. */
  readonly always?: string;
  /** Not one of the lists at all: only a program that is not known. */
  readonly unknown?: true;
}
export type FamilyResult = CommandFamily | NoFamily;
export const isFamily = (result: FamilyResult): result is CommandFamily =>
  Object.hasOwn(result, "name");

/** Words that stand for an act nobody allows ahead. */
const ACTS: ReadonlySet<string> = new Set(
  "publish push deploy release upload apply destroy delete remove rm drop purge prune flush flushall reset kill pkill killall unlink truncate rmdir wipe nuke teardown rollback migrate send prod production live".split(
    " ",
  ),
);
/** The act in one word: `deployProd`, `predeploy` and `uploadArchives` hold one too. */
export function actIn(word: string): string | undefined {
  return word
    .split(/[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/u)
    .map((part) => part.toLowerCase())
    .find((part) => ACTS.has(part) || ACTS.has(regExpReplace(part, /^(?:pre|post)/u, "")));
}
/** Programs that reach other computers, databases or processes, or a service that works outside the folder. */
export const REACHES_FAR =
  /^(?:aws|gcloud|az|kubectl|helm|terraform|pulumi|vercel|netlify|fly|heroku|ssh|scp|sftp|rsync|psql|mysql|sqlite3|redis-cli|mongosh|docker|podman|crontab|launchctl|systemctl|osascript|twine|gem|gh|glab)$/u;
/** `NAME=value` in front that changes only how the same script prints. */
export const PLAIN_VARIABLE =
  /^(?:(?:CI|NO_COLOR|FORCE_COLOR)=\w*|NODE_ENV=(?:test|development|production)|(?:TZ|LANG|LC_ALL)=[\w./+-]*)$/u;
/** Somebody else's code, or a hidden place. */
export const NOT_THE_PROJECTS =
  /(?:^|\/)(?:node_modules|vendor|third_party|external|\.[^/]+)(?:\/|$)/u;

interface Options {
  readonly options: RegExp;
  /** Options whose next word is their value. A value that begins with `-` could be read as an option, so it asks. */
  readonly takesValue?: RegExp;
  /** They go to a program Omega does not know, which could take a value for a file. */
  readonly toAnyProgram?: true;
}
interface FamilyRule extends Options {
  /** The options behind `--`, where they are for another program than the ones in front. */
  readonly behind?: Options;
  /** What the plain words are: files of the project, names, nothing, or words of this form. */
  readonly words: "files" | "names" | "none" | RegExp;
  /** Words that are no file or name to it, but another task. */
  readonly notWords?: RegExp;
  /** The files that say what it runs. */
  readonly definitions: readonly string[];
}
const PACKAGE = ["package.json", ".npmrc", ".yarnrc", ".yarnrc.yml", "bunfig.toml"];
const PYTHON = ["conftest.py", "pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"];
const VITE = [
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.mts",
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.mts",
];
const JEST = [
  "jest.config.js",
  "jest.config.ts",
  "jest.config.mjs",
  "jest.config.cjs",
  "jest.config.json",
];
/** Test runners and checkers: the program alone is the family, a file never belongs to it. */
const RUNNERS: ReadonlyMap<string, FamilyRule> = new Map<string, FamilyRule>([
  [
    "pytest",
    {
      options:
        /^(?:-[qvxsl]+|-m|-k|--(?:lf|ff|tb(?:=\w+)?|maxfail(?:=\d+)?|no-header|collect-only|durations(?:=\d+)?|cov(?:=\w+)?))$/u,
      takesValue: /^-[mk]$/u,
      words: "files",
      definitions: PYTHON,
    },
  ],
  ["unittest", { options: /^-[vqfbk]+$/u, words: "files", definitions: [] }],
  [
    "rspec",
    { options: /^--(?:color|format=\w+|fail-fast)$/u, words: "files", definitions: [".rspec"] },
  ],
  [
    "phpunit",
    {
      options: /^--(?:filter|testdox)(?:=.*)?$/u,
      takesValue: /^--filter$/u,
      words: "files",
      definitions: ["phpunit.xml", "phpunit.xml.dist"],
    },
  ],
  [
    "jest",
    {
      options:
        /^(?:-[tui]|-b|--(?:watch|watchAll|coverage|silent|verbose|bail|ci|runInBand)(?:=\w+)?|--testNamePattern(?:=.*)?|--reporters?=(?:default|verbose|dot))$/u,
      takesValue: /^(?:-t|--testNamePattern)$/u,
      words: "files",
      definitions: [...PACKAGE, ...JEST],
    },
  ],
  [
    "vitest",
    {
      options:
        /^(?:-[tu]|--(?:run|watch|coverage|silent|bail)(?:=\w+)?|--testNamePattern(?:=.*)?|--reporter=(?:default|verbose|dot|basic|json|tap))$/u,
      takesValue: /^(?:-t|--testNamePattern)$/u,
      words: "files",
      notWords: /^(?:init|bench|list|related)$/u,
      definitions: [...PACKAGE, ...VITE],
    },
  ],
  [
    "tsc",
    {
      options:
        /^(?:-p|--project|--(?:noEmit|pretty|incremental|skipLibCheck|strict|watch)(?:=\w+)?|-b|-w)$/u,
      words: "files",
      definitions: ["tsconfig.json"],
    },
  ],
  [
    "eslint",
    {
      options: /^--(?:fix|quiet|cache|ext(?:=.*)?|max-warnings(?:=\d+)?|format=\w+)$/u,
      takesValue: /^--(?:ext|max-warnings)$/u,
      words: "files",
      definitions: [
        "package.json",
        "eslint.config.js",
        "eslint.config.mjs",
        "eslint.config.cjs",
        "eslint.config.ts",
        ".eslintrc.js",
        ".eslintrc.cjs",
        ".eslintrc.json",
        ".eslintrc",
      ],
    },
  ],
  [
    "prettier",
    {
      options: /^(?:--(?:check|write|list-different)|-[clw])$/u,
      words: "files",
      definitions: [
        "package.json",
        ".prettierrc",
        ".prettierrc.json",
        ".prettierrc.js",
        ".prettierrc.mjs",
        ".prettierrc.cjs",
        "prettier.config.js",
        "prettier.config.mjs",
        "prettier.config.cjs",
      ],
    },
  ],
  [
    "ruff",
    {
      options: /^--(?:fix|check|diff)$/u,
      words: "files",
      notWords: /^(?:analyze|clean|config|help|linter|rule|server|version)$/u,
      definitions: ["pyproject.toml", "ruff.toml", ".ruff.toml"],
    },
  ],
  [
    "mypy",
    {
      options: /^--(?:strict|pretty|ignore-missing-imports)$/u,
      words: "files",
      definitions: ["mypy.ini", ".mypy.ini", "pyproject.toml", "setup.cfg"],
    },
  ],
  [
    "node --test",
    {
      options:
        /^(?:--test-name-pattern=.*|--test-reporter=(?:spec|tap|dot|junit)|--watch|--test-only)$/u,
      words: "files",
      definitions: [],
    },
  ],
]);
/** Options in front of `--` that npm takes for itself. It reads one it does not know, and the word after it, as its own too. */
const NPM_OPTIONS: Options = { options: /^(?:-s|--silent|--if-present|--quiet|--verbose)$/u };
/** What a script of package.json may be handed: Omega does not know every program, so only what each reads as a wish to watch, filter or print. */
const SCRIPT_OPTIONS: Options = {
  options:
    /^(?:-s|--(?:silent|quiet|verbose|run|ci|runInBand|passWithNoTests|no-watch|no-color|color)|--(?:watch|watchAll|coverage)(?:=(?:true|false))?|--bail(?:=\d+)?|--max-warnings=\d+|--reporters?(?:=(?:default|verbose|dot|spec|basic|line|list|tap))?|--mode(?:=(?:development|test))?|-[tk]|--(?:testNamePattern|grep)(?:=[^-@].*)?)$/u,
  takesValue: /^(?:-[tk]|--(?:testNamePattern|grep|reporters?|mode))$/u,
  toAnyProgram: true,
};
/** The values some of them may have. */
const PLAIN_VALUES: ReadonlyMap<string, RegExp> = new Map([
  ["--reporter", /^(?:default|verbose|dot|spec|basic|line|list|tap)$/u],
  ["--reporters", /^(?:default|verbose|dot)$/u],
  ["--mode", /^(?:development|test)$/u],
  ["--port", /^\d+$/u],
]);
const eitherOf = (one: RegExp, other: RegExp | undefined): RegExp =>
  other === undefined ? one : new RegExp(`${one.source}|${other.source}`, "u");
/** The options of a script: when all it does is start one known tool, also the ones of that tool. */
function optionsOfScript(texts: readonly string[]): Options {
  const words = texts.length === 1 ? texts[0]!.trim().split(/\s+/u) : [];
  const tool = regExpTest(/[;&|`$<>()]/u, texts[0] ?? "") ? undefined : RUNNERS.get(words[0] ?? "");
  return tool === undefined
    ? SCRIPT_OPTIONS
    : {
        options: eitherOf(SCRIPT_OPTIONS.options, tool.options),
        takesValue: eitherOf(SCRIPT_OPTIONS.takesValue!, tool.takesValue),
        toAnyProgram: true,
      };
}
/** What a script file of the project may be handed besides plain words. */
const FILE_OPTIONS: Options = {
  options:
    /^(?:-[hvqV]|--(?:help|version|verbose|quiet|silent|debug|dry-run|json|color|no-color|watch|once)|--(?:name|title|count|limit|page|lang|locale)(?:=[\w,.:]*)?|--port(?:=\d+)?)$/u,
  takesValue: /^--(?:name|title|count|limit|page|lang|locale|port)$/u,
  toAnyProgram: true,
};
/** Build tools: the program and its first word are the family. */
const BUILD_TOOLS: ReadonlyMap<string, FamilyRule & { readonly verbs: RegExp }> = new Map([
  [
    "cargo",
    {
      verbs: /^(?:test|build|check|clippy|fmt|bench|doc)$/u,
      options:
        /^(?:--(?:release|all|workspace|lib|bins|tests|all-features|no-default-features|verbose|quiet|locked|offline|no-run|no-fail-fast|all-targets|nocapture)|-[qv]+|-p|--(?:package|test|bin|example|features|jobs)(?:=.*)?|-j\d*)$/u,
      takesValue: /^(?:-p|--(?:package|test|bin|example|features|jobs))$/u,
      behind: {
        options:
          /^--(?:nocapture|show-output|ignored|include-ignored|exact|skip|test-threads(?:=\d+)?)$/u,
        takesValue: /^--(?:skip|test-threads)$/u,
      },
      words: "names",
      definitions: [
        "Cargo.toml",
        "build.rs",
        ".cargo/config.toml",
        ".cargo/config",
        "rust-toolchain.toml",
        "rust-toolchain",
      ],
    },
  ],
  [
    "go",
    {
      verbs: /^(?:test|build|vet|fmt)$/u,
      options:
        /^-(?:v|run(?:=.*)?|race|short|count(?:=\d+)?|cover|timeout(?:=\w+)?|bench(?:=.*)?|failfast|parallel)$/u,
      takesValue: /^-(?:run|bench|timeout|count|parallel)$/u,
      words: "files",
      definitions: ["go.mod", "go.work"],
    },
  ],
  [
    "mvn",
    {
      verbs: /^(?:test|compile|verify|package)$/u,
      options: /^(?:-[qoeU]|-Dtest=[\w.*#]+|-DskipTests)$/u,
      words: "none",
      definitions: ["pom.xml", ".mvn/maven.config", ".mvn/jvm.config", ".mvn/extensions.xml"],
    },
  ],
  [
    "make",
    {
      verbs: /^[\w.-]+$/u,
      options: /^(?:-j\d*|-[skBn]|--silent)$/u,
      // A Makefile can use a variable as a place to delete or a program to start, so only these.
      words: /^(?:(?:V|VERBOSE)=[012]?|ARGS=\w[\w.-]*)$/u,
      definitions: ["Makefile", "makefile", "GNUmakefile"],
    },
  ],
]);
/** Programs that lie in the project and do what their first word says: that word is part of the family, a further one is another task. */
const TASK_FILES: ReadonlyMap<string, FamilyRule & { readonly verbs: RegExp }> = new Map([
  [
    "gradlew",
    {
      verbs:
        /^:?(?:[\w-]+:)*(?:test|check|build|assemble|classes|testClasses|jar|lint|ktlintCheck|spotlessCheck|detekt|compile[A-Z]\w*)$/u,
      options:
        /^(?:-[qis]|--(?:info|stacktrace|offline|continue|no-daemon|parallel|console=plain|tests(?:=.*)?))$/u,
      takesValue: /^--tests$/u,
      words: "none",
      definitions: [
        "build.gradle",
        "build.gradle.kts",
        "settings.gradle",
        "settings.gradle.kts",
        "gradle.properties",
      ],
    },
  ],
  ["mvnw", BUILD_TOOLS.get("mvn")!],
  [
    "manage.py",
    {
      verbs: /^(?:test|check|runserver|showmigrations|makemigrations)$/u,
      options: /^--(?:failfast|keepdb|parallel|verbosity=\d|check|dry-run|plan)$/u,
      words: /^[\w.]+$/u,
      definitions: [],
    },
  ],
  [
    "artisan",
    {
      verbs: /^(?:test|serve|about|list|route:list)$/u,
      options: /^--(?:filter(?:=.*)?|testsuite=\w+|parallel|stop-on-failure|compact)$/u,
      takesValue: /^--filter$/u,
      words: "files",
      definitions: ["phpunit.xml", "phpunit.xml.dist"],
    },
  ],
  [
    "console",
    {
      verbs: /^(?:about|list|(?:lint|debug):[\w-]+)$/u,
      options: /^$/u,
      words: "files",
      definitions: [],
    },
  ],
]);
/**
 * Scripts and tools that only test, check or build the project they lie in, by the names above. Closed: with every other name,
 * such as `npm start`, `npm run format`, a script file or git, the card is as for any command.
 */
const ONLY_TESTS = [
  /^(?:npm|pnpm|yarn|bun) (?:run )?(?:tests?|lint|typecheck|type-check|build|check)(?::(?:all|api|app|ci|client|core|cov|coverage|css|e2e|fast|fix|integration|js|lib|node|server|ts|types|ui|unit|watch|web))?$/u,
  /^(?:node --test|vitest|jest|pytest|unittest|rspec|phpunit|tsc|eslint|ruff|mypy)$/u,
  /^(?:cargo (?:test|check|build|clippy)|go (?:test|vet|build)|make (?:test|check|build|lint)|mvn (?:test|compile|verify))$/u,
  /^\.\/(?:gradlew :?(?:[\w-]+:)*(?:test|check|build)|mvnw (?:test|compile|verify))$/u,
];
export const onlyTests = (name: string): boolean =>
  ONLY_TESTS.some((names) => regExpTest(names, name));

const GH_OPTIONS = /^(?:--(?:state|limit|json|author|label)(?:=.*)?|-[sLAl])$/u;
const GH_TAKES_VALUE = /^(?:--(?:state|limit|json|author|label)|-[sLAl])$/u;

const none = (why: string, more: Omit<NoFamily, "why"> = {}): NoFamily => ({ why, ...more });
const act = (word: string): NoFamily => none(`${word} is asked about each time`, { act: word });
const isNone = (value: unknown): value is NoFamily =>
  typeof value === "object" && value !== null && Object.hasOwn(value, "why");

/** The family of `command`, which runs in the real folder `dir`. */
export function familyOf(folder: OpenFolder, command: PlainCommand, dir: string): FamilyResult {
  for (const entry of command.variables)
    if (!regExpTest(PLAIN_VARIABLE, entry)) return none(`it sets ${entry.split("=")[0]}`);
  if (command.output !== undefined) return none("it writes a file");
  for (const word of command.words) {
    const found = word.pattern ? objectionToPath(folder, dir, word) : undefined;
    if (found !== undefined) return none(found);
  }
  let words: readonly PlainWord[] = command.words;
  if (words[0]?.text === "time") words = words.slice(1);
  if (words[0]?.text === "timeout" && regExpTest(/^\d+[smh]?$/u, words[1]?.text ?? ""))
    words = words.slice(2);
  const first = words[0];
  if (first === undefined || first.quoted || first.pattern)
    return none("it names no plain program");
  const program = first.text;

  if (["npm", "pnpm", "yarn", "bun"].includes(program))
    return ofPackageManager(folder, program, words, dir);
  if (program === "npx") {
    const at = regExpTest(/^--no(?:-install)?$/u, words[1]?.text ?? "") ? 2 : 1;
    const found = ofInstalledRunner(folder, words, at, dir);
    if (isNone(found) || words[at] === undefined) return found;
    const starter = { start: first.start, end: words[at].start };
    return {
      ...found,
      ratedWithout: starter,
      changes: at === 2 ? [] : [{ start: first.end, end: first.end, text: " --no-install" }],
    };
  }
  if ((program === "uv" || program === "poetry") && words[1]?.text === "run")
    return ofProgram(folder, words.slice(2), dir);
  if (program === "bundle" && words[1]?.text === "exec" && words[2]?.text === "rspec")
    return ofProgram(folder, words.slice(2), dir);
  return ofProgram(folder, words, dir);
}

function ofProgram(folder: OpenFolder, words: readonly PlainWord[], dir: string): FamilyResult {
  const program = words[0]?.text ?? "";
  const second = words[1]?.text ?? "";
  if (regExpTest(/^python3?$/u, program) && second === "-m") {
    const name = words[2]?.text ?? "";
    const rule = name === "pytest" || name === "unittest" ? RUNNERS.get(name) : undefined;
    return rule === undefined
      ? none(`python -m ${name} has no family`)
      : withRule(folder, name, words.slice(3), rule, dir);
  }
  if (program === "node" && second === "--test")
    return withRule(folder, "node --test", words.slice(2), RUNNERS.get("node --test")!, dir);
  const runner = program === "unittest" ? undefined : RUNNERS.get(program);
  if (runner !== undefined) {
    const skips =
      (program === "vitest" && second === "run") ||
      (program === "ruff" && ["check", "format"].includes(second));
    return withRule(folder, program, words.slice(skips ? 2 : 1), runner, dir);
  }
  const file = program.includes("/")
    ? 0
    : regExpTest(/^(?:node|tsx|ts-node|python3?|ruby|php|bash|sh)$/u, program)
      ? 1
      : -1;
  if (file >= 0) return ofProjectScript(folder, words, file, dir);
  if (program === "gh") {
    const what = `${second} ${words[2]?.text ?? ""}`;
    return regExpTest(/^(?:pr|issue|run|release|repo) (?:list|view|checks|diff|status)$/u, what)
      ? withRule(
          folder,
          `gh ${what}`,
          words.slice(3),
          { options: GH_OPTIONS, takesValue: GH_TAKES_VALUE, words: "names", definitions: [] },
          dir,
        )
      : none(`gh ${what} reaches another computer`, { far: "gh" });
  }
  if (program === "git") return ofGit(folder, second, words.slice(2));
  if (regExpTest(REACHES_FAR, program)) return none(`${program} reaches far`, { far: program });
  const tool = BUILD_TOOLS.get(program);
  if (tool === undefined) {
    const found = words
      .slice(0, 3)
      .map(({ text }) => actIn(text))
      .find((one) => one !== undefined);
    return found !== undefined ? act(found) : none(`${program} has no family`, { unknown: true });
  }
  let from = 1;
  let place = dir;
  while (program === "make" && words[from]?.text === "-C") {
    const next = goTo(folder, place, words[from + 1]);
    if (isNone(next)) return next;
    place = next;
    from += 2;
  }
  const verb = words[from]?.text ?? "";
  if (verb.startsWith("-") || !regExpTest(tool.verbs, verb))
    return none(`${program} ${verb} has no family`);
  const found = actIn(verb);
  if (found !== undefined) return act(found);
  const result = withRule(folder, `${program} ${verb}`, words.slice(from + 1), tool, place);
  if (program !== "make" || isNone(result)) return result;
  const text = result.definitions.map((file) => textOfTarget(file, verb)).join("\n");
  const starts = [
    ...text
      .split("\n")
      .map((row) => ({ text: regExpReplace(row, /^[\s@+-]+/u, ""), dir: place }))
      .filter((row) => row.text !== ""),
    ...shellFilesOf(folder, place, text.split(/[\s'"`;|&()]+/u)),
  ];
  const isKnown =
    starts.length > 0 &&
    result.definitions.every((file) => !regExpTest(ONLY_MAKE_KNOWS, textOf(file)));
  return (
    whatTextSends(text, "a file") ?? {
      ...result,
      starts,
      ...(isKnown ? {} : { isPartlyRead: true }),
    }
  );
}

/** Rows of a Makefile that change what its other rows do, or take more from another place. */
const ONLY_MAKE_KNOWS =
  /^\s*(?:(?:export|override)\s+)?(?:SHELL|\.SHELLFLAGS|\.RECIPEPREFIX|MAKEFLAGS)\s*(?::{0,3}|[?+!])=|^\s*[\w.-]+\s*!=|^\s*-?s?include\b|\$[({](?:shell|eval|call|foreach)\b/mu;
/** What a file says; empty when it cannot be read. */
function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Git commands that lose nothing in their usual form; the sandbox names what each other form can lose. */
const GIT_KEEPS_ALL =
  /^(?:add|branch|checkout|cherry-pick|commit|fetch|init|merge|mv|pull|reset|restore|revert|rm|stash|switch|tag)$/u;

function ofGit(folder: OpenFolder, verb: string, rest: readonly PlainWord[]): FamilyResult {
  // Of a line whose git commands the sandbox has read, the gate hands on their names alone.
  if (rest.length === 0 && regExpTest(GIT_KEEPS_ALL, verb))
    return familyAt(folder, GIT_COMMANDS, folder.root, [], []);
  const found = actIn(verb);
  return found !== undefined ? act(found) : none(`git ${verb} has no family`, { unknown: true });
}

/** A script file of the project; the file itself is the family, wherever the line stands. */
function ofProjectScript(
  folder: OpenFolder,
  words: readonly PlainWord[],
  file: number,
  dir: string,
): FamilyResult {
  const script = words[file];
  if (script === undefined || script.pattern || !regExpTest(/^[\w@./][\w@./-]*$/u, script.text))
    return none("it names no script file");
  const found = objectionToPath(folder, dir, script);
  if (found !== undefined) return none(found);
  const real = realPlace(path.resolve(dir, script.text));
  const place = real === undefined ? undefined : placeIn(folder.root, real);
  if (real === undefined || place === undefined || !exists(real) || isFolder(real))
    return none("there is no such script");
  const rest = words.slice(file + 1);
  const tasks = TASK_FILES.get(path.basename(place));
  const says = [
    regExpReplace(path.basename(place), /\.\w+$/u, ""),
    ...rest
      .filter(({ text }) => regExpTest(/^[\w:=-]+$/u, text))
      .map(({ text }) => text.split("=")[0]!),
  ];
  for (const word of says) {
    const one = actIn(word);
    if (one !== undefined) return act(one);
  }
  const sends = whatShellFilesSend(folder, dir, [script.text]);
  if (sends !== undefined) return sends;
  const program = words[0]!.text;
  const starter =
    file === 1 && !["bash", "sh"].includes(program)
      ? `${program === "python" ? "python3" : program} `
      : "./";
  const shown = placeIn(dir, real) ?? place;
  const task = rest[0]?.text ?? "";
  if (tasks !== undefined && !regExpTest(tasks.verbs, task))
    return none(`${shown} ${task} has no family`);
  const result = withRule(
    folder,
    `${starter}${shown}${tasks === undefined ? "" : ` ${task}`}`,
    tasks === undefined ? rest : rest.slice(1),
    tasks ?? { ...FILE_OPTIONS, words: "files", definitions: [] },
    dir,
  );
  return isNone(result) ? result : { ...result, names: [real, ...result.names] };
}

function ofPackageManager(
  folder: OpenFolder,
  manager: string,
  all: readonly PlainWord[],
  dir: string,
): FamilyResult {
  const words: PlainWord[] = [all[0]!];
  let place = dir;
  let yesFor: string | undefined;
  let behind = false;
  for (let i = 1; i < all.length; i += 1) {
    const word = all[i]!;
    if (word.text === "--") behind = true;
    const goes = behind
      ? null
      : regExpExec(/^(--prefix|--dir|--cwd|--workspace|--filter|-C|-w)(?:=(.*))?$/u, word.text);
    if (goes === null) {
      words.push(word);
      continue;
    }
    const option = goes[1]!;
    if (manager === "npm" ? ["--dir", "--cwd", "--filter"].includes(option) : option === "--prefix")
      return none(`it has the option ${word.text}`);
    if (goes[2] === undefined) i += 1;
    const value = goes[2] ?? all[i]?.text;
    if (value === undefined) return none("it names no folder");
    const named = ["--workspace", "--filter", "-w"].includes(option)
      ? (folderOfPackage(place, value) ?? value)
      : value;
    const next = goTo(folder, place, { text: named, pattern: false });
    if (isNone(next)) return next;
    yesFor = ["--workspace", "--filter", "-w"].includes(option) ? (yesFor ?? place) : undefined;
    place = next;
  }
  const verb = words[1]?.text ?? "";
  if (manager !== "npm" && verb === "exec") return ofInstalledRunner(folder, words, 2, place);
  if (manager === "yarn" && RUNNERS.has(verb)) return ofInstalledRunner(folder, words, 1, place);
  let script = verb;
  let from = 2;
  if (["run", "run-script"].includes(verb)) {
    script = words[2]?.text ?? "";
    from = 3;
  } else if (["t", "tst"].includes(verb)) script = "test";
  else {
    const short =
      manager === "npm"
        ? ["test", "start"]
        : ["test", "start", "build", "lint", "check", "typecheck", "format", "dev"];
    if (!short.includes(verb)) {
      const found = actIn(verb);
      return found !== undefined
        ? act(found)
        : none(`${manager} ${verb} has no family`, { unknown: true });
    }
  }
  if (script.startsWith("-") || !regExpTest(/^[\w:.-]+$/u, script))
    return none("it names no script");
  const own = actIn(script);
  if (own !== undefined) return act(own);
  const runs = textOfScript(folder.root, place, script);
  if (runs === undefined) return none("Omega does not find that script");
  for (const text of runs.texts) {
    const words = text.split(/[\s'"`;|&()]+/u);
    const sends = whatTextSends(text) ?? whatShellFilesSend(folder, path.dirname(runs.file), words);
    if (sends !== undefined) return sends;
  }
  const name = ["test", "start"].includes(script)
    ? `${manager} ${script}`
    : `${manager} run ${script}`;
  const rule: FamilyRule = {
    ...(manager === "npm" ? NPM_OPTIONS : optionsOfScript(runs.texts)),
    behind: optionsOfScript(runs.texts),
    words: "files",
    definitions: [...PACKAGE.slice(1), ...settingsOfTools(runs.texts)],
  };
  const result = withRule(folder, name, words.slice(from), rule, place);
  if (isNone(result)) return result;
  const definitions = [runs.file, ...runs.others, ...result.definitions];
  const named = runs.texts.flatMap((text) => text.split(/[\s'"`;|&()]+/u));
  const ownShell = result.definitions.some(
    (file) =>
      path.basename(file) === ".npmrc" && regExpTest(/script-shell|node-options/iu, textOf(file)),
  );
  return {
    ...result,
    ...(ownShell ? { isPartlyRead: true } : {}),
    definitions,
    reads: ["package.json", ...result.reads],
    yesFor: yesFor ?? place,
    print: printOf(definitions, folder.root, runs.print),
    runs: { text: runs.text, file: runs.file },
    starts: [...runs.starts, ...shellFilesOf(folder, path.dirname(runs.file), named)],
  };
}

/** The settings files of the known tools that a script starts. */
function settingsOfTools(texts: readonly string[]): readonly string[] {
  const words = new Set(texts.flatMap((text) => text.split(/[\s;&|"'()]+/u)));
  const files = [...words].flatMap((word) =>
    word === "vite" ? VITE : (RUNNERS.get(word)?.definitions ?? []),
  );
  return [...new Set(files)].filter((file) => !PACKAGE.includes(file));
}

/** `npx X`, `pnpm exec X`: only a known runner that lies in the project already. */
function ofInstalledRunner(
  folder: OpenFolder,
  words: readonly PlainWord[],
  at: number,
  dir: string,
): FamilyResult {
  const name = words[at]?.text ?? "";
  const rule = name.includes(" ") ? undefined : RUNNERS.get(name);
  if (rule === undefined) return none(`${name === "" ? "it" : name} has no family`);
  for (let from = dir; ; from = path.dirname(from)) {
    if (exists(path.join(from, "node_modules", ".bin", name))) break;
    if (from === folder.root || path.dirname(from) === from)
      return none(`${name} is not installed here, so it would be downloaded`);
  }
  const rest = words.slice(at + 1);
  return withRule(
    folder,
    name,
    name === "vitest" && rest[0]?.text === "run" ? rest.slice(1) : rest,
    rule,
    dir,
  );
}

function goTo(
  folder: OpenFolder,
  dir: string,
  word: Pick<PlainWord, "text" | "pattern"> | undefined,
): string | NoFamily {
  if (word === undefined || word.pattern) return none("it names no folder");
  const found = objectionToPath(folder, dir, word);
  if (found !== undefined) return none(found);
  const real = realPlace(path.resolve(dir, word.text));
  return real !== undefined && isFolder(real) ? real : none(`there is no folder ${word.text}`);
}

/** Reads the words behind the family's name: an option or a word that its rule does not name makes the line ask. */
function withRule(
  folder: OpenFolder,
  name: string,
  rest: readonly PlainWord[],
  rule: FamilyRule,
  dir: string,
): FamilyResult {
  const names: string[] = [];
  let behind = false;
  const file = (word: Pick<PlainWord, "text" | "pattern" | "quoted">): string | undefined => {
    const found = filesOfWord(folder, dir, word);
    if (typeof found === "string") return found;
    names.push(...found);
    return undefined;
  };
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]!;
    if (word.text === "--" && !behind) {
      behind = true;
      continue;
    }
    if (word.text.startsWith("-") && word.text.length > 1) {
      const option = word.text;
      const found =
        name.startsWith("cargo ") && option === "--release"
          ? undefined
          : actIn(option.split("=")[0]!);
      if (found !== undefined) return act(found);
      const known: Options = behind ? (rule.behind ?? rule) : rule;
      if (!regExpTest(known.options, option)) return none(`it has the option ${option}`);
      const namesFile = regExpTest(/^(?:-p|--project)$/u, option) && !name.startsWith("cargo ");
      if (namesFile || (known.takesValue !== undefined && regExpTest(known.takesValue, option))) {
        i += 1;
        const value = rest[i];
        if (value === undefined || value.pattern || regExpTest(/^[-@]/u, value.text))
          return none(`${option} has no plain value`);
        const plain = PLAIN_VALUES.get(option);
        if (plain !== undefined && !regExpTest(plain, value.text))
          return none(`it has the option ${option} ${value.text}`);
        const objection = namesFile || known.toAnyProgram === true ? file(value) : undefined;
        if (objection !== undefined) return none(objection);
      }
      continue;
    }
    if (rule.notWords !== undefined && regExpTest(rule.notWords, word.text))
      return none(`${name} ${word.text} is another task`);
    if (regExpTest(/^[\w:-]+$/u, word.text)) {
      const found = actIn(word.text);
      if (found !== undefined && !exists(path.resolve(dir, word.text))) return act(found);
    }
    if (rule.words === "files" || (behind && rule.words === "names")) {
      const objection = file(word);
      if (objection !== undefined) return none(objection);
      continue;
    }
    if (
      rule.words === "none" ||
      word.pattern ||
      (rule.words instanceof RegExp && !regExpTest(rule.words, word.text))
    )
      return none(`it has the word ${word.text}`);
    const value = word.text.slice(word.text.indexOf("=") + 1);
    const found = rule.words instanceof RegExp ? actIn(value) : undefined;
    if (found !== undefined) return act(found);
    if (word.text.includes("=") && value !== "" && exists(path.resolve(dir, value)))
      return none(`${word.text} names a place`);
  }
  return familyAt(folder, name, dir, names, rule.definitions);
}

function familyAt(
  folder: OpenFolder,
  name: string,
  dir: string,
  names: readonly string[],
  wanted: readonly string[],
): CommandFamily {
  const definitions: string[] = [];
  for (let at = dir; ; at = path.dirname(at)) {
    definitions.push(...wanted.map((file) => path.join(at, file)).filter(exists));
    if (at === folder.root || path.dirname(at) === at) break;
  }
  return {
    name,
    place: dir,
    yesFor: dir,
    names,
    definitions,
    reads: wanted,
    print: printOf(definitions, folder.root),
    changes: [],
  };
}

/** The files a word names, or why it needs a question. Text with a blank in it that is no file is the text of a filter. */
function filesOfWord(
  folder: OpenFolder,
  dir: string,
  word: Pick<PlainWord, "text" | "pattern" | "quoted">,
): readonly string[] | string {
  if (word.quoted && regExpTest(/[;&`$<>\n]|\s\|/u, word.text)) return "it has a command in quotes";
  if (word.text.startsWith("@")) return "it can name a file with more options";
  if (word.quoted && regExpTest(/\s/u, word.text) && !exists(path.resolve(dir, word.text)))
    return [];
  if (regExpTest(/^[a-z][a-z0-9+.-]*:\/\//iu, word.text)) return "it names an address";
  // `./...` is how go names every folder below.
  const text = regExpTest(/^(?:[\w./-]+\/)?\.\.\.$/u, word.text)
    ? word.text.slice(0, -4) || "."
    : word.text;
  const found = objectionToPath(folder, dir, { text, pattern: word.pattern });
  if (found !== undefined) return found;
  const names = word.pattern ? (namesOfPattern(dir, text) ?? []) : [text];
  return names.flatMap((name) => realPlace(path.resolve(dir, name)) ?? []);
}

const LARGEST_DEFINITION = 1_000_000;

/** One short print of what `files` say; a file that cannot be read makes it one that never comes twice. */
function printOf(files: readonly string[], root: string, more = ""): string {
  const hash = createHash("sha256").update(more);
  for (const file of files) {
    let text: string;
    try {
      if (statSync(file).size > LARGEST_DEFINITION) throw new Error("too large");
      text = readFileSync(file, "utf8");
    } catch {
      return `unread ${randomUUID()}`;
    }
    hash.update(
      `\0${path.relative(root, file)}\0${path.basename(file) === "package.json" ? settingsIn(text) : text}`,
    );
  }
  return hash.digest("hex");
}

/** What a package.json says that is no setting of a tool. The scripts have a print of their own. */
const NO_SETTINGS = [
  "scripts",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "version",
  "description",
];

/** The settings in a package.json: a new package does not change what the tests run, `jest.globalSetup` does. */
function settingsIn(text: string): string {
  const all = objectOf(text);
  return all === undefined
    ? text
    : JSON.stringify(Object.entries(all).filter(([key]) => !NO_SETTINGS.includes(key)));
}

function objectOf(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Readonly<Record<string, unknown>>)
      : undefined;
  } catch {
    return undefined;
  }
}

interface PackageScript {
  /** What it runs with what runs before and after it, and the same for each script it calls, for the card. */
  readonly text: string;
  readonly texts: readonly string[];
  readonly starts: NonNullable<CommandFamily["starts"]>;
  readonly file: string;
  /** Other packages of the project whose scripts it can call. */
  readonly others: readonly string[];
  /** Everything a yes to it belongs to. A script that calls others counts with all of them. */
  readonly print: string;
}

/** Programs that start scripts of package.json files. */
const CALLS_SCRIPTS =
  /(?:^|[\s;&|"'(])(?:npm|pnpm|yarn|bun|bunx|npx|run-[sp]|npm-run-all2?|concurrently|turbo|nx|lerna|wireit|node\s+--run)(?=[\s"')]|$)/u;

/** A script of the nearest package.json. */
function textOfScript(root: string, dir: string, name: string): PackageScript | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    const file = path.join(at, "package.json");
    if (exists(file)) return scriptIn(root, file, name);
    if (at === root || path.dirname(at) === at) return undefined;
  }
}

function scriptIn(root: string, file: string, name: string): PackageScript | undefined {
  const scripts = scriptsOf(file);
  if (!scripts.has(name)) return undefined;
  const textOf = (one: string): string =>
    [`pre${one}`, one, `post${one}`].flatMap((key) => scripts.get(key) ?? []).join(" && ");
  const called = [name];
  let calls = false;
  for (const one of called) {
    const text = textOf(one);
    if (!regExpTest(CALLS_SCRIPTS, text)) continue;
    calls = true;
    // `concurrently npm:lint npm:test` names scripts too.
    const words = text
      .split(/[\s;&|"'()]+/u)
      .map((word) => regExpReplace(word, /^(?:npm|pnpm|yarn|bun|node):/u, ""));
    const patterns = words.filter((word) => word.includes("*")).map((word) => word.split("*")[0]!);
    for (const key of scripts.keys())
      if (
        !called.includes(key) &&
        (words.includes(key) || patterns.some((start) => key.startsWith(start)))
      )
        called.push(key);
  }
  const texts = called.map(textOf);
  const others = calls ? packagesNamed(root, path.dirname(file), texts) : [];
  // A script that calls others can start the ones of the same name in the other packages too, whichever it names.
  const named = new Set([...called, ...texts.flatMap((text) => text.split(/[\s;&|"'()]+/u))]);
  const starts = [
    ...texts.map((text) => ({ text, dir: path.dirname(file) })),
    ...others.flatMap((other) =>
      [...scriptsOf(other)]
        .filter(([key]) => named.has(regExpReplace(key, /^(?:pre|post)/u, "")) || named.has(key))
        .map(([, text]) => ({ text, dir: path.dirname(other) })),
    ),
  ];
  return {
    text: texts.map((text, at) => (at === 0 ? text : `${called[at]}: ${text}`)).join("   "),
    texts,
    starts,
    file,
    others,
    print: calls
      ? JSON.stringify([file, ...others].map((one) => [...scriptsOf(one)]))
      : textOf(name),
  };
}

/** The scripts of a package.json; empty when it has none or cannot be read. */
function scriptsOf(file: string): ReadonlyMap<string, string> {
  let all: Readonly<Record<string, unknown>> | undefined;
  try {
    all = objectOf(readFileSync(file, "utf8"));
  } catch {
    all = undefined;
  }
  const scripts = all !== undefined && Object.hasOwn(all, "scripts") ? all.scripts : undefined;
  return new Map(
    typeof scripts === "object" && scripts !== null
      ? Object.entries(scripts).filter((one): one is [string, string] => typeof one[1] === "string")
      : [],
  );
}

/** The package.json files of the folders these texts name, and of all packages of the project when they can start all. */
function packagesNamed(root: string, dir: string, texts: readonly string[]): readonly string[] {
  const words = texts.flatMap((text) => text.split(/[\s=;&|"'()]+/u)).filter((word) => word !== "");
  const all = words.some((word) =>
    regExpTest(
      /^(?:-r|--recursive|-w|-ws|--workspaces?|workspaces?|--filter|-F|turbo|nx|lerna)$/u,
      word,
    ),
  );
  const places = [...words, ...(all ? packagePlaces(dir) : [])].map((place) =>
    path.join(path.resolve(dir, place), "package.json"),
  );
  return [...new Set(places)].filter(
    (file) =>
      file !== path.join(dir, "package.json") && placeIn(root, file) !== undefined && exists(file),
  );
}

/** What a target of a Makefile runs, with the targets in front of it. */
function textOfTarget(file: string, target: string): string {
  let rows: readonly string[];
  try {
    rows = readFileSync(file, "utf8").split("\n");
  } catch {
    return "";
  }
  const names = [target];
  const texts: string[] = [];
  for (const name of names) {
    let inside = false;
    for (const row of rows) {
      const head = regExpExec(/^([\w./ -]+):(?!=)([^#;=]*)(?:;(.*))?/u, row);
      if (head !== null) {
        inside = head[1]!.split(/\s+/u).includes(name);
        if (!inside) continue;
        names.push(...head[2]!.split(/\s+/u).filter((one) => one !== "" && !names.includes(one)));
        texts.push(head[3] ?? "");
      } else if (row.startsWith("\t")) texts.push(inside ? row : "");
      else if (row.trim() !== "" && !row.startsWith("#")) inside = false;
    }
  }
  return texts.join("\n");
}

/** What the shell files of the project among `words` do that no yes may carry. */
function whatShellFilesSend(
  folder: OpenFolder,
  dir: string,
  words: readonly string[],
): NoFamily | undefined {
  for (const { text } of shellFilesOf(folder, dir, words)) {
    const sends = whatTextSends(text, "a file");
    if (sends !== undefined) return sends;
  }
  return undefined;
}

/** The shell files of the project among `words`: their rows without the remarks, and the folder they are started in. */
function shellFilesOf(
  folder: OpenFolder,
  dir: string,
  words: readonly string[],
): readonly { readonly text: string; readonly dir: string; readonly isFile: true }[] {
  const files: { text: string; dir: string; isFile: true }[] = [];
  for (const word of words) {
    const real = regExpTest(/^[\w@.][\w@./-]*$/u, word)
      ? realPlace(path.resolve(dir, word))
      : undefined;
    if (real === undefined || placeIn(folder.root, real) === undefined || isFolder(real)) continue;
    let text: string;
    try {
      if (statSync(real).size > LARGEST_DEFINITION) continue;
      text = readFileSync(real, "utf8");
    } catch {
      continue; // no such file
    }
    if (
      !regExpTest(/\.(?:sh|bash|zsh)$/u, real) &&
      !regExpTest(/^#!.*\b(?:sh|bash|zsh|dash|ksh)\b/u, text)
    )
      continue;
    const rows = text.split("\n").filter((row) => !regExpTest(/^\s*#/u, row));
    files.push({ text: rows.join("\n"), dir, isFile: true });
  }
  return files;
}

/** The folder of a package of this project, by its name in package.json: the folders its workspaces name are looked at. */
function folderOfPackage(dir: string, name: string): string | undefined {
  if (!regExpTest(/^@?[\w./-]+$/u, name) || name.startsWith(".")) return undefined;
  return packagePlaces(dir).find((place) => {
    if (place === name || path.basename(place) === name) return true;
    try {
      const own = objectOf(readFileSync(path.join(dir, place, "package.json"), "utf8"));
      return own !== undefined && Object.hasOwn(own, "name") && own.name === name;
    } catch {
      return false; // no package there
    }
  });
}

/** The folders of the packages that package.json or pnpm-workspace.yaml of `dir` names. */
function packagePlaces(dir: string): readonly string[] {
  const patterns: string[] = [];
  const file = path.join(dir, "package.json");
  try {
    const all = objectOf(readFileSync(file, "utf8"));
    const listed =
      all !== undefined && Object.hasOwn(all, "workspaces") ? all.workspaces : undefined;
    const packages: unknown =
      typeof listed === "object" && listed !== null && Object.hasOwn(listed, "packages")
        ? (listed as { readonly packages?: unknown }).packages
        : listed;
    if (Array.isArray(packages))
      patterns.push(...packages.filter((one): one is string => typeof one === "string"));
  } catch {
    // no package.json here, or one nobody can read
  }
  try {
    const rows = readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8").split("\n");
    for (const row of rows) {
      const one = regExpExec(/^\s+-\s+["']?([^"'#!]+?)["']?\s*$/u, row);
      if (one !== null) patterns.push(one[1]!);
    }
  } catch {
    // not a pnpm workspace
  }
  return patterns.flatMap((pattern) =>
    regExpTest(/[*?]/u, pattern)
      ? (namesOfPattern(dir, regExpReplace(pattern, /\/$/u, "")) ?? [])
      : [pattern],
  );
}
