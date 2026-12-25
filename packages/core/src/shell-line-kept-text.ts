/**
 * @module shell-line-kept-text
 *
 * Whether a line may take a text that git or gh keeps for the name of a file or for a command. A message is only text, but another
 * command of the same line can print it again, and `xargs`, a shell or a `$(…)` can take it from there.
 */
import type { ShellPart, ShellRedirect, ShellToken, ShellWord } from "./shell-line-lexer.js";
import { showsItsInput, takesNoNames } from "./shell-line-mentions.js";
import { regExpTest } from "./own-fields.js";

/** A command between two signs such as `;` and `|`. */
interface SimpleCommand {
  /** Undefined for a word that is not certain: with an expansion, or a pattern of file names. */
  readonly names: readonly (string | undefined)[];
  /** What the words have beside text: a `$NAME`, or the output of a command. */
  readonly hasVariable: boolean;
  readonly hasOutput: boolean;
  /** The same words with all the text they have. */
  readonly texts: readonly string[];
  readonly hasAssignment: boolean;
  /** It reads a file with `<`. */
  readonly reads: boolean;
}

const KEYWORDS = /^(?:!|\{|do|elif|else|if|then|time|until|while)$/;
const ASSIGNS = /^[A-Za-z_]\w*\+?=/;
/** Programs that take names or commands out of what they read, or run code. */
const TAKES_NAMES =
  /^(?:\.|(?:ba|da|fi|k|z)?sh|[gm]?awk|bun|cpio|deno|eval|mapfile|node|parallel|perl|php|python[\d.]*|read|readarray|ruby|sed|source|xargs)$/;
/** Programs that change what they read and use it for nothing else. */
const ONLY_CHANGES_TEXT = /^(?:base64|fmt|fold|jq|pbcopy|rev|tac)$/;
/** Programs that a `$(…)` may ask: what they print is no text that git keeps. */
const PRINTS_NO_KEPT_TEXT =
  /^(?:basename|cat|date|dirname|echo|head|hostname|id|mktemp|nproc|printf|pwd|seq|tail|uname|wc|which|whoami)$/;
/** Programs that a file of git may be named to: they do not hand its text on. */
const HANDS_NO_TEXT_ON =
  /^(?:chmod|chown|du|exit|export|local|mkdir|readonly|return|rm|rmdir|sleep|stat|test|touch|unset|wait|\[\[?)$/;
/** A file in which git keeps a message, or a folder with such files. */
const KEPT_BY_GIT =
  /[A-Z]_?(?:EDIT)?MSG\b|(?:^|[\s"'{,/=])\.git(?:$|[\s"',}]|\/(?!(?:HEAD|config|hooks\/[\w.-]+|index\.lock|info\/exclude)$))/;
/** A pattern that may stand for the folder of git: `*` and `?` stand for no name that begins with a dot. */
const PATTERN_WITH_DOT = /(?:^|[/{,])\.[^/]{0,255}[*?[{]/;
/** Options that name a file with names in it, and the same for `tar`. */
const NAMES_FROM_FILE = /^--(?:arg-file|files0?-from|from-file|pathspec-from-file)\b/;
const TAR_NAMES_FROM_FILE = /^(?:-\w*T|[A-Za-z]*T[A-Za-z]*$)/;
const HAS_CODE = /[$&;<>`|]|\bg(?:h|it)\b/;
/** Settings of git that only say who writes, and how. */
const PLAIN_SETTING =
  /^(?:advice\.|color\.|commit\.gpgsign|core\.(?:autocrlf|quotepath)|init\.|user\.)/i;
/** Variables that name a program, or a folder of git, to git, gh and their pagers. */
const NAMES_A_PROGRAM = /^(?:(?:GH|GIT)_\w*|BROWSER|EDITOR|LESS\w*|PAGER|PATH|VISUAL)(?:\+?=|$)/;
const FINDS = /^(?:fd|fdfind|find|gfind)$/;
const STARTS_A_PROGRAM = /^(?:-[xX]|-exec(?:dir)?|-ok(?:dir)?|--exec(?:-batch)?)$/;
const RUNS_ITS_ARGUMENT = /^(?:bun|deno|node|perl|php|python[\d.]*|ruby)$/;
const CODE_OPTION = /^(?:-\w*[ceEp]|--(?:eval|print))$/;
const RUNS_CODE =
  /^(?:bisect|difftool|filter-branch|format-patch|hook|mergetool|rebase|submodule)$/;

const textOf = (parts: readonly ShellPart[]): string =>
  parts.map((part) => (part.kind === "text" ? part.text : "")).join("");
const isCertain = (word: ShellWord): boolean =>
  (word.parts.length === 1 && /^(?:\[\[?|\]\]?)$/.test(textOf(word.parts))) ||
  word.parts.every(
    (part) => part.kind === "text" && (part.quoted || !regExpTest(/[*?[{~]/, part.text)),
  );
const nestedIn = (parts: readonly ShellPart[]): (readonly ShellToken[])[] =>
  parts.flatMap((part) => {
    if (part.kind === "command-sub" || part.kind === "process-sub") return [part.body];
    return part.kind === "arith" || part.kind === "complex-param" ? [...part.nested] : [];
  });

/** Whether what goes into a program is only shown. */
const onlyShows = ({ names }: SimpleCommand): boolean =>
  showsItsInput(names) || regExpTest(ONLY_CHANGES_TEXT, names[0] ?? "");

function readCommand(
  words: readonly ShellWord[],
  redirects: readonly ShellRedirect[],
): SimpleCommand {
  const texts = words.map((word) => textOf(word.parts));
  let first = 0;
  while (first < words.length && KEYWORDS.test(texts[first]!)) first += 1;
  const start = first;
  while (first < words.length && ASSIGNS.test(texts[first]!)) first += 1;
  return {
    names: words
      .slice(first)
      .map((word, index) => (isCertain(word) ? texts[first + index] : undefined)),
    hasVariable: words
      .slice(first)
      .some((word) => word.parts.some((part) => /param$/.test(part.kind))),
    hasOutput: words.slice(first).some((word) => word.parts.some((part) => /sub$/.test(part.kind))),
    texts: texts.slice(start),
    hasAssignment: first > start,
    reads: redirects.some(
      ({ op, target }) =>
        (op === "<" || op === "<>") && textOf(target?.parts ?? []) !== "/dev/null",
    ),
  };
}

/** git itself, at the top of a line: most of its commands only print, and where that goes says the next command. */
function gitTakesText({ names, hasAssignment }: SimpleCommand): boolean {
  if (hasAssignment) return true;
  let at = 1;
  for (; names[at]?.startsWith("-") === true; at += 1) {
    if (names[at] === "-C") at += 1;
    else if (names[at] === "-c") {
      if (!regExpTest(PLAIN_SETTING, names[(at += 1)] ?? "")) return true;
    } else if (/^--(?:config-env|exec-path=|git-dir)/.test(names[at]!)) return true;
  }
  const [name, ...rest] = names.slice(at);
  if (name === "config") {
    const setting = rest.find((word) => word?.startsWith("-") !== true);
    return (
      !regExpTest(PLAIN_SETTING, setting ?? "") && !/^(?:--get|--list|-l)$/.test(rest[0] ?? "")
    );
  }
  return (
    name === undefined ||
    RUNS_CODE.test(name) ||
    rest.some((word) => word !== undefined && regExpTest(/^--(?:output|separate-git-dir)\b/, word))
  );
}

/** What a `$(…)` prints is a part of another command: a text that git keeps, or the way to a file with one, is taken there. */
function printsKeptText({ names, texts, reads }: SimpleCommand, namesKept: boolean): boolean {
  const name = names[0] ?? "";
  const isOfCheckout =
    name === "git" &&
    ((names[1] === "rev-parse" && !texts.some((text) => /^--.*(?:git|index)/.test(text))) ||
      (names[1] === "branch" && names[2] === "--show-current"));
  const readsInput =
    reads ||
    (/^(?:cat|head|tail|wc)$/.test(name) &&
      !names.slice(1).some((word) => word?.startsWith("-") === false));
  return (
    namesKept ||
    names.includes(undefined) ||
    readsInput ||
    (!isOfCheckout && !PRINTS_NO_KEPT_TEXT.test(name))
  );
}

function takesText(command: SimpleCommand, isNested: boolean): boolean {
  const { names, texts, hasVariable, hasOutput } = command;
  if (
    texts.some(
      (text) => regExpTest(NAMES_A_PROGRAM, text) || /\b(?:dotglob|GLOBIGNORE)\b/.test(text),
    )
  )
    return true;
  const namesKept = texts.some(
    (text) => regExpTest(KEPT_BY_GIT, text) || regExpTest(PATTERN_WITH_DOT, text),
  );
  const name = names[0];
  if (names.length === 0) return namesKept || (isNested && command.reads);
  if (isNested) return printsKeptText(command, namesKept);
  if (command.reads && !onlyShows(command)) return true;
  if (name === undefined) return true;
  // Such a file may have the text, whatever its name is.
  if (texts.some((text) => regExpTest(NAMES_FROM_FILE, text) || /(?:^|\/)xargs$/.test(text)))
    return true;
  if (
    /^(?:bsd|g)?tar$/.test(name) &&
    texts.slice(1).some((text) => regExpTest(TAR_NAMES_FROM_FILE, text))
  )
    return true;
  if (name === "git") return gitTakesText(command);
  if (name === "gh")
    return (
      /^(?:alias|extension)$/.test(names[1] ?? "") || (names[1] === "config" && names[2] !== "get")
    );
  // What a `$(…)` in it prints was looked at by itself.
  if (/^(?:cd|pushd)$/.test(name)) return namesKept || hasVariable;
  if (takesNoNames(names.map((word) => word ?? "x")) || HANDS_NO_TEXT_ON.test(name)) return false;
  if (namesKept || hasVariable || hasOutput) return true;
  if (texts.some((text) => /\s/.test(text) && regExpTest(HAS_CODE, text))) return true;
  const started = FINDS.test(name) ? texts.findIndex((text) => STARTS_A_PROGRAM.test(text)) : -1;
  if (started >= 0) return !HANDS_NO_TEXT_ON.test(texts[started + 1] ?? "");
  if (RUNS_ITS_ARGUMENT.test(name) && texts.some((text) => CODE_OPTION.test(text))) return true;
  const mayTake = texts.some((text) =>
    regExpTest(TAKES_NAMES, text.slice(text.lastIndexOf("/") + 1)),
  );
  return mayTake && (names.includes(undefined) || texts.some((text) => /[*?[]|\{\}/.test(text)));
}

/**
 * Whether one of the commands in `tokens` may take a text that git or gh keeps for a name or a command. `isNested`: they stand in a
 * `$(…)`, whose output is a part of another command. Each token is looked at once.
 */
export function mayTakeKeptText(tokens: readonly ShellToken[], isNested = false): boolean {
  let words: ShellWord[] = [];
  let redirects: ShellRedirect[] = [];
  let isBehindPipe = false;
  /** Whether the command that ends here takes such a text. `sign`: what ends it. */
  const ends = (sign: string): boolean => {
    const isPipe = /^\|&?$/.test(sign);
    if (words.length + redirects.length === 0) {
      // After a `)` the pipe takes what the commands in the brackets print. A line may break behind a pipe.
      const isBracket = isBehindPipe && sign === "(";
      if (sign !== "\n") isBehindPipe = isPipe;
      return isBracket;
    }
    const command = readCommand(words, redirects);
    // Behind `| {` or `| while` stand more commands that read the same input.
    const isGroup = isBehindPipe && command.texts.length < words.length;
    const found =
      isGroup ||
      (isBehindPipe && !onlyShows(command)) ||
      takesText(command, isNested && !hasOnlyText(words, redirects));
    words = [];
    redirects = [];
    isBehindPipe = isPipe;
    return found;
  };
  for (const token of tokens) {
    if (token.kind === "op") {
      if (ends(token.op)) return true;
      continue;
    }
    if (token.kind === "word") words.push(token);
    else if (token.kind === "redirect") redirects.push(token);
    const nested =
      token.kind === "word"
        ? nestedIn(token.parts)
        : token.kind === "redirect"
          ? [...nestedIn(token.target?.parts ?? []), ...nestedIn(token.heredoc ?? [])]
          : token.nested;
    if (nested.some((body) => mayTakeKeptText(body, true))) return true;
  }
  return ends("");
}

/** `cat <<'EOF'`, the usual way to write a long message in a `$(…)`: it only prints what stands there. */
const hasOnlyText = (words: readonly ShellWord[], redirects: readonly ShellRedirect[]): boolean =>
  words.length === 1 &&
  textOf(words[0]!.parts) === "cat" &&
  redirects.length === 1 &&
  redirects[0]!.heredoc !== undefined;
