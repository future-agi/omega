/**
 * @module shell-line-commands
 *
 * The STRUCTURE layer of the shell-line guard: turn the lexer's tokens into the simple commands bash
 * will run, in order, plus the words it evaluates without running them.
 *
 * This is deliberately not a full bash grammar. The guard needs one fact from structure — which word
 * of each simple command is the PROGRAM — and it errs toward over-approximation: every word that
 * starts a command after an operator (`&&` `||` `;` `|` `&` newline `(` `)`) or a reserved word
 * (`if then else elif do while until { } ! time coproc`) is a program candidate, whichever branch
 * would actually run. A misread structure can therefore only make the guard refuse or ask about a
 * word that was data; it cannot hide a program. Words bash evaluates but never runs — `for x in …`
 * lists, a `case` subject, `[[ … ]]` operands — are reported as `data` (still expanded and
 * path-checked); `case` patterns are reported as `pattern` (expanded for substitutions only).
 */
import { OPENS_A_FILE, plainText, type ShellRedirect, type ShellToken, type ShellWord } from "./shell-line-lexer.js";

export type ShellEvent =
  | {
      readonly kind: "command";
      /** Prefix `NAME=value` words. */
      readonly assignments: readonly ShellWord[];
      /** Program first, then its arguments. Empty for an assignment- or redirect-only command. */
      readonly words: readonly ShellWord[];
      readonly redirects: readonly ShellRedirect[];
      /**
       * The command certainly runs, once, in the shell itself, in text order: not inside a compound
       * command, group or subshell, not after `&&`/`||`, not in a pipeline, not in the background, not a
       * `coproc`. Only such a command's assignment REPLACES a variable's value for what follows.
       */
      readonly certain: boolean;
      /** The shell surely comes to it: like `certain`, but it may stand in a pipeline or run in the background. */
      readonly reached: boolean;
      /** It is joined to the command before it by `&&` or `|`, so it runs only when that one ran. */
      readonly joined: boolean;
      /** Inside a loop: its assignments can reach a read that comes earlier in the text. */
      readonly inLoop: boolean;
      /** `NAME=(…)`: an array assignment, whose elements the guard does not track. */
      readonly array: boolean;
      /** In a list that ends with `&` (`a=1 && b &`): it runs in a subshell, though `certain` says how it stands in the list. */
      readonly background?: true;
      /** It follows the word `time`, which may be a word of the shell or the program that starts these words. */
      readonly timed?: true;
    }
  /** `cond`: the operands of a `[[ … ]]` test (whose `-eq`, `-v`… operators evaluate their operands as arithmetic). */
  | { readonly kind: "data"; readonly words: readonly ShellWord[]; readonly cond?: true }
  /**
   * `for NAME in WORDS` (`words` undefined for `for NAME; do`, which iterates `"$@"`). `inLoop`: the loop
   * is itself inside another loop, so its variable can reach reads earlier in the text.
   */
  | { readonly kind: "for"; readonly name: string; readonly words?: readonly ShellWord[]; readonly inLoop: boolean; readonly select?: true }
  | { readonly kind: "pattern"; readonly words: readonly ShellWord[] }
  | { readonly kind: "arith"; readonly body: string; readonly nested: readonly (readonly ShellToken[])[] };

/**
 * What {@link parseShellSteps} reports besides the events, for a reader that follows values:
 * - `done`: the end of a `for` or `select` over `name`. `certain`: the loop itself certainly ran, if its list has a word.
 * - `mark` and `join`: bash leaves the rest of an input line after an error in an expansion. What stands between the two
 *   ran, or it did not.
 */
export type ShellStep =
  | ShellEvent
  | { readonly kind: "done"; readonly name: string; certain: boolean; background?: true }
  | { readonly kind: "mark" }
  | { readonly kind: "join" };

const RESETTING_RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "{", "}", "!", "time", "coproc"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const CASE_BODY_END = new Set([";;", ";&", ";;&"]);
const LIST_CONTINUES = new Set(["&&", "||", "|", "|&"]);

type CommandEvent = { -readonly [K in keyof Extract<ShellEvent, { kind: "command" }>]: Extract<ShellEvent, { kind: "command" }>[K] };
type Mode = "command" | "for-name" | "for-in" | "for-list" | "case-subject" | "case-in" | "case-pattern" | "cond" | "function-name";

/** Parse lexed tokens into ordered command / data / pattern / arithmetic events. Pure; never throws. `open` is called when the words of a `[[`, `case` or `for` have no end, or a `[[ … ]]` is no test, and with the words `behind` each operator of one that is. */
export function parseShellEvents(tokens: readonly ShellToken[], plainSh = false, open?: (behind?: readonly (readonly ShellWord[])[]) => void): ShellEvent[] {
  return parse(tokens, false, plainSh, open) as ShellEvent[];
}

/** The same events with the {@link ShellStep}s between them. `plainSh`: as an `sh` that is not Bash runs `tokens`, split for it. */
export function parseShellSteps(tokens: readonly ShellToken[], plainSh = false): ShellStep[] {
  return parse(tokens, true, plainSh);
}

/**
 * Whether a plain `sh` finds no program for these words, which are part of a Bash test or sum: `[[ -f a`, `-f b ]]`, `n++`.
 * It says so and goes on, so they only stand there. (Where `[[` is a program, as in busybox, it is `test`.)
 */
function isNoProgram(words: readonly ShellWord[]): boolean {
  const first = words[0]?.parts[0];
  if (first?.kind !== "text" || first.quoted) return false;
  const name = plainText(words[0]!);
  return name === "[[" || name === "]]" || name?.startsWith("-") === true || ASSIGNMENT.test(first.text) // `x+=1`, `x[0]=1`
    || (words.length === 1 && name !== undefined && /^[A-Za-z_]\w*(?:\+\+|--)$/.test(name) && !/^[cg]\+\+$/.test(name));
}

/** What Bash takes for a test between two words. A `<` and a `>` are redirects to the lexer. */
const TESTS_TWO = /^(?:==?|!=|=~|-(?:eq|ne|lt|le|gt|ge|nt|ot|ef|pcre-match|regex-match))$/;

/**
 * What stands in the `[[ … ]]` between `from` and `to`. `isTest`: Bash takes it for a test: a word, `-f word` or `word == word`
 * between each two `&&` and `||`, with a line end only beside one of these. `behind`: the words behind each operator outside of
 * brackets, which a plain `sh` may run.
 */
function readTest(tokens: readonly ShellToken[], from: number, to: number): { readonly isTest: boolean; readonly behind: readonly (readonly ShellWord[])[] } {
  const operator = (token: ShellToken | undefined): string => (token?.kind === "op" ? token.op : "");
  const terms: { readonly words: ShellWord[]; plain: boolean }[] = [{ words: [], plain: true }];
  let brackets = 0;
  let isTest = true;
  for (let at = from; at < to; at += 1) {
    const token = tokens[at]!;
    const term = terms.at(-1)!;
    if (token.kind === "word") { term.words.push(token); continue; }
    const op = operator(token);
    if (op === "(") brackets += 1;
    if (op === ")") brackets -= 1;
    const pattern = op === "|" && term.words.some((word) => plainText(word) === "=~");
    if (op === "" || op === "(" || op === ")" || brackets > 0 || pattern) { term.plain = false; continue; }
    if (op === "\n") {
      const before = at === from ? "&&" : operator(tokens[at - 1]);
      if (before === "\n") continue; // several line ends count as one
      let next = at + 1;
      while (next < to && operator(tokens[next]) === "\n") next += 1;
      const goesOn = before === "&&" || before === "||" || before === "(" || (term.plain && term.words.length > 0 && term.words.every((word) => plainText(word) === "!"));
      if (!goesOn && next < to && !["&&", "||", ")"].includes(operator(tokens[next]))) isTest = false;
    } else if (op !== "&&" && op !== "||") isTest = false;
    terms.push({ words: [], plain: true });
  }
  const isTerm = (words: readonly ShellWord[]): boolean => {
    const first = words.findIndex((word) => plainText(word) !== "!");
    const [one, two, three, ...more] = first < 0 ? [] : words.slice(first).map((word) => plainText(word) ?? "");
    if (two === undefined) return true;
    return three === undefined ? /^-[A-Za-z]$/.test(one!) : more.length === 0 && TESTS_TWO.test(two);
  };
  return { isTest: isTest && terms.every(({ words, plain }) => !plain || isTerm(words)), behind: terms.slice(1).map(({ words }) => words).filter((words) => words.length > 0) };
}
function parse(tokens: readonly ShellToken[], steps: boolean, plainSh = false, open?: (behind?: readonly (readonly ShellWord[])[]) => void): ShellStep[] {
  const events: ShellStep[] = [];
  let assignments: ShellWord[] = [];
  let words: ShellWord[] = [];
  let redirects: ShellRedirect[] = [];
  let mode: Mode = "command";
  let caseDepth = 0;
  let data: ShellWord[] = [];
  // `time [-p] [--] pipeline`: the words bash's `time` keyword takes before the pipeline, in order.
  let timeOptions: readonly string[] = [];
  let timed = false;
  let loopName = "";
  let loopSelects = false;
  // Structure, for `certain`/`inLoop`: open compound commands, and what the current command follows.
  const blocks: { readonly kind: "loop" | "other"; readonly certain: boolean; readonly list: { background?: true }[]; name?: string }[] = [];
  let loops = 0; // the `loop` entries of `blocks`
  let list: { background?: true }[] = []; // what ran so far in the list being read (`a && b`)
  let loopEnd: { certain: boolean } | undefined; // the loop that ended in this command
  let failing: number | undefined; // the first event of this input line that may end it
  const openBlock = (kind: "loop" | "other"): void => {
    blocks.push({ kind, certain: blocks.length === 0 && !afterAndOr && !pipedIn && !coprocNext, list });
    list = [];
    if (kind === "loop") loops += 1;
  };
  const openLoop = (): void => openBlock("loop");
  const closeBlock = (): void => {
    const closed = blocks.pop();
    if (closed === undefined) return;
    if (closed.kind === "loop") loops -= 1;
    list = closed.list;
    if (!steps || closed.name === undefined) return;
    const end: Extract<ShellStep, { kind: "done" }> = { kind: "done", name: closed.name, certain: closed.certain };
    events.push(end);
    list.push(end);
    loopEnd = end;
  };
  const openFor = (words?: readonly ShellWord[]): void => {
    events.push({ kind: "for", name: loopName, ...(words !== undefined ? { words } : {}), inLoop: nestedLoop(), ...(loopSelects ? { select: true as const } : {}) });
    const loop = blocks.at(-1);
    if (loop !== undefined) loop.name = loopName;
  };
  let afterAndOr = false;
  let pipedIn = false;
  let joined = false;
  let coprocNext = false;

  const finish = (): CommandEvent | undefined => {
    let ended: CommandEvent | undefined;
    if (plainSh && isNoProgram(words)) {
      events.push({ kind: "pattern", words: words.slice(0, 1) }); // stands for a program, so it is no path
      if (words.length > 1) events.push({ kind: "data", words: words.slice(1), cond: true });
      words = [];
    }
    if (assignments.length > 0 || words.length > 0 || redirects.length > 0) {
      ended = {
        kind: "command", assignments, words, redirects,
        certain: blocks.length === 0 && !afterAndOr && !pipedIn && !coprocNext,
        reached: blocks.length === 0 && !afterAndOr && !coprocNext,
        joined,
        inLoop: loops > 0,
        array: false,
        ...(timed ? { timed: true as const } : {})
      };
      events.push(ended);
      list.push(ended);
      pipedIn = false;
      coprocNext = false;
    }
    assignments = [];
    words = [];
    redirects = [];
    timed = false;
    return ended;
  };
  const flushData = (kind: "data" | "pattern", cond = false): void => {
    if (data.length > 0) events.push(cond ? { kind: "data", words: data, cond: true } : { kind, words: data });
    data = [];
  };
  const nestedLoop = (): boolean => loops > 1;
  const flushLoop = (): void => {
    openFor(data);
    data = [];
  };

  let previous: ShellToken | undefined;
  let linesBefore = 0; // the events of the input lines that are whole
  let test = 0; // where the words of a `[[ … ]]` start
  let noTest = false; // a `[[ … ]]` of the line is none to Bash, though a plain `sh` may run what it holds
  for (const [index, token] of tokens.entries()) {
    const before = previous;
    previous = token;
    if (steps && failing === undefined && mayEndTheLine(token)) failing = events.length;
    if (mode === "cond") {
      // Inside `[[ … ]]` operators and `<`/`>` are comparisons, not control flow or redirects.
      if (token.kind === "word" && plainText(token) === "]]") {
        if (open !== undefined) {
          const { isTest, behind } = readTest(tokens, test, index);
          noTest ||= !isTest;
          if (isTest && behind.length > 0) open(behind);
        }
        flushData("data", true);
        mode = "command";
        continue;
      }
      if (token.kind === "word") data.push(token);
      else if (token.kind === "redirect" && token.target !== undefined) data.push(token.target);
      else if (token.kind === "arith-command") events.push({ kind: "arith", body: token.body, nested: token.nested });
      continue;
    }
    if (mode === "case-pattern") {
      if (token.kind === "word" && plainText(token) === "esac") { flushData("pattern"); caseDepth -= 1; closeBlock(); mode = "command"; continue; }
      if (token.kind === "word") { data.push(token); continue; }
      if (token.kind === "op" && token.op === ")") { flushData("pattern"); mode = "command"; continue; }
      continue; // `(`, `|` and newlines between patterns
    }
    if (token.kind === "arith-command") {
      finish();
      events.push({ kind: "arith", body: token.body, nested: token.nested });
      if (mode === "for-name") mode = "command";
      continue;
    }
    // A newline after `&&` `||` `|` continues the same list: `false &&⏎x=1` runs `x=1` only if false succeeds.
    if (token.kind === "op" && token.op === "\n" && before?.kind === "op" && LIST_CONTINUES.has(before.op)) { previous = before; continue; }
    if (token.kind === "op") {
      // `=~ ^(a|b)`: a plain `sh` cannot parse a `(` there, and has run no more than the lines before it. (`*(a|b)` is a pattern to some.)
      if (plainSh && mode === "command" && token.op === "(" && words.length > 0 && !/[@+?*!]$/.test(plainText(words.at(-1)!) ?? "*")) {
        const next = tokens[index + 1];
        if (next?.kind !== "op" || next.op !== ")") return events.slice(0, linesBefore);
      }
      if (mode === "for-list") flushLoop();
      else if (mode === "for-in") openFor();
      else if (mode === "case-subject" || mode === "case-in") flushData("data");
      const ended = finish();
      if (ended !== undefined && (token.op === "|" || token.op === "|&" || token.op === "&")) ended.certain = false;
      if (loopEnd !== undefined && (token.op === "|" || token.op === "|&")) loopEnd.certain = false;
      loopEnd = undefined;
      if (token.op === "&") for (const each of list) each.background = true;
      if (!LIST_CONTINUES.has(token.op) && token.op !== "(" && token.op !== ")") list = [];
      if (ended !== undefined && token.op === "(" && ended.words.length === 0 && ended.assignments.length > 0) ended.array = true;
      joined = token.op === "&&" || token.op === "|" || token.op === "|&";
      if (token.op === "|" || token.op === "|&") pipedIn = true;
      else if (token.op === "&&" || token.op === "||") afterAndOr = true;
      else if (token.op === "(") openBlock("other");
      else if (token.op === ")") closeBlock();
      else afterAndOr = false; // `;` `&` newline and the case terminators end the list
      if (token.op === "\n" && blocks.length === 0) {
        if (failing !== undefined && failing < events.length) {
          events.splice(failing, 0, { kind: "mark" });
          events.push({ kind: "join" });
        }
        failing = undefined;
        linesBefore = events.length;
      }
      if (mode === "case-in") {
        // `case x` followed by a newline before `in`: keep waiting for `in`.
        if (token.op === "\n") continue;
      }
      mode = caseDepth > 0 && CASE_BODY_END.has(token.op) ? "case-pattern" : "command";
      continue;
    }
    if (token.kind === "redirect") {
      if (loopEnd !== undefined && mayNotOpen(token)) loopEnd.certain = false; // then the loop does not run
      if (mode === "command") redirects.push(token);
      else if (token.target !== undefined) data.push(token.target);
      continue;
    }
    // A word.
    const text = plainText(token);
    switch (mode) {
      case "for-name":
        loopName = text ?? "";
        mode = "for-in";
        continue;
      case "for-in":
        if (text === "in") { mode = "for-list"; continue; }
        openFor();
        mode = "command";
        break; // `for x do …` — this word starts the body
      case "for-list":
        data.push(token);
        continue;
      case "case-subject":
        data.push(token);
        mode = "case-in";
        continue;
      case "case-in":
        if (text === "in") { flushData("data"); caseDepth += 1; mode = "case-pattern"; continue; }
        data.push(token);
        continue;
      case "function-name":
        mode = "command";
        continue;
      default:
        break;
    }
    if (words.length > 0) { words.push(token); continue; }
    const timeOption = text === undefined ? -1 : timeOptions.indexOf(text);
    timeOptions = timeOption < 0 ? [] : timeOptions.slice(timeOption + 1);
    if (timeOption >= 0) continue;
    if (steps && MAY_FAIL.test(partText(token))) failing ??= events.length;
    if (isAssignmentWord(token, plainSh)) { assignments.push(token); continue; }
    if (text !== undefined && assignments.length === 0 && redirects.length === 0) {
      if (RESETTING_RESERVED.has(text)) {
        timed = text === "time";
        if (timed) timeOptions = ["-p", "--"];
        if (text === "while" || text === "until") openLoop();
        else if (text === "if" || text === "{") openBlock("other");
        else if (text === "fi" || text === "done" || text === "}") closeBlock();
        else if (text === "coproc") coprocNext = true;
        continue;
      }
      if (text === "for" || text === "select") { openLoop(); loopSelects = text === "select"; mode = "for-name"; continue; }
      if (text === "case") { openBlock("other"); mode = "case-subject"; continue; }
      if (text === "function" && !plainSh) { mode = "function-name"; continue; }
      if (text === "[[" && !plainSh) { mode = "cond"; test = index + 1; continue; }
      if (text === "esac" && caseDepth > 0) { caseDepth -= 1; closeBlock(); continue; }
    }
    words.push(token);
  }
  if (data.length > 0 || noTest) open?.();
  if (mode === "for-list") flushLoop();
  if (mode === "case-subject" || mode === "case-in" || mode === "cond") flushData("data", mode === "cond");
  if (mode === "case-pattern") flushData("pattern");
  finish();
  // A loop whose end was not found (`for x in a; { …; }`) is read as one that may not run.
  if (steps) for (const { name } of blocks) {
    if (name === undefined) continue;
    const at = events.findIndex((event) => event.kind === "for" && event.name === name);
    events.splice(at + 1, 0, { kind: "done", name, certain: false });
  }
  return events;
}

/** Whether opening the target may fail: not for `/dev/null`, a descriptor that is always open, or text given in the line. */
export function mayNotOpen(redirect: ShellRedirect): boolean {
  if (redirect.heredoc !== undefined || redirect.target === undefined || redirect.op === "<<<") return false;
  const target = plainText(redirect.target);
  return target !== "/dev/null" && !(/^[<>]&$/.test(redirect.op) && /^[012-]$/.test(target ?? ""));
}

/** `$((…))` over plain numbers, and the forms of `${…}` that give a value whatever the variable holds: an expansion that can not fail. */
const SURE_ARITHMETIC = /^\s*(?:0|[1-9]\d*)(?:\s*[-+*]\s*(?:0|[1-9]\d*))*\s*$/;
const SURE_PARAMETER = /^(?:#?[A-Za-z_]\w*$|[A-Za-z_]\w*(?:%|#|\/|\^|,|:?[-+]|:\d+(?::\d+)?$))/;

/** Whether bash may fail to expand a word of `token`, which ends the input line it stands in. */
function mayEndTheLine(token: ShellToken): boolean {
  if (token.kind === "op") return false;
  if (token.kind === "arith-command") return /[$`]/.test(token.body);
  const parts = token.kind === "word" ? token.parts : [...(token.target?.parts ?? []), ...(token.heredoc ?? [])];
  return parts.some((part) => (part.kind === "arith" && !SURE_ARITHMETIC.test(part.body))
    || (part.kind === "complex-param" && (!SURE_PARAMETER.test(part.text) || /\$[([{]|`/.test(part.text))));
}
/** The start of an assignment bash may refuse, which ends the input line: to a name it keeps read-only, or to an index that is not a plain number. */
const MAY_FAIL = /^(?:(?:BASHOPTS|BASH_VERSINFO|EUID|PPID|SHELLOPTS|UID)\+?=|\w+\[(?!\d+\]))/;
const partText = (word: ShellWord): string => (word.parts[0]?.kind === "text" ? word.parts[0].text : "");
/** `NAME=value`, `NAME+=value`, `NAME[i]=value` — the name part is unquoted text, the value may be anything. A plain `sh` knows the first only. */
function isAssignmentWord(word: ShellWord, plainSh: boolean): boolean {
  const first = word.parts[0];
  return first?.kind === "text" && !first.quoted && (plainSh ? /^[A-Za-z_]\w*=/ : ASSIGNMENT).test(first.text);
}

/**
 * For the scripts that a line gives to a shell or to `eval`, and the line around them: a process substitution behind a redirect (`< <(ls) wc`) is
 * the file of that redirect, not the next word. `every`: behind each kind of redirect.
 */
export function withFilesOfRedirects(tokens: readonly ShellToken[], every = false): readonly ShellToken[] {
  const out: ShellToken[] = [];
  for (const token of tokens) {
    const last = out[out.length - 1];
    if (last?.kind === "redirect" && last.target === undefined && (every || OPENS_A_FILE.has(last.op)) && token.kind === "word" && token.parts[0]?.kind === "process-sub") out[out.length - 1] = { ...last, target: token };
    else out.push(token);
  }
  return out;
}
