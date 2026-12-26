/**
 * @module shell-line-programs
 *
 * The PROGRAM half of the shell-line guard: given one simple command's expanded fields, which
 * programs will it start, and is any of them denylisted?
 *
 * The program word is followed through everything that starts another program — the wrappers in
 * `shell-line-wrappers.ts`, `find -exec`/`-delete` (the `rm` it is), `xargs` (whose input can supply
 * the program), nested shells (`bash -c STRING`, a shell reading a here-document or `/dev/stdin`),
 * `eval`, `trap`, `alias`/`hash -p`, exported functions (`env 'BASH_FUNC_ls%%=() {…}'`) and calls
 * to functions the line defines. A command line built from static words is analysed as a line of
 * its own; one built at run time, a program name decided at run time, or options that cannot be read
 * are reported as `unresolvable_shell_construct` — and every word that could still be the program is
 * checked against the denylist anyway.
 */
import { regExpTest } from "./own-fields.js";
import { arithmeticHasSideEffects } from "./shell-line-expand.js";
import { checkGitLauncher } from "./shell-line-git.js";
import type { GitRepositoryTarget } from "./shell-line-git-writes.js";
import { fieldGlobSegments, matchGlobSegment } from "./shell-line-glob.js";
import { EMPTY_QUOTES, type ShellWord } from "./shell-line-lexer.js";
import type { ShellFieldInfo } from "./shell-line-paths.js";
import { powerShellAsShellLine } from "./shell-line-powershell-text.js";
import { COMMAND_WRAPPERS, GENERIC_LAUNCHERS, isPowerShell, isShellProgram, argsReadProgramFromStdin, scanShellInvocation, scanWrapper, shellProgramName, stdinProgramGrammar } from "./shell-line-wrappers.js";
import { isCodeReadingInterpreterName } from "./sandbox-command-risk.js";
import type { SandboxCommandUnresolved } from "./types.js";

/**
 * Variables bash (or the dynamic loader) runs as code. Not `ENV`: only an interactive POSIX shell reads
 * it, and any nested shell a line starts is asked about already.
 */
export const CODE_VARIABLES = /^(?:PS[0-4]|BASH_ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|BASH_FUNC_.*)$/;

/**
 * Variables naming a program OTHER programs start: git (`GIT_PAGER`, `GIT_EDITOR`, `GIT_SSH_COMMAND`,
 * `GIT_EXTERNAL_DIFF`, `GIT_ASKPASS`, `GIT_CONFIG_*`/`GIT_CONFIG_PARAMETERS` — which set any config key
 * — and, for simplicity and because `GIT_DIR`/`GIT_TEMPLATE_DIR` point git at hooks, every `GIT_*`),
 * editors and pagers (`EDITOR`, `VISUAL`, `PAGER`, `MANPAGER`, `LESSOPEN`), and `SSH_ASKPASS`. Setting
 * one on a command (`GIT_PAGER=… git log`, `env EDITOR=… git commit`, `export …`) is asked about: the
 * program it names runs when the command decides to, never as the line's own program word.
 */
export const LAUNCHER_VARIABLES = /^(?:EDITOR|VISUAL|PAGER|MANPAGER|SSH_ASKPASS|LESSOPEN|LESSCLOSE|RIPGREP_CONFIG_PATH|GIT_\w*)$/;
const LAUNCHER_NAME = String.raw`(?:EDITOR|VISUAL|PAGER|MANPAGER|SSH_ASKPASS|LESSOPEN|LESSCLOSE|RIPGREP_CONFIG_PATH|GIT_\w*)`;
/**
 * The same variables SET anywhere in a line's text: `NAME=`/`NAME+=` after a word boundary a shell
 * would split on, or named by a declaration (`export NAME`, `declare -x NAME=…`). An assignment shape,
 * not a mention: `echo $PAGER` or `grep EDITOR notes` reads a name and changes nothing.
 */
export const LAUNCHER_VARIABLE_ASSIGNMENT = new RegExp(
  String.raw`(?:^|[\s;&|(){}'"\x60])${LAUNCHER_NAME}\+?=|\b(?:export|declare|typeset|readonly|local)\b[^\n;&|]*\b${LAUNCHER_NAME}\b`
);

/** The command line a launcher variable's value is, when it is one (a pager, an editor, an ssh command). */
function launcherValueCommand(name: string, value: string): string | undefined {
  if (/^(?:LESSOPEN|LESSCLOSE)$/.test(name)) return value.replace(/^\|\|?/, "").trim() || undefined;
  return /^(?:EDITOR|VISUAL|PAGER|MANPAGER|SSH_ASKPASS|GIT_(?:PAGER|EDITOR|SEQUENCE_EDITOR|SSH|SSH_COMMAND|ASKPASS|EXTERNAL_DIFF|PROXY_COMMAND))$/.test(name) && value.trim().length > 0
    ? value
    : undefined;
}

/**
 * `NAME=value` on a command (a prefix assignment or an `env` operand): a launcher variable is always
 * asked about, and a literal command-line value (`GIT_PAGER='rm f' git log`) is analysed too, so a
 * denied program in it is refused. `value` is undefined when it is built at run time.
 */
export async function checkLauncherAssignment(host: ShellProgramHost, name: string, value: string | undefined): Promise<void> {
  if (!LAUNCHER_VARIABLES.test(name)) return;
  host.unresolve("unresolvable_shell_construct", `${name} names a program another program starts`);
  const command = value === undefined ? undefined : launcherValueCommand(name, value);
  if (command !== undefined) await host.nestedText([command], undefined, `${name} names a program another program starts`);
}

/** Wrappers followed from one simple command (`env nice timeout … prog`); past it the guard refuses to guess. */
const MAX_PROGRAM_HOPS = 16;
const EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** Script operands that are really the shell's input: `bash /dev/stdin <<< '…'`. */
const STDIN_SCRIPT = /^(?:-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/(?:self|\d+)\/fd\/\d+)$/;
const HOLDS_COMMAND_LINE = /[\s;&|]/;

export interface ShellProgramHost {
  readonly denylist: readonly string[];
  deniedProgram(program: string): boolean;
  isDenied(): boolean;
  /** Whether nothing in the whole line can hand a program input ({@link givesNoInput}). */
  readonly noInput?: boolean;
  deny(program: string, via?: string): void;
  unresolve(factor: SandboxCommandUnresolved["factor"], detail: string): void;
  /** Names the line defines as functions. */
  functionNames(): ReadonlySet<string>;
  /**
   * Present when the sandbox protects the root's `.git`: whether a `git` command aimed at `target` writes
   * it from every directory the line may be in (then a writing subcommand is denied before it runs).
   */
  readonly gitTargetsProtectedRepository?: ((target: GitRepositoryTarget) => Promise<boolean>) | undefined;
  /** A person is asked about git commands, each by itself: what git does to files in any other line is refused. */
  readonly asksAboutGit?: boolean;
  /** Analyse a command line built from `words` (not static when any is undefined); always reported. */
  nestedText(words: readonly (string | undefined)[], positional: readonly string[] | undefined, why: string, namesAsWritten?: boolean): Promise<void>;
  /** Check the programs of a command line with a part that is decided only when the line runs, given as an empty `$()`, against the rules that refuse or ask. */
  filledScript(text: string, positional?: readonly string[], namesAsWritten?: boolean): Promise<void>;
  /** The line is one for PowerShell, which starts a program by its name as written: no glob. */
  readonly namesAsWritten?: boolean;
  /**
   * A program the line starts, with its words from the program word on. `wrapped`: reached through a wrapper
   * (`env`, `xargs`, `find -exec`…), so looked up as a program even when its name is a shell builtin. `fields`: the same words
   * with what is known of one that has no single value.
   */
  program?(words: readonly (string | undefined)[], wrapped: boolean, fields?: readonly ShellFieldInfo[]): void;
}

const SIGNAL_NAME = /^(?:[A-Z][A-Z0-9]*(?:[+-]\d+)?|\d+)$/i;

/**
 * Whether a command, as the line writes it, only ignores signals: `trap "" TERM` runs nothing, now or later. The words
 * are read as written and not by their values, because what is empty here can be a command line for another shell
 * (`$'…'`, braces) or in a variable that the shell fills in itself.
 */
export function onlyIgnoresSignals(words: readonly ShellWord[]): boolean {
  const written = (word: ShellWord | undefined): string | undefined => {
    const part = word?.parts.length === 1 ? word.parts[0] : undefined;
    return part?.kind === "text" && !part.quoted ? part.text : undefined;
  };
  const [name, action, ...signals] = words;
  return written(name) === "trap" && action?.parts.length === 1 && action.parts[0] === EMPTY_QUOTES
    && signals.length > 0 && signals.every((signal) => regExpTest(SIGNAL_NAME, written(signal) ?? ""));
}

/**
 * Check the program(s) a simple command starts. `stdin`: a here-document/here-string feeding it.
 * `fed`: its remaining arguments come from `xargs` input, so a wrapper left without a program
 * (`xargs env`, `xargs nice`) runs whatever the input names. `ignoresSignals`: see `onlyIgnoresSignals`.
 */
export async function checkShellPrograms(
  host: ShellProgramHost,
  fields: readonly ShellFieldInfo[],
  start: number,
  stdin: string | undefined,
  fed = false,
  wrapped = false,
  ignoresSignals = false
): Promise<void> {
  const words = fields.map((entry) => entry.literal);
  let i = start;
  let hop = 0;
  for (; hop < MAX_PROGRAM_HOPS && !host.isDenied(); hop += 1) {
    const field = fields[i];
    if (field === undefined) return;
    if (field.literal === undefined) {
      if (!field.unknown) globProgram(host, field);
      host.unresolve("unresolvable_shell_construct", "the program name is decided only when the line runs");
      await denyAny(host, fields.slice(i + 1));
      return;
    }
    const program = field.literal;
    const name = shellProgramName(program);
    if (host.deniedProgram(program)) { host.deny(program); return; }
    if (host.functionNames().has(program)) {
      // `f() { "$@"; }; f rm x`: a function can run its arguments. Its body is checked on its own.
      await denyAny(host, fields.slice(i + 1));
      return;
    }
    host.program?.(words.slice(i), wrapped || fed || hop > 0, fields.slice(i));
    if (isShellProgram(name)) { await shell(host, fields, words, i, stdin, fed); return; }
    if (stdin !== undefined && stdin.trim().length > 0 && isCodeReadingInterpreterName(name) && readsProgramFromStdin(name, words, i)) {
      host.unresolve("unresolvable_shell_construct", `${name} executes code supplied via stdin`);
    }
    // `eval -- rm f` and `trap -- 'rm f' EXIT`: `--` ends their options, it is not part of the line they run.
    const operand = words[i + 1] === "--" ? i + 2 : i + 1;
    if (name === "eval") {
      await host.nestedText(words.slice(operand), undefined, "eval runs its arguments as a command line");
      if (words.includes(undefined, operand)) await host.filledScript(fields.slice(operand).map(scriptText).join(" "));
      return;
    }
    if (name === "source" || name === ".") {
      host.unresolve("unresolvable_shell_construct", `${name} runs the commands in a file`);
      if (stdin !== undefined) await host.nestedText([stdin], undefined, `${name} runs the commands in a file`);
      return;
    }
    if (name === "trap" && ignoresSignals && i === start) return;
    if (name === "trap" && words.length > operand + 1) {
      await host.nestedText([words[operand]], undefined, "trap runs a command line later");
      if (words[operand] === undefined) await host.filledScript(scriptText(fields[operand]!));
      return;
    }
    if (name === "alias" || name === "enable" || (name === "hash" && words.includes("-p"))) {
      // `alias ls='rm -rf'`, `hash -p /bin/rm ls`: a later, innocent-looking name runs something else.
      host.unresolve("unresolvable_shell_construct", `${name} changes which program a later name runs`);
      await denyAny(host, fields.slice(i + 1));
      for (const word of words.slice(i + 1)) {
        if (name === "alias" && word?.includes("=") === true) await host.nestedText([word.slice(word.indexOf("=") + 1)], undefined, "an alias holds a command line");
      }
      for (const text of name === "alias" ? fields.slice(i + 1).filter((entry) => entry.literal === undefined).map(scriptText) : []) await host.filledScript(text.slice(text.indexOf("=") + 1));
      return;
    }
    if (name === "let" && words.slice(i + 1).some((word) => word === undefined || arithmeticHasSideEffects(word))) {
      host.unresolve("unresolvable_shell_construct", "arithmetic with side effects");
      return;
    }
    if (name === "find") { await find(host, fields, i + 1); return; }
    if (name === "git") { await checkGitLauncher(host, words, i + 1, fed); return; }
    if (GENERIC_LAUNCHERS.has(name)) {
      if (fed && fields.length <= i + 1) host.unresolve("unresolvable_shell_construct", `xargs runs ${name} with a program named by its input`);
      await generic(host, fields, i + 1);
      return;
    }
    if (!Object.hasOwn(COMMAND_WRAPPERS, name)) return;
    const scan = scanWrapper(COMMAND_WRAPPERS[name]!, words, i + 1);
    scan.consumed.forEach((index) => denyIfNamed(host, fields[index]));
    for (const index of scan.assignments) await envAssignment(host, words[index]!);
    if (scan.split !== undefined) await host.nestedText([scan.split], undefined, `${name} runs its option's argument as a command line`);
    if (scan.uncertain) {
      host.unresolve("unresolvable_shell_construct", `${name}'s options could not be read, so the program it runs is uncertain`);
      await denyAny(host, fields.slice(i + 1));
    }
    if (scan.program < 0) {
      if (fed && !scan.stopped) host.unresolve("unresolvable_shell_construct", `xargs runs ${name} with a program named by its input`);
      return;
    }
    if (name === "xargs") {
      const started = words[scan.program];
      if (started !== undefined && xargsReplaceStrings(words.slice(i + 1, scan.program)).some((token) => started.includes(token))) {
        host.unresolve("unresolvable_shell_construct", "xargs builds the program name from its input");
        await denyAny(host, fields.slice(i + 1));
        return;
      }
      // The program it starts is read from the first hop again: its input is what `xargs` is given, not this line's.
      stdin = undefined;
      fed = wrapped = true;
      hop = -1;
    }
    i = scan.program;
  }
  // Out of hops with a program still unread: fail closed, never silently stop looking.
  if (hop >= MAX_PROGRAM_HOPS && !host.isDenied()) host.unresolve("unresolvable_shell_construct", "wrappers nested too deeply to follow to the program they run");
}

/** `env NAME=value`: an exported function, a loader/shell hook variable or a launcher variable runs code. */
async function envAssignment(host: ShellProgramHost, word: string): Promise<void> {
  const name = word.slice(0, word.indexOf("="));
  const value = word.slice(word.indexOf("=") + 1);
  if (CODE_VARIABLES.test(name)) host.unresolve("unresolvable_shell_construct", `${name} is run as code`);
  await checkLauncherAssignment(host, name, value);
  if (name.startsWith("BASH_FUNC_") || value.trimStart().startsWith("()")) {
    await host.nestedText([value.replace(/^\s*\(\)\s*/, "")], undefined, "an exported shell function");
  }
}

/**
 * Whether an interpreter fed stdin runs it as its program. Only an interpreter with its own argv grammar (the one the
 * piped-interpreter check reads) can show that stdin is data: its program on argv (`node -e`, `python3 -c`) or in a
 * script file. Without a grammar, or with a word decided only when the line runs, stdin counts as its program.
 */
function readsProgramFromStdin(name: string, words: readonly (string | undefined)[], at: number): boolean {
  const grammar = stdinProgramGrammar(name.toLowerCase());
  if (grammar === undefined) return true;
  const args: string[] = [];
  for (let k = at + 1; k < words.length; k += 1) {
    const word = words[k];
    if (word === undefined) return true;
    args.push(word);
  }
  return argsReadProgramFromStdin(grammar, args);
}

async function shell(
  host: ShellProgramHost,
  fields: readonly ShellFieldInfo[],
  words: readonly (string | undefined)[],
  at: number,
  stdin: string | undefined,
  fed: boolean
): Promise<void> {
  const scan = scanShellInvocation(words, at + 1), asWritten = isPowerShell(shellProgramName(words[at]!));
  if (scan.uncertain) {
    host.unresolve("unresolvable_shell_construct", "a nested shell whose command could not be read");
    await denyAny(host, fields.slice(at + 1));
    const texts = fields.map(scriptText);
    const { command, inlineCommand } = scanShellInvocation(texts, at + 1);
    const script = inlineCommand ?? (command === undefined ? undefined : texts[command]);
    if (script !== undefined) await host.filledScript(script, command === undefined ? undefined : knownWords(words.slice(command + 1)), asWritten);
    return;
  }
  if (fed && scan.command === undefined && scan.inlineCommand === undefined && scan.fixedScript !== true) {
    host.unresolve("unresolvable_shell_construct", "xargs hands a shell options and commands from its input");
  }
  if (scan.inlineCommand !== undefined) { await host.nestedText([scan.inlineCommand], undefined, "a nested shell runs a command line"); return; }
  if (scan.command !== undefined) {
    const positional = knownWords(words.slice(scan.command + 1));
    await host.nestedText([words[scan.command]], positional, "a nested shell runs a command line", asWritten);
    const text = asWritten ? words[scan.command] : undefined;
    if (text !== undefined && !host.isDenied()) await host.nestedText([powerShellAsShellLine(text).line], positional, "a nested shell runs a command line", true);
    if (words[scan.command] === undefined) await host.filledScript(scriptText(fields[scan.command]!), positional, asWritten); // `bash -c -- "… $X"`
    return;
  }
  if ((scan.stdin && (scan.idle !== true || stdin !== undefined || at !== 0 || host.noInput !== true)) || (scan.script !== undefined && STDIN_SCRIPT.test(words[scan.script] ?? ""))) {
    host.unresolve("unresolvable_shell_construct", "a shell reading its commands from its input");
    if (stdin !== undefined) await host.nestedText([stdin], undefined, "a shell reading its commands from its input");
  }
}

/** The words when every one of them is known. */
function knownWords(words: readonly (string | undefined)[]): readonly string[] | undefined {
  return words.every((word) => word !== undefined) ? (words as readonly string[]) : undefined;
}

/** A field as the text of a script: what is known only when the line runs is an expansion that gives nothing here. */
function scriptText(field: ShellFieldInfo): string {
  return field.field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : piece.kind === "digits" ? "0" : "$()")).join("");
}

async function find(host: ShellProgramHost, fields: readonly ShellFieldInfo[], start: number): Promise<void> {
  for (let j = start; j < fields.length && !host.isDenied(); j += 1) {
    const word = fields[j]!.literal;
    if (word === "-delete" && host.deniedProgram("rm")) { host.deny("rm", "find -delete"); return; }
    if (word === undefined || !EXEC_ACTIONS.has(word)) continue;
    let end = j + 1;
    while (end < fields.length && fields[end]!.literal !== ";" && fields[end]!.literal !== "+") end += 1;
    if (fields[j + 1]?.literal?.includes("{}") === true) {
      // `find /bin -name rm -exec {} x \;` runs every file it finds as the program.
      host.unresolve("unresolvable_shell_construct", "find runs the files it finds as the program");
      await denyAny(host, fields);
      return;
    }
    await checkShellPrograms(host, fields.slice(j + 1, end), 0, undefined, false, true);
    j = end;
  }
}

/**
 * A launcher whose grammar is not modelled (`strace -f`, `flock FILE`, `unbuffer`): any later word may be the program
 * it starts. Each word is checked against the denylist, and a word naming a program with structure of its own (git,
 * find, a shell, eval, a wrapper) is followed as that program too, so `flock /tmp/l git commit` is the git commit it
 * runs. Each word of a command is examined once however many launchers precede it, and one command follows at most
 * {@link MAX_PROGRAM_HOPS} such words (a launcher among them nests another loop like this one), so chains stay linear;
 * a command with more is asked about.
 */
async function generic(host: ShellProgramHost, fields: readonly ShellFieldInfo[], start: number): Promise<void> {
  const seen = examinedByLaunchers.get(fields) ?? { examined: new Set<number>(), followed: 0 };
  examinedByLaunchers.set(fields, seen);
  for (let j = start; j < fields.length && !host.isDenied(); j += 1) {
    if (seen.examined.has(j)) continue;
    seen.examined.add(j);
    const field = fields[j]!;
    if (field.literal === undefined) { host.unresolve("unresolvable_shell_construct", "a launcher whose program is decided only when the line runs"); continue; }
    denyIfNamed(host, field);
    if (HOLDS_COMMAND_LINE.test(field.literal)) await host.nestedText([field.literal], undefined, "a launcher runs a command line");
    if (!startsProgramsOfItsOwn(host, field.literal)) continue;
    seen.followed += 1;
    if (seen.followed <= MAX_PROGRAM_HOPS) await checkShellPrograms(host, fields, j, undefined, false, true);
    else if (seen.followed === MAX_PROGRAM_HOPS + 1) {
      host.unresolve("unresolvable_shell_construct", "wrappers nested too deeply to follow to the program they run");
      host.program?.(UNFOLLOWED_PROGRAMS, true);
    }
  }
}

/**
 * Stands for the programs a command starts past the words {@link generic} follows. It is listed as a program, so a
 * sandbox's command approval treats the line as one it could not read to the end (it asks, or refuses with a deny
 * rule) and an allowlist refuses it: nobody graded what those programs are.
 */
export const UNFOLLOWED_PROGRAMS: readonly (string | undefined)[] = Object.freeze(["<programs past the guard's limit>"]);
/** The same for a line with a part whose end is not certain. It counts only where a rule may name what was not read. */
export const UNREAD_PROGRAMS: readonly (string | undefined)[] = Object.freeze(["<programs past an end that is not certain>"]);

/** The words of a command some launcher already examined, and how many it followed as programs (see {@link generic}). */
const examinedByLaunchers = new WeakMap<readonly ShellFieldInfo[], { readonly examined: Set<number>; followed: number }>();

/**
 * Programs whose own words start or change other programs, read by {@link checkShellPrograms}. Launchers are left out:
 * the loop that met one already examines every later word.
 */
function startsProgramsOfItsOwn(host: ShellProgramHost, word: string): boolean {
  const name = shellProgramName(word);
  return ["git", "find", "xargs", "eval", "source", ".", "trap", "alias", "enable", "hash"].includes(name)
    || isShellProgram(name) || Object.hasOwn(COMMAND_WRAPPERS, name) || host.functionNames().has(word);
}

/** `/bin/r?` names `rm` if the glob can match a denylisted name. */
function globProgram(host: ShellProgramHost, field: ShellFieldInfo): void {
  if (host.namesAsWritten === true) return;
  const glob = fieldGlobSegments(field.field.pieces);
  const last = glob?.segments[glob.segments.length - 1];
  if (last === undefined) return;
  for (const rule of host.denylist) {
    if (rule.includes("*")) { host.unresolve("unresolvable_shell_construct", "a program glob against a wildcard denylist rule"); continue; }
    if (matchGlobSegment(last, rule, false, true)) { host.deny(rule); return; }
  }
}

function denyIfNamed(host: ShellProgramHost, field: ShellFieldInfo | undefined): void {
  if (field?.literal !== undefined && field.literal.length > 0 && host.deniedProgram(field.literal)) host.deny(field.literal);
}

/** Why the text of such a word is read. */
export const MAY_BE_RUN = "a word holding a command line may be run";

/** When the program cannot be pinned down: any word naming a denied program, or holding a command line, counts. */
async function denyAny(host: ShellProgramHost, fields: readonly ShellFieldInfo[]): Promise<void> {
  for (const field of fields) {
    denyIfNamed(host, field);
    if (field.literal !== undefined && HOLDS_COMMAND_LINE.test(field.literal)) await host.nestedText([field.literal], undefined, MAY_BE_RUN);
  }
}

/** `xargs -I R` / `-iR` / `--replace[=R]`: the text replaced by each input item. */
function xargsReplaceStrings(options: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  options.forEach((word, k) => {
    if (word === undefined) return;
    if (word === "-I") out.push(options[k + 1] ?? "{}");
    else if (word.startsWith("-I")) out.push(word.slice(2));
    else if (word === "-i" || word === "--replace") out.push("{}");
    else if (word.startsWith("-i")) out.push(word.slice(2));
    else if (word.startsWith("--replace=")) out.push(word.slice("--replace=".length));
  });
  return out.filter((token) => token.length > 0);
}
