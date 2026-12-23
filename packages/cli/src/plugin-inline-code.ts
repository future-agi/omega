/**
 * How the command of a plugin's server uses a variable that the plugin sets, for the question before an install.
 *
 * - "runs": what the command runs can hold it, as in `sh -c "$NAME"`, `tar -I '$NAME'`, or `$NAME` in the value of
 *   another variable. The question shows its value, also when the name sounds like a secret.
 * - "passed": it is only handed on, in one of the few places where nothing runs it: alone after an option such as
 *   `--token`, in a header, in a plain web or database address, as `env NAME=$NAME program`, or with `docker run -e NAME`.
 * - "unsure": all between the two, also a place of the second kind when the program is a shell or another one that runs
 *   text. So is every variable next to one that loads code, such as `NODE_OPTIONS`: code can put a name together from
 *   parts, which is not looked for. The value may stay hidden, but the question warns that the command can run it.
 * - "unnamed": the command does not name it.
 */
import { regExpReplace, regExpTest, regExpTester } from "./own-fields.js";

export type VariableUse = "runs" | "unsure" | "passed" | "unnamed";

const ANY = /^/u;
type RunsText = readonly (readonly [program: RegExp, option: RegExp])[];
const SHELL =
  /^(?:(?:r?ba|da|a|z|(?:m|pd|o|lo|l)?k|ya|po|t?c|fi)?sh|nu|elvish|xonsh)(?:-?\d[\d.]*)?$/u;
const RUNS_ARGUMENTS =
  /^(?:powershell|pwsh|[gmn]?awk|eval|watch|parallel|xargs|concurrently|cross-env(?:-shell)?)$/u;
/** Interpreters of a language other than a shell's, and the option before a text they run. Such a text can build a name from parts. */
const INTERPRETERS: RunsText = [
  [/^(?:node\d*|nodejs|bun|tsx|deno|ts-node)$/u, /^-[a-z]*[ep]|^--(?:eval|print)(?:=|$)|^eval$/iu],
  [/^(?:python|pypy)[\d.]*w?$/u, /^-[a-z]*c/iu],
  [/^(?:perl|ruby|lua|luajit|osascript|rscript|r)[\d.]*$/u, /^-[^-]*e/iu],
  [/^php[\d.]*$/u, /^-[rbe]/iu],
];
/** Programs that run a text they are given, and the option that says so. */
const RUN_TEXT: RunsText = [
  [SHELL, /^[-+][a-z]*c|^--(?:init-)?commands?(?:=|$)|^--execute/iu],
  [/^cmd$/u, /^\/[a-z:]*[ckr]/iu],
  ...INTERPRETERS,
  [/^env$/u, /^-[a-z0]*S|^--split-string/u],
  [
    /^(?:npx|npm|pnpm|pnpx|bunx|yarn|su|script|flock|runuser|sg)$/u,
    /^-c|^--(?:call|command|shell-mode)/u,
  ],
  [/^(?:yarn|bun)$/u, /^exec$/u],
  [RUNS_ARGUMENTS, ANY],
];
const testers = (programs: RunsText) =>
  programs.map(([program, option]) => [regExpTester(program), regExpTester(option)] as const);
const RUNNERS = testers(RUN_TEXT);
const INTERPRETER_RUNNERS = testers(INTERPRETERS);
/** Other programs that give their arguments to a shell, or run what stands in a variable. */
const OTHER_RUNNER =
  /^(?:cmd|[gbnd]?make|mingw32-make|just|rake|su|sg|script|flock|runuser|ssh|mosh|tmux|screen|socat|expect|tclsh|wish|entr|nodemon|watchexec|hyperfine|nix-shell|find|busybox|toybox)$/u;
const runsWhatItIsGiven = (program: string): boolean =>
  [SHELL, RUNS_ARGUMENTS, OTHER_RUNNER].some((runner) => regExpTest(runner, program));
/** An argument with a module in it, or with a sign that ends or starts a command for a shell. */
const isCode = regExpTester(/\bdata:|[;|&<>`(]/iu);
/** Words that say all they do: nothing in them stands for something else. */
const isPlainText = regExpTester(/^[\w\s.~:/@+,=-]*$/u);
/** Code that can reach a variable without its name standing there. */
const ANY_VARIABLE =
  /\$\{!|![^!\s]+!|\$\$|\$\{\(|_SERVER\b|\b(?:eval|exec|call|env|printenv|environ|getenv|set|declare|typeset|local|export|compgen|iex|invoke-expression|function)\b|_ENV\b/iu;
/** A longer line is taken for one that runs text, without a look at every word of it. */
const MOST_LOOKS = 10_000;
/** A longer name is not looked for in the text: it is taken for one that the text uses. */
const LONGEST_NAME = 200;
const isOption = regExpTester(/^(?:[-+]|\/[a-z?]+(?::|$))/iu);
/** The name of a program without its folder and ending. */
function programOf(word: string): string {
  const name = word
    .slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .toLowerCase();
  return [".exe", ".cmd", ".bat"].some((end) => name.endsWith(end)) ? name.slice(0, -4) : name;
}

/** The arguments from the first one that a shell or an interpreter runs as text, or nothing. A script file ends its options. */
function inlineCode(words: readonly string[], runners = RUNNERS): string {
  const parts = words.flatMap((word, at) =>
    word
      .split(/[\s"'`;|&(){}]+/u)
      .filter((text) => text !== "")
      .map((text) => ({ text, at })),
  );
  let looks = 0;
  for (const [from, { text }] of parts.entries()) {
    if ((looks += 1) > MOST_LOOKS) return words.join("\n");
    const program = programOf(text);
    const runsText = runners.filter(([isProgram]) => isProgram(program));
    if (runsText.length === 0) continue;
    for (let next = from + 1; next < parts.length; next += 1) {
      const part = parts[next]!;
      if ((looks += 1) > MOST_LOOKS) return words.join("\n");
      if (runsText.some(([, isText]) => isText(part.text))) return words.slice(part.at).join("\n");
      if (!isOption(part.text) && !(next > from + 1 && isOption(parts[next - 1]!.text))) break;
    }
  }
  return "";
}

/** Is one of the words a program that runs what it is given? With very many words the answer is yes without a look. */
function namesRunner(words: readonly string[]): boolean {
  const parts = new Set(words.flatMap((word) => word.split(/[\s"'`;|&(){}=]+/u)));
  return parts.size > MOST_LOOKS || [...parts].some((part) => runsWhatItIsGiven(programOf(part)));
}

/** Options whose value many programs run as text or load as code: `-c`, `-ic`, `--eval`, `--to-command`. */
const TEXT_OPTION = String.raw`(?:[-+/][a-z]{0,3}[cer]|-{1,2}(?:[\w.]+-)*(?:call|eval|exec|execute|run|commands?|cmd|print|import|require|loader|shell|script|expression|code|hook))`;
const isTextOption = regExpTester(new RegExp(`^${TEXT_OPTION}$`, "i"));
const joinsText = regExpTester(
  new RegExp(`^(?:${TEXT_OPTION}|[^\\s=]*(?:command|cmd|shell|editor|pager|hook))=`, "i"),
);
const ADDRESS = String.raw`^(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/`;
const PLAIN = String.raw`[\w.~:/?#@%+,=-]|\$\w|\$\{(?:(?:env|config|input):)?\w+\}`;
/** A web or database address in which a shell finds nothing but the names of variables. */
const isAddress = regExpTester(new RegExp(`${ADDRESS}(?:${PLAIN})*$`, "i"));
/** The same with `&` before a `name=`, which a shell takes for the end of a command. */
const isLongAddress = regExpTester(new RegExp(`${ADDRESS}(?:${PLAIN}|&(?=[\\w.%-]+=))*$`, "i"));
const takesAddress = regExpTester(/(?:ur[li]|endpoint|address|server|host|origin|remote)$/iu);
/** The end of the name of an option or a variable that takes a secret. */
const SECRET = String.raw`(?:token|key|secret|pass(?:word|wd|phrase)?|pat|auth(?:orization)?|bearer|credentials?)`;
const takesSecret = regExpTester(new RegExp(`^--?(?:[\\w.-]*[-_.])?(?:api)?${SECRET}$`, "i"));
/** Names whose value nothing runs. `--pre-auth` and `--tls-pass` are none: they can take a command. */
const isKnownSecret = regExpTester(
  /^-{0,2}(?:(?:[\w.-]*[-_.])?(?:api)?(?:token|key|secret|password|passwd|passphrase|credentials?)|pass|pat|auth|authorization|bearer)$/iu,
);
const takesHeader = regExpTester(/^(?:-H|--headers?)$/u);
/** What may stand before a reference that is only passed on: `--token=` or `API_KEY=`, and in a header `X-Key: ` or `Authorization: Bearer `. */
const SECRET_LEAD = String.raw`-{0,2}(?:[\w.-]*[-_.])?(?:api)?${SECRET}=`;
const HEADER_LEAD = String.raw`[\w-]+:\s*(?:(?:bearer|basic|token)\s+)?`;
const setsVariable = regExpTester(/^(?:-e|--env)$/u);
const isSetting = regExpTester(/^\w+=/u);

const isContainerProgram = regExpTester(/^(?:docker|podman|nerdctl)$/u);
/** Options of `docker run` and `docker exec` that take no value. Any other one is read as if the next word were its value. */
const isContainerSwitch = regExpTester(
  /^(?:-[itdPq]+|--(?:detach|init|interactive|no-healthcheck|oom-kill-disable|privileged|publish-all|quiet|read-only|rm|sig-proxy|tty)|--[a-z-]+=.*)$/su,
);
/**
 * The places of the words that set a variable for the program after them: `NAME=value` after `env`, and the word after
 * `-e` or `--env` among the options of `docker run`, before the image and its own command.
 */
function settingPlaces(words: readonly string[]): ReadonlySet<number> {
  const found = new Set<number>();
  const program = programOf(words[0]!);
  if (program === "env") for (let at = 1; isSetting(words[at] ?? ""); at += 1) found.add(at);
  if (!isContainerProgram(program)) return found;
  let at = words[1] === "container" ? 2 : 1;
  if (!regExpTest(/^(?:run|exec|create)$/u, words[at] ?? "")) return found;
  for (at += 1; words[at]?.startsWith("-") === true; at += isContainerSwitch(words[at]!) ? 1 : 2)
    if (setsVariable(words[at]!)) found.add(at + 1);
  return found;
}

/** A line that goes on (`\` or `^` before its end) and the `^` of cmd can stand inside a name. */
const joinedLines = (text: string): string => regExpReplace(text, /\\\r?\n|\^(?:\r?\n)?/gu, "");
/** A part that a shell runs on its own. */
const isRunIn = regExpTester(/\$\(|`/u);
/** Can a program that puts variables into this value of another one reach every variable? */
const reachesEvery = (value: string): boolean =>
  regExpTest(/\$\{[!(]/u, value) || (isRunIn(value) && regExpTest(ANY_VARIABLE, value));
const isOneWord = regExpTester(/^[\w.~:/@%+,=-]*$/u);
/** A value that is a text, not one word or an address, and as code could reach a variable without its name. */
const isTextForAny = (value: string): boolean =>
  !isOneWord(value) && !isLongAddress(value) && regExpTest(ANY_VARIABLE, joinedLines(value));
const wordsOf = (text: string): ReadonlySet<string> =>
  new Set(joinedLines(text).toLowerCase().split(/\W+/u));

/** For each word of the values, how the variables that have it use it. Two of them are enough to find one that is not the variable itself. */
type Mentions = ReadonlyMap<string, readonly (readonly [by: string, use: VariableUse])[]>;
function mentionsInValues(
  env: readonly (readonly [name: string, value: string])[],
  runs: (name: string) => boolean,
  isGiven: (name: string) => boolean,
): Mentions {
  const found = new Map<string, [string, VariableUse][]>();
  const add = (by: string, value: string, use: VariableUse): void => {
    for (const word of wordsOf(value)) {
      const known = found.get(word) ?? [];
      if (known.filter((mention) => mention[1] === use).length < 2)
        found.set(word, [...known, [by, use]]);
    }
  };
  const addresses = env.filter(([, value]) => isLongAddress(value));
  for (const [name, value] of env) if (!isLongAddress(value)) add(name, value, "runs");
  // An address that a program runs, or that another value takes in, is no plain one.
  for (const [name, value] of addresses) {
    const isUsed = runs(name) || found.get(name.toLowerCase())?.some(([by]) => by !== name);
    add(name, value, isUsed ? "runs" : isAddress(value) && !isGiven(name) ? "passed" : "unsure");
  }
  return found;
}

const strongest = (uses: readonly VariableUse[]): VariableUse =>
  (["runs", "unsure", "passed"] as const).find((use) => uses.includes(use)) ?? "unnamed";

/**
 * How the command, and the values of the other variables in `env`, use a variable of one server.
 * `loads` says whether programs run or load the value of a variable with this name.
 */
export function variableUse(
  command: string | undefined,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
  loads: (name: string) => boolean = () => false,
): (name: string) => VariableUse {
  if (command === undefined) return () => "unnamed";
  const words = args.map(joinedLines);
  const settings = settingPlaces([command, ...words]);
  const code = joinedLines(inlineCode([command, ...args]));
  const inCode = wordsOf(code);
  /** Does a program run the value of this variable? */
  const runs = (name: string): boolean => loads(name) || inCode.has(name.toLowerCase());
  const wordsGiven = words.map(wordsOf);
  /** Does more than one argument, or more than none, name it? */
  const isGiven = (name: string, times = 0): boolean =>
    wordsGiven.filter((given) => given.has(name.toLowerCase())).length > times;
  const given = words.map((word, at) => ({
    word,
    before: at === 0 ? "" : words[at - 1]!,
    /** `docker run -e NAME` or `env NAME=value`, unless a program runs what `NAME` holds or another argument names it. */
    isSetting:
      settings.has(at + 1) && !runs(word.split("=", 1)[0]!) && !isGiven(word.split("=", 1)[0]!, 1),
    /** The value of an option that runs it, or joined to one. */
    runs: !settings.has(at + 1) && (joinsText(word) || (at > 0 && isTextOption(words[at - 1]!))),
  }));
  const values = Object.values(env);
  const texts = Object.entries(env).filter(([, value]) => isTextForAny(value));
  const every =
    values.some(reachesEvery) ||
    texts.some(([name]) => runs(name)) ||
    regExpTest(
      ANY_VARIABLE,
      [code, ...given.filter(({ runs }) => runs).map(({ word }) => word)].join("\n"),
    );
  const start = joinedLines(command);
  const all = [start, ...words];
  /** The program runs text, so that no place is only for passing on. */
  const runsText = code !== "" || given.some(({ runs }) => runs) || namesRunner(all);
  /** Code can run here that names no variable, so any hidden value can be part of it. */
  const unseen =
    Object.keys(env).some(loads) ||
    texts.length > 0 ||
    inlineCode([command, ...args], INTERPRETER_RUNNERS) !== "" ||
    all.some((word) => isCode(word) && !isLongAddress(word)) ||
    (runsText && [...all, ...values].some((text) => !isPlainText(text)));
  const inValues = mentionsInValues(Object.entries(env), runs, isGiven);
  return (name) => {
    if (every || name.length > LONGEST_NAME) return "runs";
    const plain = regExpReplace(name, /[^\w]/gu, "\\$&");
    const isNamed = regExpTester(new RegExp(`(?<!\\w)${plain}(?!\\w)`, "i"));
    const reference = `(?:\\$${plain}|\\$\\{(?:(?:env|config|input):)?${plain}\\}|%${plain}%)`;
    const isReference = regExpTester(new RegExp(`^${reference}$`, "i"));
    const isSecretOption = regExpTester(new RegExp(`^${SECRET_LEAD}${reference}$`, "i"));
    const isHeader = regExpTester(new RegExp(`^${HEADER_LEAD}${reference}$`, "i"));
    const isHeaderOption = regExpTester(new RegExp(`^--headers?=${HEADER_LEAD}${reference}$`, "i"));
    // `docker run -e NAME` and `-e KEY=${NAME}` only pass a variable on.
    const isAssigned = regExpTester(new RegExp(`^(?:\\w+=)?${plain}$|^\\w+=${reference}$`, "i"));
    const useIn = ({ word, before, runs, isSetting }: (typeof given)[number]): VariableUse => {
      if (!isNamed(word)) return "unnamed";
      if (isSetting && isAssigned(word)) return "passed";
      if (runs) return "runs";
      if (isHeaderOption(word) || (takesHeader(before) && isHeader(word))) return "passed";
      if (isSecretOption(word))
        return word.startsWith("-") && isKnownSecret(word.split("=", 1)[0]!) ? "passed" : "unsure";
      if (takesSecret(before) && (isReference(word) || word.toLowerCase() === name.toLowerCase()))
        return isKnownSecret(before) && isReference(word) ? "passed" : "unsure";
      if (isAddress(word))
        return !before.startsWith("-") || takesAddress(before) ? "passed" : "unsure";
      return isLongAddress(word) ? "unsure" : "runs";
    };
    // Its own value does not count.
    const useInValues = (): readonly VariableUse[] =>
      regExpTest(/^\w+$/u, name)
        ? (inValues.get(name.toLowerCase()) ?? [])
            .filter(([by]) => by !== name)
            .map(([, use]) => use)
        : Object.entries(env)
            .filter(([other, value]) => other !== name && isNamed(value))
            .map(() => "runs");
    const use =
      isNamed(start) || isNamed(code) ? "runs" : strongest([...given.map(useIn), ...useInValues()]);
    if (use === "runs") return use;
    return unseen || (use === "passed" && runsText) ? "unsure" : use;
  };
}
