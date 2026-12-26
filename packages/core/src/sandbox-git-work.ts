/**
 * @module sandbox-git-work
 *
 * The git commands of an ordinary day in a sandbox that protects `.git`: add, commit, switch, merge, pull and the like. A line of
 * them, read here to its last word, may write the repository. While it does, git runs alone: no hook of the project starts, and a
 * command for which its settings name a program stays refused. So nothing but git itself works in the open `.git`, and nothing has
 * to be put back.
 * A line with another command in it is taken apart, and only its git commands run so.
 */
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { isOnThisComputer } from "./disk-paths.js";
import {
  cleanOf,
  type GitAct,
  gitActOf,
  type GitWay,
  type GitWord,
  gitWord,
  LEFT,
  lose,
  OVER,
  PUT_ASIDE,
  REPLACES,
  SAVED,
  TAGS,
  THERE,
  UNKNOWN,
} from "./git-commands.js";
import { hasFarRepositoryBelow, repositoryLeadsAway } from "./git-leads-away.js";
import { type GitStore, isSame, storeOf } from "./git-store.js";
import { regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
import { gitInFolder, spawnSync } from "./own-programs.js";
import { pinnedPathDirectories } from "./sandbox-allowlist-guard.js";
import type { LocalSandboxPolicy, SandboxAntiLeakPolicy } from "./sandbox.js";
import { gitConfigKeyRunsCode } from "./shell-line-git-config.js";
import {
  lexShellLine,
  type ShellPart,
  type ShellRedirect,
  type ShellToken,
  type ShellWord,
} from "./shell-line-lexer.js";
import type {
  SandboxCommandInspection,
  SandboxCommandResult,
  SandboxCommandUnresolved,
  SandboxRunCommand,
} from "./types.js";

/** In an anti-leak policy: whoever asks a person about commands may hand on the git commands of {@link gitWorkOf}. */
const GIT_WORK: unique symbol = Symbol.for("omega.sandbox.git-work");
/** Beside it: which files of a project are read without a question. Without it nobody goes to another branch. */
const GIT_READS: unique symbol = Symbol.for("omega.sandbox.git-reads");

/** What stands before the commands in an entry that is not resolved, for the one who asks a person. */
export const GIT_CHANGES = "git changes this repository: ";
/** Before each sentence that a person should read before a yes. */
export const GIT_SAYS = "git: ";
/** Before each sentence about what git leaves out here: a person has to read it once. */
export const GIT_LEAVES = "git leaves out: ";
/** Before the line in short, each git command by its name alone; and before what stands in it beside git and `cd`. */
export const GIT_OUTLINE = "git commands of the line: ";
export const GIT_BESIDE = "beside git the line runs: ";
/** Behind a refusal of a git command that could run if it stood differently. For whoever wrote the line, mostly a model. */
export const GIT_ALONE =
  "To run it, write the git commands out in a call of their own: no variables, no loops, names with braces in quotes, only the usual options and each of them in full. Then the person is asked. If it stands so already, Omega does not run this form: say so, and that a terminal of their own is the way.";

export interface GitWorkPart {
  /** What runs: the line for the shell, or the command's own words. */
  readonly argv: readonly string[];
  readonly isGit: boolean;
  /** The folder it starts in, from the root. */
  readonly cwd: string;
  /** It runs only when the part before it worked. */
  readonly needsSuccess: boolean;
  /** The commands in it that take files into git. */
  readonly takes: readonly GitAct[];
}
/** What somebody saw before a command that puts another version of files into the folder. */
export interface GitLook {
  readonly act: GitAct;
  /** The branch, the commit or the stash, and the commit it stood at. */
  readonly name: string;
  readonly commit: string;
  readonly says: readonly string[];
}
/** A command whose words take every file but the protected ones: the folder it runs in, from the root, and what it names. */
export interface GitAdd {
  /** `git add`; else one that puts files back as the index has them. */
  readonly isAdd: boolean;
  readonly cwd: string;
  readonly files: readonly string[];
}
export interface GitWork {
  readonly parts: readonly GitWorkPart[];
  /** `git add`, `git commit`: each once, as the line has them. */
  readonly commands: readonly string[];
  /** What can be lost, and where it goes. Sentences without a full stop. */
  readonly says: readonly string[];
  /** What does not run here: the hooks of the project, for these commands or for all that one yes covers. */
  readonly leaves: readonly string[];
  /** The files that hold secrets and that the person was told about. */
  readonly secrets: readonly string[];
  /** What the result should say when it worked. */
  readonly notes: readonly string[];
  /** The line makes the repository first. */
  readonly makes: boolean;
  /** What was seen before the one command that brings another version. */
  readonly look?: GitLook;
  /** Each command of the line that leaves the protected files out. */
  readonly adds: readonly GitAdd[];
  /**
   * `cd sub && git add    && npm test && git commit         `: the line with each word at its place, and blanks for what the
   * writing git commands and `echo` were given. Everything that shows a file stands there as it is.
   */
  readonly outline: string;
  /** `npm test`; empty for a line of git commands. */
  readonly beside: string;
}

// The words of a line -----------------------------------------------------------------------------------------------

/** `$(cat <<'EOF' … EOF)`, the usual way to write a long message: only its text. */
function textOfHeredoc(body: readonly ShellToken[]): string | undefined {
  const [word, redirect, ...rest] = body.filter(
    (token) => !(token.kind === "op" && token.op === "\n"),
  );
  if (word?.kind !== "word" || textOf(word) !== "cat" || rest.length > 0) return undefined;
  if (redirect?.kind !== "redirect" || redirect.op !== "<<" || redirect.heredoc === undefined)
    return undefined;
  return textOfParts(redirect.heredoc);
}
function textOfParts(parts: readonly ShellPart[]): string | undefined {
  if (parts.some((part) => part.kind !== "text")) return undefined;
  return parts
    .map((part) => (part as { readonly text: string }).text)
    .join("")
    .replace(/\n+$/, "");
}

/** The text of a word that the shell hands on as it stands. */
function textOf(word: ShellWord): string | undefined {
  let text = "";
  for (const part of word.parts) {
    const piece = textOfPart(part);
    if (piece === undefined) return undefined;
    text += piece;
  }
  return text;
}
function textOfPart(part: ShellPart): string | undefined {
  if (part.kind === "command-sub") return part.quoted ? textOfHeredoc(part.body) : undefined;
  if (part.kind !== "text") return undefined;
  return part.quoted || isPlainText(part.text) ? part.text : undefined;
}
/** `HEAD~1` and `stash@{0}` stay as they are; `~/x`, `{a,b}` and `*.ts` do not. */
const isPlainText = (text: string): boolean =>
  text === "[" ||
  (!/[*?[]|(?:^|[=:])~/.test(text) && !/[{}]/.test(text.replace(/@\{[\w./-]*\}/g, "")));

/** `src/*.ts`: a pattern of files, which never reads as an option once it says where it starts. */
function patternOf(word: ShellWord): string | undefined {
  const [part] = word.parts;
  if (word.parts.length !== 1 || part!.kind !== "text" || part!.quoted) return undefined;
  const { text } = part as { readonly text: string };
  return /^[\w./*?@+[\]][\w./*?@+[\]-]*$/.test(text) && /[*?[]/.test(text) && text !== "["
    ? /^[*?[]/.test(text)
      ? `./${text}`
      : text
    : undefined;
}
function wordOf(word: ShellWord): GitWord | undefined {
  const pattern = patternOf(word);
  if (pattern !== undefined) return { text: pattern, shown: pattern };
  const text = textOf(word);
  return text === undefined ? undefined : gitWord(text);
}

interface Command {
  /** Undefined for a word whose text only the shell knows. */
  readonly words: (GitWord | undefined)[];
  /** Where each word stands in the line, and where the command ends. */
  readonly places: (readonly [start: number, end: number])[];
  end: number;
  /** Where its output goes, and the text it is given: undefined when that is more than what is known here. */
  after: string | undefined;
  /** What joins it to the next one. */
  sign: string;
  act?: GitAct | undefined;
}
/** The commands between two of `&&`, `;` and a line break, which a `|` or a `||` joins. */
interface Step {
  readonly commands: Command[];
  /** Where it stands in the line. */
  source: [start: number, end: number] | undefined;
  readonly before: string;
  /** It has a sign that joins or groups commands in a way not followed here. */
  odd: boolean;
  /** It has a `||`, which looks at everything before it back to the last `;`. */
  hasOr: boolean;
  /** A here-document belongs to it, whose text stands further down in the line. */
  hasText: boolean;
  /** A whole `if … fi` in which each command only looks or prints: how it is written anew. */
  block?: string;
}
const newCommand = (): Command => ({ words: [], places: [], end: 0, after: "", sign: "" });
const newStep = (before: string): Step => ({
  commands: [newCommand()],
  source: undefined,
  before,
  odd: false,
  hasOr: false,
  hasText: false,
});

function stepsOf(line: string): Step[] | undefined {
  const { tokens, anomalies, unread, differs, spans } = lexShellLine(line);
  if (anomalies.length > 0 || unread || differs) return undefined;
  const steps: Step[] = [newStep(";")];
  let reached = 0;
  for (const token of tokens) {
    const step = steps.at(-1)!;
    const command = step.commands.at(-1)!;
    // A line may break behind `&&` and `|`: that ends nothing.
    const isEmpty = command.words.length === 0 && command.after === "" && !step.odd;
    if (token.kind === "op" && token.op === "\n" && isEmpty) continue;
    if (token.kind === "op" && /^(?:&&|;|\n)$/.test(token.op)) {
      steps.push(newStep(token.op));
      continue;
    }
    if (token.kind === "op") {
      if (!/^(?:\||\|&|\|\|)$/.test(token.op)) step.odd = true;
      command.sign = token.op;
      step.commands.push(newCommand());
      step.hasOr ||= token.op === "||";
      continue;
    }
    if (token.kind === "arith-command") {
      step.odd = true;
      continue;
    }
    if (token.kind === "redirect" && token.heredoc !== undefined) {
      // `git commit -F - <<'EOF'`: the same text as one word.
      const text = token.op === "<<" ? textOfParts(token.heredoc) : undefined;
      command.after =
        text === undefined || command.after === undefined
          ? undefined
          : `${command.after} <<< ${gitWord(text).shown}`;
      step.hasText = true;
      continue;
    }
    const word = token.kind === "word" ? token : token.target;
    const span = word === undefined ? undefined : spans.get(word);
    if (span === undefined) {
      step.odd = true;
      continue;
    }
    if (token.kind === "word") {
      command.words.push(wordOf(token));
      command.places.push(span);
    } else {
      const text = redirectOf(token, line.slice(reached, span[0]));
      command.after =
        text === undefined || command.after === undefined ? undefined : `${command.after} ${text}`;
      if (command.words.length === 0) step.odd = true;
    }
    command.end = span[1];
    step.source = [step.source?.[0] ?? span[0], span[1]];
    reached = span[1];
  }
  return withBlocks(
    steps.filter((step) => step.source !== undefined || step.odd),
    line,
  );
}

/** What may stand behind each part of an `if`. */
const BEHIND: ReadonlySet<string> = new Set([
  "if then",
  "elif then",
  "then elif",
  "then else",
  "then fi",
  "else fi",
]);
/** Each `if [ -e a ]; then echo yes; else echo no; fi` as one step, where every command in it only looks or prints. */
function withBlocks(steps: readonly Step[], line: string): Step[] {
  const all: Step[] = [];
  for (let at = 0; at < steps.length; at += 1) {
    const found = blockAt(steps, at, line);
    all.push(found?.[0] ?? steps[at]!);
    at = found?.[1] ?? at;
  }
  return all;
}
/** The block that begins with the step `from`, and the number of its last step. */
function blockAt(steps: readonly Step[], from: number, line: string): [Step, number] | undefined {
  const commands: Command[] = [];
  let text = "";
  let part = "";
  let isFilled = true;
  for (let at = from; at < steps.length; at += 1) {
    const step = steps[at]!;
    const [first, ...rest] = step.commands;
    const place = first!.places[0];
    // The word as it stands in the line: in quotes it is none of these.
    const word = place === undefined ? "" : line.slice(...place);
    const isKey = /^(?:if|then|elif|else|fi)$/.test(word);
    if (at === from ? word !== "if" : isKey && !BEHIND.has(`${part} ${word}`)) return undefined;
    if (step.odd || step.hasText || (isKey && !isFilled)) return undefined;
    const joint = at === from ? "" : !isFilled ? " " : step.before === "&&" ? " && " : "; ";
    if (isKey) {
      if (at !== from && step.before === "&&") return undefined;
      part = word;
      isFilled = false;
    }
    const own = isKey
      ? { ...first!, words: first!.words.slice(1), places: first!.places.slice(1) }
      : first!;
    const inside = own.words.length === 0 && rest.length === 0 ? [] : [own, ...rest];
    if (!inside.every(onlyLooks)) return undefined;
    commands.push(...inside);
    isFilled ||= inside.length > 0;
    text += `${joint}${isKey ? word : ""}${isKey && inside.length > 0 ? " " : ""}${wordsOfStep(inside)}`;
    if (word !== "fi") continue;
    if (inside.length > 0 || own.after !== "") return undefined;
    const source: Step["source"] = [steps[from]!.source![0], step.source![1]];
    return [{ ...newStep(steps[from]!.before), commands, source, block: text }, at];
  }
  return undefined;
}
const onlyLooks = ({ words, after }: Command): boolean => {
  const isKnown = after !== undefined && !words.includes(undefined);
  return (
    isKnown &&
    onlyPrints(words as GitWord[]) &&
    !words.some((word) => regExpTest(SETS_OR_TAKES, word!.shown))
  );
};
/** `[ -v a[…] ]` runs what stands between those signs, so a test with one of them does more than look. */
const onlyPrints = (words: readonly GitWord[]): boolean => {
  const [program, ...rest] = words.map(({ text }) => text);
  const isTest = program === "[" || program === "test";
  return (
    regExpTest(ONLY_PRINTS, program ?? "") &&
    !setsVariable(words) &&
    !(isTest && rest.some((text) => regExpTest(/^-v$|[[$`]/, text))) &&
    (program !== "[" || rest.at(-1) === "]")
  );
};

/** `2>&1` and output that is thrown away. `sign`: how the redirect stands in the line, up to its target. */
function redirectOf(redirect: ShellRedirect, sign: string): string | undefined {
  const target = redirect.target === undefined ? undefined : textOf(redirect.target);
  const isPlain =
    /^\s*[12]?(?:>&|&?>>?)\s*$/.test(sign) &&
    (redirect.op === ">&" ? /^[12]$/.test(target ?? "") : target === "/dev/null");
  return isPlain ? `${sign.trim()}${target}` : undefined;
}

/** The step as it runs: written anew from the words that were read. */
const written = (step: Step): string => step.block ?? wordsOfStep(step.commands);
const wordsOfStep = (commands: readonly Command[]): string =>
  commands
    .map(({ words, act, after, sign }) => {
      const own = (act?.words ?? (words as GitWord[])).map(({ shown }) => shown).join(" ");
      return `${own}${after}${sign === "" ? "" : ` ${sign} `}`;
    })
    .join("");

// Which commands of a line are git's -------------------------------------------------------------------------------

const GIT = /^(?:(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\/)?git(?:\.exe)?$/;
const SHELL = /^(?:ba|z)?sh(?:\.exe)?$/;
/** Programs that write no file, whatever their words are. */
const ONLY_PRINTS = /^(?:\[|cat|echo|false|grep|head|ls|printf|pwd|sleep|tail|test|true|wc|:)$/;
const ONLY_SPEAKS = /^(?:echo|false|printf|pwd|sleep|true|:)$/;
/** Commands that change what the rest of the line means. */
const CHANGES_THE_SHELL =
  /^(?:\.|\[\[|alias|bg|break|builtin|case|command|continue|coproc|declare|disown|do|done|elif|else|enable|esac|eval|exec|exit|export|fg|fi|for|function|getopts|hash|if|jobs|let|local|mapfile|popd|pushd|read|readarray|readonly|return|select|set|shift|shopt|source|then|time|trap|typeset|ulimit|umask|unalias|unset|until|wait|while|!|\{|\})$/;
/** Words that set a variable (`${X:=a}`, `$((X=1))`), or that name something of the command before. */
const SETS_OR_TAKES = /\$\{\w+:?=|\$\(\(|\$\[|\$[!_]|\$\{[!_]|\bPIPESTATUS\b|\bBASH_/;
const MOST_STEPS = 24;

/** Whether something has this name; a link to another computer has it as well, and is not followed. */
const isThere = (place: string): boolean => !isOnThisComputer(place) || existsSync(place);

/** The repository a command in `dir` works in, up to `root`. */
function repositoryOf(root: string, dir: string): string | undefined {
  if (!isOnThisComputer(dir)) return dir;
  for (let at = dir; ; at = path.dirname(at)) {
    if (isThere(path.join(at, ".git"))) return at;
    if (at === root || path.dirname(at) === at) return undefined;
  }
}

/** What is protected in a repository: paths from its top, and names in every folder. */
export interface Protected {
  readonly paths: readonly string[];
  readonly names: readonly string[];
  /** Whether another file, by its way from the top, holds secrets too. */
  readonly holds: (file: string) => boolean;
  /** The files that are read without a question. Undefined, or an answer of undefined, when nobody can say which these are. */
  readonly reads?: () => ((file: string) => "starts" | "tells" | undefined) | undefined;
}
const NOTHING_PROTECTED: Protected = { paths: [], names: [], holds: () => false };

interface Part {
  readonly isGit: boolean;
  readonly steps: Step[];
  readonly cwd: string;
}

/**
 * The git commands of `argv` that write the repository in `root`, and what runs beside them. Undefined when there are none, or
 * when the line cannot be read so; a text when it could, but something in the project speaks against it. A `git clean` never
 * goes the way of any other line: there nothing would keep it from the protected files.
 */
export function gitWorkOf(
  argv: readonly string[],
  root: string,
  cwd: string,
  secret: Protected = NOTHING_PROTECTED,
): GitWork | string | undefined {
  const work = workOfLine(argv, root, cwd, secret);
  if (work !== undefined && typeof work !== "string") return work;
  const cleans = cleansIn(argv, root, cwd);
  if (cleans === "shows") return undefined;
  return work ?? cleans;
}
const LEADS_ELSEWHERE =
  "Sandbox command is refused: `.git` here leads to no repository that belongs to this folder, so Omega cannot tell what git would change. Reading works. Say so, and that the person can run this command in a terminal of their own.";
/** `words`: the command, where it can be read. Then the model has it back, ready to be run before the rest of its line. */
function cleanByItself(words: readonly GitWord[] | undefined): string {
  const works =
    words === undefined
      ? "`git clean` with -f, -d, -x, -i, -e and the names of files, each word written out, in a call of its own"
      : `\`${words.map(({ shown }) => shown).join(" ")}\` in a call of its own, and after it the rest of this line in another one`;
  return `Sandbox command is refused: Omega cannot promise that git clean leaves the protected files alone in this line. What works after one yes is ${works}. For everything else say so, and that the person can run this command in a terminal of their own.`;
}
/**
 * Why a line with a `git clean` for the repository in `root` does not run, by its words. Undefined without one; `shows` when it only
 * shows and the line asks git for nothing else.
 */
function cleansIn(argv: readonly string[], root: string, cwd: string): string | undefined {
  if (!argv.some((text) => /\bclean\b/.test(text))) return undefined;
  const top = real(root);
  const start = real(cwd);
  if (top === undefined || start === undefined || storeOf(top)?.isBare !== false) return undefined;
  const direct = newStep(";");
  direct.commands[0]!.words.push(...argv.map(gitWord));
  const shell = argv[0]?.split(/[\\/]/).at(-1) ?? "";
  const isLine = argv.length === 3 && regExpTest(SHELL, shell) && /^-l?c$/.test(argv[1]!);
  const steps = isLine ? stepsOf(argv[2]!) : [direct];
  let dir: string | null = start;
  let onlyShows: "shows" | undefined;
  let hasMore = false;
  for (const step of steps ?? []) {
    const moved: string | null | undefined = dir === null ? undefined : folderAfter(step, dir, top);
    if (moved !== undefined) {
      dir = moved;
      continue;
    }
    for (const { words } of step.commands) {
      if (!regExpTest(GIT, words[0]?.text ?? "") || namesAnotherComputer(words, start)) continue;
      const kind = cleanOf(words);
      if (kind === "shows") onlyShows = kind;
      else if (kind === undefined) hasMore = true;
      else {
        const act: GitAct | undefined =
          dir === null || words.includes(undefined)
            ? undefined
            : gitActOf(words as GitWord[], { root: top, cwd: dir, paths: [], names: [] });
        if (act === undefined || repositoryOf(top, real(act.target) ?? act.target) === top)
          return cleanByItself(
            act === undefined || act.never !== undefined ? undefined : (words as GitWord[]),
          );
      }
    }
  }
  return hasMore ? undefined : onlyShows;
}
function workOfLine(
  argv: readonly string[],
  root: string,
  cwd: string,
  secret: Protected = NOTHING_PROTECTED,
): GitWork | string | undefined {
  const shell = argv[0]?.split(/[\\/]/).at(-1) ?? "";
  const isLine = argv.length === 3 && regExpTest(SHELL, shell) && /^-l?c$/.test(argv[1]!);
  if (!isLine && !regExpTest(GIT, argv[0] ?? "")) return undefined;
  if (isLine && (!/\bgit\b/.test(argv[2]!) || argv[2]!.length > 100_000)) return undefined;
  const top = real(root);
  const start = real(cwd);
  if (top === undefined || start === undefined || !isIn(top, start)) return undefined;
  const direct = newStep(";");
  direct.commands[0]!.words.push(...argv.map(gitWord));
  const steps = isLine ? stepsOf(argv[2]!) : [direct];
  if (steps === undefined || steps.length === 0 || steps.length > MOST_STEPS) return undefined;
  // A path on another computer is not looked at before a yes. A line with one is no git work here: it goes the way of any other.
  const all = steps.flatMap((step) => step.commands);
  if (all.some(({ words }) => namesAnotherComputer(words, start))) return undefined;
  // A plain `sh` knows no `<<<`.
  if (/^sh\b/.test(shell) && steps.some(({ hasText }) => hasText)) return undefined;
  const store = storeOf(top);
  const isMade = store !== undefined;
  // Its files lie in the worktrees below, and each of them is a repository of its own for the lines here.
  if (store?.isBare === true) return undefined;
  if (!isMade && isThere(path.join(top, ".git"))) return undefined;
  // First of all: the words of a git command are read with the settings and the branches of the repository.
  if (isMade && leadsToAnotherComputer(store, top)) return undefined;

  const acts: GitAct[] = [];
  const parts: Part[] = [];
  /** The steps that only look, print or go to another folder. */
  const quiet = new Set<Step>();
  /** Each `cd` before the first other command. */
  let waiting: Step[] = [];
  let dir = start;
  let makes = false;
  for (const step of steps) {
    const last = parts.at(-1);
    const moved = folderAfter(step, dir, top);
    if (moved === null) return undefined;
    if (moved !== undefined) {
      quiet.add(step);
      if (last === undefined) waiting.push(step);
      else last.steps.push(step);
      if (last?.steps[0]!.before === "&&" && step.before !== "&&") return undefined;
      dir = moved;
      continue;
    }
    const own = actsOf(step, { root: top, cwd: dir, paths: secret.paths, names: secret.names });
    const inside = own?.filter(({ name }) => name !== undefined) ?? [];
    if (inside.length > 0) {
      makes ||= !isMade && inside.some((act) => act.makes);
      if (!isMade && !makes) return undefined;
      const isElsewhere = inside.some((act) => {
        const place = act.makes ? act.target : repositoryOf(top, real(act.target) ?? act.target);
        return place !== top && !(place === undefined && makes);
      });
      if (isElsewhere) return undefined;
    } else if (own === undefined && isUnsure(step, argv)) return undefined;
    acts.push(...(own ?? []));
    if (own !== undefined && inside.length === 0) quiet.add(step);
    // What only looks or prints goes with the git commands before it.
    const joins = step.before === "&&" || last?.steps[0]!.before !== "&&";
    const isGit = inside.length > 0 || (own !== undefined && last?.isGit === true && joins);
    if (last?.isGit === isGit && joins) last.steps.push(step);
    else if (step.hasOr && step.before === "&&") return undefined;
    else {
      parts.push({ isGit, steps: [...waiting, step], cwd: waiting.length > 0 ? start : dir });
      waiting = [];
    }
  }
  const commands = [...new Set(acts.flatMap(({ name, shows }) => (shows ? [] : (name ?? []))))];
  if (commands.length === 0 && !acts.some(({ shows }) => shows)) return undefined;
  // Nobody is asked about a `git clean -n`. With anything else beside it the line is one like any other, and nothing in it finds `.git` open.
  if (commands.length === 0 && all.filter(({ words }) => words[0]?.text !== "cd").length > 1)
    return undefined;
  if (store?.isOurs === false) return commands.length === 0 ? undefined : LEADS_ELSEWHERE;
  const over = acts.find(({ brings }) => brings);
  if (over !== undefined && !isAlone(over, steps, quiet))
    return over.way === undefined ? notYet(over) : byItself(over, acts);
  let look: GitLook | undefined;
  const settings = makes ? [] : settingsOf(top);
  if (settings === undefined) return CANNOT_ASK;
  const goes = wayOf(acts, settings, top);
  if (typeof goes === "string") return legible(goes);
  const says = new Set([...goes, ...acts.flatMap((act) => act.says)]);
  if (store?.isOnlyNamed === true && commands.length > 0)
    says.add(`git keeps the repository of this folder in ${store.own}`);
  let notes: readonly string[] = [];
  let leaves: readonly string[] = [];
  let secrets: readonly string[] = [COULD_NOT_LOOK];
  if (!makes) {
    const hooks = hooksOf(acts, settings, top);
    const against = objection(hooks, settings, top);
    if (against !== undefined) return legible(against);
    const loses = acts.find((act) => act.says.some((text) => LOSES.has(text)));
    if (loses !== undefined && isFirst(loses, steps, quiet)) {
      const gone = LOSES.get(loses.says[0]!)!(loses, secret, top);
      if (gone !== undefined && typeof gone !== "string")
        return `Sandbox command is refused: ${gone.why}. What works is ${gone.works}. ${ELSE}`;
      if (gone !== undefined) {
        for (const text of loses.says) says.delete(text);
        says.add(gone);
      }
    }
    if (over !== undefined) {
      if (isNowhere(over, top))
        return legible(
          `Sandbox command is refused: there is no branch${over.way === "switch" ? "" : " or commit"} ${over.from}. \`git branch --all\` lists the names.`,
        );
      const seen = lookAt(over, secret, settings, top);
      if (typeof seen === "string") return refusedWay(seen, over, top);
      if ("works" in seen)
        return `Sandbox command is refused: ${legible(seen.why)}. What works is ${seen.works}. ${ELSE}`;
      look = seen;
      for (const text of seen.says) says.add(text);
    }
    const words = hookWords(hooks);
    notes = words.notes;
    leaves = words.says;
    const taken = (isAdd: boolean): readonly string[] => {
      const some = acts.filter(({ name }) => (name === "git add") === isAdd);
      return [...new Set(some.flatMap((act) => secretsTaken(act, secret, top)))];
    };
    const staged = acts.flatMap((act) => secretsStaged(act, secret, top));
    const added = [...new Set([...taken(true), ...staged])];
    const along = taken(false).filter((file) => !added.includes(file));
    secrets = [...added, ...along];
    if (added.length > 0) says.add(`this takes ${someOf(added)} into git`);
    if (along.length > 0) says.add(`this takes your changes of ${someOf(along)} along`);
    const kept = acts.flatMap((act) => ignoredTaken(act, secret, top));
    if (kept.length > 0)
      says.add(`this takes ${someOf(kept)} into git, which .gitignore keeps out`);
    // One yes covers a commit as well: the first card says what that leaves out, and nobody is asked twice.
    if (says.size === 0) leaves = hookWords(hooksOf([...acts, ...COVERED], settings, top)).says;
  }
  // Before there is a repository, git cannot be asked what is new.
  else if (acts.some(({ name }) => name === "git add"))
    says.add(`this takes ${COULD_NOT_LOOK} into git`);
  for (const command of steps.flatMap((step) => step.commands)) {
    const own = command.act === undefined ? undefined : withWords(command.act, secret, top);
    if (typeof own === "string") return legible(own);
    command.act =
      own !== undefined && look !== undefined && look.act === command.act
        ? wordsOf(own, look)
        : own;
  }
  const short = parts.flatMap((part) => part.steps.map((step) => ({ step, isGit: part.isGit })));
  return {
    parts: parts.map((part) => partOf(part, argv, isLine, top)),
    commands,
    says: [...says].map(legible),
    leaves: leaves.map(legible),
    secrets,
    notes: notes.map(legible),
    makes,
    ...(look === undefined ? {} : { look }),
    adds: acts
      .filter((act) => act.takesAll && /^git (?:add|checkout|restore)$/.test(act.name ?? ""))
      .map((act) => ({
        isAdd: act.name === "git add",
        cwd: path.relative(top, act.target) || ".",
        files: act.files.map(({ text }) => text),
      })),
    outline: isLine ? shortOf(steps, argv[2]!) : commands.join(" && "),
    beside: short
      .filter(({ step, isGit }) => !isGit && step.commands[0]!.words[0]?.text !== "cd")
      .map(({ step }) => sourceOf(step, argv))
      .join("; "),
  };
}
/** Names and addresses that a project chose, without signs that nobody sees, and not without an end. */
const legible = (text: string): string => {
  const plain = text.replace(/\p{C}/gu, "?");
  return plain.length > 700 ? `${plain.slice(0, 700)}...` : plain;
};
function shortOf(steps: readonly Step[], line: string): string {
  const kept = Array.from({ length: line.length }, () => " ");
  const keep = (from: number, to: number): void => {
    for (let at = from; at < to; at += 1) kept[at] = line[at]!;
  };
  let end = 0;
  for (const step of steps) {
    for (const [index, command] of step.commands.entries()) {
      const [first] = command.places;
      if (first === undefined) continue;
      const sign = index === 0 ? step.before : step.commands[index - 1]!.sign;
      const at = end === 0 ? -1 : line.indexOf(sign, end);
      // Within an `if` no sign is kept, but each of its commands is still one of its own.
      if (sign === "") kept[end] = ";";
      else if (at >= 0 && sign === "\n") kept[at] = ";";
      else if (at >= 0) keep(at, at + sign.length);
      end = command.end;
      const { act, words, places } = command;
      const name = act?.name?.slice("git ".length);
      const verb = words.findIndex(
        (word, at) => at > 0 && (word?.text === name || (word?.text === "stage" && name === "add")),
      );
      if (name !== undefined && verb > 0) {
        keep(...first);
        for (const [at, letter] of [...name].entries()) kept[places[verb]![0] + at] = letter;
      } else keep(first[0], regExpTest(ONLY_SPEAKS, words[0]?.text ?? "") ? first[1] : end);
    }
  }
  return kept.join("");
}
const sourceOf = (step: Step, argv: readonly string[]): string =>
  (argv[2] ?? "").slice(...(step.source ?? [0, 0])).trim();

/** The folder after `cd X`; undefined for another step, null when nobody can say where the line goes. */
function folderAfter(step: Step, dir: string, top: string): string | null | undefined {
  const [command, ...more] = step.commands;
  const [cd, to, ...rest] = command!.words;
  if (cd?.text !== "cd") return undefined;
  const isPlain = more.length === 0 && rest.length === 0 && command!.after === "" && !step.odd;
  if (!isPlain || to === undefined || /^-|[*?]/.test(to.text)) return null;
  // Behind a link a shell goes back with `cd ..` to where it came from.
  const next = path.resolve(dir, to.text);
  return real(next) === next && isIn(top, next) ? next : null;
}

function actsOf(step: Step, place: Parameters<typeof gitActOf>[1]): GitAct[] | undefined {
  if (step.odd) return undefined;
  if (step.block !== undefined) return [];
  const acts: GitAct[] = [];
  for (const command of step.commands) {
    if (command.after === undefined || command.words.includes(undefined)) return undefined;
    const words = command.words as GitWord[];
    const [program] = words;
    if (program === undefined) return undefined;
    if (onlyPrints(words)) continue;
    command.act = regExpTest(GIT, program.text) ? gitActOf(words, place) : undefined;
    if (command.act === undefined) return undefined;
    acts.push(command.act);
  }
  return acts;
}
const setsVariable = (words: readonly (GitWord | undefined)[]): boolean =>
  words[0]?.text === "printf" && words.some((word) => word?.text.startsWith("-v") === true);

/** A step that may change what the rest of the line means, or that looks at the command before it in a way not followed here. */
function isUnsure(step: Step, argv: readonly string[]): boolean {
  return (
    step.odd ||
    step.hasText ||
    regExpTest(SETS_OR_TAKES, sourceOf(step, argv)) ||
    step.commands.some(
      ({ words }) =>
        words[0] === undefined ||
        regExpTest(CHANGES_THE_SHELL, words[0].text) ||
        setsVariable(words) ||
        words.every((word) => /^\w+\+?=/.test(word?.text ?? "")),
    )
  );
}

function partOf(part: Part, argv: readonly string[], isLine: boolean, top: string): GitWorkPart {
  const line = part.steps
    .map((step, index) => {
      const joint = index === 0 ? "" : step.before === "&&" ? " && " : "; ";
      return `${joint}${part.isGit ? written(step) : sourceOf(step, argv)}`;
    })
    .join("");
  const own = part.steps[0]!.commands[0]!.act?.words.map(({ text }) => text) ?? argv;
  return {
    argv: isLine ? [argv[0]!, part.isGit ? "-c" : argv[1]!, line] : own,
    isGit: part.isGit,
    cwd: path.relative(top, part.cwd) || ".",
    needsSuccess: part.steps[0]!.before === "&&",
    takes: part.steps.flatMap(({ commands }) =>
      commands.flatMap(({ act }) =>
        /^git (?:add|commit|tag)$/.test(act?.name ?? "") ? [act!] : [],
      ),
    ),
  };
}

const isIn = (root: string, target: string): boolean => {
  const way = path.relative(root, target);
  return way === "" || (way !== ".." && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way));
};
/** Whether a word names a path on another computer, also behind `-C`, `-F` or `--file=`. The text of a commit names none. */
function namesAnotherComputer(words: readonly (GitWord | undefined)[], dir: string): boolean {
  return words.some((word, at) => {
    const text = word?.text;
    const before = words[at - 1]?.text ?? "";
    if (text === undefined || regExpTest(/^(?:-[a-zA-Z]*m|--message)$/, before)) return false;
    if (regExpTest(/^(?:-[a-zA-Z]*m.|--message=)/, text)) return false;
    const value = text.slice(text.indexOf("=") + 1);
    const glued = regExpTest(/^-[a-zA-Z]./, text) ? text.slice(2) : text;
    const places = new Set([text, value, glued].map((part) => path.resolve(dir, part)));
    return [...places].some((place) => !isOnThisComputer(place));
  });
}
const NAMES_A_FILE = /(?:^|\])\s*(?:path|worktree|excludesfile|attributesfile)\s*=\s*(.*)$/i;
const INCLUDES = /\[\s*include(?:if)?\b/i;
/**
 * Whether something in `.git` leads git to another computer, by what stands there. Asked before anything in there is read. On Windows an
 * included file and another store of objects count as well: each can name others, and nobody reads them here.
 */
const leadsToAnotherComputer = ({ own, common }: GitStore, top: string): boolean =>
  repositoryLeadsAway(top, undefined, process.platform === "win32") ||
  leadsAway(own) ||
  (common !== own && leadsAway(common));
function leadsAway(folder: string): boolean {
  const isAway = (place: string): boolean => !isOnThisComputer(path.resolve(folder, place));
  const textOfFile = (name: string): string => {
    const file = path.join(folder, name);
    try {
      return statSync(file).isFile() ? readFileSync(file, "utf8").replaceAll("\r\n", "\n") : "";
    } catch {
      return ""; // git says what is wrong with it
    }
  };
  const named = (text: string): string[] =>
    text
      .replaceAll("\\\n", "")
      .split("\n")
      .flatMap((row) => regExpExec(NAMES_A_FILE, row)?.[1] ?? [])
      .map((value) => value.trim().replaceAll('"', "").replaceAll("\\\\", "\\"));
  const settings = ["config", "config.worktree"].map(textOfFile);
  const stores = textOfFile("objects/info/alternates").split("\n");
  const others = stores.filter((row) => row !== "" && !row.startsWith("#"));
  return (
    [textOfFile("commondir").trim(), ...settings.flatMap(named)].some(isAway) ||
    others.some((row) => isAway(path.resolve(folder, "objects", row.replaceAll('"', "")))) ||
    (process.platform === "win32" &&
      (others.length > 0 || settings.some((text) => regExpTest(INCLUDES, text))))
  );
}
function isFolder(target: string): boolean {
  if (!isOnThisComputer(target)) return false;
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}
function real(target: string): string | undefined {
  if (!isOnThisComputer(target)) return undefined;
  try {
    const found = realpathSync(target);
    return statSync(found).isDirectory() ? found : undefined;
  } catch {
    return undefined;
  }
}

// What the project would start -------------------------------------------------------------------------------------

/** The folders that programs are looked up in for git, and by it: none that lies in the project, whatever `PATH` says. */
const programFolders = (root: string): readonly string[] =>
  pinnedPathDirectories(process.env.PATH, root).filter((folder) => {
    const place = real(folder);
    return place !== undefined && !isIn(root, place);
  });

/** The git of this computer by its full path. One that lies in the project is a file of the project, whatever `PATH` says. */
function gitOutside(root: string, folders: readonly string[]): string | undefined {
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const folder of folders) {
    const file = path.join(folder, name);
    try {
      accessSync(file, constants.X_OK);
      return isIn(root, realpathSync(file)) ? undefined : file;
    } catch {
      // Not there, or no program: the next folder.
    }
  }
  return undefined;
}

const SET_HERE = /^(?:GIT_.*|PATH)$/i;
/** Asks git itself, with nothing of the project that it could start. */
const ask = (root: string, ...args: readonly string[]): string | undefined =>
  askWithin(5_000, root, ...args);
const askWithin = (ms: number, root: string, ...args: readonly string[]): string | undefined =>
  askGit(root, args, { ms });
/** Questions for which git goes through the folder. It follows the `.git` of each repository in there. */
const GOES_THROUGH = /^(?:ls-files\b.* -[om] |diff (?!.*--cached ))/;
/**
 * Whether `word` is a place on another computer, behind the signs of git such as `:(top,literal)`. Git looks at a place that it is
 * given, so what lies there stays unknown here.
 */
function isFarPlace(root: string, word: string): boolean {
  const place = regExpReplace(word, /^:(?:\([^)]*\)|[/!^]+)/u, "");
  if (!regExpTest(/^(?:[\\/]{2}|[a-z]:)/iu, place)) return false;
  return !isOnThisComputer(path.resolve(root, place));
}
/** `more`: what git gets beside its surroundings. `good`: the codes of an answer; 1 says that there are conflicts. */
function askGit(
  root: string,
  args: readonly string[],
  {
    ms = 5_000,
    more = {},
    good = [0],
  }: {
    readonly ms?: number;
    readonly more?: NodeJS.ProcessEnv;
    readonly good?: readonly number[];
  },
): string | undefined {
  if (args.some((word) => isFarPlace(root, word))) return undefined;
  if (regExpTest(GOES_THROUGH, args.join(" ")) && hasFarRepositoryBelow(root)) return undefined;
  // In a folder that nobody trusts the names in the index and the links of the project count too.
  if (gitInFolder(root) !== "open") return undefined;
  const folders = programFolders(root);
  const git = gitOutside(root, folders);
  if (git === undefined) return undefined;
  const own = Object.entries(process.env).filter(([name]) => !regExpTest(SET_HERE, name));
  const env = {
    ...Object.fromEntries(own),
    PATH: folders.join(path.delimiter),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    ...more,
  };
  const fixed = ["-C", root, "-c", "core.fsmonitor=false", "-c", "core.pager=cat"];
  const asked = spawnSync(git, [...fixed, ...args], {
    encoding: "utf8",
    cwd: path.dirname(git),
    env,
    timeout: ms,
    maxBuffer: 16_000_000,
  });
  return good.includes(asked.status ?? -1) ? asked.stdout : undefined;
}

interface Setting {
  readonly key: string;
  readonly value: string;
  /** It stands in the repository, and not in the settings of the person or the computer. */
  readonly isOwn: boolean;
  /** It is one for this worktree alone. */
  readonly isOfWorktree: boolean;
}
function settingsOf(root: string): readonly Setting[] | undefined {
  const said = ask(root, "config", "--list", "--show-scope", "-z");
  if (said === undefined) return undefined;
  const fields = said.split("\0");
  const settings: Setting[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [key, ...value] = fields[at + 1]!.split("\n");
    const isOfWorktree = fields[at] === "worktree";
    const isOwn = fields[at] === "local" || isOfWorktree;
    settings.push({ key: key!.toLowerCase(), value: value.join("\n"), isOwn, isOfWorktree });
  }
  return settings;
}
const CANNOT_ASK =
  "Sandbox command is refused: Omega could not ask git about the settings of this repository (it needs git 2.26 or later, installed outside of this project), so it cannot tell what this command would start. Run it in a terminal of your own.";

/** Whether `place` is one of the protected files, or lies in one of their folders. */
function isSecret(place: string, secret: Protected, root: string): boolean {
  const parts = path.relative(root, place).toLowerCase().split(path.sep);
  const isAt = (entry: string): boolean =>
    entry
      .toLowerCase()
      .split("/")
      .every((part, at) => part === parts[at]);
  return secret.paths.some(isAt) || secret.names.some((name) => parts.includes(name.toLowerCase()));
}
/** Whether a word is only a name: no pattern, and not one of git's own ways to write a place (`:/`, `:!x`, `:(top)x`). */
const isName = (word: string): boolean => !/^:|[*?[\\]/.test(word);
const isFile = (place: string): boolean => {
  try {
    return isOnThisComputer(place) && !lstatSync(place).isDirectory();
  } catch {
    return false; // not there, or a file stands where a folder of its path should be
  }
};

/**
 * `act` with the words it runs with. In a folder that git does not know at all it takes nothing where an exclusion stands beside
 * a name or a pattern in there, and says nothing about it. So files by their names go without one: the guard has seen the names.
 * For the others git is asked whether there is something protected in there; then a refusal is better than silence.
 */
function withWords(act: GitAct, secret: Protected, root: string): GitAct | string {
  if (act.never !== undefined) return act.never;
  const texts = act.files.map(({ text }) => text);
  if (!act.takesAll || texts.length === 0 || texts.some((text) => text.startsWith(":"))) return act;
  const places = texts.map((text) => path.resolve(act.target, text));
  if (places.some((place) => isSecret(place, secret, root))) return act;
  // `*` and `?` without quotes are the shell's: what they become is not known here.
  const isOpen = act.files.some(({ text, shown }) => text === shown && /[*?]/.test(text));
  if (!isOpen && places.every(isFile)) {
    if (texts.every(isName)) return { ...act, words: act.bare };
    // `app/[id]/page.tsx` is a file here, and a pattern to git: it reads the names as they stand then.
    const [git, ...rest] = act.bare.slice(0, act.bare.length - texts.length);
    const words = [git!, gitWord("--literal-pathspecs"), ...rest, ...texts.map(gitWord)];
    return { ...act, words };
  }
  // What `git clean` leaves is no place, so nothing stands beside its names.
  if (act.name === "git clean") return act;
  if (texts.length === 1 && isName(texts[0]!) && isFolder(places[0]!)) return act;
  // The folder that all of them have in common, without the pattern in it.
  const ways = places.map((place) => path.relative(root, place).split(path.sep).slice(0, -1));
  const common = ways[0]!.filter((_part, at) =>
    ways.every((way) => way.slice(0, at + 1).join("/") === ways[0]!.slice(0, at + 1).join("/")),
  );
  const end = common.findIndex((part) => !isName(part));
  const folder = (end < 0 ? common : common.slice(0, end)).join("/");
  if (folder === "" || folder.startsWith("..")) return act;
  const inside = [
    ...secret.names.map((name) => `${folder}/**/${name}`),
    ...secret.paths.filter((entry) => entry.toLowerCase().startsWith(`${folder.toLowerCase()}/`)),
  ].flatMap((entry) => [`:(top,glob,icase)${entry}`, `:(top,glob,icase)${entry}/**`]);
  const found = inside.length === 0 ? "" : ask(root, "ls-files", "-z", "-o", "-m", "--", ...inside);
  if (found === "") return { ...act, words: act.bare };
  return `Sandbox command is refused: ${named(folder)} may hold a protected file${found === undefined ? "" : ` (${named(found.split("\0")[0]!)})`} that these words would take along. Name the files one by one, without a pattern or a folder among them.`;
}

/** The files and folders that `act` names, for a question to git from the top of the repository; all of it when it names none. */
function placesOf(act: GitAct, root: string): readonly string[] {
  if (act.files.length === 0) return [":/"];
  const under = path.relative(root, act.target).split(path.sep).join("/");
  return act.files.map(({ text }) => {
    const place = regExpReplace(path.posix.join(under, text), /\/$/u, "");
    if (text.startsWith(":") || place === ".") return ":/";
    const isPlace = isName(text) || isFile(path.resolve(act.target, text));
    return `:(top${isPlace ? ",literal" : ""})${place}`;
  });
}
/**
 * What a command takes along that holds secrets, by the names of the files. The protected ones are left out of a `git add`; the
 * others are files like any other for the chat, but whoever says yes should know that they go into git.
 */
function secretsTaken(act: GitAct, secret: Protected, root: string): readonly string[] {
  const has = (...names: readonly string[]): boolean =>
    act.words.some(({ text }) => names.includes(text));
  const isAdd = act.name === "git add";
  const takesNew = act.takesAll && (isAdd ? !has("-u", "--update") : act.name === "git stash");
  if (!(takesNew || isAdd || act.takesKnown)) return [];
  const which = ["-m", ...(takesNew ? ["-o"] : [])];
  const isForced = isAdd ? has("-f", "--force") : has("-a", "--all");
  const known = takesNew && !isForced ? ["--exclude-standard"] : [];
  const where = placesOf(act, root);
  const listed = askWithin(LOOK_MS, root, "ls-files", "-z", ...which, ...known, "--", ...where);
  if (listed === undefined) return [COULD_NOT_LOOK];
  const files = listed.split("\0").filter((file) => file !== "");
  const isClosed = (file: string): boolean => isSecret(path.join(root, file), secret, root);
  return files.filter((file) => (isClosed(file) ? !act.takesAll : secret.holds(file)));
}
/** What `git add -f` takes although git ignores it here: somebody kept it out on purpose. */
function ignoredTaken(act: GitAct, secret: Protected, root: string): readonly string[] {
  const isForced = act.words.some(({ text }) => /^(?:-f|--force)$/.test(text));
  if (act.name !== "git add" || !isForced) return [];
  const args = ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--", ...placesOf(act, root)];
  const listed = askWithin(LOOK_MS, root, ...args);
  if (listed === undefined) return ["files (Omega could not look which ones)"];
  const files = listed.split("\0").filter((file) => file !== "");
  // The others are named already, or stay out.
  return files.filter(
    (file) => !secret.holds(file) && !isSecret(path.join(root, file), secret, root),
  );
}
/** What a commit takes that is not in the words: the secrets that lie in the index already, and a file its text comes from. */
function secretsStaged(act: GitAct, secret: Protected, root: string): readonly string[] {
  const isClosed = (file: string): boolean =>
    secret.holds(file) || isSecret(path.join(root, file), secret, root);
  const texts = act.texts.flatMap((text) => {
    const place = path.resolve(act.target, text);
    const ways = [place, realOf(place)].map((one) =>
      path.relative(root, one).split(path.sep).join("/"),
    );
    return ways.some(isClosed) ? [ways[0]!] : [];
  });
  if (act.name !== "git commit") return texts;
  // With files behind it a commit takes only these, but for `-i`, which takes them beside everything that lies in the index.
  const isAll = act.words.some(({ text }) => /^(?:-i|--include)$/.test(text));
  const where = isAll ? [":/"] : placesOf(act, root);
  const args = [
    "--cached",
    "--name-only",
    "--no-renames",
    "--no-ext-diff",
    "--diff-filter=d",
    "-z",
  ];
  const listed = ask(root, "diff", ...args, "--", ...where);
  if (listed === undefined) return [...texts, COULD_NOT_LOOK];
  return [...texts, ...listed.split("\0").filter((file) => file !== "" && isClosed(file))];
}
const realOf = (place: string): string => {
  try {
    return isOnThisComputer(place) ? realpathSync(place) : place;
  } catch {
    return place;
  }
};
/** Why a part may not run after all: the parts before it made or staged a secret that nobody was asked about. */
function unseen(
  acts: readonly GitAct[],
  { secrets }: GitWork,
  secret: Protected,
  root: string,
): string | undefined {
  if (secrets.includes(COULD_NOT_LOOK)) return undefined;
  for (const act of acts) {
    const all = [...secretsTaken(act, secret, root), ...secretsStaged(act, secret, root)];
    const fresh = all.filter((file) => !secrets.includes(file));
    if (fresh.length > 0)
      return `Sandbox command is refused: ${act.name} would take ${someOf([...new Set(fresh)].map(named))} into git now, and that was not there when the line was looked at. Run it in a call of its own, so that the person is asked.`;
  }
  return undefined;
}
const COULD_NOT_LOOK = "files that hold secrets, if there are some (Omega could not look),";
const LOOK_MS = 1_500;
/** A name of the project in a sentence that the model reads: in quotes, on one line and never long, so that it stays a name. */
const named = (name: string): string => {
  const plain = name.replace(/\p{C}/gu, "?").replaceAll('"', "'");
  return `"${plain.length > 120 ? `${plain.slice(0, 120)}...` : plain}"`;
};
const someOf = (files: readonly string[]): string =>
  files.length > 3
    ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more`
    : files.join(", ");

// What goes with a command that can lose work -----------------------------------------------------------------------

/** The options of git itself before the command of `act`, without the folder; the command and its options; and its places. */
function partsOf({ words }: GitAct): readonly [string[], string[], string[]] {
  const texts = words.map(({ text }) => text);
  const before: string[] = [];
  let at = 1;
  for (; texts[at]!.startsWith("-"); at += 1) {
    if (texts[at] === "-C") at += 1;
    else before.push(texts[at]!, ...(texts[at] === "-c" ? [texts[(at += 1)]!] : []));
  }
  const end = texts.indexOf("--", at);
  return [before, texts.slice(at, end < 0 ? undefined : end), end < 0 ? [] : texts.slice(end)];
}
/** Asks git about the places of `act`, from the folder it works in, as it reads them itself. */
const askAt = (
  act: GitAct,
  root: string,
  before: readonly string[],
  ...args: readonly string[]
): string | undefined =>
  askGit(
    root,
    [
      "-C",
      path.relative(root, act.target) || ".",
      "-c",
      "core.quotePath=false",
      ...before,
      ...args,
    ],
    { more: { LC_ALL: "C", LANGUAGE: "" } },
  );
/** What is said where git finds nothing to do. The chat asks nobody then (git-work-card.ts), and git says so itself. */
const NOTHING = {
  toBringBack: "there is no stash to bring back",
  toDelete: "nothing is there that this would delete",
  toPutAside: "this puts nothing aside, because nothing is changed",
};
const findsNothing = ({ says }: GitWork): boolean =>
  says.length === 1 && Object.values(NOTHING).includes(says[0]!);
type Goes = (act: GitAct, secret: Protected, root: string) => string | GitStop | undefined;
/** What no build makes again. The chat has the same line (looking-commands.ts). */
const DATABASE = /\.(?:sqlite3?|db3?)$/i;
/** The files that `git clean` deletes, as it says itself. */
const goesUnknown: Goes = (act, secret, root) => {
  const own = withWords(act, secret, root);
  if (typeof own === "string") return undefined;
  const [before, command, places] = partsOf(own);
  // Asked for its answers git prints a heading as well.
  const alone = command.filter((word) => word !== "-i" && word !== "--interactive");
  const said = askAt(act, root, before, ...alone, "--dry-run", "--no-quiet", ...places);
  if (said === undefined) return undefined;
  const under = path.relative(root, act.target).split(path.sep).join("/");
  const files = said
    .split("\n")
    .flatMap((row) => regExpExec(/^Would remove (.+)$/, row)?.[1] ?? [])
    .map((file) => path.posix.normalize(path.posix.join(under, file)));
  if (files.length === 0) return NOTHING.toDelete;
  // A folder goes with all that is in it: whoever says yes should know when a key is among that.
  const inside = files.filter((file) => file.endsWith("/"));
  const folders = inside.map((file) => `:(top,literal)${file}`);
  const listed =
    inside.length === 0
      ? []
      : namesOf(askWithin(LOOK_MS, root, "ls-files", "-z", "-o", "--", ...folders));
  const keys = (listed ?? []).filter(
    (file) =>
      secret.holds(file) ||
      regExpTest(DATABASE, file) ||
      isSecret(path.join(root, file), secret, root),
  );
  const shown = files.map((file) => {
    const own = file.endsWith("/") ? keys.filter((one) => one.startsWith(file)) : [];
    return own.length === 0
      ? { file, first: false }
      : {
          file: `${file} (with ${someOf(own.map((one) => one.slice(file.length)))} in it)`,
          first: true,
        };
  });
  const names = [...shown.filter(({ first }) => first), ...shown.filter(({ first }) => !first)];
  const which = someOf(names.map(({ file }) => file));
  return lose(`${which}, which ${files.length === 1 ? "is" : "are"} in no commit`);
};
/** The files that are written over with what the index has. */
const goesChanged: Goes = (act, secret, root) => {
  const own = withWords(act, secret, root);
  if (typeof own === "string") return undefined;
  const [before, , places] = partsOf(own);
  const only = ["--no-ext-diff", "--ignore-submodules=all", "--name-only"];
  const args = ["-c", "diff.relative=false", "diff", ...only, ...DIFFERS, ...places];
  const changed = namesOf(askAt(act, root, before, ...args));
  const marked = namesOf(
    askAt(act, root, before, "ls-files", "-z", "-v", "--full-name", ...places),
  );
  if (changed === undefined || marked === undefined) return undefined;
  // A file that is gone here loses nothing, but something else can stand in its place by now.
  const all = [...new Set([...changed, ...unwatched(marked)])];
  const files = all.flatMap((file) => goneFor(file, root) ?? [file]);
  if (all.length === 0) return "git sees no change there";
  return files.length === 0
    ? `this writes ${someOf(all)} again, which ${all.length === 1 ? "is" : "are"} gone here`
    : lose(changesOfYours([...new Set(files)]));
};
/** The commits that no other branch holds, and no tag. */
const goesWithBranch: Goes = (act, _secret, root) => {
  const names = act.files.map(({ text }) => nameOf(text, root));
  const tips = names.flatMap((name) => tipOf(name, root) ?? []);
  if (names.length === 0 || tips.length < names.length || partsOf(act)[1].includes("-r"))
    return undefined;
  const but = names.map((name) => `--exclude=${name}`);
  const held = ["--not", ...but, "--branches", "--tags", "--remotes", "HEAD"];
  const said = ask(root, "log", "--no-show-signature", "--format=%s", ...tips, ...held, "--");
  if (said === undefined) return undefined;
  const [newest, ...more] = said.split("\n").slice(0, -1).map(named);
  if (newest === undefined)
    return `this deletes ${someOf(names)}, and its commits stand elsewhere too`;
  const where = `only on ${names.length === 1 ? "that branch" : "those branches"}`;
  return more.length === 0
    ? lose(`the commit ${newest}, which is ${where}`)
    : lose(`${more.length + 1} commits (${newest} and ${more.length} more) that are ${where}`);
};
/** What was put aside, and which of them it is: a newer one can come while a person reads. */
const goesWithStash: Goes = (act, _secret, root) => {
  const at = Number(regExpExec(/\d+/, act.files[0]?.text ?? "0")![0]);
  const commit = commitOf(`stash@{${at}}`, root);
  if (commit === undefined) return NO_STASH;
  const format = ["--no-show-signature", "--format=%gs"];
  const titles = ask(root, "log", "-g", ...format, "refs/stash", "--")
    ?.split("\n")
    .slice(0, -1);
  const changed = between(`${commit}^1`, commit, root)?.files;
  if (titles?.[at] === undefined || changed === undefined) return undefined;
  const unknown = ask(root, "ls-tree", "-r", "-z", "--name-only", `${commit}^3`);
  const files = [...changed, ...(namesOf(unknown) ?? [])];
  const which =
    titles.length === 1
      ? "the only stash"
      : at === 0
        ? `the newest of ${titles.length} stashes`
        : `stash@{${at}}, one of ${titles.length} stashes`;
  return lose(`what is in ${which} (${named(titles[at])}): ${someOf(files)}`);
};
const NO_STASH: GitStop = {
  why: "there is no such stash",
  works: "`git stash list`, which shows them",
};
/** What is said before one of these commands when it cannot be looked at, or not before the line runs; and how to look at it. */
const LOSES: ReadonlyMap<string, Goes> = new Map([
  [lose(UNKNOWN), goesUnknown],
  [lose(SAVED), goesChanged],
  [lose(THERE), goesWithBranch],
  [lose(PUT_ASIDE), goesWithStash],
]);

// Another version of the files --------------------------------------------------------------------------------------

/** Whether `over` is the one command of the line that changes something so far, and nothing hides how it ends. */
const isAlone = (over: GitAct, steps: readonly Step[], quiet: ReadonlySet<Step>): boolean =>
  over.way !== undefined && isFirst(over, steps, quiet);
const isFirst = (over: GitAct, steps: readonly Step[], quiet: ReadonlySet<Step>): boolean => {
  const at = steps.findIndex(({ commands }) => commands.some(({ act }) => act === over));
  const others = steps.flatMap(({ commands }) => commands.flatMap(({ act }) => act?.name ?? []));
  return (
    others.length === 1 &&
    steps[at]!.commands.length === 1 &&
    steps.slice(0, at).every((step) => quiet.has(step)) &&
    !steps.some(({ hasOr }) => hasOr)
  );
};
/** The forms that work, for whoever wrote the line. */
const WORKS: Readonly<Record<string, string>> = {
  "git switch": "`git switch NAME`, for a branch that is on this computer",
  "git checkout":
    "`git checkout NAME`, for a branch that is on this computer, or `git checkout COMMIT -- FILE`",
  "git merge":
    "`git merge NAME` (with --ff-only, --no-ff, --no-edit or -m) and `git merge --abort`",
  "git cherry-pick": "`git cherry-pick COMMIT`, one at a time, and `git cherry-pick --abort`",
  "git revert": "`git revert --no-edit COMMIT`, one at a time, and `git revert --abort`",
  "git reset":
    "`git reset --soft COMMIT`, `git reset COMMIT`, `git reset --keep COMMIT` and `git reset --hard COMMIT`",
  "git restore": "`git restore --source COMMIT FILE`",
  "git stash":
    "`git stash` (with -u or -m), `git stash pop`, `git stash apply` and `git stash drop`",
  "git pull": "`git fetch`, and then `git merge --ff-only REMOTE/BRANCH`",
};
/** How a refusal ends that names another way: that one is for the model, the rest for the person. */
const ELSE =
  "For everything else say so, and that the person can run this command in a terminal of their own.";
/** A command that would run, in a line that does more. The model wrote the line: it gets its commands back, one by one. */
function byItself({ name }: GitAct, acts: readonly GitAct[]): string {
  const own = acts.filter((act) => act.name !== undefined);
  const isOpen = own.length <= 4 && own.every((act) => act.way !== undefined || !act.brings);
  const each = own.map(({ bare }) => `\`${bare.map(({ shown }) => shown).join(" ")}\``);
  const works = isOpen
    ? `each command in a call of its own: first ${each.join(", then ")}`
    : `${WORKS[name!]}, each in a call of its own`;
  return legible(
    `Sandbox command is refused: ${name} runs only in a call of its own here, and this line does more. What works after one yes is ${works}. ${ELSE}`,
  );
}
const notYet = ({ name }: GitAct): string => {
  const works = Object.hasOwn(WORKS, name ?? "") ? WORKS[name!] : undefined;
  const hint =
    works === undefined
      ? "Say so, and that the person can run this command in a terminal of their own."
      : `What works after one yes is ${works}, each in a call of its own. ${ELSE}`;
  return `Sandbox command is refused: this form of ${name} would put another version of files into the folder, and that is not in the chat yet. ${hint}`;
};
/** A word that can be typed as it stands: every shell takes it as one plain word. */
const TYPED_AS_IT_STANDS = /^[A-Za-z0-9][A-Za-z0-9_./~-]*$/;
const OPTION = /^(?:--|--?[a-z][a-z-]*)$/;
/** What a person types for it, with the name of the branch for `-`. Undefined when a word of it is not plain. */
function typed({ way, name, from, bare }: GitAct, root: string): string | undefined {
  const isSwitch = way === "switch";
  const words = isSwitch
    ? [...name!.split(" "), nameOf(from!, root)]
    : bare.map(({ shown }) => shown);
  const isPlain = words.every(
    (word) => TYPED_AS_IT_STANDS.test(word) || (!isSwitch && OPTION.test(word)),
  );
  return isPlain ? words.join(" ") : undefined;
}
/** The reason, and the command for the person when it is a plain one. */
const refusedWay = (why: string, act: GitAct, root: string): string => {
  const command = typed(act, root);
  const how =
    command === undefined
      ? "run this command in a terminal of their own."
      : `type it in a terminal of their own: \`${command}\``;
  return `Sandbox command is refused: ${legible(why)}. Say so, and that the person can ${how}`;
};

const nameOf = (word: string, root: string): string =>
  (word === "-" ? ask(root, "check-ref-format", "--branch", "@{-1}")?.trim() : undefined) ?? word;
/** The commit at the end of a branch, by its whole name: no tag, no commit and no branch of the other side has that name. */
const tipOf = (name: string, root: string): string | undefined =>
  name.startsWith("-")
    ? undefined
    : ask(root, "show-ref", "--verify", "--hash", "--", `refs/heads/${name}`)?.trim() || undefined;
/** Whether git knows nothing of this name: for a branch to go to, neither here nor on a remote of the project. */
const isNowhere = ({ way, from }: GitAct, root: string): boolean => {
  if (way !== "switch")
    return way !== "apply" && regExpTest(A_COMMIT, from!) && commitOf(from!, root) === undefined;
  const name = nameOf(from!, root);
  const far = ["--format=%(refname)", `refs/remotes/*/${name}`];
  const isFar = isName(name) && (ask(root, "for-each-ref", ...far) ?? "") !== "";
  return tipOf(name, root) === undefined && !isFar;
};
/** How a branch, a tag or a commit is written: no option, no file of a commit and no pattern. */
const A_COMMIT = /^(?!FETCH_HEAD)[\p{L}\p{N}_@][^\s:?*[\\]*$/u;
/** The commit that `word` stands for, as every git command reads it. */
function commitOf(word: string, root: string): string | undefined {
  if (!regExpTest(A_COMMIT, word)) return undefined;
  const args = ["--verify", "-q", "--end-of-options", `${word}^{commit}`];
  const found = ask(root, "rev-parse", ...args)?.trim() ?? "";
  return /^[0-9a-f]{40,64}$/.test(found) ? found : undefined;
}

const namesOf = (listed: string | undefined): readonly string[] | undefined =>
  listed?.split("\0").filter((name) => name !== "");
/** A name as the disks of macOS and Windows take it: `.OMEGA`, `.omega.` and `.omega` are one file there. */
const folded = (file: string): string =>
  regExpReplace(
    regExpReplace(file.normalize("NFC"), /\p{Default_Ignorable_Code_Point}/gu, ""),
    /[. ]+(?=\/|$)/gu,
    "",
  )
    .toUpperCase()
    .toLowerCase();
/** `OMEGA~1`: Windows opens a file with a long name by such a short one too. */
const isShort = (file: string): boolean => process.platform === "win32" && /~\d/.test(file);

/** Another version of files. */
interface Changes {
  /** Every file that changes, comes or goes. */
  readonly files: readonly string[];
  /** Those that git does not know here. */
  readonly added: readonly string[];
  /** Those that are a repository of their own. */
  readonly others: readonly string[];
  readonly says?: readonly string[];
}
const DIFFERS = ["--no-renames", "-z"];
/** What is different between two versions, and in `where`. */
function between(
  from: string,
  to: string,
  root: string,
  where: readonly string[] = [],
  more: NodeJS.ProcessEnv = {},
): Changes | undefined {
  // `:old mode, new mode, old object, new object, letter`, and the name.
  const args = ["-r", ...DIFFERS, "--ignore-submodules=none", from, to, "--", ...where];
  const rows = askGit(root, ["diff-tree", ...args], { more })?.split("\0");
  const fresh = ["--cached", "--diff-filter=D", "--name-only", ...DIFFERS, to, "--", ...where];
  const added = namesOf(askGit(root, ["diff-index", ...fresh], { more }));
  if (rows === undefined || added === undefined) return undefined;
  const files = rows.filter((_row, at) => at % 2 === 1);
  const others = files.filter((_file, at) => /^:(?:160000|\d+ 160000) /.test(rows[2 * at]!));
  return { files, added, others };
}
/** What differs here from the last commit, in the folder or in the index. */
const changedHere = (root: string, ...where: readonly string[]): readonly string[] | undefined => {
  const args = ["--no-ext-diff", "--ignore-submodules=dirty", "--name-only", ...DIFFERS];
  return namesOf(ask(root, "diff", ...args, "HEAD", "--", ...where));
};

/** Questions for which git makes objects: they go to a folder of their own, and the repository stays as it is. */
function apart<T>(root: string, act: (more: NodeJS.ProcessEnv) => T): T | undefined {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-git-look-"));
  const store = storeOf(root)!;
  const own = path.join(store.common, "objects").replaceAll(/["\\]/g, "\\$&");
  const who = Object.fromEntries(
    ["AUTHOR", "COMMITTER"].flatMap((one) => [
      [`GIT_${one}_NAME`, "omega"],
      [`GIT_${one}_EMAIL`, "omega@localhost"],
    ]),
  );
  try {
    copyFileSync(path.join(store.own, "index"), path.join(folder, "index"));
    return act({
      ...who,
      GIT_INDEX_FILE: path.join(folder, "index"),
      GIT_OBJECT_DIRECTORY: folder,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${own}"`,
    });
  } catch {
    return undefined;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
/** What a merge of `theirs` into `ours` changes, as git itself would make it: also where a file has another name here. */
function merged(
  ours: string,
  theirs: string,
  base: string | undefined,
  root: string,
  more: NodeJS.ProcessEnv,
): Changes | undefined {
  const args = ["--write-tree", "-z", "--name-only", "--no-messages"];
  const from = base === undefined ? [] : [`--merge-base=${base}`];
  const made = askGit(root, ["merge-tree", ...args, ...from, ours, theirs], { more, good: [0, 1] });
  const [tree, ...clashes] = namesOf(made) ?? [];
  const found = tree === undefined ? undefined : between(ours, tree, root, [], more);
  if (found === undefined) return undefined;
  const says =
    clashes.length === 0
      ? []
      : [`git stops there at conflicts in ${someOf([...new Set(clashes)])}`];
  return { ...found, files: [...new Set([...found.files, ...clashes])], says };
}
/** Settings with which a merge is another one than the look has made. */
const OTHER_MERGE =
  /^(?:branch\..+\.mergeoptions|merge\..+\.driver|merge\.(?:default|renormalize)|pull\.twohead)$/;

/** What git has begun and not ended. */
const BEGUN: Readonly<Record<string, string>> = {
  "git merge": "MERGE_HEAD",
  "git cherry-pick": "CHERRY_PICK_HEAD",
  "git revert": "REVERT_HEAD",
};
const LONG = ["BISECT_LOG", "MERGE_AUTOSTASH", "rebase-merge", "rebase-apply", "sequencer"];
const IN_THE_MIDDLE = "git is in the middle of a merge, a rebase or the like here";
const NOT_COMPARED = "git gave no answer about what is different there";
/** What `act` changes, as far as git can tell before it runs. A text when it cannot be looked at. */
function changesOf(
  act: GitAct,
  { commit, name }: Pick<GitLook, "commit" | "name">,
  settings: readonly Setting[],
  root: string,
): Changes | string {
  const { way } = act;
  if (way === "switch") {
    const found = between("HEAD", commit, root);
    const says = [
      `this puts the files of the branch ${name} into this folder`,
      ...(leavesCommits(root) ? [LEFT] : []),
    ];
    return found === undefined ? NOT_COMPARED : { ...found, says };
  }
  if (way === "merge" || way === "pick" || way === "revert" || way === "apply") {
    if (settings.some(({ key }) => regExpTest(OTHER_MERGE, key)))
      return "a setting makes merges here another way than Omega can look at";
    const [, first, ...rest] =
      ask(root, "rev-list", "--parents", "-n", "1", commit, "--")?.trim().split(" ") ?? [];
    // A stash has two or three: where it began, the index, and the files that git did not know.
    if (way !== "merge" && (first === undefined || (way !== "apply" && rest.length > 0)))
      return `${name} has more than one commit before it, or none`;
    const found = apart(root, (more) => {
      if (way === "merge") return merged("HEAD", commit, undefined, root, more);
      if (way === "pick") return merged("HEAD", commit, first, root, more);
      if (way === "revert") return merged("HEAD", first!, commit, root, more);
      const tree = askGit(root, ["write-tree"], { more })?.trim();
      const now =
        tree === undefined
          ? undefined
          : askGit(root, ["commit-tree", "-m", "now", tree], { more })?.trim();
      const known = now === undefined ? undefined : merged(now, commit, first, root, more);
      const unknown =
        rest[1] === undefined
          ? []
          : namesOf(ask(root, "ls-tree", "-r", "-z", "--name-only", rest[1]));
      return known === undefined || unknown === undefined
        ? undefined
        : {
            ...known,
            files: [...known.files, ...unknown],
            added: [...known.added, ...unknown],
          };
    });
    if (found === undefined) return `${NOT_COMPARED} (Omega needs git 2.40 or later for that)`;
    const what = found.files.length === 0 ? "nothing" : someOf(found.files);
    const title = way === "pick" || way === "revert" ? ` (${titleOf(commit, root)})` : "";
    const says = {
      merge: `this merges ${name} into this branch and changes ${what}`,
      pick: `this brings the changes of ${name}${title} here: ${what}`,
      revert: `this takes the changes of ${name}${title} back: ${what}`,
      apply: `this brings back what was put aside: ${what}`,
    }[way];
    return { ...found, says: [says, ...(found.says ?? [])] };
  }
  const where = way === "files" ? placesOf(act, root) : [];
  const mine = changedHere(root, ...where);
  const found = between("HEAD", commit, root, where);
  const marked = namesOf(ask(root, "ls-files", "-z", "-v", "--", ...where));
  if (mine === undefined || found === undefined || marked === undefined) return NOT_COMPARED;
  const isThereNow = (file: string): boolean => isThere(path.join(root, file));
  const all = { ...found, files: [...new Set([...found.files, ...mine])] };
  if (way === "abort") {
    const ends = `this ends the ${act.name!.slice(4)} and puts the files back as they were before it`;
    return { ...all, says: [ends, lose("what was changed since then")] };
  }
  if (way === "hard" || way === "keep") {
    const isHard = way === "hard";
    const lost = isHard ? standsFor([...mine, ...unwatched(marked).filter(isThereNow)], root) : [];
    const gone = [
      ...(isHeldElsewhere(commit, root) ? [] : ["commits that are only on this branch"]),
      ...(lost.length > 0 ? [changesOfYours(lost)] : []),
    ];
    const says = [movesTo(commit, name, root, true), ...(gone.length > 0 ? [lose(...gone)] : [])];
    return { ...(isHard ? all : found), says };
  }
  if (way === "files") {
    const unseen = unwatched(marked, true);
    const lost = standsFor([...mine, ...unseen], root);
    const files = [...new Set([...all.files, ...unseen])];
    const as = files.length === 1 ? "it is" : "they are";
    const says = [
      files.length === 0
        ? `nothing is different in ${name}`
        : `this puts ${someOf(files)} here as ${as} in ${name}`,
      ...(lost.length > 0 ? [lose(changesOfYours(lost))] : []),
    ];
    return { ...all, files, says };
  }
  const isWhole = act.words.some(({ text }) => /^(?:-u|--include-untracked)$/.test(text));
  const unknown = isWhole
    ? namesOf(ask(root, "ls-files", "-z", "-o", "--exclude-standard", "--", ":/"))
    : [];
  if (unknown === undefined) return NOT_COMPARED;
  const aside = [...all.files, ...unknown];
  const says =
    aside.length === 0
      ? NOTHING.toPutAside
      : `this puts the changes of ${someOf(aside)} aside; \`git stash pop\` brings them back`;
  return { ...all, files: aside, says: [says] };
}
/** The ways that write over no file that is changed here: git stops there, and nothing happens. */
const STOPS_AT_CHANGES = /^(?:switch|merge|pick|revert|apply|keep)$/;
const NEEDS_INDEX = /^(?:pick|revert|keep)$/;
/** The files that are changed in the folder, or with `--cached` in the index. */
const changedBy = (root: string, ...from: readonly string[]): readonly string[] | undefined => {
  const args = ["--no-ext-diff", "--ignore-submodules=all", "--name-only", ...DIFFERS];
  return namesOf(ask(root, "diff", ...args, ...from, "--"));
};
const isBefore = (first: string, second: string, root: string): boolean =>
  ask(root, "merge-base", "--is-ancestor", first, second) !== undefined;
/** Why git itself would not do it, and what helps. */
interface GitStop {
  readonly why: string;
  readonly works: string;
}
/** Files that git was told not to look at, out of `ls-files -v`: it writes over them all the same. `all`: also those left out of the folder. */
const unwatched = (marked: readonly string[], all = false): readonly string[] =>
  marked
    .filter((line) => regExpTest(all ? /^[a-zS] / : /^[a-z] /, line))
    .map((line) => line.slice(2));
const changesOfYours = (files: readonly string[]): string =>
  `your changes of ${someOf(files)} that are in no commit`;
/** How the sentence begins that names the files which speak against it. */
const HAS: Readonly<Record<GitWay, (name: string) => string>> = {
  switch: (name) => `the branch ${named(name)} has another version of`,
  merge: (name) => `the merge with ${named(name)} changes`,
  pick: (name) => `${named(name)} changes`,
  revert: (name) => `to take ${named(name)} back changes`,
  apply: () => "that stash changes",
  keep: () => "this changes",
  hard: () => "this changes",
  abort: () => "this changes",
  files: (name) => `${named(name)} has another version of`,
  aside: () => "this puts away the changes of",
  moves: () => "",
};

/**
 * What a person should know before `act`, or why nobody runs it by a yes. The way is open only when each file that changes is
 * one that git knows, holds no secrets, and is none that is read without a question, and when nothing that git does not know
 * lies where a file goes.
 */
function lookAt(
  act: GitAct,
  secret: Protected,
  settings: readonly Setting[],
  root: string,
): GitLook | GitStop | string {
  const way = act.way!;
  const name = way === "switch" ? nameOf(act.from!, root) : act.from!;
  const commit = way === "switch" ? tipOf(name, root) : commitOf(name, root);
  if (commit === undefined && way === "apply")
    return name === "stash@{0}" && !ask(root, "rev-parse", "--verify", "-q", "refs/stash")
      ? { act, name, commit: "", says: [NOTHING.toBringBack] }
      : NO_STASH;
  if (commit === undefined)
    return way === "switch"
      ? "only the other side has this branch"
      : `git knows no commit ${named(name)} here`;
  const folder = storeOf(root)!.own;
  const has = (file: string): boolean => isThere(path.join(folder, file));
  const hasWord = (word: string): boolean => act.bare.some(({ text }) => text === word);
  if (way === "moves")
    return has("MERGE_HEAD") && hasWord("--soft")
      ? IN_THE_MIDDLE
      : { act, name, commit, says: [movesTo(commit, name, root, false)] };
  const begun = Object.keys(BEGUN).filter((one) => has(BEGUN[one]!));
  if (LONG.some(has) || (begun.length > 0 && way !== "abort")) return IN_THE_MIDDLE;
  if (way === "abort" && !begun.includes(act.name!))
    return { why: "there is nothing to end here", works: "`git status`, which says what is open" };
  const reads = secret.reads?.();
  if (reads === undefined)
    return "Omega cannot tell what other versions of the files would start here: this project has hooks or a setup command of its own, or programs are started from its folder";
  const found = changesOf(act, { commit, name }, settings, root);
  if (typeof found === "string") return found;
  const isAny = (file: string, is: (file: string) => boolean): boolean =>
    is(file) || is(folded(file));
  const isClosed = (file: string): boolean =>
    secret.holds(file) || isSecret(path.join(root, file), secret, root);
  const read = found.files.filter((file) => isAny(file, (one) => reads(one) === "starts"));
  if (read.length > 0)
    return `${HAS[way](name)} ${someOf(read.map(named))}. Omega reads such files without a question, and they can start programs or allow more`;
  const closed = found.files.filter((file) => isShort(file) || isAny(file, isClosed));
  if (closed.length > 0)
    return `${HAS[way](name)} ${someOf(closed.map(named))}, and such files hold secrets`;
  if (found.others.length > 0)
    return `${someOf(found.others.map(named))} is a repository of its own, with another version there`;
  const gone = found.added.flatMap((file) => goneFor(file, root) ?? [file]);
  if (gone.length > 0)
    return `git would write over ${someOf([...new Set(gone)].map(named))} here, and Omega cannot tell that nothing is lost`;
  const marked = regExpTest(STOPS_AT_CHANGES, way)
    ? namesOf(ask(root, "ls-files", "-z", "-v"))
    : [];
  if (marked === undefined) return NOT_COMPARED;
  const blind = unwatched(marked, true).filter(
    (file) => found.files.includes(file) && isThere(path.join(root, file)),
  );
  if (blind.length > 0)
    return {
      why: `git would write over ${someOf(blind.map(named))}, which it was told not to look at`,
      works: `\`git update-index --no-${marked.includes(`S ${blind[0]!}`) ? "skip-worktree" : "assume-unchanged"} FILE\` in a terminal of the person, and then this command again`,
    };
  const isForward = way === "merge" && isBefore("HEAD", commit, root);
  if (way === "merge" && hasWord("--ff-only") && !isForward && !isBefore(commit, "HEAD", root))
    return {
      why: `git would stop here, because this branch and ${named(name)} went apart`,
      works: "the same command without `--ff-only`",
    };
  // A new commit needs an index without changes of somebody else, whatever file they are in.
  const isNew =
    way === "merge"
      ? found.files.length > 0 && (!isForward || hasWord("--no-ff"))
      : regExpTest(NEEDS_INDEX, way);
  const staged = isNew ? changedBy(root, "--cached", "HEAD") : [];
  const mine = regExpTest(STOPS_AT_CHANGES, way) ? changedBy(root) : [];
  if (mine === undefined || staged === undefined) return NOT_COMPARED;
  const own = mine.filter((file) => found.files.includes(file));
  const inTheWay = [...new Set([...own, ...staged])];
  if (inTheWay.length > 0)
    return {
      why: `git would stop here, because ${someOf(inTheWay.map(named))} ${inTheWay.length === 1 ? "has" : "have"} changes that are in no commit`,
      works:
        "`git commit`, or `git stash` to put them aside, in a call of its own, and then this command again",
    };
  // Many projects change their AGENTS.md often: a person reads its name on the card.
  const tells = found.files.filter((file) => isAny(file, (one) => reads(one) !== undefined));
  const orders =
    tells.length === 0 ? [] : [`this changes ${someOf(tells)}, which tells Omega how to work`];
  return { act, name, commit, says: [...(found.says ?? []), ...orders] };
}
/** `files` by the names of what stands in their places now: a folder with other files, or a file where a folder was. */
const standsFor = (files: readonly string[], root: string): readonly string[] => [
  ...new Set(
    files.flatMap((file) => {
      const gone = goneFor(file, root) ?? [];
      return gone.length === 0 ? [file] : gone;
    }),
  ),
];
/** What goes when `name` is written: what lies there, a repository on the way, or everything in a folder that git does not know. */
function goneFor(name: string, root: string): readonly string[] | undefined {
  const parts = name.split("/");
  for (let length = 1; length <= parts.length; length += 1) {
    const way = parts.slice(0, length).join("/");
    const found = lstatSync(path.join(root, way), { throwIfNoEntry: false });
    if (found === undefined) return [];
    if (!found.isDirectory()) return [way];
    if (isThere(path.join(root, way, ".git"))) return [`${way}/`];
    if (length === parts.length)
      return namesOf(ask(root, "ls-files", "-z", "-o", "--", `:(top,literal)${way}`));
  }
  return [];
}
/** Whether no branch is checked out, and no name holds the commits that were made there. */
function leavesCommits(root: string): boolean {
  if (ask(root, "symbolic-ref", "-q", "HEAD") !== undefined) return false;
  const held = ["--branches", "--tags", "--remotes"];
  return ask(root, "rev-list", "-1", "HEAD", "--not", ...held, "--")?.trim() !== "";
}
/** Whether every commit of this branch is still held when it stands at `commit`. */
function isHeldElsewhere(commit: string, root: string): boolean {
  const branch = ask(root, "symbolic-ref", "--short", "-q", "HEAD")?.trim();
  const but = branch === undefined ? [] : [`--exclude=${branch}`];
  const held = [commit, ...but, "--branches", "--tags", "--remotes"];
  return ask(root, "rev-list", "-1", "HEAD", "--not", ...held, "--")?.trim() === "";
}
/** People know a commit by its first line. */
const titleOf = (commit: string, root: string): string =>
  named(ask(root, "log", "-1", "--no-show-signature", "--format=%s", commit, "--")?.trim() ?? "");
function movesTo(commit: string, name: string, root: string, withFiles: boolean): string {
  const isBack = isBefore(commit, "HEAD", root);
  const count = ask(root, "rev-list", "--count", `${commit}..HEAD`, "--")?.trim();
  if (isBack && count === "0")
    return withFiles
      ? "this puts your files back as they are in the last commit"
      : "this leaves the branch and your files as they are";
  if (!isBack || count === undefined)
    return `this puts this branch at ${name}${withFiles ? ", and your files with it" : "; your files stay as they are"}`;
  const newest = titleOf("HEAD", root);
  const [what, whose] =
    count === "1"
      ? [`commit (${newest})`, "its"]
      : [`${count} commits (${newest} and ${Number(count) - 1} more)`, "their"];
  return `this takes the last ${what} off this branch${withFiles ? `, and ${whose} changes out of your files` : "; the changes stay in your files"}`;
}
/** Why nobody runs it after all: the commit is another one, or something came in between. */
function changedMeanwhile(
  look: GitLook | undefined,
  secret: Protected,
  root: string,
): string | undefined {
  if (look === undefined) return undefined;
  const now = lookAt(look.act, secret, settingsOf(root) ?? [], root);
  const why =
    typeof now === "string"
      ? now
      : "works" in now
        ? now.why
        : now.commit === look.commit
          ? undefined
          : `${look.act.way === "switch" ? `the branch ${named(look.name)}` : named(look.name)} moved while Omega looked at it`;
  return why === undefined ? undefined : `Sandbox command is refused: ${why}. Try it once more.`;
}
/** Only to a branch of this computer, and git itself stops where it would write over a file that it ignores. */
function wordsOf(act: GitAct, { name }: GitLook): GitAct {
  const verb = act.name!.slice("git ".length);
  if (act.way === "merge") {
    const at = act.words.findIndex(({ text }) => text === verb);
    const words = [...act.words];
    words.splice(at + 1, 0, gitWord("--no-autostash"));
    return { ...act, words };
  }
  if (act.way !== "switch") return act;
  const texts = [verb, "--no-overwrite-ignore", "--no-guess", name];
  const words = [...texts, ...(verb === "checkout" ? ["--"] : [])].map(gitWord);
  return { ...act, words: [act.words[0]!, ...words] };
}

// Where it goes ----------------------------------------------------------------------------------------------------

/** An address as a person may read it: without the name and the key that some carry. */
const shown = (address: string): string => address.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
/** Whether git takes `address` for a folder of this computer. */
function isFolderAddress(address: string): boolean {
  if (/^file:/i.test(address)) return true;
  if (address.includes("://")) return false;
  if (process.platform === "win32" && /^[a-z]:/i.test(address)) return true;
  const colon = address.indexOf(":");
  return colon < 0 || address.slice(0, colon).includes("/");
}

/** The addresses a push goes to, after all settings that put another one in the place of a name. */
function addressesOf(
  to: string | undefined,
  made: ReadonlyMap<string, string>,
  settings: readonly Setting[],
  root: string,
): { readonly isRemote: boolean; readonly addresses: readonly string[] } {
  const valueOf = (key: string): string | undefined =>
    settings.filter((one) => one.key === key.toLowerCase()).at(-1)?.value;
  const branch = ask(root, "symbolic-ref", "--short", "-q", "HEAD")?.trim() ?? "";
  const name =
    to ??
    valueOf(`branch.${branch}.pushremote`) ??
    valueOf("remote.pushdefault") ??
    valueOf(`branch.${branch}.remote`) ??
    "origin";
  const own = made.get(name);
  if (own !== undefined) return { isRemote: true, addresses: [own] };
  const known = ask(root, "remote", "get-url", "--push", "--all", "--", name);
  if (known !== undefined)
    return { isRemote: true, addresses: known.split(/\r?\n/).filter((text) => text !== "") };
  if (to !== undefined) return { isRemote: false, addresses: [to] };
  const all = settings.filter(({ key }) => /^remote\..+\.(?:push)?url$/.test(key));
  return { isRemote: true, addresses: all.map(({ value }) => value) };
}

const GOES_FAR = /^git (?:fetch|pull|push)$/;
/** Settings of a repository that decide which way git takes to another computer. */
const THE_WAY = /^(?:http\.|url\.)/;

/** Where the commands go, for the person; a refusal when a push would start git in a repository on this computer. */
function wayOf(
  acts: readonly GitAct[],
  settings: readonly Setting[],
  root: string,
): readonly string[] | string {
  const says: string[] = [];
  const made = new Map<string, string>();
  for (const act of acts) {
    if (act.remote !== undefined) made.set(...act.remote);
    if (act.name === "git push") {
      const { isRemote, addresses } = addressesOf(act.to, made, settings, root);
      const folder = addresses.find(isFolderAddress);
      if (folder !== undefined)
        return `Sandbox command is refused: this push goes to a folder of this computer (${named(folder)}). git would start the programs of the repository there, and Omega does not start such programs yet. Say so, and that the person can run this command in a terminal of their own.`;
      for (const address of addresses)
        says.push(
          `this goes to ${shown(address)}${isRemote ? "" : ", which is no remote of this project"}`,
        );
      const replaces = ({ key, value }: Setting): boolean =>
        /^remote\..+\.mirror$/.test(key)
          ? value !== "false"
          : /^remote\..+\.push$/.test(key) && /^[+:]/.test(value);
      if (settings.some(replaces)) says.push(REPLACES);
    } else if (act.name === "git fetch" || act.name === "git pull") {
      // `+refs/heads/*:refs/heads/*`, as a mirror has it.
      const over = ({ key, value }: Setting): boolean =>
        /^remote\..+\.fetch$/.test(key) && /:(?:refs\/heads\/|(?!refs\/).)/.test(value);
      if (settings.some(over)) says.push(OVER);
      const tags = ({ key, value }: Setting): boolean =>
        /^(?:fetch|remote\..+)\.prunetags$/.test(key)
          ? value !== "false"
          : /^remote\..+\.fetch$/.test(key) && /:refs\/tags\//.test(value);
      if (settings.some(tags)) says.push(TAGS);
    }
  }
  const way = settings.filter(({ key, isOwn }) => isOwn && regExpTest(THE_WAY, key));
  if (way.length > 0 && acts.some(({ name }) => regExpTest(GOES_FAR, name ?? "")))
    says.push(
      `this project has settings of its own for the way there (${[...new Set(way.map(({ key }) => key))].join(", ")})`,
    );
  return says;
}

// The hooks and the settings -----------------------------------------------------------------------------------------

const COMMITS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
/** The hooks that git starts with each command, beside those that look at every change. */
const HOOKS: Readonly<Record<string, readonly string[]>> = {
  "git checkout": ["post-checkout"],
  "git cherry-pick": COMMITS,
  "git commit": [...COMMITS, "post-rewrite"],
  "git merge": ["pre-merge-commit", ...COMMITS, "post-merge"],
  "git pull": [
    "pre-merge-commit",
    "pre-rebase",
    ...COMMITS,
    "post-merge",
    "post-checkout",
    "post-rewrite",
  ],
  "git push": ["pre-push"],
  "git rebase": ["pre-rebase", ...COMMITS, "post-checkout", "post-rewrite"],
  "git revert": COMMITS,
  "git switch": ["post-checkout"],
};
const ALWAYS = ["post-index-change", "reference-transaction"];
/** What one yes for the chat covers, of the commands that start one. */
const COVERED = [{ name: "git commit" }, { name: "git switch" }];
/** The file that git would start for the hook `name`, from the top of the project. Undefined when there is none. */
function hookFile(name: string, settings: readonly Setting[], root: string): string | undefined {
  const folder = settings.filter(({ key }) => key === "core.hookspath").at(-1)?.value;
  const home = folder?.replace(/^~(?=\/|$)/, homedir());
  const usual = path.join(storeOf(root)?.common ?? path.join(root, ".git"), "hooks");
  const place = home === undefined || home === "" ? usual : path.resolve(root, home);
  if (!isOnThisComputer(place)) return place; // what lies there is not known here
  // husky keeps a file for every hook there, and each starts the one of the same name in the folder above, if it is there.
  const isHusky = path.basename(place) === "_" && isFile(path.join(place, "h"));
  const file = path.join(isHusky ? path.dirname(place) : place, name);
  const shown = isIn(root, file) ? path.relative(root, file) : file;
  if (!isOnThisComputer(file)) return shown; // a link: not followed, and told like any other hook
  try {
    if (!isHusky && process.platform !== "win32") accessSync(file, constants.X_OK);
    return statSync(file).isFile() ? shown : undefined;
  } catch {
    return undefined;
  }
}
interface Hook {
  readonly name: string;
  /** From the top of the project. */
  readonly file: string;
  /** Who made it, for a program that people know by its name; else the file. */
  readonly of: string;
  /** What a person types to run the same, where the file says it plainly. */
  readonly runs: string | undefined;
  readonly isForLargeFiles: boolean;
}
/** Lines of a hook file that run nothing of their own: the start of husky, and settings of the shell. */
const NO_CHECK = /^(?:#|$|(?:\.|source)\s.*husky\.sh"?$|set\s+-\w+$|exit 0$)/;
/** A word that is the same to every shell. One with `=` is none: its value can be a key. */
const PLAIN_WORD = /^[\w@./:+,-]+$/;
/** A word that may be a key itself, or stand beside one. */
const MAY_HOLD_KEY =
  /:.*@|auth|key|pass(?!with)|secret|token|^(?:-u|--user|--api.*|login)$|^(?=.*\d)(?=.*[a-z])[^/.]{20,}$/i;
/** What may stand before `lint-staged` to start it. */
const STARTS_LINT_STAGED = /^(?:npx|bunx|pnpx|pnpm|yarn|bun|exec|dlx|x|-[\w-]+)$/;
/** A row of a hook file as a person can type it once the commit is there: a program that looks at staged files finds none then. */
function typedLater(row: string): string | undefined {
  if (row.length > 100) return undefined;
  const words = row.split(/\s+/);
  if (words.length > 8) return undefined; // more is a sentence
  if (!words.every((word) => regExpTest(PLAIN_WORD, word) && !regExpTest(MAY_HOLD_KEY, word)))
    return undefined;
  const at = words.indexOf("lint-staged");
  if (at >= 0 && words.slice(0, at).every((word) => regExpTest(STARTS_LINT_STAGED, word)))
    return [...words.slice(0, at + 1), "--diff=HEAD~1", ...words.slice(at + 1)].join(" ");
  return words.some((word) => regExpTest(/staged|cached/i, word)) ? undefined : words.join(" ");
}
/** What a person types to run the hook `name` after the commit, where its file says that plainly. */
function commandOf(text: string, name: string, of: string, root: string): string | undefined {
  const all = name === "pre-commit" || name === "pre-push" ? " --all-files" : "";
  // From npm it is not among the programs of the shell.
  const isOwn = isFile(path.join(root, "node_modules", ".bin", "lefthook"));
  if (of === "lefthook")
    return name.endsWith("commit-msg")
      ? undefined
      : `${isOwn ? "npx " : ""}lefthook run ${name}${all}`;
  if (of === "pre-commit") return name === "pre-commit" ? "pre-commit run --all-files" : undefined;
  const rows = text.split("\n").map((row) => row.trim());
  const own = rows.filter((row) => !regExpTest(NO_CHECK, row)).map(typedLater);
  const command = own.join(" && ");
  return own.length > 0 && !own.includes(undefined) && command.length <= 100 ? command : undefined;
}
/** The hooks of the project that git would start for the commands in a terminal. Here none of them starts. */
function hooksOf(
  acts: readonly Pick<GitAct, "name">[],
  settings: readonly Setting[],
  root: string,
): Hook[] {
  const names = acts.flatMap(({ name }) =>
    name === undefined ? [] : [...(HOOKS[name] ?? []), ...ALWAYS],
  );
  return [...new Set(names)].flatMap((name) => {
    const file = hookFile(name, settings, root);
    if (file === undefined) return [];
    let text = "";
    const place = path.resolve(root, file);
    try {
      if (isOnThisComputer(place)) text = readFileSync(place, "utf8").slice(0, 20_000);
    } catch {
      // It cannot be read: its name says enough.
    }
    const made = /(?:^|[\\/])\.husky[\\/]/.test(file)
      ? "husky"
      : (/\blefthook\b/.exec(text)?.[0] ?? (text.includes("pre-commit.com") ? "pre-commit" : file));
    const runs = commandOf(text, name, made, root);
    return [
      {
        name,
        file,
        of: made === file ? named(file) : made,
        runs,
        isForLargeFiles: /\bgit[- ]lfs\b/.test(text),
      },
    ];
  });
}
/** What a person should know about them, before a yes and in the result. */
function hookWords(hooks: readonly Hook[]): { readonly says: string[]; readonly notes: string[] } {
  const isAfter = ({ name }: Hook): boolean => name.startsWith("post-");
  const says: string[] = [];
  const notes: string[] = [];
  const isPush = hooks.every(({ name }) => name === "pre-push");
  for (const [what, some, not, them] of [
    ["the project's own checks", hooks.filter((hook) => !isAfter(hook)), "do not", "them"],
    ["what the project starts afterwards", hooks.filter(isAfter), "does not", "it"],
  ] as const) {
    if (some.length === 0) continue;
    const whose = `${what} (${[...new Set(some.map((hook) => hook.of))].join(", ")})`;
    const known = [...new Set(some.flatMap(({ runs }) => runs ?? []))];
    // With the command on the card a person can run the checks before the work goes to others.
    const how = known.map((one) => `\`${one}\``).join(", ");
    const when = isPush ? "before the push" : "after the commit";
    says.push(`${whose} ${not} run here${how === "" ? "" : `. To run ${them} ${when}: ${how}`}`);
    const files = some.flatMap(({ runs, file }) => (runs === undefined ? [named(file)] : []));
    const others =
      files.length === 0 ? [] : [`what stands in ${[...new Set(files)].join(" and ")}`];
    const offer = [...(how === "" ? [] : [how]), ...others].join(" and ");
    notes.push(
      `omega: ${whose} did not run here. Say so, and offer to run ${offer} now, for ${isPush ? "what was pushed" : "the files of this commit"}.`,
    );
  }
  return { says, notes };
}

/** Settings for commands that are not on the lists, for a terminal, and those that {@link policyForGitWork} replaces. */
const NEVER_STARTED =
  /^(?:(?:alias|browser|difftool|guitool|help|init|instaweb|man|mergetool|pager|sendemail|tar|uploadpack|web)\..*|core\.(?:editor|hookspath|pager)|sequence\.editor)$/;

/** Why the commands cannot run by themselves: something of the project would run with them. */
function objection(
  hooks: readonly Hook[],
  settings: readonly Setting[],
  root: string,
): string | undefined {
  const large = hooks.find(({ name, isForLargeFiles }) => name === "pre-push" && isForLargeFiles);
  if (large !== undefined)
    return `Sandbox command is refused: git-lfs sends the large files of this project from the hook ${named(large.file)}, and Omega does not start hooks yet, so this push would leave them out. Say so, and that the person can run this command in a terminal of their own.`;
  const store = storeOf(root)!;
  // A linked worktree has its own place, whatever the settings say that it shares with the others: git leaves that one out, but
  // not any more once worktrees may have settings of their own.
  const areMixed = settings.some(
    ({ key, value }) => key === "extensions.worktreeconfig" && !/^(?:false|no|off|0)$/i.test(value),
  );
  const isShared = ({ isOfWorktree }: Setting): boolean =>
    store.common !== store.own && !isOfWorktree && !areMixed;
  const isHere = ({ value }: Setting): boolean =>
    store.isApart && isSame(path.resolve(store.own, value), root);
  if (
    settings.some(
      (one) => one.isOwn && one.key === "core.worktree" && !isShared(one) && !isHere(one),
    ) ||
    (!store.isApart && existsSync(path.join(store.own, "commondir")))
  )
    return "Sandbox command is refused: the settings of this repository keep its files in another folder, which Omega cannot check. Say so, and that the person can run this command in a terminal of their own.";
  const own = settings.find(
    ({ key, value, isOwn }) =>
      isOwn &&
      gitConfigKeyRunsCode(key) &&
      !regExpTest(NEVER_STARTED, key) &&
      !(key === "core.fsmonitor" && /^(?:true|false)$/.test(value)),
  );
  return own === undefined
    ? undefined
    : `Sandbox command is refused: a setting of this repository starts a program (${named(own.key)}), and Omega does not start such programs yet. Say so, and that the person can run this command in a terminal of their own.`;
}

// The sandbox in which those commands run ---------------------------------------------------------------------------

/** Whether whoever made this policy asks a person about the git commands of a line. */
export function handsOnGitWork(antiLeak: SandboxAntiLeakPolicy | undefined): boolean {
  const flag = gitWorkFlag(antiLeak);
  return flag === true || typeof flag === "function";
}
/** `true`, or a function that knows which files hold secrets, by their way from the top of the repository. */
const gitWorkFlag = (antiLeak: SandboxAntiLeakPolicy | undefined): unknown =>
  antiLeak !== undefined && Object.hasOwn(antiLeak, GIT_WORK)
    ? (antiLeak as { readonly [GIT_WORK]?: unknown })[GIT_WORK]
    : undefined;
const isEnvFile = (file: string): boolean => path.posix.basename(file) === ".env";
/** Which files of the project in `root` are read without a question; undefined when nobody says it. */
function readsIn(
  antiLeak: SandboxAntiLeakPolicy | undefined,
  root: string,
): ((file: string) => "starts" | "tells" | undefined) | undefined {
  const rule: unknown =
    antiLeak !== undefined && Object.hasOwn(antiLeak, GIT_READS)
      ? (antiLeak as { readonly [GIT_READS]?: unknown })[GIT_READS]
      : undefined;
  const reads: unknown = typeof rule === "function" ? rule(root, isOnThisComputer) : undefined;
  if (typeof reads !== "function") return undefined;
  return (file) => {
    const how: unknown = reads(file);
    return how === undefined || how === "tells" ? how : "starts";
  };
}

/** What git runs with there: nothing behind the command, no hook that came in between, and no other repository. */
const FIXED_SETTINGS: readonly (readonly [string, string])[] = [
  ["gc.autoDetach", "false"],
  ["maintenance.autoDetach", "false"],
  ["core.hooksPath", "/dev/null"],
  ["commit.template", "/dev/null"],
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
];

/**
 * `policy` for the git commands of a line: the folder `.git` is open, everything else is as before. A file `.git` is for nobody to
 * change, and the repository that it names is as open or closed there as for any other command.
 */
export function policyForGitWork(
  policy: LocalSandboxPolicy,
  root: string,
  pushes = false,
): LocalSandboxPolicy {
  const {
    [GIT_WORK]: _handsOn,
    [GIT_READS]: _reads,
    ...antiLeak
  } = { ...policy.antiLeak } as SandboxAntiLeakPolicy & {
    readonly [GIT_WORK]?: unknown;
    readonly [GIT_READS]?: unknown;
  };
  // A file that a shell reads before the line belongs to the project's own commands, not to git.
  const { BASH_ENV: _bash, ENV: _sh, ...env } = policy.env ?? {};
  const folder = storeOf(root)?.isApart === true ? undefined : path.join(root, ".git");
  const fixed = FIXED_SETTINGS.flatMap(([key, value], index) => [
    [`GIT_CONFIG_KEY_${index}`, key],
    [`GIT_CONFIG_VALUE_${index}`, value],
  ]);
  return {
    ...policy,
    env: {
      ...env,
      PATH: programFolders(root).join(path.delimiter),
      GIT_EDITOR: "true",
      GIT_SEQUENCE_EDITOR: "true",
      GIT_ALLOW_PROTOCOL: `${pushes ? "" : "file:"}git:http:https:ssh`,
      GIT_CONFIG_COUNT: String(FIXED_SETTINGS.length),
      ...Object.fromEntries(fixed),
    },
    antiLeak: {
      ...antiLeak,
      forbiddenPaths: (antiLeak.forbiddenPaths ?? []).filter(
        (entry) => path.resolve(root, entry) !== folder,
      ),
    },
  };
}

/** What is protected in the folder of this policy, but for `.git`. */
function protectedBy({ antiLeak }: LocalSandboxPolicy, root: string): Protected {
  const flag = gitWorkFlag(antiLeak);
  const paths = (antiLeak?.forbiddenPaths ?? [])
    .filter((entry) => entry !== "")
    .map((entry) => path.relative(root, path.resolve(root, entry)))
    .filter((way) => way !== "" && way !== ".git" && isIn(root, path.resolve(root, way)));
  return {
    paths: paths.map((way) => way.split(path.sep).join("/")),
    names: (antiLeak?.forbiddenNames ?? []).filter((name) => name !== "" && name !== ".git"),
    holds: typeof flag === "function" ? (file) => flag(file) === true : isEnvFile,
    reads: () => readsIn(antiLeak, root),
  };
}

const OUT_OF_REACH =
  "Sandbox command is refused: git can only read here, because this folder is a linked worktree or a submodule, and its repository lies in another folder. The files are as they were. Say so, and that the person can run this command in a terminal of their own.";

// Asking and running ------------------------------------------------------------------------------------------------

interface OneSandbox {
  run(command: SandboxRunCommand): Promise<SandboxCommandResult>;
  inspectCommand(command: SandboxRunCommand): Promise<SandboxCommandInspection>;
  dispose(): Promise<void>;
}
interface GitWorkHost {
  readonly root: string;
  readonly policy: LocalSandboxPolicy;
  /** Whether `.git` is a protected path here. */
  readonly isProtected: boolean;
  /** A sandbox beside this one, with another policy. */
  sandbox(policy: LocalSandboxPolicy): OneSandbox;
  /** Whether no command can write in `folder`, whatever a person answers. */
  isClosed(folder: string): boolean;
  /** `error` with the result of the whole line, when it holds one of a command that ran. */
  withResult(error: unknown, all: (one: SandboxCommandResult) => SandboxCommandResult): unknown;
}

const NOT_IDLE_ANY_MORE =
  "Sandbox command is refused: there was nothing to do for it when Omega looked, and now there is, so the person has to be asked. Try it once more.";
/** The call that a look belongs to, set by the chat (git-work-card.ts): two calls can have the same line. */
const CALL: unique symbol = Symbol.for("omega.sandbox.git-call");
/**
 * The commands that found nothing to do when they were looked at, and for which calls: maybe nobody was asked. For all sandboxes of
 * the program, since one can look and another one run.
 */
const idle = new Map<string, Set<unknown>>();
const keyOf = (root: string, { command, args = [], cwd = "." }: SandboxRunCommand): string =>
  [path.resolve(root, cwd), command, ...args].join("\0");
function noteIdle(
  root: string,
  command: SandboxRunCommand,
  work: GitWork | string | undefined,
): void {
  if (work === undefined) return;
  const key = keyOf(root, command);
  const call = (command as { readonly [CALL]?: unknown })[CALL];
  const calls = idle.get(key) ?? new Set();
  if (typeof work === "object" && findsNothing(work)) calls.add(call);
  else calls.delete(call);
  idle.delete(key);
  if (calls.size > 0) idle.set(key, calls);
  // A look that no run came after. The oldest goes first.
  if (idle.size > 1_000) idle.delete(idle.keys().next().value!);
}
/** Whether a call with this command found nothing to do. The next call with it asks for itself. */
function wasIdle(root: string, command: SandboxRunCommand): boolean {
  const key = keyOf(root, command);
  const calls = idle.get(key);
  if (calls === undefined) return false;
  for (const call of calls) {
    calls.delete(call);
    break;
  }
  if (calls.size === 0) idle.delete(key);
  return true;
}
const REFRESH = { command: "git", args: ["update-index", "-q", "--refresh"], timeoutMs: 10_000 };
/** Runs a command, and its git commands where git may work. For any other command it is the sandbox itself. */
export class GitWorkRunner {
  constructor(private readonly host: () => GitWorkHost) {}

  private workOf(host: GitWorkHost, command: SandboxRunCommand): GitWork | string | undefined {
    if (!host.isProtected || !handsOnGitWork(host.policy.antiLeak)) return undefined;
    const argv = [command.command, ...(command.args ?? [])];
    const cwd = path.resolve(host.root, command.cwd ?? ".");
    const work = gitWorkOf(argv, host.root, cwd, protectedBy(host.policy, host.root));
    if (work === undefined || typeof work === "string") return work;
    // A question is of no use where the command fails after a yes too.
    const store = storeOf(real(host.root) ?? host.root);
    const writes = work.commands.some((name) => !/^git (?:clean|push)$/.test(name));
    return writes && store?.isApart === true && host.isClosed(store.own) ? OUT_OF_REACH : work;
  }

  async inspect(
    command: SandboxRunCommand,
    itself: (command: SandboxRunCommand) => Promise<SandboxCommandInspection>,
  ): Promise<SandboxCommandInspection> {
    const host = this.host();
    const work = this.workOf(host, command);
    noteIdle(host.root, command, work);
    if (typeof work === "string") return { refusal: work, unresolved: [] };
    if (work === undefined) {
      const inspection = await itself(command);
      const { refusal } = inspection;
      return refusal === undefined || !handsOnGitWork(host.policy.antiLeak)
        ? inspection
        : { ...inspection, refusal: withWay(refusal, command) };
    }
    const found: SandboxCommandUnresolved[] = [
      entry(`${GIT_CHANGES}${work.commands.join(", ")}`),
      entry(`${GIT_OUTLINE}${work.outline}`),
      ...(work.beside === "" ? [] : [entry(`${GIT_BESIDE}${work.beside}`)]),
      ...work.says.map((text) => entry(`${GIT_SAYS}${text}`)),
      ...work.leaves.map((text) => entry(`${GIT_LEAVES}${text}`)),
    ];
    const box = host.sandbox(policyForGitWork(host.policy, host.root, pushes(work)));
    // What only shows something is a line like any other for a person.
    if (work.commands.length === 0) found.length = 0;
    let requiresApproval: string | undefined;
    try {
      // The whole line first, as it was written: one part could read back what another one wrote, a name in a message or a file.
      const whole = work.parts.length > 1 ? await box.inspectCommand(command) : undefined;
      if (whole?.refusal !== undefined) return { refusal: whole.refusal, unresolved: [] };
      for (const part of work.parts) {
        const one = ofPart(command, part, true, undefined, 0);
        const inspection = part.isGit ? await box.inspectCommand(one) : await itself(one);
        if (inspection.refusal !== undefined)
          return { ...inspection, refusal: withWay(inspection.refusal, command) };
        found.push(
          ...inspection.unresolved.filter(({ detail }) => !part.isGit || !isKnownText(detail)),
        );
        requiresApproval ??= inspection.requiresApproval;
      }
    } finally {
      await box.dispose();
    }
    return { unresolved: found, ...(requiresApproval === undefined ? {} : { requiresApproval }) };
  }

  async run(
    command: SandboxRunCommand,
    itself: (command: SandboxRunCommand) => Promise<SandboxCommandResult>,
    inspectItself: (command: SandboxRunCommand) => Promise<SandboxCommandInspection>,
  ): Promise<SandboxCommandResult> {
    const host = this.host();
    const work = this.workOf(host, command);
    if (typeof work === "string") throw new Error(work);
    if (work === undefined) return itself(command);
    if (wasIdle(host.root, command) && !findsNothing(work)) throw new Error(NOT_IDLE_ANY_MORE);
    const started = performance.now();
    // No part runs when a later one is refused.
    if (work.parts.length > 1) {
      const { refusal } = await this.inspect(command, inspectItself);
      if (refusal !== undefined) throw new Error(refusal);
    }
    let all: SandboxCommandResult | undefined;
    for (const [index, part] of work.parts.entries()) {
      if (part.needsSuccess && all !== undefined && all.exitCode !== 0) continue;
      const before = all;
      const spent = performance.now() - started;
      const one = ofPart(command, part, index === 0, spent, before?.exitCode ?? 0);
      if (part.isGit) {
        const root = real(host.root) ?? host.root;
        const secret = protectedBy(host.policy, host.root);
        const found =
          changedMeanwhile(work.look, secret, root) ??
          (before === undefined ? undefined : unseen(part.takes, work, secret, root));
        if (found !== undefined) {
          if (before === undefined) throw new Error(legible(found));
          const line = before.stderr === "" || before.stderr.endsWith("\n") ? "" : "\n";
          return { ...before, exitCode: 1, stderr: `${before.stderr}${line}${legible(found)}\n` };
        }
      }
      // These do not look at the files anew: git would take one for changed that was only saved again, or, in isolation, all.
      if (part.isGit && regExpTest(/^(?:abort|hard|keep)$/, work.look?.act.way ?? ""))
        await this.withGit(host, work, (box) => box.run({ ...one, ...REFRESH }));
      try {
        const result = part.isGit
          ? await this.withGit(host, work, (box) => box.run(one))
          : await itself(one);
        all = both(before, result);
      } catch (error) {
        throw host.withResult(error, (result) => both(before, result));
      }
      if (all.timedOut || all.cancelled === true) return all;
    }
    const { stderr, exitCode } = all!;
    const notes = exitCode === 0 || work.commands.length > 1 ? [...work.notes] : [];
    for (const isAdd of [true, false]) {
      const some = work.adds.filter((one) => one.isAdd === isAdd);
      if (some.length === 0) continue;
      const left = await this.withGit(host, work, (box) => leftOutBy(box, host, some));
      if (left.length > 0)
        notes.push(
          isAdd
            ? `omega: ${left.map(named).join(", ")} stays out of git here, because it is protected. Put it into .gitignore, or add it in a terminal of your own.`
            : `omega: ${left.join(", ")} was left as it is, because it is protected.`,
        );
    }
    if (notes.length === 0) return all!;
    const line = stderr === "" || stderr.endsWith("\n") ? "" : "\n";
    return { ...all!, stderr: `${stderr}${line}${notes.join("\n")}\n` };
  }

  private async withGit<T>(
    host: GitWorkHost,
    work: GitWork,
    act: (box: OneSandbox) => Promise<T>,
  ): Promise<T> {
    const box = host.sandbox(policyForGitWork(host.policy, host.root, pushes(work)));
    try {
      return await act(box);
    } finally {
      await box.dispose();
    }
  }
}

/** The protected paths that a `git add` of the line would have taken: git has them otherwise or not at all, and nothing tells it to ignore them. */
async function leftOutBy(
  box: OneSandbox,
  { policy, root }: GitWorkHost,
  adds: readonly GitAdd[],
): Promise<readonly string[]> {
  const paths = protectedBy(policy, root).paths.filter((entry) => entry !== ".omega");
  if (!paths.some((entry) => isThere(path.join(root, entry)))) return [];
  const left = new Set<string>();
  for (const { cwd, files } of adds) {
    const args = ["--no-pager", "status", "--porcelain", "-z", "-unormal", "--no-renames", "--"];
    const command = { command: "git", args: [...args, ...files], cwd, timeoutMs: 10_000 };
    const { exitCode, stdout } = await box.run(command).catch(() => ({ exitCode: 1, stdout: "" }));
    const lines = exitCode === 0 ? stdout.split("\0").filter((line) => line[1] !== " ") : [];
    const open = lines.map((line) => line.slice(3));
    for (const entry of paths)
      if (open.some((file) => file === entry || file.startsWith(`${entry}/`))) left.add(entry);
  }
  return [...left];
}

const pushes = ({ commands }: GitWork): boolean => commands.includes("git push");

/** The words of a git command are only text here, and `-c` was read: neither starts anything. */
const isKnownText = (detail: string): boolean =>
  detail.startsWith("quoted text holds a command") ||
  detail.startsWith("git -c sets configuration");

const REFUSED_IN_THIS_LINE =
  /(?:writes \.git, which this sandbox protects|changes files here, and this sandbox protects some of them)\)$/;
const withWay = (refusal: string, { command, args = [] }: SandboxRunCommand): string => {
  if (!regExpTest(REFUSED_IN_THIS_LINE, refusal)) return refusal;
  const isPull = regExpTest(/\bgit pull\b/, [command, ...args].join(" "));
  return `${refusal}. ${GIT_ALONE}${isPull ? ` \`git pull\` itself does not run here: use ${WORKS["git pull"]}, each in a call of its own.` : ""}`;
};

const entry = (detail: string): SandboxCommandUnresolved => ({
  factor: "unresolvable_path_shape",
  detail,
});

function ofPart(
  command: SandboxRunCommand,
  part: GitWorkPart,
  isFirst: boolean,
  spent: number | undefined,
  exitCode: number,
): SandboxRunCommand {
  const { stdin, timeoutMs, ...rest } = command;
  // 0 stands for no limit, so what is left is never less than one.
  const left =
    timeoutMs === undefined || timeoutMs <= 0 || spent === undefined
      ? timeoutMs
      : Math.max(1, Math.round(timeoutMs - spent));
  const [program, ...args] = part.argv;
  // `git commit …; echo "exit=$?"`: the part starts with the exit code of the one before it.
  if (!isFirst && !part.isGit && args.length === 2 && args[1]!.includes("$?"))
    args[1] = `(exit ${exitCode}); ${args[1]}`;
  return {
    ...rest,
    command: program!,
    args,
    cwd: part.cwd,
    ...(left === undefined ? {} : { timeoutMs: left }),
    ...(isFirst && stdin !== undefined ? { stdin } : {}),
  };
}

/** The results of two parts of a line as the line would have them. */
function both(
  first: SandboxCommandResult | undefined,
  next: SandboxCommandResult,
): SandboxCommandResult {
  if (first === undefined) return next;
  const sum = (
    a: number | undefined,
    b: number | undefined,
    one: string,
    two: string,
  ): number | undefined =>
    a === undefined && b === undefined
      ? undefined
      : (a ?? Buffer.byteLength(one)) + (b ?? Buffer.byteLength(two));
  const out = sum(first.stdoutTotalBytes, next.stdoutTotalBytes, first.stdout, next.stdout);
  const err = sum(first.stderrTotalBytes, next.stderrTotalBytes, first.stderr, next.stderr);
  return {
    ...next,
    stdout: first.stdout + next.stdout,
    stderr: first.stderr + next.stderr,
    ...(out === undefined ? {} : { stdoutTotalBytes: out }),
    ...(err === undefined ? {} : { stderrTotalBytes: err }),
    ...(first.truncated === true ? { truncated: true } : {}),
  };
}
