/**
 * Reads a command line that is written in a small, closed part of the shell's language: words, quotes, `&&`, `||`, `;`,
 * `|`, line breaks, `2>&1`, output into /dev/null and output into one file (`>` or `>>`). Every other line is "not read", and a line
 * that is not read is asked about. It starts nothing and looks at no file.
 */

export interface PlainWord {
  readonly text: string;
  readonly quoted: boolean;
  /** An unquoted `*`, `?` or `[`: the shell puts file names in its place. */
  readonly pattern: boolean;
  /** Where the word stands in the line. */
  readonly start: number;
  readonly end: number;
}

export interface PlainCommand {
  /** `NAME=value` in front of the program. */
  readonly variables: readonly string[];
  /** The program and its arguments; at least one word. */
  readonly words: readonly [PlainWord, ...PlainWord[]];
  /** It reads what the command before it prints. */
  readonly afterPipe: boolean;
  /** What ends it: `&&`, `||`, `;`, `|`, a line break, or nothing. */
  readonly endedBy: string;
  /** The file its output goes into (`> file`). */
  readonly output?: PlainWord;
  /** The output goes behind what the file holds already (`>> file`). */
  readonly adds?: true;
}

/** Hidden and unassigned characters, and every blank that is not a space, a tab or a line break. */
const UNREADABLE = /[^\P{C}\n\t]|[^\S \n\t]/u;
/** Errors to where the output goes, or either of them to nowhere. */
const QUIET = /^(?:2>&1|2>\s?\/dev\/null|&?>\s?\/dev\/null)(?=[\s;|&]|$)/u;
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/u;
/** Words of the shell's own grammar in place of a program: loops, conditions, functions. */
const GRAMMAR = new Set(
  "if then elif else fi for while until do done case esac select function coproc in ! [[ ]] { }".split(
    " ",
  ),
);

/** The commands of `line`, or undefined when it holds anything this reader does not know. */
export function readPlainCommandLine(line: string): readonly PlainCommand[] | undefined {
  if (regExpTest(UNREADABLE, line)) return undefined;
  const commands: PlainCommand[] = [];
  let words: PlainWord[] = [];
  let output: PlainWord | undefined;
  let wantsOutput = false;
  let adds = false;
  let afterPipe = false;
  let text = "";
  let start = -1;
  let quoted = false;
  let pattern = false;

  const endWord = (at: number): void => {
    if (start < 0) return;
    const word = { text, quoted, pattern, start, end: at };
    if (wantsOutput) output = word;
    else words.push(word);
    wantsOutput = false;
    text = "";
    start = -1;
    quoted = false;
    pattern = false;
  };
  const endCommand = (by: string, at: number): boolean => {
    endWord(at);
    if (wantsOutput) return false;
    if (words.length === 0) return (by === "\n" || by === "") && output === undefined;
    const variables: string[] = [];
    while (words[0] !== undefined && !words[0].quoted && regExpTest(ASSIGNMENT, words[0].text)) {
      variables.push(words[0].text);
      words.shift();
    }
    const [program, ...rest] = words;
    if (program === undefined || (!program.quoted && GRAMMAR.has(program.text))) return false;
    commands.push({
      variables,
      words: [program, ...rest],
      afterPipe,
      endedBy: by,
      ...(output === undefined ? {} : { output }),
      ...(adds ? { adds } : {}),
    });
    words = [];
    output = undefined;
    adds = false;
    afterPipe = by === "|";
    return true;
  };
  const begin = (at: number): void => {
    if (start < 0) start = at;
  };

  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    const two = line.slice(i, i + 2);
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return undefined;
      begin(i);
      text += line.slice(i + 1, end);
      quoted = true;
      i = end;
      continue;
    }
    if (c === '"') {
      begin(i);
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j += 1) {
        if (line[j] === "`" || (line[j] === "$" && line[j + 1] !== "?")) return undefined;
        if (line[j] === "\\") {
          if (line[j + 1] !== '"' && line[j + 1] !== "\\") return undefined;
          j += 1;
        }
        text += line[j]!;
      }
      if (j >= line.length) return undefined;
      quoted = true;
      i = j;
      continue;
    }
    if (start < 0) {
      const quiet = regExpExec(QUIET, line.slice(i, i + 16));
      if (quiet !== null) {
        i += quiet[0].length - 1;
        continue;
      }
    }
    if (c === "\n") {
      if (!endCommand("\n", i)) return undefined;
      continue;
    }
    if (c === " " || c === "\t") {
      endWord(i);
      continue;
    }
    if (two === "&&" || two === "||") {
      if (!endCommand(two, i)) return undefined;
      i += 1;
      continue;
    }
    if (c === ";" || c === "|") {
      if (two === "|&" || two === ";;" || !endCommand(c, i)) return undefined;
      continue;
    }
    if (c === ">" && start < 0 && output === undefined && !wantsOutput) {
      adds = line[i + 1] === ">";
      if (adds) i += 1;
      if ([">", "|", "&", "("].includes(line[i + 1] ?? "")) return undefined;
      wantsOutput = true;
      continue;
    }
    if (c === "\\") {
      // `\(`, `\)`, `\!` and `\;` as `find` needs them; every other escape is not read.
      const next = line[i + 1] ?? "";
      if (!["(", ")", "!", ";"].includes(next)) return undefined;
      begin(i);
      text += next;
      quoted = true;
      i += 1;
      continue;
    }
    if ("$`<>&(){}".includes(c) || (start < 0 && (c === "#" || c === "~"))) return undefined;
    begin(i);
    if (c === "*" || c === "?" || c === "[") pattern = true;
    text += c;
  }
  return endCommand("", line.length) ? commands : undefined;
}

/** How many words at `at` only start the rest, in the forms that are known word by word. */
function wordsInFront(all: readonly PlainWord[], at: number): number {
  const [first, second, third] = all.slice(at, at + 3);
  if (first === undefined || first.quoted) return 0;
  switch (first.text) {
    case "command":
    case "nohup":
      return 1;
    case "nice":
      return second?.text === "-n" && regExpTest(/^-?\d+$/u, third?.text ?? "") ? 3 : 1;
    case "timeout":
      return regExpTest(/^\d+(?:\.\d+)?[smhd]?$/u, second?.text ?? "") ? 2 : 0;
    // The shell reads `time` itself, so `time A=1 tar x` sets A for the program.
    case "time":
    case "env": {
      let next = at + 1;
      while (all[next]?.quoted === false && regExpTest(ASSIGNMENT, all[next]!.text)) next += 1;
      return next - at;
    }
    default:
      return 0;
  }
}
/** `timeout 60 cp a b` is `cp a b`: the command behind a program that only starts it. */
export function withoutWrapper(command: PlainCommand): PlainCommand {
  const variables = [...command.variables];
  let at = 0;
  for (;;) {
    const count = wordsInFront(command.words, at);
    const next = command.words[at + count];
    if (count === 0 || next === undefined || next.text.startsWith("-")) break;
    if (regExpTest(/^(?:env|time)$/u, command.words[at]!.text))
      for (const { text } of command.words.slice(at + 1, at + count)) variables.push(text);
    at += count;
  }
  const [first = command.words[0], ...rest] = command.words.slice(at);
  return { ...command, variables, words: [first, ...rest] };
}

/** Why a line is not read, for the card behind "Always asks: ". */
export function whyNotRead(line: string): string {
  const variable = regExpExec(/\$\{?(\w+)\}?/u, line);
  if (variable !== null && readPlainCommandLine(line.replaceAll(variable[0], "x")) !== undefined)
    return `Omega does not look up what $${variable[1]} holds`;
  const program = programInLine(line);
  return program === undefined
    ? "Omega cannot read everything this line will run"
    : `the program that ${program} runs stands in the line itself, and Omega does not check what it does`;
}
/** `python3 - <<'EOF'`, where the text is all of the line and the shell puts nothing into it. Undefined for every other form. */
function programInLine(line: string): string | undefined {
  const begin = regExpExec(
    /^\s*(node|bun|deno|python3?|ruby|perl|php|bash|sh|zsh)(?:\s+-)?\s*<<\s*(["'])(\w+)\2[ \t]*\n/u,
    line,
  );
  if (begin === null) return undefined;
  const rows = line.slice(begin[0].length).split("\n");
  const end = rows.indexOf(begin[3]!);
  return end >= 0 && rows.slice(end + 1).every((row) => row.trim() === "") ? begin[1] : undefined;
}

/** `line` with other text in place of some of its parts. */
export function withReplacedParts(
  line: string,
  parts: readonly { readonly start: number; readonly end: number; readonly text: string }[],
): string {
  let out = "";
  let at = 0;
  for (const part of [...parts].sort((a, b) => a.start - b.start)) {
    out += line.slice(at, part.start) + part.text;
    at = part.end;
  }
  return out + line.slice(at);
}

// Imported last so the declarations above read first (imports are hoisted).
import { regExpExec, regExpTest } from "../own-fields.js";
