/**
 * @module shell-line-variables
 *
 * Which variables can the shell-line guard follow through a command line? The guard knows the exact
 * environment bash receives; this module finds, from the PARSED line (never its raw text — `echo
 * "HOME=$HOME"` assigns nothing), every way the line itself can change a variable, and sorts them:
 *
 * - {@link assignmentTargets}: what one simple command assigns. A plain `NAME=value` (standalone, or
 *   an `export`/`declare`/`typeset`/`readonly` operand) is TRACKABLE: the guard binds the value in
 *   text order (`x=5; echo $x`, `export PATH=$PATH:bin && tsc`). What it cannot follow — `read`,
 *   `mapfile`, `getopts`, `printf -v`, `unset`, `let`, `+=`, arrays, attributes (`declare -i`), an
 *   assignment inside a loop body (a later iteration's value reaches an earlier read) — is not.
 * - {@link collectShellVariableFacts}: the whole-line pre-pass. A name with any untrackable assignment
 *   is `unknown` everywhere; a nameref (`declare -n r=HOME`) makes its target unknown; an assignment
 *   to a name decided at run time (`read "$v"`) makes every variable unknown (`all`); a line that
 *   defines a function makes every assigned name unknown (a body reads at call time, not where it is
 *   written).
 *
 * A prefix assignment on a command (`PATH=x tsc`) changes only that command's environment, not the
 * shell's variables — except before a special builtin, which POSIX mode keeps: that one is unknown.
 */
import { parseShellEvents, withFilesOfRedirects, type ShellEvent } from "./shell-line-commands.js";
import { arithmeticHasSideEffects } from "./shell-line-expand.js";
import type { ShellPart, ShellToken, ShellWord } from "./shell-line-lexer.js";
import { complexParamName } from "./shell-line-params.js";

export type ShellCommandEvent = Extract<ShellEvent, { kind: "command" }>;

export interface ShellAssignmentTarget {
  readonly name: string;
  /** For a trackable `NAME=value`: the word holding it (expanded assignment-style for the value). */
  readonly word?: ShellWord;
  readonly trackable: boolean;
}

export interface ShellAssignments {
  readonly targets: readonly ShellAssignmentTarget[];
  /** Names a nameref makes an alias of: any later assignment may change them. */
  readonly aliases: readonly string[];
  /** A target whose name is decided at run time: any variable may change. */
  readonly dynamic: boolean;
  /** Names an option may keep from being set: it prints (`declare -p`), or this shell does not have it. */
  readonly doubtful?: readonly string[];
}
export interface ShellVariableFacts {
  /** Names whose value the guard cannot follow anywhere in the line. */
  readonly unknown: Set<string>;
  /** Every variable is unknown (an assignment through a run-time name). */
  all: boolean;
  /** Names the line sets that may hold something else all the same; `*`: any. Their values are followed, and a word that reads one is reported. */
  readonly doubtful: Set<string>;
  /** Names the line makes read-only: setting one again fails. */
  readonly fixed: Set<string>;
}
/** Variables bash keeps a live value for even before the line sets them (their value is data, not a literal). */
export const DIGIT_VARIABLES: ReadonlySet<string> = new Set(["RANDOM", "SECONDS", "LINENO", "UID", "EUID", "PPID", "BASHPID", "SHLVL", "OPTIND"]);
/** Variables bash fills in itself: what a line sets one to may not be what it then reads. */
const LIVE_VARIABLES: ReadonlySet<string> = new Set([
  ...DIGIT_VARIABLES, "SRANDOM", "GROUPS", "FUNCNAME", "DIRSTACK", "HISTCMD", "EPOCHSECONDS", "EPOCHREALTIME", "PIPESTATUS", "BASHOPTS", "SHELLOPTS",
  "BASH_ARGC", "BASH_ARGV", "BASH_ARGV0", "BASH_COMMAND", "BASH_LINENO", "BASH_MONOSECONDS", "BASH_SOURCE", "BASH_SUBSHELL", "BASH_VERSINFO"
]);
/** Variables a shell gives a value though they are not in its environment. */
export const SET_BY_THE_SHELL: ReadonlySet<string> = new Set([
  ...LIVE_VARIABLES,
  "BASH", "BASH_VERSION", "HOME", "HOSTNAME", "HOSTTYPE", "IFS", "LOGNAME", "MACHTYPE", "MAIL", "OLDPWD", "OPTARG", "OPTERR", "OSTYPE", "PATH", "PS1",
  "PS2", "PS4", "PWD", "REPLY", "SHELL", "TERM", "USER"
]);
/**
 * Distinctive names bash or the loader runs as CODE, however the line sets them (`export`, `env`,
 * `declare`…). `ENV` is not here: only an INTERACTIVE POSIX shell reads it, and every nested shell a
 * line starts is already asked about.
 */
export const CODE_VARIABLE_MENTION = /\b(?:PS4|BASH_ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|BASH_FUNC_\w*)/;
/** Quoted text holding `$(` or a backtick: data now, but arithmetic, `eval` or `PS4` could run it later. */
export const QUOTED_SUBSTITUTION = /\$\(|`/;

/** Shell function names declared anywhere in a raw line: `name() { … }` and `function name …`. */
export function collectFunctionNames(raw: string): Set<string> {
  return new Set([
    ...[...raw.matchAll(/(?:^|[\s;&|(){}])([^\s;&|(){}<>'"`$=]+)[ \t]*\([ \t]*\)/g)].map((match) => match[1]!),
    ...[...raw.matchAll(/\bfunction[ \t]+([^\s;&|(){}<>'"`$]+)/g)].map((match) => match[1]!)
  ]);
}

const TARGET = /^([A-Za-z_][A-Za-z0-9_]*)(\[|\+=|=|$)/;
const IDENTIFIERS = /[A-Za-z_][A-Za-z0-9_]*/g;
const DECLARATIONS = new Set(["export", "declare", "typeset", "local", "readonly"]);
/** POSIX special builtins (and bash's declaration builtins): a prefix assignment before one may persist. */
const SPECIAL_BUILTINS = new Set([":", ".", "source", "eval", "exec", "exit", "export", "readonly", "return", "set", "shift", "times", "trap", "unset", "break", "continue", "declare", "typeset", "local"]);
/** Builtins that assign the variables their options/operands name: option letters taking an argument, and which of them names a target. */
const ASSIGNING: Readonly<Record<string, { readonly withArg: string; readonly target: string; readonly operands: "all" | "last" | "second" | "none"; readonly fallback: readonly string[] }>> = {
  read: { withArg: "adinNptu", target: "a", operands: "all", fallback: ["REPLY"] },
  mapfile: { withArg: "dnOsuCc", target: "", operands: "last", fallback: ["MAPFILE"] },
  readarray: { withArg: "dnOsuCc", target: "", operands: "last", fallback: ["MAPFILE"] },
  getopts: { withArg: "", target: "", operands: "second", fallback: ["OPTARG", "OPTIND"] },
  printf: { withArg: "v", target: "v", operands: "none", fallback: [] },
  wait: { withArg: "p", target: "p", operands: "none", fallback: [] }
};

/** What one simple command assigns in the shell. `functions`: the line defines functions. */
export function assignmentTargets(event: ShellCommandEvent, functions: boolean): ShellAssignments {
  const targets: ShellAssignmentTarget[] = [];
  const aliases: string[] = [];
  let dynamic = false;
  let at = 0;
  while (at < event.words.length && (staticText(event.words[at]!) === "command" || staticText(event.words[at]!) === "builtin")) at += 1;
  const program = event.words[at] === undefined ? undefined : staticText(event.words[at]!);
  const standalone = event.words.length === 0;
  const persists = standalone || program === undefined || SPECIAL_BUILTINS.has(program) || functions;
  for (const word of event.assignments) {
    const target = TARGET.exec(leadingText(word));
    if (target === null || !persists) continue;
    const trackable = standalone && target[2] === "=" && !event.inLoop && !event.array;
    targets.push({ name: target[1]!, ...(trackable ? { word } : {}), trackable });
  }
  if (program === undefined) return { targets, aliases, dynamic };
  const operands = event.words.slice(at + 1);
  if (DECLARATIONS.has(program)) {
    let k = 0;
    let letters = "";
    for (; k < operands.length; k += 1) {
      const text = staticText(operands[k]!);
      if (text === "--") { k += 1; break; }
      if (text === undefined || text.length < 2 || !/^[-+]/.test(text)) break;
      letters += text.slice(1);
    }
    if (/[fF]/.test(letters)) return { targets, aliases, dynamic }; // function names, not variables
    const nameref = program !== "export" && letters.includes("n");
    const doubtful = /[^xrnaAiluct]/.test(letters) ? operands.slice(k).flatMap((word) => TARGET.exec(leadingText(word))?.[1] ?? []) : [];
    const attributes = program === "local" || /[aAilucIt]/.test(letters);
    for (const word of operands.slice(k)) {
      const target = TARGET.exec(leadingText(word));
      if (target === null || (target[2] === "" && staticText(word) === undefined)) { dynamic = true; continue; }
      const name = target[1]!;
      if (nameref) {
        aliases.push(name);
        const value = staticText(word)?.slice(target[0].length);
        if (value === undefined) dynamic = true;
        else aliases.push(...(value.match(IDENTIFIERS) ?? []));
        continue;
      }
      // `local x` resets x; `declare -u x` makes x's LATER assignments upper-case: neither is followed.
      if (target[2] === "") { if (attributes) targets.push({ name, trackable: false }); continue; }
      const trackable = target[2] === "=" && !attributes && !event.inLoop;
      targets.push({ name, ...(trackable ? { word } : {}), trackable });
    }
    return { targets, aliases, dynamic, ...(doubtful.length > 0 ? { doubtful } : {}) };
  }
  if (program === "unset") {
    const words = operands.map(staticText);
    if (words.some((word) => word?.startsWith("-") === true && word.includes("f"))) return { targets, aliases, dynamic };
    for (const word of words) {
      if (word === undefined) dynamic = true;
      else if (!word.startsWith("-")) targets.push({ name: word, trackable: false });
    }
    if (words.some((word) => word?.startsWith("-") === true && word.includes("n"))) aliases.push(...words.filter((word): word is string => word !== undefined && !word.startsWith("-")));
    return { targets, aliases, dynamic };
  }
  if (program === "let") {
    for (const word of operands) {
      const text = staticText(word);
      if (text === undefined) dynamic = true;
      else if (arithmeticHasSideEffects(text)) targets.push(...(text.match(IDENTIFIERS) ?? []).map((name) => ({ name, trackable: false })));
    }
    return { targets, aliases, dynamic };
  }
  const spec = Object.hasOwn(ASSIGNING, program) ? ASSIGNING[program]! : undefined;
  if (spec === undefined) return { targets, aliases, dynamic };
  const names: (string | undefined)[] = [];
  let k = 0;
  for (; k < operands.length; k += 1) {
    const text = staticText(operands[k]!);
    if (text === "--") { k += 1; break; }
    if (text === undefined || text.length < 2 || !text.startsWith("-")) break;
    for (let c = 1; c < text.length; c += 1) {
      if (!spec.withArg.includes(text[c]!)) continue;
      const attached = text.slice(c + 1);
      const argument = attached !== "" ? attached : operands[k + 1] === undefined ? undefined : staticText(operands[++k]!);
      if (spec.target.includes(text[c]!)) names.push(argument);
      break;
    }
  }
  const rest = operands.slice(k).map(staticText);
  if (spec.operands === "all") names.push(...rest);
  else if (spec.operands === "last" && rest.length > 0) names.push(rest[rest.length - 1]);
  else if (spec.operands === "second" && rest.length > 1) names.push(rest[1]);
  for (const name of [...names, ...spec.fallback]) {
    if (name === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) dynamic = true;
    else targets.push({ name, trackable: false });
  }
  return { targets, aliases, dynamic };
}

/**
 * The whole-line pre-pass: merge into `facts` what the line (and every substitution body in it) can
 * do to variables. `env`: the exact environment, for `${X:=w}` (which assigns only when X is unset or
 * empty). `functions`: the line defines functions. `files`: `tokens` are of a script ({@link withFilesOfRedirects}).
 */
export function collectShellVariableFacts(
  tokens: readonly ShellToken[],
  env: Readonly<Record<string, string | undefined>>,
  functions: boolean,
  facts: ShellVariableFacts, files = false
): void {
  const assigned = new Set<string>();
  const defaulted: string[] = [];
  const unknown = (name: string): void => { facts.unknown.add(name); };
  /** After an assignment to a read-only name bash leaves the rest of the input line too. */
  const set = (name: string): void => { if (facts.fixed.has(name)) facts.doubtful.add("*"); else if (LIVE_VARIABLES.has(name)) facts.doubtful.add(name); };
  const visitTokens = (list: readonly ShellToken[]): void => { for (const event of parseShellEvents(files ? withFilesOfRedirects(list) : list)) visitEvent(event); };
  const arithmetic = (body: string): void => {
    if (arithmeticHasSideEffects(body)) for (const name of body.match(IDENTIFIERS) ?? []) { assigned.add(name); unknown(name); }
  };
  const visitPart = (part: ShellPart): void => {
    if (part.kind === "command-sub" || part.kind === "process-sub") visitTokens(part.body);
    else if (part.kind === "arith") { arithmetic(part.body); part.nested.forEach(visitTokens); }
    else if (part.kind === "complex-param") {
      const target = /^([A-Za-z_][A-Za-z0-9_]*):?=/.exec(part.text);
      if (target !== null) defaulted.push(target[1]!);
      part.nested.forEach(visitTokens);
    }
  };
  const visitWord = (word: ShellWord): void => { word.parts.forEach(visitPart); };
  const visitEvent = (event: ShellEvent): void => {
    if (event.kind === "arith") { arithmetic(event.body); event.nested.forEach(visitTokens); return; }
    if (event.kind === "for") {
      assigned.add(event.name);
      set(event.name);
      if (event.inLoop) unknown(event.name);
      if (event.select === true) facts.doubtful.add("REPLY");
      event.words?.forEach(visitWord);
      return;
    }
    if (event.kind !== "command") { event.words.forEach(visitWord); return; }
    [...event.assignments, ...event.words].forEach(visitWord);
    for (const redirect of event.redirects) {
      if (redirect.target !== undefined) visitWord(redirect.target);
      redirect.heredoc?.forEach(visitPart);
    }
    const found = assignmentTargets(event, functions);
    for (const target of found.targets) { assigned.add(target.name); set(target.name); if (!target.trackable) unknown(target.name); }
    found.doubtful?.forEach((name) => facts.doubtful.add(name));
    for (const name of readOnlyNames(event)) facts.fixed.add(name);
    found.aliases.forEach(unknown);
    if (found.dynamic) facts.all = true;
  };
  visitTokens(tokens);
  for (const name of defaulted) {
    // `${X:=w}` assigns only when X is unset or empty; X set in the environment and never assigned
    // by the line keeps its value, anything else is not followed.
    if (assigned.has(name) || (env[name] ?? "") === "") unknown(name);
  }
  if (functions) assigned.forEach(unknown);
}

/** The names `readonly NAME`, `declare -r NAME` or `typeset -r NAME` makes read-only. */
function readOnlyNames(event: ShellCommandEvent): string[] {
  const words = event.words.map(leadingText);
  const at = words.findIndex((word) => word !== "command" && word !== "builtin");
  const program = words[at];
  if (program !== "readonly" && !((program === "declare" || program === "typeset") && words.some((word) => /^-[A-Za-z]*r/.test(word)))) return [];
  return words.slice(at + 1).flatMap((word) => TARGET.exec(word)?.[1] ?? []);
}

/** Whether a later assignment of `a=1 b=$a`, or a redirect of it, reads what an earlier one sets: bash makes them one after the other. */
export function readsItsOwnAssignment(event: ShellCommandEvent): boolean {
  if (event.assignments.length === 0 || (event.assignments.length === 1 && event.redirects.length === 0)) return false;
  const set = new Set<string>();
  const reads = (words: readonly ShellWord[]): boolean => set.size > 0 && variablesRead({ kind: "data", words }).some((name) => set.has(name));
  for (const word of event.assignments) {
    if (reads([word])) return true;
    const name = TARGET.exec(leadingText(word))?.[1];
    if (name !== undefined) set.add(name);
  }
  return event.words.length === 0 && reads(event.redirects.flatMap((redirect) => [...(redirect.target !== undefined ? [redirect.target] : []), ...(redirect.heredoc !== undefined ? [{ kind: "word" as const, parts: redirect.heredoc }] : [])]));
}

/** The variables an event's own words read (substitution bodies are events of their own), tilde included. */
export function variablesRead(event: ShellEvent): string[] {
  const parts: ShellPart[] = [];
  if (event.kind === "command") {
    for (const word of [...event.assignments, ...event.words]) parts.push(...word.parts);
    for (const redirect of event.redirects) parts.push(...(redirect.target?.parts ?? []), ...(redirect.heredoc ?? []));
  } else if (event.kind !== "arith") {
    for (const word of event.words ?? []) parts.push(...word.parts);
  }
  return parts.flatMap((part) => {
    if (part.kind === "param") return [part.name];
    if (part.kind === "text" && !part.quoted && part.text.includes("~")) return ["HOME", "PWD", "OLDPWD"]; // tilde expansion
    const name = part.kind === "complex-param" ? complexParamName(part.text) : undefined;
    return name !== undefined ? [name] : [];
  });
}

/** The word's text when it is all literal (quoted or not), else undefined. */
export function staticText(word: ShellWord): string | undefined {
  return word.parts.every((part) => part.kind === "text") ? word.parts.map((part) => (part.kind === "text" ? part.text : "")).join("") : undefined;
}

/** The literal text a word starts with, up to its first expansion. */
function leadingText(word: ShellWord): string {
  let text = "";
  for (const part of word.parts) {
    if (part.kind !== "text") break;
    text += part.text;
  }
  return text;
}
