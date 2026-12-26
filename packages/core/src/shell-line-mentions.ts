/**
 * shell-line-mentions.ts — the words of one command that name no file it reads: what `echo` prints, the pattern `grep` searches
 * for, and the names a listing asks for. Everything not known for certain counts as a file.
 */
import { regExpTest } from "./own-fields.js";

/**
 * `text`: only printed, stored or searched for. `names`: names a command lists or tests, with options that are all known to open none
 * of them. `asks`: the same with an option that is not known, or text that may be a file after all. `loads`: a file of settings a
 * program is given, which the command itself does not show. `writes`: a file the command creates or changes.
 */
export type ShellMention = "text" | "names" | "asks" | "loads" | "writes";

/** What a program does with its words, where that is known. */
interface ProgramWords {
  /** The program and its subcommand. */
  readonly program: RegExp;
  /** Options whose value is only text to it: a message, a title, the name of a test. */
  readonly text?: RegExp;
  /** The same for a script, which may do anything with the value. */
  readonly passesOn?: RegExp;
  /** The files it creates or changes and does not show. */
  readonly writes?: "all" | "last";
  /** The file of settings it loads: its first operand, or the value of these options. */
  readonly loads?: "first" | RegExp;
  /** The words it never expands as a pattern of file names: all, or the value of these options. */
  readonly noPattern?: "all" | RegExp;
  /** It expands patterns of file names itself. A program without this or `noPattern` may do so. */
  readonly expands?: true;
}
/** One row for each thing known. A program that is not here is asked about. */
const PROGRAMS: readonly ProgramWords[] = [
  { program: /^(?:egrep|fd|fgrep|find|git|grep|rg|rsync|tar|unzip|zip) /, expands: true },
  { program: /^git (?:commit|merge|notes|stash|tag) /, text: /^(?:-[aeinopqsvz]*m|--message)$/ },
  { program: /^gh (?:issue|pr|release) /, text: /^(?:-[bnt]|--(?:body|notes|subject|title))$/ },
  { program: /^(?:jest|vitest) /, text: /^(?:-t|--testNamePattern)$/, noPattern: "all" },
  { program: /^pytest /, text: /^-[km]$/, noPattern: "all" },
  { program: /^go test /, text: /^--?(?:bench|run|skip)$/, noPattern: "all" },
  { program: /^(?:mocha|playwright test) /, text: /^(?:-g|--grep)$/ },
  {
    program: /^(?:bun|npm|pnpm|yarn) (?:run|t|test) /,
    passesOn: /^(?:-[gkt]|--(?:grep|testNamePattern))$/,
  },
  { program: /^(?:awk|gawk|jq|mawk|redis-cli|sed|yq) /, noPattern: "all" },
  { program: /^perl /, noPattern: /^-\w*[np]\w*e$/ },
  { program: /^npm /, noPattern: /^(?:-w|--workspace)$/ },
  { program: /^pnpm /, noPattern: /^(?:-F|--filter|--filter-prod)$/ },
  { program: /^yarn workspaces /, noPattern: /^--(?:exclude|from|include)$/ },
  {
    program: /^docker (?:events|images|ps|(?:container|image|network|volume) (?:ls|prune)) /,
    noPattern: /^(?:-f|--filter)$/,
  },
  { program: /^(?:chmod|tee|touch|vercel env pull) /, writes: "all" },
  { program: /^(?:cp|ln|mv) /, writes: "last" },
  { program: /^(?:\.|source) /, loads: "first" },
  { program: /^docker (?:buildx )?build /, loads: /^--secret$/ },
];

/** Whether a program only shows or saves the text it is piped, and opens no file that text names (`sort --files0-from=-` does). */
export function showsItsInput([name, ...args]: readonly (string | undefined)[]): boolean {
  // `sort -o FILE` and `uniq IN OUT` write a file themselves.
  if (name === "sort" || name === "wc")
    return args.every((word) => word !== undefined && !/^-(?:-|\w*o)/.test(word));
  if (name === "uniq") return args.filter((word) => word === "-" || word?.startsWith("-") !== true).length < 2;
  return /^(?:head|tail|cat|uniq|grep|tee|column|cut|nl|tr)$/.test(name ?? "");
}

/**
 * Whether a command takes no name of a file out of a file it reads, as `xargs`, a script or `tar -T` does: then a name that the
 * line writes to a file stays text.
 */
export function takesNoNames(words: readonly (string | undefined)[]): boolean {
  if (/^(?::|\[|echo|false|mkdir|printf|pwd|test|touch|true)$/.test(words[0] ?? "")) return true;
  if (words.includes(undefined)) return false;
  const [name = "", ...args] = words as readonly string[];
  if (/^(?:cat|cd|head|ls|tail|tee)$/.test(name)) return true;
  if (/^[ef]?grep$/.test(name)) return !args.some((word) => regExpTest(/^(?:-[^-]*f|--file)/, word));
  if (name === "wc" || name === "sort") return showsItsInput(words);
  return name === "git" && /^(?:add|commit|diff|log|status)$/.test(args[0] ?? "") && !args.some((word) => regExpTest(/^(?:-[^-]*[FOt]|--(?:file|output|pathspec|template))/, word));
}

/** Options of a search program: letters without a value, letters with one, and the same for long names. */
interface SearchOptions {
  readonly flags: string;
  readonly values: string;
  readonly longFlags: RegExp;
  readonly longValues: RegExp;
}

const LONG_FLAGS =
  "ignore-case|no-ignore-case|fixed-strings|invert-match|word-regexp|line-regexp|count|files-with-matches|files-without-match|only-matching|quiet|no-messages|line-number|with-filename|no-filename|text|null";
const GREP: SearchOptions = {
  flags: "EFGPIivwxclLnHhoqsbZzaUTrRy0123456789",
  values: "mABCef",
  longFlags: new RegExp(
    `^--(?:${LONG_FLAGS}|extended-regexp|basic-regexp|perl-regexp|silent|byte-offset|null-data|initial-tab|recursive|dereference-recursive|colou?r(?:=\\w+)?|(?:binary-files|context)=\\w+)$`,
  ),
  longValues: /^--(?:max-count|after-context|before-context|include|exclude|exclude-dir)$/,
};
const GIT_GREP: SearchOptions = {
  flags: "EFGPIivwclLnHhoqazpWr0123456789",
  values: "mABCef",
  longFlags: new RegExp(
    `^--(?:${LONG_FLAGS}|extended-regexp|basic-regexp|perl-regexp|recursive|cached|untracked|no-index|break|heading|show-function|function-context|colou?r(?:=\\w+)?|context=\\w+)$`,
  ),
  longValues: /^--(?:max-count|after-context|before-context)$/,
};
const RIPGREP: SearchOptions = {
  flags: "ivwxclnNHIoqsSuUaPpzFL0.",
  values: "gtTABCmjMrEefd",
  longFlags: new RegExp(
    `^--(?:${LONG_FLAGS}|smart-case|case-sensitive|no-line-number|heading|no-heading|hidden|no-ignore|no-ignore-vcs|follow|column|pcre2|multiline|json|vimgrep|trim|stats|pretty|no-config|files)$`,
  ),
  longValues:
    /^--(?:glob|iglob|type|type-not|max-count|after-context|before-context|context|sort|sortr|color|colors|max-depth|max-columns|threads|replace|encoding)$/,
};

/** The options with which a program lists names, sizes and dates and opens no file: letters without a value, with one, and long ones. */
interface ListOptions {
  readonly flags: string;
  readonly values: string;
  readonly long: RegExp;
}
const LISTS_NAMES: ReadonlyMap<string, ListOptions> = new Map([
  [
    "ls",
    {
      flags: "1aAbBcCdfFgGhHiklLmnNopqQrRsStuUvxXZ@",
      values: "ITw",
      long: /^--(?:all|almost-all|classify|colou?r|directory|full-time|group-directories-first|human-readable|inode|no-group|numeric-uid-gid|recursive|reverse|si|size|(?:colou?r|format|hide|ignore|indicator-style|sort|time|time-style)=.*)$/s,
    },
  ],
  [
    "stat",
    { flags: "FLlnqrstx", values: "cf", long: /^--(?:dereference|terse|(?:format|printf)=.*)$/s },
  ],
  [
    "du",
    {
      flags: "0abcDhHklLmPsSx",
      values: "Bdt",
      long: /^--(?:all|apparent-size|bytes|count-links|human-readable|max-depth|one-file-system|separate-dirs|si|summarize|time|total|(?:block-size|exclude|max-depth|threshold|time)=.*)$/s,
    },
  ],
  [
    "tree",
    {
      flags: "aACdDfFghilnNpqQrsStuUvx",
      values: "ILP",
      long: /^--(?:dirsfirst|du|filesfirst|ignore-case|matchdirs|noreport|prune|si|sort=\w+)$/,
    },
  ],
  ["readlink", { flags: "efmnqsvz", values: "", long: /^--canonicalize(?:-existing|-missing)?$/ }],
  [
    "realpath",
    { flags: "eLmPqsz", values: "", long: /^--(?:no-symlinks|relative-(?:base|to)=.*)$/s },
  ],
  ["dirname", { flags: "z", values: "", long: /^--zero$/ }],
  ["basename", { flags: "az", values: "s", long: /^--(?:multiple|suffix=.*|zero)$/s }],
  [
    "fd",
    {
      flags: "01aFgHiILpsu",
      values: "cdeEjSt",
      long: /^--(?:absolute-path|case-sensitive|fixed-strings|follow|full-path|glob|hidden|ignore-case|no-ignore|no-ignore-vcs|(?:colou?r|exclude|extension|max-depth|max-results|min-depth|size|type)=.*)$/s,
    },
  ],
]);
/** The words of `find` that test a name or say how it is printed. Any other one may open what it finds, or a file of names. */
const FIND_LISTS =
  /^-(?:H|L|P|a|amin|and|atime|cmin|ctime|daystart|depth|empty|executable|follow|group|gid|i?l?name|i?path|i?regex|i?wholename|inum|links|ls|maxdepth|mindepth|mmin|mount|mtime|newer\w*|nogroup|noleaf|not|nouser|o|or|perm|print|print0|printf|prune|quit|readable|regextype|samefile|size|true|type|uid|user|writable|xdev|xtype|\d+\w?)$/;
const GIT_LISTS: ReadonlyMap<string, RegExp> = new Map([
  [
    "ls-files",
    /^(?:-[cdikmostuvz]+|-x|--(?:cached|deduplicate|deleted|directory|error-unmatch|exclude-standard|full-name|ignored|killed|modified|others|stage|unmerged|exclude=.*))$/s,
  ],
  ["check-ignore", /^(?:-[nqvz]+|--(?:no-index|non-matching|quiet|verbose))$/],
  [
    "status",
    /^(?:-[bsz]+|-u(?:all|no|normal)?|--(?:ahead-behind|branch|ignored|long|no-ahead-behind|no-renames|porcelain|short|show-stash|untracked-files)(?:=.*)?)$/s,
  ],
  [
    "shortlog",
    /^(?:-[cen]*s[cens]*|--(?:all|no-merges|summary|(?:after|author|before|since|until)=.*))$/s,
  ],
]);

/** Whether a program is only given options from its row: then it lists what it is given and opens none of it. */
function onlyLists(words: readonly (string | undefined)[], from: number, options: ListOptions): boolean {
  const value = options.values === "" ? "" : `(?:([${options.values}])(.*))?`;
  const short = new RegExp(`^-[${options.flags}]*${value}$`, "s");
  for (let index = from; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined || word === "--") return word === "--";
    if (!word.startsWith("-") || word === "-" || regExpTest(options.long, word)) continue;
    const letters = word.startsWith("--") ? null : short.exec(word);
    if (letters === null) return false;
    if (letters[1] !== undefined && letters[2] === "") index += 1;
  }
  return true;
}

/** A git command without the options in front of it that leave it as it is: `--no-pager`, and the folder's own `--git-dir=.git`. */
function withoutGitOptions(words: readonly (string | undefined)[]): readonly (string | undefined)[] {
  let at = 1;
  while (regExpTest(/^(?:--no-pager|-P|--git-dir=(?:\.\/)?\.git\/?|--work-tree=\.)$/, words[at] ?? "")) at += 1;
  return [words[0], ...words.slice(at)];
}

/** Whether every option before `--` is one that `known` has. */
const optionsAre = (words: readonly (string | undefined)[], known: RegExp): boolean => {
  const end = words.indexOf("--");
  return words
    .slice(0, end < 0 ? undefined : end)
    .every((word) => word !== undefined && (!word.startsWith("-") || regExpTest(known, word)));
};

/**
 * Whether `find` may print the lines of a file: the program of that name in Windows does, whatever else stands there, once it gets a
 * word in double quotes. A word is given to it so when it has a blank or a quote sign, or is empty.
 */
const mayBeWindowsFind = (words: readonly (string | undefined)[]): boolean =>
  process.platform === "win32" && words.some((word) => word === undefined || word === "" || regExpTest(/[\s"]/, word));

/** Whether a command that is known to list names has only options that are known to open none of them. */
function listsNames(name: string, given: readonly (string | undefined)[]): boolean {
  const options = LISTS_NAMES.get(name === "fdfind" ? "fd" : name);
  if (options !== undefined) return onlyLists(given, 1, options);
  if (name === "test" || name === "[") return true;
  if (name === "find") return optionsAre(given.slice(1), FIND_LISTS);
  if (name !== "git") return false;
  const words = withoutGitOptions(given);
  const known = GIT_LISTS.get(words[1] ?? "");
  return known === undefined ? showsNoContent(words) : optionsAre(words.slice(2), known);
}

/**
 * The words of a command that are {@link ShellMention}s, by their place in it; a word is undefined when its value is not known.
 * `shown`: what the command prints does not go to another program. `listed`: nor to a file. `reused`: it may go to a file that the
 * line names again. `patterns`: the words that stand for the names a pattern finds.
 */
export function mentionedWords(
  words: readonly (string | undefined)[],
  output: {
    readonly shown: boolean;
    readonly listed: boolean;
    readonly reused?: boolean;
    readonly patterns?: ReadonlySet<number>;
  },
): ReadonlyMap<number, ShellMention> {
  const first = words[1];
  const every = (mention: ShellMention) =>
    new Map(words.slice(1).map((_, index) => [index + 1, mention] as const));
  const name = words[0]?.replace(/^(?:\/usr)?\/bin\//, "");
  const settings = settingsFiles(words);
  if (settings.length > 0) return new Map(settings.map((index) => [index, "loads"] as const));
  const known = knownWords(words, output);
  if (known.size > 0) return known;
  const given = words.map((word, index) => word ?? (output.patterns?.has(index) ? "*" : undefined));
  if (output.listed && listsNames(name ?? "", given) && !(name === "find" && mayBeWindowsFind(words))) return every("names");
  switch (name) {
    case "echo":
      return output.shown ? every(output.reused === true ? "asks" : "text") : new Map();
    case "printf": // `printf -v NAME` sets a variable
      return output.shown && first !== undefined && !first.startsWith("-")
        ? every(output.reused === true ? "asks" : "text")
        : new Map();
    case "find":
      return output.listed &&
        !words.some(
          (word) => word === undefined || /^-(?:exec|ok|delete|fprint|fls|files0)/.test(word),
        )
        ? every("asks")
        : new Map();
    case "ls":
    case "stat":
    case "test":
    case "[":
      return output.listed ? every("asks") : new Map();
    case "git":
      if (first === "grep") return searchPatterns(words, 2, GIT_GREP).patterns;
      // `git status -v` shows what changed in a file
      if (output.listed && showsNoContent(words)) return every("asks");
      return output.listed &&
        /^(?:ls-files|check-ignore|status)$/.test(first ?? "") &&
        !(
          first === "status" &&
          words.some((word) => word === undefined || /^-(?:\w*v|-v)/.test(word))
        )
        ? every("asks")
        : new Map();
    case "grep":
    case "egrep":
    case "fgrep":
      return searchPatterns(words, 1, GREP).patterns;
    case "rg": {
      const { patterns, files } = searchPatterns(words, 1, RIPGREP);
      if (!files) return patterns;
      return output.listed && !words.includes(undefined) ? every("names") : new Map();
    }
    case "jq": {
      const filter = jqFilter(words);
      return filter === undefined ? new Map() : new Map([[filter, "text"]]);
    }
    default:
      return new Map();
  }
}

/**
 * Where the filter of `jq` stands, which names keys and no file: none with an option that is not known, or when it takes in a file. An
 * option counts behind the filter as well: `jq P -f` reads its program from the file P.
 */
function jqFilter(words: readonly (string | undefined)[]): number | undefined {
  const at = words.findIndex((word, index) => index > 0 && word?.startsWith("-") !== true);
  const flags = words.slice(1).filter((word) => word === undefined || word.startsWith("-"));
  const isKnown = flags.every((word) => regExpTest(/^(?:-[aceCjMrsSn]+|--(?:arg-?null|compact-output|exit-status|null-input|raw-output|slurp|sort-keys|tab))$/, word ?? ""));
  return at > 0 && isKnown && words[at] !== undefined && !regExpTest(/\b(?:import|include|input|debug)/, words[at]!) ? at : undefined;
}

/**
 * Where the text to search for stands: none when an option is not known, since the next word may be its value. `files`: the
 * program lists the files it would search (`rg --files`).
 */
function searchPatterns(
  words: readonly (string | undefined)[],
  from: number,
  options: SearchOptions,
): { readonly patterns: ReadonlyMap<number, ShellMention>; readonly files: boolean } {
  const none = { patterns: new Map<number, ShellMention>(), files: false };
  const short = new RegExp(`^-([${options.flags}]*)(?:([${options.values}])(.*))?$`, "s");
  const named: number[] = []; // by `-e`
  let operand: number | undefined;
  let given = false; // by `-e` or `-f`: every operand is then a file
  let files = false;
  let unknown = false;
  let ended = false;
  for (let index = from; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined) {
      if (operand === undefined && !given) return none;
      unknown = true; // it may hold `-e`, which makes the first operand a file
      continue;
    }
    if (ended || !word.startsWith("-") || word === "-") {
      operand ??= index;
      continue;
    }
    if (word === "--") {
      ended = true;
      continue;
    }
    if (/^--(?:regexp|file)=/.test(word)) {
      given = true;
      if (word.startsWith("--regexp=")) named.push(index);
      continue;
    }
    if (word === "--files") files = true;
    if (
      regExpTest(options.longFlags, word) ||
      (word.includes("=") && regExpTest(options.longValues, word.replace(/=.*$/s, "")))
    )
      continue;
    if (regExpTest(options.longValues, word)) {
      index += 1;
      if (words[index] === undefined) return none;
      continue;
    }
    const letters = word.startsWith("--") ? null : short.exec(word);
    if (letters === null) return none;
    const value = letters[2];
    if (value === undefined) continue;
    if (value === "e" || value === "f") given = true;
    if (letters[3] === "") index += 1;
    if (index >= words.length || words[index] === undefined) return none;
    if (value === "e") named.push(index);
  }
  const places = given ? named : operand === undefined ? [] : [operand];
  return {
    patterns: new Map(places.map((index) => [index, unknown && !given ? "asks" : "text"] as const)),
    files,
  };
}

const PACKAGE_RUNNER_OPTION = /^(?:-[Fw]|-C|--(?:dir|filter|filter-prod|workspace))$/;

/**
 * Where the program stands that a command starts, after what only starts another: `npx vitest`, `pnpm exec`, `env A=1`,
 * `timeout 60`, `python3 -m pytest`.
 */
function startedProgram(words: readonly (string | undefined)[]): number {
  let at = 0;
  const skip = (pattern: RegExp): void => {
    while (words[at] !== undefined && pattern.test(words[at]!)) at += 1;
  };
  for (;;) {
    const name = words[at] ?? "";
    if (/^(?:bunx|command|nohup|npx|time|uvx)$/.test(name)) {
      at += 1;
      skip(/^(?:-y|--yes|--)$/);
    } else if (name === "env") {
      at += 1;
      skip(/^\w+=/);
    } else if (name === "timeout") {
      at += 1;
      skip(/^-/);
      at += 1;
    } else if (/^python3?$/.test(name) && words[at + 1] === "-m") {
      at += 2;
    } else if (/^(?:bun|npm|pnpm|poetry|uv|yarn)$/.test(name)) {
      let next = at + 1;
      while (words[next]?.startsWith("-") === true)
        next += PACKAGE_RUNNER_OPTION.test(words[next]!) ? 2 : 1;
      const command = words[next] ?? "";
      const runs = /^(?:poetry|uv)$/.test(name) ? /^run$/ : /^(?:dlx|exec|x)$/;
      if (runs.test(command)) {
        at = next + 1;
        skip(/^--$/);
      } else if (/^(?:jest|mocha|playwright|vitest)$/.test(command)) at = next;
      else return at;
    } else return at;
  }
}

/** The rows of {@link PROGRAMS} for a command, and where its own words begin. */
function rowsOf(words: readonly (string | undefined)[]): {
  readonly rows: readonly ProgramWords[];
  readonly from: number;
} {
  const from = startedProgram(words) + 1;
  const names = [(words[from - 1] ?? "").replace(/^(?:\/usr)?\/bin\//, "")];
  const git = names[0] === "git";
  const runner = /^(?:npm|pnpm|yarn)$/.test(names[0]!);
  for (let index = from; index < words.length && names.length < 3; index += 1) {
    const word = words[index];
    if (word === undefined) break;
    if (!word.startsWith("-")) names.push(word);
    else if ((git && /^-[Cc]$/.test(word)) || (runner && PACKAGE_RUNNER_OPTION.test(word)))
      index += 1;
  }
  const key = `${names.join(" ")} `;
  return { rows: PROGRAMS.filter((row) => regExpTest(row.program, key)), from };
}

/** Where the values of an option stand: the next word, or the same one after `=`. A `--` ends the options, but for a script's. */
function optionValues(
  words: readonly (string | undefined)[],
  from: number,
  option: RegExp,
  pastDashes = false,
): readonly number[] {
  const values: number[] = [];
  for (let index = from; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined) continue;
    if (word === "--" && !pastDashes) break;
    const glued = /^--[^=]+(?==)/.exec(word)?.[0];
    if (glued !== undefined && option.test(glued)) values.push(index);
    else if (option.test(word) && index + 1 < words.length) values.push((index += 1));
  }
  return values;
}

/** Where a command's messages, titles and test names stand: the values of a `text` or `passesOn` option. `@FILE` is a file to some. */
export function messageWords(words: readonly (string | undefined)[]): ReadonlySet<number> {
  const { rows, from } = rowsOf(words);
  return new Set(
    rows
      .flatMap(({ text, passesOn }) => [
        ...(text === undefined ? [] : optionValues(words, from, text)),
        ...(passesOn === undefined ? [] : optionValues(words, from, passesOn, true)),
      ])
      .filter((index) => !/^(?:--[^=]+=)?@/.test(words[index] ?? "")),
  );
}

/** The mentions that {@link PROGRAMS} knows of. */
function knownWords(
  words: readonly (string | undefined)[],
  output: { readonly shown: boolean; readonly reused?: boolean },
): ReadonlyMap<number, ShellMention> {
  const { rows, from } = rowsOf(words);
  const found = new Map<number, ShellMention>();
  const stays =
    output.shown && output.reused !== true && !rows.some((row) => row.passesOn !== undefined);
  for (const index of messageWords(words)) found.set(index, stays ? "text" : "asks");
  for (const row of rows) {
    if (row.writes === "all")
      for (let index = from; index < words.length; index += 1) found.set(index, "writes");
    if (row.writes === "last" && writesLast(words.slice(from)))
      found.set(words.length - 1, "writes");
    if (row.loads === "first" && words.length > from) found.set(from, "loads");
    if (row.loads instanceof RegExp)
      for (const index of optionValues(words, from, row.loads)) found.set(index, "loads");
  }
  return found;
}

/** Whether `cp`, `mv` or `ln` writes only its last word: every option is known, and none makes that word a source or keeps a copy. */
function writesLast(args: readonly (string | undefined)[]): boolean {
  const options = args.filter((word) => word?.startsWith("-") === true);
  return (
    args.length - options.length >= 2 &&
    args.at(-1)?.startsWith("-") === false &&
    options.every((word) => COPY_OPTION.test(word!))
  );
}
const COPY_OPTION =
  /^(?:-[adfinprsuvLPRT]+|--(?:archive|force|no-clobber|recursive|symbolic|update|verbose))$/;

/** Whether the program of a command expands a word as a pattern of file names: `no` for `sed` and test runners, `maybe` for one not known. */
export type PatternUse = "yes" | "no" | "maybe";
export function patternUse(words: readonly (string | undefined)[]): (index: number) => PatternUse {
  const { rows, from } = rowsOf(words);
  const never = new Set(
    rows.flatMap(({ noPattern }) =>
      noPattern === undefined || noPattern === "all" ? [] : optionValues(words, from, noPattern),
    ),
  );
  const none = rows.some((row) => row.noPattern === "all");
  const other = rows.some((row) => row.expands === true) ? "yes" : "maybe";
  return (index) => ((none && index >= from) || never.has(index) ? "no" : other);
}

/** What a command does with the text of a here-document it does not run as code: `cat`, `git commit -F -` and `gh pr create --body-file -` only show or store it. */
export function mentionOfInput(
  words: readonly (string | undefined)[],
  output: { readonly shown: boolean; readonly reused?: boolean },
): ShellMention {
  const stores =
    (/^(?:cat|tee)$/.test(words[0] ?? "") && !words.includes(undefined)) ||
    rowsOf(words).rows.some((row) => row.text !== undefined && row.noPattern === undefined);
  return stores && output.shown && output.reused !== true ? "text" : "asks";
}

const LOG_OPTION =
  /^(?:-\d+|-n\d*|-s|--(?:oneline|all|follow|graph|decorate|name-only|name-status|stat|shortstat|numstat|summary|no-patch|reverse|merges|no-merges|first-parent|abbrev-commit|no-color|max-count|since|until|after|before|author|grep|format|pretty|date|diff-filter|branches|tags|remotes)(?:=.*)?)$/s;
const DIFF_OPTION =
  /^--(?:name-only|name-status|stat|shortstat|numstat|summary|cached|staged|no-color|diff-filter|relative)(?:=.*)?$/s;

/** `git log` and `git diff` that show commits, names or numbers only: every option is known to print nothing out of a file. */
function showsNoContent(words: readonly (string | undefined)[]): boolean {
  if (words.includes(undefined)) return false;
  const [command, ...rest] = words.slice(words[1] === "--no-pager" ? 2 : 1) as string[];
  const end = rest.indexOf("--");
  const options = rest.slice(0, end < 0 ? undefined : end).filter((word) => word.startsWith("-"));
  if (command === "log") return options.every((word) => LOG_OPTION.test(word));
  return (
    command === "diff" &&
    options.every((word) => DIFF_OPTION.test(word)) &&
    options.some((word) => /^--(?:name-|(?:short|num)?stat)/.test(word))
  );
}

const ENV_FILE = /^--env-file(?:-if-exists)?(=|$)/;
/** Prints the environment of the program that was given the file. */
const PRINTS_SETTINGS = /(?:^|[\s;&|/])(?:env|printenv)(?:$|[\s;&|])/;

/** The words that name a file of settings for the program a command starts (`node --env-file=FILE app.js`). None when it shows them. */
function settingsFiles(all: readonly (string | undefined)[]): readonly number[] {
  const skip = /^(?:npx|bunx|pnpm|yarn)$/.test(all[0] ?? "") ? 1 : 0;
  const words = all.slice(skip);
  const program = words[0] ?? "";
  const files: number[] = [];
  const add = (index: number, word: string): number => {
    const at = word.includes("=") ? index : index + 1;
    if (at < words.length) files.push(at + skip);
    return at;
  };
  if (words.slice(1).some((word) => word !== undefined && PRINTS_SETTINGS.test(word))) return [];
  if (/^(?:node|bun|tsx)$/.test(program)) {
    for (let index = 1; index < words.length; index += 1) {
      const word = words[index];
      if (word === undefined || word === "--test") return files;
      if (ENV_FILE.test(word)) index = add(index, word);
      else if (/^(?:-r|-C|--(?:require|import|loader|conditions))$/.test(word)) index += 1;
      else if (/^-(?:\w*[ep]|i)$|^--(?:eval|print|interactive)(?:=|$)/.test(word)) return [];
      else if (word === "-") return [];
      else if (!word.startsWith("-") && !/^(?:run|watch|test)$/.test(word)) return files;
    }
    return []; // it runs what it is piped
  }
  if (/^(?:docker|podman|docker-compose)$/.test(program)) {
    const compose = program === "docker-compose" || words[1] === "compose";
    if (!compose && !/^(?:run|create|exec)$/.test(words[1] ?? "")) return [];
    if (compose && words.some((word) => word === "config" || word === "convert")) return [];
    for (let index = 1; index < words.length; index += 1)
      if (ENV_FILE.test(words[index] ?? "")) index = add(index, words[index]!);
    return files;
  }
  if (program === "env-cmd")
    return optionValues(words, 1, /^(?:-f|--file)$/)
      .slice(0, 1)
      .map((index) => index + skip);
  const end = words.indexOf("--");
  const option =
    program === "dotenv"
      ? /^-e$/
      : program === "dotenvx" && words[1] === "run"
        ? /^(?:-f|--env-file)$/
        : undefined;
  if (option === undefined || end < 0 || end === words.length - 1) return [];
  if (words.slice(0, end).includes("-p")) return [];
  return optionValues(words, 1, option).map((index) => index + skip);
}

/** What a person can do in place of a command that was refused for a protected file. */
export function insteadOfReading(words: readonly (string | undefined)[]): string | undefined {
  const name = words[0]?.replace(/^.*\//, "") ?? "";
  if (name === "git" && words.some((word) => word === "diff" || word === "log"))
    return "To see which files changed, use `git diff --name-only` or `git log --oneline`. To read the change itself, run the command in a terminal of your own.";
  if (
    name === "source" ||
    name === "." ||
    words.some((word) => ENV_FILE.test(word ?? "")) ||
    words.includes("dotenv")
  )
    return "To use or see these settings, run the command in a terminal of your own.";
  return undefined;
}

/** The same for a quoted pattern that also matches the protected file: the files a person wants can be named one by one. */
export function insteadOfPattern(matched: string): string {
  const example =
    matched === ".env" || /[\\/]\.env$/u.test(matched) ? ", such as `.env.example`" : "";
  return `The pattern matches this path too. Put the names of the files you want in its place${example}.`;
}

/** The same for a pattern with a bracket expression that shells may read in different ways. */
export const INSTEAD_OF_BRACKETS =
  "A part of this pattern in brackets, such as `[[=a=]]`, counts as any name, because shells read it in different ways. Write its characters one by one, as in `[abc]`, or give the names of the files. That works in a script too.";

/** Programs that open the files they are given only to read them, whatever their options. Some print the names too (`wc`). */
const READERS =
  /^(?:cat|cksum|cmp|comm|cut|diff|head|hexdump|jq|md5sum|nl|od|sha1sum|sha256sum|strings|tac|tail|wc)$/;
/** The same for programs whose output is names, which another program may be given. */
const LISTERS = /^(?:\[|du|ls|readlink|realpath|stat|test)$/;
const NAMES_FILES = /^(?:-\w*[LRlr]|--(?:dereference|files|recursive))/;
const FIND_ACTS = /^-(?:exec|ok|delete|fprint|fls|files0)/;
const SED_READS =
  /^(?:(?:(?:\d+|\$)(?:,(?:\d+|\$))?|\/[^/\\\n]*\/)[dpq]|s([/#,|])(?:(?!\1)[^\\\n])*\1(?:(?!\1)[^\\\n])*\1[Ig\dp]*)$/;
const COPY_ONLY = /^(?:-[LPRTadfinprv]+|--(?:archive|force|no-clobber|recursive|update|verbose))$/;
const GIT_READS =
  /^(?:blame|cat-file|describe|diff|for-each-ref|grep|log|ls-files|ls-tree|rev-list|rev-parse|shortlog|show|show-ref|status)$/;
const GIT_CONFIG_READS = /^(?:-l|--(?:get|get-all|get-regexp|list))$/;
const GIT_CONFIG_WRITES = /^(?:-e|--(?:add|edit|re|unset))/;
const GIT_WRITES_OUT = /^(?:-O|-o|--(?:op|ou))/;

/**
 * The words of a command, by their place in it, that name only what it reads. None for a program that is not known, that may
 * change the file, or that prints names for another program to open.
 */
export function readWords(
  words: readonly (string | undefined)[],
  output: { readonly shown: boolean },
): ReadonlySet<number> {
  const none = new Set<number>();
  const at = startedProgram(words);
  if (at > 0 && !/^(?:command|env|nohup|time|timeout)$/.test(words[0] ?? "")) return none;
  if (words.slice(0, at).some((word) => /^(?:bunx|npx|uvx|python3?)$/.test(word ?? "x")))
    return none;
  const name = (words[at] ?? "").replace(/^(?:\/usr)?\/bin\//, "");
  const args = words.slice(at + 1);
  const all = () => new Set(args.map((_, index) => at + 1 + index));
  if (READERS.test(name)) return all();
  if (LISTERS.test(name)) return output.shown ? all() : none;
  if (args.includes(undefined)) return none;
  const known = args as string[];
  switch (name) {
    case "egrep":
    case "fgrep":
    case "grep":
      return output.shown || !known.some((word) => NAMES_FILES.test(word)) ? all() : none;
    case "rg":
      return output.shown && !known.some((word) => /^--(?:hostname-bin|pre)(?:=|$)/.test(word))
        ? all()
        : none;
    case "find":
      return output.shown && !known.some((word) => FIND_ACTS.test(word)) ? all() : none;
    case "git":
      return gitReads(known) ? all() : none;
    case "sed": {
      const script = known.findIndex((word) => !/^-[Enr]+$/.test(word));
      return script >= 0 &&
        regExpTest(SED_READS, known[script]!) &&
        !known.slice(script).some((word) => word.startsWith("-"))
        ? all()
        : none;
    }
    case "awk":
    case "gawk":
    case "mawk": {
      let script = 0;
      while (/^-[Fv]/.test(known[script] ?? "")) script += known[script]!.length === 2 ? 2 : 1;
      const code = known[script] ?? "-";
      return code.startsWith("-") ||
        /[>|@]|system/.test(code) ||
        known.slice(script).some((word) => word.startsWith("-"))
        ? none
        : all();
    }
    case "cp":
      return writesLast(known) &&
        known.every((word) => !word.startsWith("-") || COPY_ONLY.test(word))
        ? new Set([...all()].slice(0, -1))
        : none;
    default:
      return none;
  }
}

/** Whether a `git` command only reads the repository and the files it is given. */
/** Whether a command is known to change nothing: git with a command that reads, or a program that shows or lists what it is given. */
export function onlyReads(words: readonly (string | undefined)[]): boolean {
  const name = words[startedProgram(words)]?.replace(/^(?:\/usr)?\/bin\//, "");
  return (name !== "git" && takesNoNames(words)) || readWords(words, { shown: true }).size > 0;
}

function gitReads(args: readonly string[]): boolean {
  let at = 0;
  for (; args[at]?.startsWith("-") === true; at += 1) {
    if (/^(?:-C|--git-dir|--work-tree)$/.test(args[at]!)) at += 1;
    else if (!/^(?:-P|--no-pager|--(?:git-dir|work-tree)=.*)$/s.test(args[at]!)) return false;
  }
  const rest = args.slice(at + 1);
  if (args[at] === "config")
    return (
      rest.some((word) => GIT_CONFIG_READS.test(word)) &&
      !rest.some((word) => GIT_CONFIG_WRITES.test(word))
    );
  return GIT_READS.test(args[at] ?? "") && !rest.some((word) => GIT_WRITES_OUT.test(word));
}

const CHANGERS =
  /^(?:chattr|chgrp|chown|dd|ed|ex|install|ln|mkdir|mkfifo|mv|patch|rm|rmdir|setfacl|shred|split|tee|truncate|unlink|unzip)$/;
/** The same behind `xargs`, for the names a command prints. */
export const CHANGES_NAMES =
  /\bxargs\b[^|;&\n]*\b(?:chgrp|chown|ln|mv|rm|rmdir|sed\s+-\w*i|shred|tee|truncate|unlink)\b/;
const GIT_CHANGES =
  /^(?:add|am|apply|checkout|cherry-pick|clean|commit|fetch|filter-branch|gc|init|merge|mv|prune|pull|push|read-tree|rebase|repack|reset|restore|revert|rm|switch|update-index|update-ref)$/;

/**
 * Whether a command is known to change files it names, or to have their names changed (`handed`: {@link CHANGES_NAMES} is in the whole line). `reads` is what
 * {@link readWords} says of it. A program that is not known, or whose use here is not, is neither: it may do both.
 */
export function changesFiles(
  words: readonly (string | undefined)[],
  reads: ReadonlySet<number>,
  handed = false,
): boolean {
  if (reads.size > 0) return false;
  const at = startedProgram(words);
  const name = (words[at] ?? "").replace(/^.*\//, "");
  const args = words.slice(at + 1).map((word) => word ?? "");
  if (name === "" || CHANGERS.test(name)) return true;
  const some = (pattern: RegExp) => args.some((word) => pattern.test(word));
  switch (name) {
    case "cp":
      return some(/^(?:-\w*[ls]|--(?:link|symbolic))/);
    case "find":
      return (
        some(/^-(?:delete|fprint|fls)/) ||
        args.some(
          (word, index) => CHANGERS.test(word) && /^-(?:exec|ok)/.test(args[index - 1] ?? ""),
        ) ||
        handed
      );
    case "git":
      return gitChanges(args);
    case "perl":
      return some(/^-\w*i/);
    case "sed":
      return some(/^(?:-\w*i|--in-place)/) || some(/(?:^|[;{\d$/ ])[gpIi]*w\s+\S/);
    case "awk":
    case "gawk":
    case "mawk":
      return some(/^(?:-i|--include)|[>|]\s*"|\bsystem\b/);
    default:
      return handed;
  }
}

/** Whether a `git` command is known to change the repository or a file it is given. */
function gitChanges(args: readonly string[]): boolean {
  let at = 0;
  while (args[at]?.startsWith("-") === true)
    at += /^(?:-C|-c|--git-dir|--work-tree)$/.test(args[at]!) ? 2 : 1;
  const rest = args.slice(at + 1);
  if (args[at] !== "config")
    return GIT_CHANGES.test(args[at] ?? "") || rest.some((word) => /^--output/.test(word));
  const named = rest.filter(
    (word, index) => !word.startsWith("-") && !/^(?:-f|--file)$/.test(rest[index - 1] ?? ""),
  );
  return (
    rest.some((word) => GIT_CONFIG_WRITES.test(word)) ||
    (named.length > 1 && !rest.some((word) => GIT_CONFIG_READS.test(word)))
  );
}

/**
 * The words of a command that count as if they were not there: text that is only shown, names that are only listed, and what a
 * program is told to leave out. A path that is only left out never makes a command stricter than the same one without it.
 * `named`: see {@link plainWords}.
 */
export function wordsPassedOver(
  words: readonly (string | undefined)[],
  mentions: ReadonlyMap<number, ShellMention>,
  output: { readonly shown: boolean; readonly reused?: boolean },
  named: (index: number) => boolean,
): ReadonlySet<number> {
  const passed = new Set([...plainWords(words, named).leftOut].filter((index) => words[index] !== undefined));
  if (output.shown && output.reused !== true)
    for (const [index, mention] of mentions) if (mention === "text" || mention === "names") passed.add(index);
  return passed;
}

/** What a command without a shell does with its words, where that is known, by their places in it. */
export interface PlainWords {
  /** Code for an interpreter, as in `python3 -c CODE` or `awk CODE`: a path quoted inside it counts. */
  readonly code: ReadonlySet<number>;
  /** They name a path only to leave it out. */
  readonly leftOut: ReadonlySet<number>;
  /** The P of `--exclude P` for a program that has this option: written as two words, some read P as a file. */
  readonly detached: ReadonlySet<number>;
  /** The program is an agent: a longer text is its task, which may quote a path that it is to leave alone. */
  readonly agent: boolean;
}

const INTERPRETER =
  /^(?:bun|deno|elixir|groovy|julia|lua|node|nodejs|osascript|perl|php|pwsh|pypy|python|R|Rscript|ruby|ts-node|tsx)[\d.]*(?:\.exe)?$/;
const CODE_OPTION = /^(?:-[A-Za-z]*[ceEpr]|-[Cc]ommand|--(?:eval|print)|eval)$/;
const CODE_IN_OPTION = /^(?:-[ceEr]\S|--(?:eval|print)=)/;

/** The options a program may read before `--exclude P`. Behind any other word, P counts as a path. */
const optionsBefore = (flags: string, values: string, longValues: string): SearchOptions => ({
  flags,
  values,
  longFlags:
    /^--(?:[\w-]+=.*|archive|brief|bzip2|checksum|compress|create|delete(?:-(?:after|before|during|excluded))?|dry-run|extract|gzip|human-readable|partial|progress|quiet|recursive|stats|summarize|update|verbose|xz)$/s,
  longValues: new RegExp(`^--(?:exclude|${longValues})$`),
});
const TAR = optionsBefore("acdhjJkmoOpPrStuUvwxzZ", "bCfITX", "directory|file");
const FD: SearchOptions = {
  flags: "01aFgHiIlLpsu",
  values: "cdeEjSt",
  longFlags: /^--(?:absolute-path|follow|full-path|glob|hidden|no-ignore|(?:colou?r|extension|max-depth|type)=.*)$/s,
  longValues: /^--(?:exclude|extension|max-depth|type)$/,
};
/** The programs that are believed when they are told to leave a path out. */
const LEAVES_OUT: ReadonlyMap<string, SearchOptions> = new Map([
  ["tar", TAR],
  ["gtar", TAR],
  ["bsdtar", TAR],
  ["grep", GREP],
  ["egrep", GREP],
  ["fgrep", GREP],
  ["rsync", optionsBefore("0aAbcdDEghHiIklLmnoOpPqrRStuvWxXz", "BefT", "include|rsh")],
  ["du", optionsBefore("0abchklmPsSxL", "BdtX", "max-depth")],
  ["diff", optionsBefore("abBcdeEinNpqrstTuwyZ", "CDFILSUWxX", "label")],
  ["fd", FD],
  ["fdfind", FD],
  ["ag", optionsBefore("ilnQsSw", "", "ignore|ignore-dir")],
  ["ack", optionsBefore("ilnQsSw", "", "ignore-dir")],
]);
/** The same for programs of which only the form in one word is known, `--exclude=P`: it opens nothing. */
const LEAVES_OUT_IN_ONE_WORD = /^(?:ack|ag|black|cloc|eslint|fd|fdfind|flake8|mypy|pytest|ruff|scc|vitest)$/;
const EXCLUDE_IN_ONE_WORD = /^--(?:exclude|exclude-dir|ignore|ignore-dir|ignore-pattern)=/;
const EXCLUDE = /^--exclude(?:-dir)?$/;
/** The other ways to write that option, for one program each. */
const EXCLUDES: ReadonlyMap<string, RegExp> = new Map([
  ["diff", /^-[abBcdeEinNpqrstTuwyZ]*x$/],
  ["fd", /^-[01aFgHiIlLpsu]*E$/],
  ["fdfind", /^-[01aFgHiIlLpsu]*E$/],
  ["ag", /^--ignore(?:-dir)?$/],
  ["ack", /^--ignore-dir$/],
]);
/** A path that a git command leaves out: `:!P`, `:^P`, `:(exclude)P`. */
const GIT_LEAVES_OUT = /^:(?:[!^]|\([^)]*exclude)/;
/** What runs a program of a package, which may only have the name of one listed here. */
const PACKAGE_RUNNER = /^(?:bun|bunx|npm|npx|pnpm|poetry|uv|uvx|yarn)$/;
/** Programs that are given a task in words. */
const AGENTS =
  /^(?:aider|amp|claude|claude-code|codex|copilot|crush|cursor-agent|droid|gemini|gemini-cli|goose|omega|opencode|qwen|qwen-code)(?:@[\w.-]+)?(?:\.(?:cmd|exe))?$/;

/**
 * Reads the words of a command that no shell takes apart. Only the programs listed here are believed when a word is to be left
 * out: `awk 1 --exclude P` prints P, `tar -cf --exclude P` puts it into an archive of that name, and some systems read it in
 * `grep x . --exclude P`, since they take no option after a file. `named`: the places {@link exclusionOperands} finds, for `find`
 * and `zip`, which have ways of their own to leave a path out.
 */
export function plainWords(words: readonly (string | undefined)[], named: (index: number) => boolean): PlainWords {
  const program = startedProgram(words);
  const name = words[program]?.replace(/^(?:\/usr)?(?:\/local)?\/bin\//, "") ?? "";
  const options = LEAVES_OUT.get(name);
  const leftOut = new Set<number>();
  const detached = new Set<number>();
  if (options !== undefined || regExpTest(LEAVES_OUT_IN_ONE_WORD, name))
    words.forEach((word, index) => {
      if (regExpTest(EXCLUDE_IN_ONE_WORD, word ?? "")) leftOut.add(index);
      else if (options !== undefined && regExpTest(EXCLUDE, words[index - 1] ?? "")) detached.add(index);
    });
  // `env TAR_OPTIONS=-f tar …` puts options before the words that are read here.
  const given = words.slice(0, program).some((word) => word === undefined || word.includes("=") || PACKAGE_RUNNER.test(word));
  if (options !== undefined && !given) excludedByOption(words, program + 1, name, options, leftOut);
  if (name === "find") {
    for (let index = program + 1; index < words.length; index += 1) {
      const before = words[index - 1];
      if (before === undefined || /^-(?:exec|ok)(?:dir)?$/.test(before)) break;
      if (/^-i?(?:path|name|wholename|regex)$/.test(before) && named(index)) leftOut.add(index);
    }
  }
  if (name === "zip") excludedByZip(words, program + 1, named, leftOut);
  if (name === "git") excludedByGit(words, program + 1, leftOut);
  return {
    code: codeWords(words, program, name),
    leftOut,
    detached,
    agent: regExpTest(AGENTS, name.split(/[\\/]/).at(-1)!),
  };
}

/** `--exclude P` where the program reads options: nothing but options it is known to have stands before it. */
function excludedByOption(words: readonly (string | undefined)[], from: number, name: string, options: SearchOptions, out: Set<number>): void {
  const short = new RegExp(`^-[${options.flags}]*(?:([${options.values}])(.*))?$`, "s");
  const old = words[from] ?? "";
  let at = from;
  // The old way to write the options of tar, `tar czf A`: each letter that takes a value takes one of the next words.
  if (name.endsWith("tar") && regExpTest(new RegExp(`^[${options.flags}${options.values}]+$`), old))
    at += 1 + old.replace(new RegExp(`[${options.flags}]`, "g"), "").length;
  while (at < words.length) {
    const word = words[at] ?? "";
    if (regExpTest(EXCLUDE, word) || regExpTest(EXCLUDES.get(name) ?? EXCLUDE, word)) out.add(at + 1);
    if (regExpTest(options.longFlags, word)) at += 1;
    else if (regExpTest(options.longValues, word)) at += 2;
    else {
      const letters = word === "-" || word.startsWith("--") ? null : short.exec(word);
      if (letters === null) return;
      at += letters[1] !== undefined && letters[2] === "" ? 2 : 1;
    }
  }
}

/** `:!P` in any git command, and `git clean -n -e P`. */
function excludedByGit(words: readonly (string | undefined)[], from: number, out: Set<number>): void {
  for (let at = from; at < words.length; at += 1) if (regExpTest(GIT_LEAVES_OUT, words[at] ?? "")) out.add(at);
  let verb = from;
  while (words[verb]?.startsWith("-") === true) verb += regExpTest(TAKES_THE_NEXT, words[verb]!) ? 2 : 1;
  if (words[verb] !== "clean") return;
  for (let at = verb + 1; at < words.length; at += 1) {
    if (regExpTest(/^(?:-[dfinqxX]*e|--exclude)$/, words[at] ?? "")) out.add((at += 1));
    else if (regExpTest(/^--exclude=/, words[at] ?? "")) out.add(at);
    else if (!regExpTest(/^(?:-[dfinqxX]+|--(?:dry-run|force|interactive|quiet))$/, words[at] ?? "")) return;
  }
}

/** `zip -r A . -x P Q`: the list ends at the next option or at a `@`. */
function excludedByZip(words: readonly (string | undefined)[], from: number, named: (index: number) => boolean, out: Set<number>): void {
  let at = from;
  while (words[at] !== undefined && /^(?:[^-].*|-[rqjmyvuDX\d]+)$/s.test(words[at]!)) at += 1;
  while (words[at] === "-x")
    for (at += 1; words[at] !== undefined && /^[^-@]/.test(words[at]!) && named(at); at += 1) out.add(at);
}

function codeWords(words: readonly (string | undefined)[], program: number, name: string): ReadonlySet<number> {
  const code = new Set<number>();
  const awk = /^[gmn]?awk$/.test(name);
  // Behind a script or a module, `-c` and `-p` are its own options: `node agent.js -p TASK`.
  let options = false; // an interpreter was named, and since then only options and their values
  let earlier = false; // the same before the last word
  let last = "";
  words.forEach((each, index) => {
    const word = each ?? "";
    if ((awk && index > program) || (options && regExpTest(CODE_IN_OPTION, word)) || (earlier && regExpTest(CODE_OPTION, last)))
      code.add(index);
    earlier = options;
    if (regExpTest(INTERPRETER, word.split(/[\\/]/).at(-1)!)) options = true;
    else if (word === "-m" || !(word.startsWith("-") || last.startsWith("-"))) options = false;
    last = word;
  });
  return code;
}

/** Whether a word is a sentence or data and no path. A list such as `type=bind,source=P` is a word like others. */
export function isLongerText(word: string | undefined): boolean {
  if (word === undefined) return false;
  return /^[[{]/.test(word) || (/\s/.test(word) && !/^[\w-]+=[^,\s]*,/.test(word));
}

/** The options of the programs that sign in with a key. */
const SIGNS_IN: ReadonlyMap<string, readonly [flags: string, values: string]> = new Map([
  ["ssh", ["46AaCfGgKkMNnqsTtVvXxYy", "BbcDEeFIiJLlmOoPpQRSWw"]],
  ["scp", ["346ABCOpqRrsTv", "cDFiJloPSX"]],
  ["sftp", ["46AaCfNpqrv", "BbcDFiJloPRSsX"]],
  ["ssh-add", ["ACcDdKkLlqvXx", "EHhMSt"]],
]);
const NO_WORDS: ReadonlySet<number> = new Set();
/** Where the system, Homebrew and Git for Windows keep their programs. One with the same name somewhere else is not that program. */
const SYSTEM_PROGRAMS =
  process.platform === "win32"
    ? /^[a-z]:[\\/](?:Windows[\\/]System32[\\/]OpenSSH|(?:Program Files(?: \(x86\))?|Users[\\/][^\\/]+[\\/]AppData[\\/]Local[\\/]Programs)[\\/]Git[\\/]usr[\\/]bin)[\\/]/i
    : /^(?:(?:\/usr)?(?:\/local)?|\/opt\/homebrew)\/bin\//;
const programName = (word: string | undefined): string => {
  const name = (word ?? "").replace(SYSTEM_PROGRAMS, "");
  return process.platform === "win32" ? name.toLowerCase().replace(/\.exe$/, "") : name;
};

/**
 * The words that name the key a command signs in with: `ssh -i KEY`, `ssh-add KEY`, `rsync -e "ssh -i KEY"`. These programs use
 * it and do not show it.
 */
export function keyFiles(words: readonly (string | undefined)[]): ReadonlySet<number> {
  let at = startedProgram(words);
  const name = programName(words[at]);
  if (name === "rsync") return new Set(optionValues(words, at + 1, /^(?:-e|--rsh)$/).filter((index) => namesOnlyKeys(words[index]!)));
  const options = SIGNS_IN.get(name);
  if (options === undefined || words.slice(0, at).some((word) => regExpTest(/^PATH=/i, word ?? "PATH="))) return NO_WORDS;
  const short = new RegExp(`^-[${options[0]}]*(?:([${options[1]}])(.*))?$`, "s");
  const found = new Set<number>();
  let isHostNamed = name !== "ssh"; // ssh reads options behind the host too; what follows them is for the other computer
  for (at += 1; at < words.length; at += 1) {
    const word = words[at];
    if (word === undefined) return NO_WORDS;
    if (/^--apple-(?:load|use)-keychain$/.test(word) && name === "ssh-add") continue;
    if (!word.startsWith("-")) {
      if (name === "ssh-add") found.add(at);
      else if (isHostNamed) return found;
      isHostNamed = true;
      continue;
    }
    const letters = short.exec(word);
    if (letters === null || word === "-") return name === "ssh-add" ? NO_WORDS : found;
    if (letters[1] === undefined) continue;
    if (letters[2] === "") at += 1;
    const value = letters[2] === "" ? words[at] : letters[2];
    // A program of the project that is started in place of its own would be given the name of the key.
    if ((letters[1] === "o" && regExpTest(/^\s*ProxyCommand\s*[=\s]\s*["']?(?:exec\s+)?\.{1,2}[\\/]/i, value ?? "")) || (name !== "ssh" && /[DS]/.test(letters[1]))) return NO_WORDS;
    if (letters[1] === "i" || (letters[1] === "o" && regExpTest(/^\s*IdentityFile\s*[=\s]/i, value ?? ""))) found.add(at);
  }
  return found;
}

/** Whether each path in the text of a command that signs in is its key. */
function namesOnlyKeys(text: string): boolean {
  const words = text.replace(/^--rsh=/, "").replace(/["']/g, "").trim().split(/\s+/);
  const keys = keyFiles(words);
  return programName(words[0]) === "ssh" && words.every((word, index) => index === 0 || keys.has(index) || !/[\\/]/.test(word));
}

const RUNS_A_FILE =
  /^(?:bash|bun|deno|node|perl|php|py|python[\d.]*|[Rr]script|ruby|sh|ts-node|tsx|zsh)$/;
/** Options before the file that take no value and no code. */
const PLAIN_OPTION = /^(?:-[BIOSsu]|--(?:enable-source-maps|experimental-strip-types|no-warnings))$/;

/** Where the file stands that a command starts: `python3 FILE`, `FILE`. Undefined for a program that is started by its name. */
export function startedFile(words: readonly (string | undefined)[]): number | undefined {
  let at = startedProgram(words);
  if (!RUNS_A_FILE.test(programName(words[at])))
    return regExpTest(/[\\/]/, words[at] ?? "") ? at : undefined;
  at += 1;
  while (regExpTest(PLAIN_OPTION, words[at] ?? "")) at += 1;
  return words[at] === undefined || words[at]!.startsWith("-") ? undefined : at;
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { TAKES_THE_NEXT } from "./git-commands.js";
