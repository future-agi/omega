/**
 * shell-line-written-out.ts — whether a line that puts a folder in front of `PATH` for all that follows shows what it then
 * starts: each such setting is written as `export PATH=…`, and each program is written by its name or path. Only then does the
 * line say as much as `PATH=… program` does, which `hidesStartedCode` reads. A setting or a program that comes from a variable, a
 * function, an `eval`, a `trap` or the input of a shell is not shown. What this file does not know counts as not shown.
 */
import { regExpExec, regExpTest } from "./own-fields.js";
import { LOOKED_UP, SHELL_BUILTIN } from "./shell-line-code-variables.js";
import { parseShellEvents, type ShellEvent } from "./shell-line-commands.js";
import {
  joinedLines,
  type ShellPart,
  type ShellToken,
  type ShellWord,
} from "./shell-line-lexer.js";
import { collectFunctionNames, staticText } from "./shell-line-variables.js";
import {
  COMMAND_WRAPPERS,
  GENERIC_LAUNCHERS,
  isPowerShell,
  isShellProgram,
  scanShellInvocation,
  scanWrapper,
  shellProgramName,
} from "./shell-line-wrappers.js";
import { readScript } from "./worker-command-segments.js";

/** Shells inside shells (`bash -c`, `$(…)`) read before the rest counts as not shown. */
const MAX_DEPTH = 8;
const SETTING = /^([A-Za-z_]\w*)(\[|\+?=)/;
const NAME = /^[A-Za-z_]\w*$/;
/** Builtins that start none of their words and give no name another meaning. */
const HARMLESS_BUILTIN =
  /^(?:\[|:|break|cd|continue|echo|exit|false|jobs|kill|popd|printf|pushd|pwd|return|set|shift|test|true|type|ulimit|umask|unset|wait)$/;
/** Programs that start the one written after them. `xargs` is none: it makes words of its input. */
const SIMPLE_WRAPPER =
  /^(?:caffeinate|command|env|exec|ionice|nice|nohup|setsid|stdbuf|time|timeout)$/;
const PRINTS = /^(?:cat|echo|printf)$/;
const PATH_OF_PROGRAM = /^[\w.+@~/-]*\/[\w.+@~/-]*$/;
const HOME_OR_PWD = /^(?:PWD|HOME)$/;
/** Variables the shell sets as it runs the line. */
const SET_BY_SHELL = /^(?:_.*|BASH.*|DIRSTACK|OLDPWD|OPTARG|REPLY)$/;

/** Whether `line` shows the settings of `PATH` and the programs in it. */
export function writesOutItsPrograms(line: string): boolean {
  return isLineShown(line, "", 0);
}

/** `around`: the lines this one is written in, whose variables it may have. */
function isLineShown(line: string, around: string, depth: number): boolean {
  if (depth > MAX_DEPTH || collectFunctionNames(line).size > 0) return false;
  const lexed = readScript(line);
  if (lexed === undefined || lexed.anomalies.length > 0) return false;
  const text = `${around}\n${joinedLines(line)}`;
  return areShown(lexed.tokens, text, depth);
}

const areShown = (tokens: readonly ShellToken[], text: string, depth: number): boolean =>
  depth <= MAX_DEPTH && parseShellEvents(tokens).every((event) => isShown(event, text, depth));

function isShown(event: ShellEvent, text: string, depth: number): boolean {
  if (event.kind === "arith") return event.nested.every((body) => areShown(body, text, depth + 1));
  if (event.kind === "for" && event.name === "PATH") return false;
  const isCommand = event.kind === "command";
  const parts = [...(event.words ?? []), ...(isCommand ? event.assignments : [])]
    .flatMap((word) => word.parts)
    .concat(
      isCommand
        ? event.redirects.flatMap(({ heredoc, target }) => heredoc ?? target?.parts ?? [])
        : [],
    );
  if (!parts.flatMap(bodiesOf).every((body) => areShown(body, text, depth + 1))) return false;
  if (!isCommand) return true;
  if (event.array || !event.assignments.every((word) => isSettingShown(word, text))) return false;
  const [first, ...rest] = event.words;
  if (first === undefined) return true;
  if (staticText(first) === "export")
    return rest.every(
      (word) => regExpTest(NAME, staticText(word) ?? "") || isSettingShown(word, text),
    );
  // Any other way to give `PATH` to a program stays with the rule that asks about the setting.
  return !event.words.some(setsPath) && isProgramShown(event.words, text, depth);
}

const bodiesOf = (part: ShellPart): readonly (readonly ShellToken[])[] =>
  part.kind === "command-sub" || part.kind === "process-sub"
    ? [part.body]
    : part.kind === "arith" || part.kind === "complex-param"
      ? part.nested
      : [];

/** The name, and the sign after it, of a word that is written as `NAME=…`. */
function settingOf(word: ShellWord): RegExpExecArray | null {
  const [first] = word.parts;
  return first?.kind === "text" ? regExpExec(SETTING, first.text) : null;
}
const setsPath = (word: ShellWord): boolean => settingOf(word)?.[1] === "PATH";

/** Whether a word is a setting, and shows its value if it sets `PATH`. */
function isSettingShown(word: ShellWord, text: string): boolean {
  const [, name, sign] = settingOf(word) ?? [];
  if (name === undefined || name.startsWith("BASH_")) return false;
  return (
    name !== "PATH" || (sign !== "[" && word.parts.every((part) => isValuePartShown(part, text)))
  );
}

function isValuePartShown(part: ShellPart, text: string): boolean {
  if (part.kind === "text") return true;
  if (part.kind === "param") return part.name === "PATH" || isFromOutside(part.name, text);
  // `$(npm bin)`, `$(pwd)/bin`; not a text the line itself puts together.
  return (
    part.kind === "command-sub" &&
    parseShellEvents(part.body).every(
      (event) =>
        event.kind === "command" &&
        !regExpTest(
          PRINTS,
          shellProgramName(staticText(event.words[0] ?? { kind: "word", parts: [] }) ?? ""),
        ),
    )
  );
}

/** Whether a variable has the value it had before the line: the line only reads it, as `$NAME` or `${NAME}`. */
function isFromOutside(name: string, text: string): boolean {
  if (!regExpTest(NAME, name) || regExpTest(SET_BY_SHELL, name)) return false;
  return !regExpTest(
    new RegExp(`(?<![\\w$])(?<!\\$\\{)${name}(?!\\w)|\\$\\{${name}(?![\\w}])`),
    text,
  );
}

/** Whether the program a command starts is written out, also behind `timeout 60` and in `bash -c '…'`. */
function isProgramShown(words: readonly ShellWord[], text: string, depth: number): boolean {
  const texts = words.map(staticText);
  let at = 0;
  for (;;) {
    const word = texts[at];
    if (word === undefined) return isInKnownFolder(words[at]!, text);
    const name = shellProgramName(word);
    if (regExpTest(HARMLESS_BUILTIN, word)) return word !== "printf" || texts[at + 1]?.[0] !== "-";
    if (word === "hash") return texts.slice(at + 1).every((each) => each === "-r");
    if (regExpTest(SIMPLE_WRAPPER, name)) {
      const { program, uncertain, stopped, split } = scanWrapper(
        COMMAND_WRAPPERS[name]!,
        texts,
        at + 1,
      );
      if (stopped) return true;
      if (program < 0 || uncertain || split !== undefined) return false;
      if (texts.slice(at, program).includes(undefined)) return false;
      at = program;
      continue;
    }
    if (isPowerShell(name) || name === "cmd") return false;
    if (isShellProgram(name)) {
      const { inlineCommand, command, script } = scanShellInvocation(texts, at + 1);
      const inner = inlineCommand ?? (command === undefined ? undefined : texts[command]);
      if (inner !== undefined) return isLineShown(inner, text, depth + 1);
      return script !== undefined && regExpTest(PATH_OF_PROGRAM, texts[script] ?? "");
    }
    if (Object.hasOwn(COMMAND_WRAPPERS, name) || GENERIC_LAUNCHERS.has(name)) return false;
    if (regExpTest(SHELL_BUILTIN, word)) return false;
    return regExpTest(LOOKED_UP, word) || regExpTest(PATH_OF_PROGRAM, word);
  }
}

/** `$PWD/x.sh`, `$HOME/bin/x`: a path, which no `PATH` decides. */
function isInKnownFolder({ parts }: ShellWord, text: string): boolean {
  const [folder, rest, ...others] = parts;
  return (
    folder?.kind === "param" &&
    regExpTest(HOME_OR_PWD, folder.name) &&
    isFromOutside(folder.name, text) &&
    rest?.kind === "text" &&
    rest.text.startsWith("/") &&
    others.every((part) => part.kind === "text")
  );
}
