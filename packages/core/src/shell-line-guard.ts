/**
 * @module shell-line-guard
 *
 * THE ONE CHECK EVERY BASH-STARTED COMMAND LINE PASSES BEFORE IT IS SPAWNED.
 *
 * `terminal_exec` with a whole command line, the `shell` tool and the operator's `!` quick shell all
 * spawn `bash -lc <line>`. The sandbox's denylist and protected-path scan used to look only at that
 * argv: the program was `bash`, so `echo x && rm f`, `rm *.log` and `true | sudo ls` ran denied
 * programs with no refusal, and the path scan read raw characters, so `cat .en?`, `cat '.e''nv'`,
 * `cat $PWD/.env` and `cd sub && cat ../.env` printed a protected file. `LocalSandbox.run` now calls
 * {@link guardShellCommand} with the exact argv, working directory and environment it is about to
 * spawn with, and refuses what this returns as denied or protected — for every caller at once.
 *
 * For every simple command in the line (after `&&` `||` `;` `|` `&`, newlines, in subshells, groups,
 * loop bodies and `$(…)` bodies) the program word — after quote removal, and through wrappers such
 * as `env`, `command`, `exec`, `nohup`, `nice`, `time`, `timeout`, `sudo`, `xargs` and `find
 * -exec/-delete` — is checked against the sandbox denylist; every word and redirect target is
 * checked against the protected paths after brace, tilde and parameter expansion, with globs
 * expanded the way bash would and relative paths resolved through static `cd`s in the line.
 *
 * What cannot be decided before bash runs — command/process substitution, `eval`, `source`, nested
 * `bash -c`, a shell reading commands from its input, arithmetic with side effects, variables neither
 * in the environment nor assigned a literal by the line, a program name built at run time — is
 * returned in `unresolved`. The sandbox cannot ask anyone, so it runs such a line; approval gates
 * MUST ask before it does (fail closed).
 *
 * A direct argv (no shell) has nothing to expand: each of its words is read as the path it may name, beside the scan of
 * `LocalSandbox`, and its program is looked through wrappers (`env rm f`, `find . -delete`).
 *
 * Layers: `shell-line-lexer` (words, quote removal) → `shell-line-commands` (which word is a
 * program) → `shell-line-expand` / `shell-line-params` (brace/tilde/parameter expansion, splitting) →
 * `shell-line-programs` (denylist through wrappers) and `shell-line-paths` (protected paths, globs,
 * `cd`). `shell-line-variables` says which variables the line changes and whether they can be
 * followed. This module walks the line in order and owns what the line itself changes: variable
 * values (a literal `x=5` is bound from there on), loop values, functions.
 */
import path from "node:path"; import { withSlashes } from "./windows-paths.js"; import { FOLDER_LINKS_MS, foldersAmong, isInFolder, linksBelowFolder, type FolderLinks, type FolderPlace } from "./folder-links.js"; import { folderWalk, isInPattern, patternFolder, type FolderWalk } from "./shell-line-walks.js"; import { takesOnlyNames } from "./shell-line-find.js";
import { access, constants, realpath, stat } from "node:fs/promises";
import { ownCopy, ownField, regExpTest } from "./own-fields.js";
import { checkReadingOnce, type PathReads } from "./path-lookups.js";
import { mayNotOpen, parseShellEvents, parseShellSteps, withFilesOfRedirects, type ShellEvent, type ShellStep } from "./shell-line-commands.js";
import { charactersIn, expandShellWord, arithmeticHasSideEffects, type ShellExpansionScope, type ShellParamValue, type UnknownAs } from "./shell-line-expand.js";
import { BASH_ONLY_SYNTAX, EARLY_ENDS, type EarlyEnd, joinedLines, READS_PARTLY, lexShellLine, NOT_FOLLOWED, SUBSTITUTION_AS_FILE, TOO_DEEP, TOO_MANY_WAYS, plainText, isSpent, searchOfScripts, type ShellRedirect, type ShellSearch, type ShellToken, type ShellWord } from "./shell-line-lexer.js";
import { exclusionOperands, literalShellField, readsGitObjects, shellFieldInfo, ShellPathTracker, withoutWebAddresses, WORD_BREAK, type ShellFieldInfo } from "./shell-line-paths.js";
import { CHANGES_NAMES, INSTEAD_OF_BRACKETS, insteadOfPattern, insteadOfReading, isLongerText, keyFiles, mentionedWords, mentionOfInput, messageWords, patternUse, plainWords, changesFiles, onlyReads, readWords, showsItsInput, startedFile, takesNoNames, wordsPassedOver, type PatternUse, type ShellMention } from "./shell-line-mentions.js";
import { mayTakeKeptText } from "./shell-line-kept-text.js";
import { checkLauncherAssignment, checkShellPrograms, CODE_VARIABLES, LAUNCHER_VARIABLE_ASSIGNMENT, MAY_BE_RUN, onlyIgnoresSignals, UNFOLLOWED_PROGRAMS, UNREAD_PROGRAMS, type ShellProgramHost } from "./shell-line-programs.js";
import { gitTargetIsProtected, type PathKind } from "./shell-line-git-writes.js";
import { CODE_VARIABLE_MENTION, DIGIT_VARIABLES, QUOTED_SUBSTITUTION, SET_BY_THE_SHELL, assignmentTargets, collectFunctionNames, collectShellVariableFacts, readsItsOwnAssignment, variablesRead, type ShellVariableFacts } from "./shell-line-variables.js";
import { powerShellAsShellLine } from "./shell-line-powershell-text.js";
import { givesNoInput, isPowerShell, isShellProgram, readsLinesLikeBash, scanShellInvocation, shellProgramName } from "./shell-line-wrappers.js";
import { zshCommandLineDivergence, zshProgramCandidates } from "./shell-line-zsh.js";
import type { SandboxCommandUnresolved } from "./types.js";

export type ShellLineUnresolved = SandboxCommandUnresolved;
export type ShellLineUnresolvedFactor = SandboxCommandUnresolved["factor"];

export interface ShellLineGuardPolicy {
  readonly root: string;
  /** Absolute working directory the command starts in. */
  readonly cwd: string;
  /** The exact environment the spawned process receives. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The sandbox's own denylist matcher. */
  readonly deniedProgram: (program: string) => boolean;
  /**
   * A denied program the policy ASKS about instead of refusing (a delete program under kernel shell
   * confinement — `confinedDeletePrograms`). The walk reports it as `confined_file_delete` in
   * `unresolved` rather than as `denied`, so the line runs only after a gate has asked. Omitted ⇒
   * every denied program is refused, as before.
   */
  readonly askProgram?: (program: string) => boolean;
  /** The denylist rules, for a program word that is itself a glob (`/bin/r?`). */
  readonly denylist: readonly string[];
  /** The sandbox's own protected-path matcher; omitted when the sandbox protects no paths. */
  readonly protectedPathOf?: (absolutePath: string) => Promise<string | undefined>;
  /** Whether a path `protectedPathOf` names may be read, and only not changed. Omitted: none may. */
  readonly mayRead?: (absolutePath: string) => Promise<boolean>;
  /** Existing protected paths (lexical and real), for glob patterns: `{ path, matched }`. */
  readonly protectedTargets?: readonly { readonly path: string; readonly matched: string }[];
  /** Names protected in every folder, for a quoted pattern that a program expands. */
  readonly protectedNames?: readonly string[];
  /**
   * What `protectedPathOf` answers for a path protected by its place. A word that is only printed, listed or searched for counts
   * for these, not for a name protected in every folder. Omitted: it counts for whatever `protectedPathOf` answers.
   */
  readonly protectedPaths?: readonly string[];
  /** The command's cancellation: a cancelled command stops the glob walk early (it is never spawned). */
  readonly signal?: AbortSignal;
  /** Where a directory a glob walks, or a path read through `..`, is on the host (a Docker run's workspace, seen as the container sees it). */
  readonly directoryOnHost?: (directory: string) => Promise<string | undefined>;
  /**
   * The root's `.git` (absolute), when it is a protected path: a `git` subcommand that writes it is
   * denied before it runs, unless the command is aimed at another repository.
   */
  readonly protectedGitDirectory?: string;
  /**
   * Called with the words of every program the line starts, from the program word on (a word built at
   * run time is `undefined`): each simple command of a `sh -c` line, and the program behind a wrapper
   * such as `env` or `xargs`. The sandbox grades each against its `commandApproval` rules.
   */
  readonly onProgram?: (words: readonly (string | undefined)[], wrapped: boolean) => void;
  /**
   * Called with the detail of every `unresolvable_shell_construct` the walk meets, before the cap on
   * `unresolved`: a sandbox that must know whether there was any (an allowlist) cannot rely on that capped list.
   */
  readonly onUnresolvableConstruct?: (detail: string) => void;
  /** Optional standard input payload passed to the spawned process (`command.stdin`). */
  readonly stdin?: string;
}

/** The policy of a caller in this package. */
export interface ShellLineReadingPolicy extends ShellLineGuardPolicy {
  /**
   * {@link ShellLineGuardPolicy.onProgram} for a program in a script with a part that is decided only when the line runs
   * (`bash -c "… $(…)"`). Only a rule that refuses or asks may count for it. Omitted: such a script is read for the denylist alone.
   */
  readonly onScriptProgram?: (words: readonly (string | undefined)[]) => void;
  /** The command runs in a container or on another computer: this one's `sh` says nothing about the shell it gets. */
  readonly elsewhere?: true;
  /** See `ShellPathPolicy.mayStart`. */
  readonly mayStart?: (absolutePath: string) => Promise<boolean>;
  /** A person is asked about git commands. Then a repository that the line or its surroundings name for git (`GIT_DIR`) counts as `protectedGitDirectory` too. */
  readonly asksAboutGit?: boolean;
  /** What a value that is not known counts as, so that `$X tool` is told as `tool`. Omitted: it stays unknown, and `$X tool` starts a program that is not known. */
  readonly unknownAs?: UnknownAs;
  /** Variables that {@link env} leaves out although they have a value. */
  readonly given?: ReadonlySet<string>;
  /** Another spelling of `cwd`: what the line names is looked up from there as well. A container has the folder at a place of its own. */
  readonly cwdOnHost?: string;
  /** The name that leads from a folder of the container above its workspace to the workspace, for a glob: the host does not list it. */
  readonly nameTowardsWorkspace?: (directory: string) => Promise<string | undefined>;
  /** Only what the line names counts, not what a program meets behind the links of a folder it goes through. */
  readonly namesOnly?: true;
}

/** How {@link ShellPathTracker.check} is to read a word. */
type PathCheckOptions = NonNullable<Parameters<ShellPathTracker["check"]>[1]>;

/** What a plain command may do that is refused: before, it ran. */
const TAKE_IT_OUT = "If the command has to use it, take it out of the sandbox's `antiLeak` lists";
/** For a path that some programs read as a file after `--exclude`. */
const GLUE_IT = "To leave it out, write the option and the path as one word, as in `--exclude=PATH`";
/** For a path beside a quote in a longer text. */
const UNQUOTE_IT = "If the text only mentions the path, leave out the quotes around it";

export interface ShellLineVerdict {
  readonly denied?: { readonly program: string; readonly via?: string };
  readonly protectedPath?: { readonly matched: string; readonly inWord?: boolean; readonly readable?: boolean };
  /** For a protected path: what a person can do instead, where that is known. */
  readonly instead?: string;
  readonly unresolved: readonly ShellLineUnresolved[];
  /** The argv, with a blank for every word that is only printed, listed or searched for. */
  readonly unmentioned: readonly string[];
  /** The same, with a blank too for every word that names what the command only reads. */
  readonly unread: readonly string[];
  /** The argv, with a blank only for the words that count as if they were not there ({@link wordsPassedOver}) and for comments. */
  readonly notPassedOver: readonly string[];
  /** True when the argv is a shell running a command line (`bash -lc <line>`). */
  readonly shellLine: boolean;
  /** Every program of the command is known to change nothing, so what git writes to its index is only what it found out by reading. */
  readonly onlyReads?: boolean;
  /** The line was not read to its end: why, as a refusal for a caller nobody can answer. */
  readonly unfinished?: string | undefined;
}

/** The `[[ ]]` operators whose operands bash evaluates as arithmetic or as a variable reference. */
const COND_EVALUATING_OPERATOR = /^-(?:eq|ne|lt|le|gt|ge|v|R)$/;

interface Frame {
  /** `$0`, `$1`, … — undefined when the line can change them (`shift`, `set`). */
  readonly positional: readonly string[] | undefined;
}

/** Shells that read a `-c` line the way the bash lexer here reads it. zsh is checked by `shell-line-zsh`. */
export const BASH_READ_SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "dash", "ash", "posh"]);

/** Whether `shell` reads a `-c` line the way the bash lexer here reads it. zsh is checked by `shell-line-zsh`. */
const readsLikeTheLexer = (shell: string): boolean => shell === "posh" || readsLinesLikeBash(shell);

/**
 * Whether `sh` is Bash here, as on macOS, Fedora and Arch: the first `sh` on the PATH the command gets, or the one it names. The
 * `/bin/sh` of macOS runs the shell that a link names, `/bin/bash` unless the person chose another.
 */
export async function shIsBash(program: string, searched: string | undefined, platform: string = process.platform, real: (file: string) => Promise<string> = realProgram): Promise<boolean> {
  if (platform === "win32") return false; // which `sh` runs is not known there, and a name such as `//server/share/sh` must not be looked up
  const places = program.includes("/") ? [program] : (searched || "/usr/bin:/bin").split(path.delimiter).map((folder) => `${folder || "."}/${program}`); // an empty entry is the folder the command stands in
  for (const place of places) {
    if (!path.isAbsolute(place)) return false;
    let found = await real(place).catch(() => "");
    if (platform === "darwin" && found === "/bin/sh") found = await real("/private/var/select/sh").catch(() => found);
    if (found !== "") return /\/bash$/.test(found);
  }
  return false;
}
/** Where `file` leads. Rejects for what a PATH search passes over: a folder, or a file that cannot be executed. */
async function realProgram(file: string): Promise<string> {
  const found = await realpath(file);
  if (!(await stat(found)).isFile()) throw new Error("not a program");
  await access(found, constants.X_OK);
  return found;
}
const MAX_DEPTH = 8;
const MAX_UNRESOLVED = 8;
/** Loop and variable values checked one by one (`for f in src/*.ts`); past this they stay unknown. */
const MAX_LOOP_BINDINGS = 2048;
/**
 * What reading all the words of one line may cost, its variables filled in, its loops followed and the lines nested in it
 * read: about a second. One is a character of a value.
 */
const MAX_READING_COST = 6_000_000;
/** What a command, a word of a program and a sign of a line cost in the second reading of a line, and in the scripts it gives to a shell. Both stop at half of that. */
const SECOND_READING_COST = { command: 2_000, word: 3, sign: 10 };
/** Reading a word again that stays the same around a loop. */
const KNOWN_WORD_COST = 4;

interface ZshOnlyConstruct {
  readonly body?: string;
  readonly detail: string;
}

/**
 * Find zsh-only command-bearing forms that the bash lexer cannot represent. `e:` glob
 * qualifiers and `=(...)` process substitutions can execute a command without spelling
 * `$(` or a simple command word in the source line. The caller supplies only a zsh line.
 */
function zshOnlyConstructs(text: string): readonly ZshOnlyConstruct[] {
  const found: ZshOnlyConstruct[] = [];
  for (let i = 0; i < text.length; i += 1) {
    // `=(…)` only at the start of a word: `x=(rm a)` is an array assignment, not a process substitution.
    const processStart = text[i] === "=" && text[i + 1] === "(" && (i === 0 || /[\s;&|<>(]/.test(text[i - 1]!));
    const qualifierStart = text[i] === "(" && (text.startsWith("e:", i + 1) || text[i + 1] === "+");
    if (!processStart && !qualifierStart) continue;
    const open = processStart ? i + 1 : i;
    let depth = 0;
    let quote: "'" | '"' | undefined;
    let escaped = false;
    let close = -1;
    for (let j = open; j < text.length; j += 1) {
      const ch = text[j]!;
      if (escaped) { escaped = false; continue; }
      if (ch === "\\" && quote !== "'") { escaped = true; continue; }
      if (quote !== undefined) {
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) { close = j; break; }
      }
    }
    if (close < 0) {
      found.push({ detail: processStart ? "zsh process substitution" : "zsh glob qualifier" });
      continue;
    }
    const content = text.slice(open + 1, close).trim();
    if (processStart) {
      found.push({ ...(content.length > 0 ? { body: content } : {}), detail: "zsh process substitution" });
    } else if (content.startsWith("e:")) {
      let body = content.slice(2).trim();
      if (body.endsWith(":")) body = body.slice(0, -1).trim();
      if (body.length >= 2 && ((body.startsWith("'") && body.endsWith("'")) || (body.startsWith('"') && body.endsWith('"')))) {
        body = body.slice(1, -1);
      }
      found.push({ ...(body.length > 0 ? { body } : {}), detail: "zsh glob qualifier" });
    } else {
      found.push({ detail: "zsh glob qualifier" });
    }
    i = close;
  }
  return found;
}

/** `name` with the home folder for a leading `~`: a program started directly may fill it in itself. */
function withHomeFolder(name: string, env: Readonly<Record<string, string | undefined>>): string {
  const home = env.HOME ?? env.USERPROFILE;
  return home === undefined ? name : name.replace(/^~(?=[\\/]|$)/, () => home);
}

/** The text of a word that the shell takes as it stands: quoted or not, without a pattern, a `{a,b}` or a value in it. */
function writtenText(word: ShellWord): string | undefined {
  let text = "";
  for (const part of word.parts) {
    if (part.kind !== "text" || (!part.quoted && /[*?[{~]/.test(part.text))) return undefined;
    text += part.text;
  }
  return text;
}

/** `text`, and once more without its `\⏎`: a name that one splits is found in it too. */
function withJoinedLines(text: string): string {
  const joined = joinedLines(text);
  return joined === text ? text : `${text}\n${joined}`;
}

/** Guard one argv the sandbox is about to spawn. Never throws for any input. */
export async function guardShellCommand(argv: readonly string[], policy: ShellLineGuardPolicy): Promise<ShellLineVerdict> {
  return guardShellCommandReading(argv, policy, () => ({}));
}

/**
 * {@link guardShellCommand} for a sandbox whose own path questions, `pathsOf`, read through the check's {@link PathReads}: they
 * are made anew if the line is checked again ({@link checkReadingOnce}), and `policy` hears only of the check that counts.
 */
export async function guardShellCommandReading(
  argv: readonly string[],
  policy: ShellLineReadingPolicy,
  pathsOf: (reads: PathReads) => Pick<ShellLineReadingPolicy, "protectedPathOf" | "mayRead" | "mayStart" | "directoryOnHost" | "nameTowardsWorkspace">
): Promise<ShellLineVerdict> {
  const { verdict, told } = await checkReadingOnce(async (reads) => {
    const told: (() => void)[] = [];
    const scripts = new Set<string>();
    const { onScriptProgram } = policy;
    const heard = ownCopy<ShellLineReadingPolicy>({
      ...policy,
      ...pathsOf(reads),
      ...(onScriptProgram === undefined ? {} : { onScriptProgram: (words) => { if (scripts.size < scripts.add(JSON.stringify(words)).size) told.push(() => onScriptProgram(words)); } }),
      onProgram: (words, wrapped) => told.push(() => policy.onProgram?.(words, wrapped)),
      onUnresolvableConstruct: (detail) => told.push(() => policy.onUnresolvableConstruct?.(detail))
    });
    return { verdict: await walkShellCommand(argv, heard, reads), told };
  }, ({ verdict }) => verdict.denied !== undefined || verdict.protectedPath !== undefined);
  for (const tell of told) tell();
  return verdict;
}

async function walkShellCommand(argv: readonly string[], policy: ShellLineReadingPolicy, reads: PathReads): Promise<ShellLineVerdict> {
  const plainSh = await mayRunInPlainSh(argv, policy);
  const search: ShellSearch = { signs: 0 };
  // More than one reading: in an `sh` that is not Bash, or may not be, and where the end of a part is not beyond doubt. What
  // either finds counts, and is told once.
  let again = plainSh;
  const told = new Set<string>();
  const isNew = (key: string): boolean => told.size < told.add(key).size;
  // What the first reading tells is compared only when there is a second one.
  const first: (readonly [words: readonly (string | undefined)[], wrapped: boolean])[] = [];
  let wordsTold = 0;
  const onUnresolvableConstruct = (detail: string): void => { if (isNew(detail) || !again) policy.onUnresolvableConstruct?.(detail); };
  const once = ownCopy<ShellLineReadingPolicy>({
    ...policy,
    onProgram: (words, wrapped) => {
      wordsTold += words.length;
      if (!again) first.push([words, wrapped]);
      else if (words !== UNFOLLOWED_PROGRAMS && !isNew(JSON.stringify([words, wrapped]))) return;
      policy.onProgram?.(words, wrapped);
    },
    onUnresolvableConstruct
  });
  const inBash = await walkAs("bash", argv, once, reads, search);
  let stopped: string | undefined;
  if (inBash.early && inBash.verdict.denied === undefined && policy.denylist.length > 0) {
    // Bash 3.2 also runs part of a here-document's text: of that, only a program of the denylist counts, for no other shell runs it.
    const { onProgram: _told, onScriptProgram: _toldToo, onUnresolvableConstruct: _heard, protectedGitDirectory: _git, asksAboutGit: _named, ...rest } = ownCopy<ShellLineReadingPolicy>(policy);
    for (const end of EARLY_ENDS) {
      const { denied, unfinished } = (await walkAs("simple", argv, rest, reads, search, 0, end)).verdict;
      if (denied !== undefined) return { ...inBash.verdict, denied };
      stopped ??= unfinished; // what it did not get to may be a program of the denylist
    }
  }
  const read: ShellLineVerdict = stopped === undefined ? inBash.verdict : { unfinished: stopped, ...inBash.verdict };
  if (inBash.verdict.denied !== undefined || (!plainSh && !inBash.differs)) return read;
  again = true;
  const spent = wordsTold * SECOND_READING_COST.word;
  if (spent <= MAX_READING_COST / 2) for (const program of first) told.add(JSON.stringify(program));
  let found = plainSh ? either(read, (await walkAs("plain sh", argv, once, reads, search)).verdict, argv, `, ${ONLY_IN_PLAIN_SH}`) : read;
  if (inBash.differs && found.denied === undefined) found = either(found, (await walkAs("simple", argv, once, reads, search, spent)).verdict, argv, "");
  if (inBash.differs && inBash.partly && found.denied === undefined) found = either(found, (await walkAs("partly", argv, once, reads, search, spent)).verdict, argv, "");
  return found;
}

/** Whether this is `sh -c LINE`, that shell is not known to be Bash, and `LINE` holds something only Bash knows. */
async function mayRunInPlainSh(argv: readonly string[], policy: ShellLineReadingPolicy): Promise<boolean> {
  const shell = argv[0] === undefined ? "" : shellProgramName(argv[0]);
  if (!readsLikeTheLexer(shell) || /^r?bash/.test(shell)) return false;
  const { command } = scanShellInvocation(argv, 1);
  if (command === undefined || !regExpTest(BASH_ONLY_SYNTAX, joinedLines(argv[command]!))) return false;
  return !(shell === "sh" && policy.elsewhere !== true && await shIsBash(argv[0]!, policy.env["PATH"]));
}

/**
 * What two readings of one line found together. What only the second found, as when a plain `sh` reads it, gets the `note`. A word stays blank only where both leave it out.
 */
function either(inBash: ShellLineVerdict, inPlainSh: ShellLineVerdict, argv: readonly string[], note: string): ShellLineVerdict {
  const details = new Set(inBash.unresolved.map(({ detail }) => detail));
  const unresolved = [...inBash.unresolved, ...inPlainSh.unresolved.flatMap((entry) => (details.has(entry.detail) ? [] : [{ ...entry, detail: `${entry.detail}${note}` }]))];
  const same = (own: readonly string[], others: readonly string[]): string[] => own.map((word, index) => (word === others[index] ? word : argv[index]!));
  const { denied, instead, ...found } = inPlainSh;
  return {
    ...found,
    ...(inBash.protectedPath === undefined && instead !== undefined ? { instead } : {}),
    ...(denied !== undefined ? { denied: note === "" ? denied : { ...denied, via: denied.via === undefined ? ONLY_IN_PLAIN_SH : `${denied.via}${note}` } } : {}),
    ...inBash,
    unresolved: inBash.unfinished === undefined ? unresolved.sort((a, b) => Number(a.factor !== "unresolvable_shell_construct") - Number(b.factor !== "unresolvable_shell_construct")) : unresolved,
    unmentioned: same(inBash.unmentioned, inPlainSh.unmentioned),
    notPassedOver: same(inBash.notPassedOver, inPlainSh.notPassedOver),
    onlyReads: inBash.onlyReads === true && inPlainSh.onlyReads === true,
    unread: same(inBash.unread, inPlainSh.unread)
  };
}

async function walkAs(way: "bash" | "plain sh" | "simple" | "partly", argv: readonly string[], policy: ShellLineReadingPolicy, reads: PathReads, search: ShellSearch, spent = 0, end?: EarlyEnd): Promise<{ readonly verdict: ShellLineVerdict; readonly differs: boolean; readonly partly: boolean; readonly early: boolean }> {
  const walk = new ShellLineWalk(policy, argv.join(" "), reads); walk.noInput = argv.slice(1).every(givesNoInput);
  walk.plainSh = way === "plain sh";
  walk.simple = way === "partly" ? way : way === "simple";
  walk.end = end;
  walk.readingCost = spent;
  walk.search = search;
  try {
    const verdict = await walk.refuseFollowedLinks(await walk.withWindowsPrograms(await walkWhole(walk, argv, policy), argv));
    return { verdict: walk.unread !== undefined ? walk.unfinished(argv, walk.unread, walk.notFollowed ? UNFOLLOWED_PROGRAMS : UNREAD_PROGRAMS) : verdict, differs: walk.differs, partly: walk.partly, early: walk.early };
  } catch (error) {
    if (!(error instanceof ReadingStopped) && !(error instanceof RangeError)) throw error;
    return { verdict: walk.unfinished(argv, error instanceof ReadingStopped ? TOO_LONG_TO_CHECK : NESTED_TOO_DEEPLY), differs: walk.differs, partly: walk.partly, early: walk.early };
  }
}
async function walkWhole(walk: ShellLineWalk, argv: readonly string[], policy: ShellLineReadingPolicy): Promise<ShellLineVerdict> {
  await walk.start();
  const processStdin = ownField(policy, "stdin");
  const program = argv[0];
  const shell = program === undefined ? undefined : shellProgramName(program);
  if (shell !== undefined && isShellProgram(shell)) {
    // zsh runs code this bash-shaped walk cannot see. Only a line in the subset both shells read the same
    // way is vouched for; any other zsh line is unresolved, so a gate asks before it runs.
    const zshDivergence = shell === "zsh" ? zshCommandLineDivergence(argv) : undefined;
    if (zshDivergence !== undefined) walk.unresolve("unresolvable_shell_construct", `zsh may run this line differently from how it was checked: ${zshDivergence}`);
    const scan = scanShellInvocation(argv, 1);
    if (scan.command !== undefined) {
      const text = argv[scan.command]!;
      walk.isBash = /^r?bash/.test(shell);
      walk.readsNoProfile = readsNoProfile(argv, scan.command, policy.env);
      if (shell !== "zsh" && !readsLikeTheLexer(shell)) walk.unresolve("unresolvable_shell_construct", `${shell} does not read command lines the way bash does`);
      walk.namesAsWritten = isPowerShell(shell);
      walk.isPlainShell = (shell === "zsh" || readsLikeTheLexer(shell)) && argv.slice(1, scan.command).every((word) => PLAIN_OPTIONS.test(word));
      // A `#` starts no comment in an interactive zsh, nor in a shell that is told so.
      walk.hasComments = walk.isPlainShell && !/\b(?:emulate|setopt|shopt|unsetopt)\b/.test(text);
      await walk.line(text, argv.slice(scan.command + 1));
      if (isPowerShell(shell) && !walk.isDenied()) await walk.nestedText([powerShellAsShellLine(text).line], undefined, "a nested shell runs a command line", true);
      const unmentioned = zshDivergence === undefined ? argv.map((word, index) => (index === scan.command ? walk.unmentionedText(text) : word)) : argv;
      if (shell === "zsh") {
        await walk.zshOnlyConstructs(text);
        if (zshDivergence !== undefined) walk.zshDeniedNames(text);
      }
      const unread = zshDivergence === undefined ? argv.map((word, index) => (index === scan.command ? walk.unreadText(text) : word)) : argv;
      const notPassedOver = zshDivergence === undefined ? argv.map((word, index) => (index === scan.command ? walk.textNotPassedOver(text) : word)) : argv;
      return walk.verdict(true, unmentioned, unread, notPassedOver);
    }
  }
  walk.changesNothing = onlyReads(argv);
  const { mentions, reads, passed } = await walk.argvCommand(argv.map(literalShellField), processStdin);
  const unmentioned = argv.map((word, index) => (mentions.has(index) || passed.has(index) ? "" : word));
  return walk.verdict(false, unmentioned, unmentioned.map((word, index) => (reads.has(index) ? "" : word)), argv.map((word, index) => (passed.has(index) ? "" : word)));
}

class ShellLineWalk implements ShellProgramHost {
  private denied: ShellLineVerdict["denied"];
  private readonly unresolved = new Map<string, ShellLineUnresolved>();
  private readonly paths: ShellPathTracker;
  private depth = 0;
  /** What was spent on reading so far. */
  readingCost = 0;
  /** Shared by all walks of a line. */
  search: ShellSearch = { signs: 0 };
  private readonly literalFields = new WeakMap<ShellWord, readonly ShellFieldInfo[]>();
  /** > 0 while walking a `$(…)`/`<(…)`/`${…}` body: a subshell, whose assignments never replace. */
  private subDepth = 0;
  /** The command being checked is git itself, at the top of the line. */
  private gitIsCommand = false;
  /** Neither `set` nor `shift` stands in the line being walked, so `$1…` are read as they were given. */
  private keepsParameters = false;
  private readonly facts: ShellVariableFacts = { unknown: new Set(), all: false, doubtful: new Set(), fixed: new Set() };
  /**
   * The values a variable may hold at this point of the walk — `for NAME in …` values, and literal
   * assignments (`x=5`) — or undefined when not statically known; and the value bound right now.
   */
  private readonly values = new Map<string, readonly string[] | undefined>();
  private readonly binding = new Map<string, string>();
  /** Variables that may hold something else than {@link values} says at this point, because what set them may not have run. */
  private readonly doubtful = new Set<string>();
  /** Values a variable has only because a part of the line may not have run: a loop over it does not have them. */
  private readonly earlier = new Map<string, ReadonlySet<string>>();
  /** For each part of the line that may not have run: what the variables it changed held before it. */
  private readonly unsure: Map<string, Held>[] = [];
  /** Whether the list of the `for` just read may have no word. */
  private loopMayBeEmpty = false;
  /** False for another shell that reads lines like bash: some builtins are bash's own. */
  isBash = true;
  /** The line has words of bash that another shell takes for the name of a program: what follows them there sets nothing. */
  private mayLackWords = false;
  /** Nothing in the whole line can hand a program input. */
  noInput = false;
  /** The line, or one it starts, is nested deeper than is read: not every command of it was seen. */
  unread: string | undefined;
  /** ... and that nests so deeply that some of it was not looked at. */
  notFollowed = false;
  /** What was read of a line may not be what the shell reads. */
  private uncertain = false;
  /** What {@link filledScript} has read. It reads a part of the line a second time, so that does not count for the line itself. */
  private scriptsCost = 0;
  private inScript = false;
  /** The {@link depth} of the script that this walk reads, or 0: what is set there for certain holds from there on. */
  private ownDepth = 0;
  /** The text read now may be no command at all, but words for a person: `log "can't open it"`. */
  private isTried = false;
  /** Lines read here with a process substitution behind a redirect: with a script beside it, such a line is read as the script is ({@link withFilesOfRedirects}). */
  private readonly withFiles: string[] = [];
  /** Lines are split as a plain `sh` splits them (see {@link lexShellLine}), not as Bash does. */
  plainSh = false;
  /** Parts of a line end by the simpler rules of {@link lexShellLine}. */
  simple: boolean | "partly" = false;
  /** Those rules give another reading of the line, or of one it starts. */
  differs = false;
  /** Such a line is one that {@link READS_PARTLY} matches. */
  partly = false;
  /** The line that is read now is one for PowerShell, which starts a program by its name as written: a `*` in it stands for nothing. */
  namesAsWritten = false;
  /** How the line's here-documents end, when not at their end word ({@link EARLY_ENDS}). */
  end: EarlyEnd | undefined;
  /** Whether one of them has another end in one of those ways. */
  early = false;
  /** The shell sets nothing before the line: a name that is not in its environment is empty. */
  readsNoProfile = false;
  /** The words of the line itself, and which of them are only {@link ShellMention}s. */
  private spans: ReadonlyMap<ShellWord, readonly [number, number]> | undefined;
  private innerSpans: ReadonlyMap<ShellWord, readonly [number, number]> | undefined;
  private readonly mentioned: (readonly [number, number])[] = [];
  /** The words that name what a command only reads. */
  private readonly onlyRead: (readonly [number, number])[] = [];
  /** The words that count as if they were not there ({@link wordsPassedOver}), and the comments where the shell has any. */
  private readonly passedOver: (readonly [number, number])[] = [];
  hasComments = false;
  /** Whether the shell is started with options that change nothing here: an interactive one keeps a history of its commands. */
  isPlainShell = true;
  /** Whether a command of the line may take names of files out of a file it is given ({@link takesNoNames}). */
  private mayReadBack = false;
  /** The texts read so far, and whether one of the first `upTo` may take a message for a name or a command ({@link mayTakeKeptText}). */
  private readonly readTokens: (readonly ShellToken[])[] = [];
  private readonly taken = { found: false, upTo: 0 };
  /** Whether the `for` that is read now only has the names of its list shown, and how many were looked through for that. */
  private loopIsShown = false;
  private loopsLookedThrough = 0;
  /** See {@link ShellLineVerdict.onlyReads}. */
  changesNothing = false;
  private environmentDiffers: boolean | undefined;
  /** Whether the line, or one around it, pipes text to a program that may open the files it names; and to one, or a file, that keeps it. */
  private piped = false;
  private kept = false;
  private instead: string | undefined;
  /** How often something the walk cannot see was reported. */
  private reports = 0;
  /** The files the line writes; undefined for one that is not known. */
  private readonly written: (string | undefined)[] = [];
  /** Whether a command name may run something else: after `alias`, `hash` or `enable`. */
  private renamed = false;
  private readonly functions = new Set<string>();
  /** So much of the text was searched for them: it only grows. */
  private functionsUpTo = 0;
  private functionsFor: string | undefined;
  private joined: string | undefined;
  private openFileFor: string | undefined;
  private openFile = false;
  private openFileUpTo = 0;
  /** The answers of {@link namedAgain}, for the text they were given for. */
  private readonly again = new Map<string, boolean>();
  private againFor: string | undefined;

  readonly denylist: readonly string[];
  readonly gitTargetsProtectedRepository: ShellProgramHost["gitTargetsProtectedRepository"];
  readonly asksAboutGit: boolean;

  constructor(private readonly policy: ShellLineReadingPolicy, private rawAll: string, private readonly reads: PathReads, private readonly outside?: ShellLineWalk) {
    this.denylist = policy.denylist; this.asksAboutGit = policy.asksAboutGit === true;
    const protectedGit = policy.protectedGitDirectory;
    const kindOf = reads.lookup(async (candidate): Promise<PathKind> => {
      const info = await stat(candidate); // through `lookup`, so never on another computer
      return info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
    });
    this.gitTargetsProtectedRepository = protectedGit === undefined ? undefined : async (target) => {
      // GIT_DIR / GIT_COMMON_DIR in the command's environment or anywhere in the line point git elsewhere.
      if (policy.env["GIT_DIR"] !== undefined || policy.env["GIT_COMMON_DIR"] !== undefined || this.matches(NAMES_A_GIT_FOLDER)) return policy.asksAboutGit === true;
      if (target.isNamed === true && policy.asksAboutGit === true) return true;
      const bases = this.paths.possibleCwds(this.gitIsCommand);
      if (bases === undefined) this.unresolve("unresolvable_path_shape", "a git write after a cd the guard cannot follow");
      return bases !== undefined && gitTargetIsProtected(bases, target, protectedGit, reads.realPath, kindOf);
    };
    this.paths = new ShellPathTracker(policy, (factor, detail, file) => this.unresolve(factor, detail, file), reads, policy.cwdOnHost === undefined || policy.cwdOnHost === policy.cwd ? 1 : 2);
  }

  async start(): Promise<void> {
    await this.paths.start(this.policy.cwd, this.policy.cwdOnHost);
  }

  program(words: readonly (string | undefined)[], wrapped: boolean, fields?: readonly ShellFieldInfo[]): void {
    if (this.keepsParameters && (words[0] === "set" || words[0] === "shift")) this.unresolve("unresolvable_shell_construct", `\`${words[0]}\`, which changes $1, $2 and so on, under a name the line puts together`);
    if (words !== UNFOLLOWED_PROGRAMS) this.spendAgain(words.length * SECOND_READING_COST.word);
    this.policy.onProgram?.(words, wrapped);
    this.noteWalk(words, wrapped, undefined, fields);
    if (this.paths.onWindows && words !== UNFOLLOWED_PROGRAMS) this.startedOnWindows.push(words);
  }
  /** The folders that a program of the line goes through with its links, each with the folder it is read from. */
  private readonly walks: { readonly walk: FolderWalk; readonly from: readonly string[] }[] = [];
  /** Whether what `find` prints may go to a program that opens the names, as far as the command being read is known. */
  private namesGoOn = true;

  /** There were more of them than are looked at. */
  private walksCut = false;

  /** Remembers a walk, to be looked at once the line is read ({@link refuseFollowedLinks}). `wrapped`: `xargs` and others started it. */
  private noteWalk(words: readonly (string | undefined)[], wrapped: boolean, inText?: readonly string[], fields?: readonly ShellFieldInfo[]): void {
    if (this.policy.elsewhere === true || this.policy.namesOnly === true || this.policy.protectedPathOf === undefined || words === UNFOLLOWED_PROGRAMS || this.walksCut) return;
    if (words[0] === undefined || (wrapped && words.length < 2)) return;
    // A pattern of file names keeps its text: it is part of an option (`--include=*.ts`), or stands for names in a folder.
    const texts = words.map((word, index) => word ?? patternText(fields?.[index]));
    const isGiven = wrapped && (texts.some((word) => word.includes("{}")) || this.matches(NAMES_XARGS));
    const from = inText ?? this.paths.folders();
    const note = (walk: FolderWalk | undefined): void => {
      if (walk === undefined) return;
      if (this.walks.length >= MAX_WALKS) this.walksCut = true;
      else this.walks.push({ walk, from });
    };
    note(folderWalk(texts, inText !== undefined || (this.namesGoOn && this.matches(HANDS_ON)), inText !== undefined, isGiven));
    // With `globstar` a `**` names every file below a folder. Only the ones right in it are among the paths that were checked.
    if (!this.matches(NAMES_GLOBSTAR) || takesOnlyNames(texts)) return;
    const deep = texts.filter((word, index) => words[index] === undefined && word.includes("**"));
    if (deep.length > 0) note({ folders: deep.map((name) => ({ name })), staysOut: true, isSure: true, instead: "name the files you want" });
  }

  /** What becomes of the names that a program prints: `xargs` gives them to one that opens them, or only to such as `rm` and `ls`. */
  private namesGoTo(): "a reader" | "names" | "unknown" {
    const joined = this.joinedAll(), started = joined.split(/\bxargs\b/).slice(1);
    if (started.length === 0) return "unknown";
    const opens = started.some((rest) => {
      const words = rest.slice(0, 1_024).trim().split(/\s+/);
      let at = 0;
      while (words[at]?.startsWith("-")) at += /^-[EILPdns]$/.test(words[at]!) ? 2 : 1;
      const end = words.findIndex((word, index) => index >= at && /^[|;&)]/.test(word));
      const started = words.slice(at, end < 0 ? undefined : end).map((word) => word.replace(/['"]/g, ""));
      return started.length > 0 && started[0] !== "" && !takesOnlyNames(started);
    });
    if (opens) return "a reader";
    return regExpTest(MAY_READ_NAMES, joined) ? "unknown" : "names";
  }

  /** The folders of `from` that are there. The last one is where the shell is, unless a `cd` before it did not run or failed. */
  private async likelyFirst(from: readonly string[]): Promise<{ readonly folder: string; readonly isLikely: boolean }[]> {
    const there: { folder: string; real: string }[] = [];
    for (const folder of [...from].reverse()) {
      const real = await this.paths.realPath(folder);
      if (real !== undefined && !there.some((other) => other.real === real)) there.push({ folder, real });
    }
    return there.map(({ folder }, index) => ({ folder, isLikely: index === 0 }));
  }

  /**
   * `found`, refused when a program of the line goes through a folder with a link to a protected path and opens what is there. No word
   * of the line names such a file. Asked about where the program is not known to follow links, or not every folder could be looked at.
   */
  async refuseFollowedLinks(found: ShellLineVerdict): Promise<ShellLineVerdict> {
    const { protectedPathOf } = this.policy;
    if (this.walks.length === 0 || protectedPathOf === undefined || found.protectedPath !== undefined || found.denied !== undefined) return found;
    const questions = new Map<string, ShellLineUnresolved>();
    const ask = (detail: string, file?: string): void => { questions.set(detail, { factor: "unresolvable_path_shape", detail, ...(file === undefined ? {} : { path: file }) }); };
    if (this.walksCut || this.walks.some(({ walk }) => walk.isCut === true)) ask("the command goes through more folders than are looked through for links to protected files");
    const looked = new Set<string>();
    const goTo = this.walks.some(({ walk }) => walk.isHandedOn === true) ? this.namesGoTo() : "unknown";
    for (const { walk, from } of this.walks) {
      if (walk.isHandedOn === true && goTo === "names") continue;
      const folders = await this.realFolders(walk, from);
      if (folders === undefined) ask("the command goes through more folders than are looked through for links to protected files");
      for (const { name, from: moved = "", isGuess } of folders ?? []) {
        const pattern = patternFolder(name);
        for (const { folder, isLikely } of await this.likelyFirst(from)) {
          const isSure = (walk.isSure || (walk.isHandedOn === true && goTo === "a reader")) && isLikely && isGuess !== true;
          const root = path.resolve(folder, withHomeFolder(moved, this.policy.env), withHomeFolder(pattern?.folder ?? name, this.policy.env));
          const key = JSON.stringify([root, name, pattern?.parts, walk.rule?.key, walk.staysOut]);
          if (looked.has(`${isSure} ${key}`)) continue;
          looked.add(`${isSure} ${key}`);
          const opens = (place: FolderPlace): boolean =>
            (pattern === undefined || isInPattern(pattern.parts, { ...place, folder: "" })) && walk.rule?.opens({ ...place, folder: pattern === undefined ? name : pattern.folder === "." ? "" : pattern.folder }) !== false;
          const way = { opens, goesIn: walk.staysOut !== true, within: this.policy.root, dependsOnPath: pattern !== undefined || walk.rule?.dependsOnPath === true };
          const { start, links, unclear, far, isIncomplete } = await this.linksBelow(key, root, way);
          for (const { below, target, leadsToFolder } of links) {
            // What lies in the folder itself is reached without the link as well, unless the command leaves it out there.
            if (walk.passesSome !== true && start !== undefined && isInFolder(start, target) && opens({ below: path.relative(start, target) || ".", isLink: false, isFolder: leadsToFolder })) continue;
            const within = leadsToFolder ? this.policy.protectedTargets?.find((entry) => isInFolder(target, entry.path) && (start === undefined || !isInFolder(start, entry.path))) : undefined;
            const itself = await protectedPathOf(target), matched = itself ?? within?.matched;
            if (matched === undefined || (await this.policy.mayRead?.(within?.path ?? target)) === true) continue;
            if (!walk.isSure && walk.isHandedOn !== true && itself !== undefined && (await this.isTheSameByName(below, target, itself))) continue;
            const link = path.join(path.relative(this.policy.root, root), below);
            if (isSure) {
              const protectedPath = { matched };
              followedLinks.set(protectedPath, link);
              return { ...found, protectedPath, instead: `To leave the link alone, ${walk.instead}` };
            }
            ask(`the link ${link} leads to this protected path, and the command may open it`, matched);
            break;
          }
          for (const below of unclear) ask(`the link ${path.join(path.relative(this.policy.root, root), below)} leads through /proc or /dev, to another place for each program`);
          if (isSure && far[0] !== undefined) ask(`the link ${path.join(path.relative(this.policy.root, root), far[0])} leads to another computer, and the command goes there`);
          if (isIncomplete) ask(`the folder ${path.relative(this.policy.root, root) || "."} could not be looked through for links to protected files`);
        }
      }
    }
    return questions.size === 0 ? found : { ...found, unresolved: [...found.unresolved, ...questions.values()] };
  }

  /**
   * Whether a link has the name of the protected file of the project it ends at (`packages/web/.env` to `.env`). A program that is only
   * asked about meets a file of that very name in a folder without a question, so such a link is no news to a person.
   */
  private async isTheSameByName(link: string, target: string, matched: string): Promise<boolean> {
    const project = await this.paths.realPath(this.policy.root), names = [link, target, matched].map((place) => path.basename(place).toLowerCase());
    return new Set(names).size === 1 && project !== undefined && isInFolder(project, target);
  }

  /** The folders of a walk. Of very many names only the folders are kept, looked for side by side; undefined when there is no time for all. */
  private async realFolders(walk: FolderWalk, from: readonly string[]): Promise<FolderWalk["folders"] | undefined> {
    if (walk.folders.length <= MANY_NAMES) return walk.folders;
    const placesOf = ({ name, from: moved = "" }: FolderWalk["folders"][number]): string[] => (patternFolder(name) === undefined ? from.map((folder) => path.resolve(folder, withHomeFolder(moved, this.policy.env), withHomeFolder(name, this.policy.env))) : []);
    const there = await this.timed((until) => foldersAmong([...new Set(walk.folders.flatMap(placesOf))], until, this.paths.realPath));
    return there === undefined ? undefined : walk.folders.filter((entry) => { const places = placesOf(entry); return places.length === 0 || places.some((place) => there.has(place)); });
  }

  /** Runs a look at the disk within {@link FOLDER_LINKS_MS} for all readings of the line together. */
  private async timed<T>(look: (until: number) => Promise<T>): Promise<T> {
    const looks = this.looks(), began = performance.now();
    try { return await look(began + looks.left); } finally { looks.left -= performance.now() - began; }
  }
  private looks(): { left: number; readonly found: Map<string, FolderLinks> } {
    let looks = linkLooks.get(this.reads);
    if (looks === undefined) linkLooks.set(this.reads, (looks = { left: FOLDER_LINKS_MS, found: new Map() }));
    return looks;
  }

  /** The links of one walk, looked for once in all readings of a line, which have {@link FOLDER_LINKS_MS} for it together. */
  private async linksBelow(key: string, root: string, way: Parameters<typeof linksBelowFolder>[1]): Promise<FolderLinks> {
    const known = this.looks().found.get(key);
    if (known !== undefined) return known;
    const found = await this.timed((until) => linksBelowFolder(root, way, until, this.policy.signal));
    this.looks().found.set(key, found);
    return found;
  }

  /** The programs the line starts, for Windows: they read their words by rules of their own there. */
  private readonly startedOnWindows: (readonly (string | undefined)[])[] = [];
  /** `found` with what those programs open. `argv`: the command itself. */
  async withWindowsPrograms(found: ShellLineVerdict, argv: readonly string[]): Promise<ShellLineVerdict> {
    if (!this.paths.onWindows || found.protectedPath !== undefined) return found;
    const isDirect = !found.shellLine || isPowerShell(shellProgramName(argv[0] ?? ""));
    // `2>&1` and `>/dev/null` hand nothing on.
    const isHandedOn = !isDirect && /[|>`]|\$\(|<\(/.test(argv.join(" ").replace(/\d*>&\d|\d*>+\s*\/dev\/null/g, ""));
    const started = await this.paths.readWindowsPrograms(isDirect ? [argv, ...this.startedOnWindows] : this.startedOnWindows, isDirect, isHandedOn);
    for (const { words, folders } of started) this.noteWalk(words, false, folders);
    const { protectedPath, unresolved } = this.verdict(found.shellLine === true, [], [], []);
    return { ...found, unresolved, ...(protectedPath !== undefined ? { protectedPath } : {}) };
  }

  /**
   * A direct argv (no shell): its words reach the program as given, so {@link plainWord} reads each as a whole. LocalSandbox's
   * own scan also looks for paths of the workspace in every piece of a word; a sandbox elsewhere has no such scan.
   * The program is looked through wrappers here, so `env rm f` and `find . -delete` are the `rm` they run.
   */
  async argvCommand(fields: readonly ShellFieldInfo[], stdin?: string): Promise<{ readonly mentions: ReadonlyMap<number, ShellMention>; readonly reads: ReadonlySet<number>; readonly passed: ReadonlySet<number> }> {
    // That scan resolves from the starting directory only; a program that moves first (`tar -C DIR`) is checked here.
    const git = readsGitObjects(fields.map((field) => field.literal)); // `git show REV:FILE` reads from the top of the repository
    const moved = await this.paths.enterCommand(fields);
    const words = fields.map((field) => field.literal);
    const mentions = mentionedWords(words, { shown: true, listed: true }), reads = readWords(words, { shown: true }), changes = changesFiles(words, reads);
    this.instead = insteadOfReading(words);
    const patterns = patternUse(words);
    const excluded = exclusionOperands(fields);
    const isExcluded = (index: number): boolean => excluded.has(fields[index]!);
    const plain = plainWords(words, isExcluded);
    const passed = wordsPassedOver(words, mentions, { shown: true }, isExcluded);
    this.paths.allowWords(words);
    const started = startedFile(words), keys = this.policy.elsewhere === true ? undefined : keyFiles(words);
    for (const [index, given] of fields.entries()) {
      const starts = index === started, field = this.withHome(given);
      if (passed.has(index)) continue;
      const mention = mentions.get(index);
      const known = moved || (mention !== undefined && mention !== "text") || (git && field.literal?.includes(":") === true);
      // The sandbox's scan refuses every other word that names a protected path, but for one that may be read: that is asked about.
      if (known || this.policy.mayRead !== undefined) await this.checkPath(field, { git, mention, patterns: patterns(index), reads: reads.has(index), changes, readableOnly: !known, starts });
      if (!changes && mention === undefined) await this.checkCode(field);
      if (!known && mention === undefined) {
        await this.plainWord(field, { starts, signsIn: keys?.has(index) === true, excluded: this.policy.elsewhere !== true && excluded.has(field), git, patterns: patterns(index) === "yes" ? "yes" : "no", reads: reads.has(index), changes, inside: !isLongerText(field.literal) || plain.code.has(index) ? "all" : plain.agent ? "none" : "paths" }, plain.detached.has(index));
      }
    }
    this.namesGoOn = false; // what it prints is shown
    await checkShellPrograms(this, fields, 0, stdin);
    this.paths.leaveCommand();
    return { mentions, reads, passed };
  }

  /**
   * One word of a direct argv. It counts as in a shell line, but in a longer text that is no code only what is written like a
   * path beside a quote, and nothing in the task of an agent. What to do instead is said where no other scan reads the word.
   */
  private async plainWord(field: ShellFieldInfo, options: PathCheckOptions, detached: boolean): Promise<void> {
    if (this.paths.hit !== undefined) return;
    await this.checkPath(field, options);
    const found = this.foundToChange();
    if (found === undefined || this.policy.elsewhere !== true) return;
    this.instead ??= detached ? GLUE_IT : options.inside === "paths" && found.inWord === true ? UNQUOTE_IT : TAKE_IT_OUT;
  }

  /** A leading `~` names the home folder on Windows: the programs of Git for Windows read it so when no shell started them. */
  private withHome(field: ShellFieldInfo): ShellFieldInfo {
    const rest = process.platform === "win32" && this.policy.elsewhere !== true ? /^~((?:[\\/].*)?)$/s.exec(field.literal ?? "")?.[1] : undefined;
    const value = (name: string): string | undefined => Object.entries(this.policy.env).find(([key, given]) => key.toUpperCase() === name && given)?.[1];
    const home = rest === undefined ? undefined : value("HOME") ?? value("USERPROFILE");
    return home === undefined ? field : literalShellField(`${home}${rest}`);
  }

  /** The path that was found, unless this command may read it. */
  private foundToChange(): ShellPathTracker["hit"] {
    const { hit } = this.paths;
    return hit?.readable === true ? undefined : hit;
  }

  verdict(shellLine: boolean, unmentioned: readonly string[], unread: readonly string[], notPassedOver: readonly string[]): ShellLineVerdict {
    const instead = this.paths.hit?.widened === true ? INSTEAD_OF_BRACKETS : this.instead;
    return {
      ...(this.denied !== undefined ? { denied: this.denied } : {}),
      ...(this.paths.hit !== undefined ? { protectedPath: this.paths.hit } : {}),
      ...(instead !== undefined ? { instead } : {}),
      // Code the guard cannot see outranks a path it cannot see: the first entry is the one a gate shows.
      unresolved: [...this.unresolved.values()].sort((a, b) => Number(a.factor !== "unresolvable_shell_construct") - Number(b.factor !== "unresolvable_shell_construct")),
      unmentioned,
      unread,
      notPassedOver,
      ...(this.changesNothing ? { onlyReads: true } : {}),
      shellLine
    };
  }

  /** The verdict of a line the walk left before its end: what it found until then counts, and nothing vouches for the rest. */
  unfinished(argv: readonly string[], refusal: string, programs = UNFOLLOWED_PROGRAMS): ShellLineVerdict {
    this.program(programs, true);
    this.unresolve("unresolvable_shell_construct", NOT_READ_TO_ITS_END);
    const { unresolved, ...found } = this.verdict(true, argv, argv, argv);
    return {
      ...found,
      unresolved: [{ factor: "unresolvable_shell_construct", detail: NOT_READ_TO_ITS_END }, ...unresolved.filter((entry) => entry.detail !== NOT_READ_TO_ITS_END)],
      unfinished: refusal
    };
  }
  /** Counts what the second reading of a line does, and stops it at its bound. One with other ends of the here-documents has none: only it finds what they hide. */
  private spendAgain(cost: number): void {
    if ((this.inScript || (this.simple !== false && this.end === undefined)) && (this.readingCost += cost) > MAX_READING_COST / 2) throw new ReadingStopped();
  }
  /** Analyse a command line bash will evaluate, with `$0…` from `positional` (if static). */
  async line(text: string, positional: readonly string[] | undefined): Promise<void> {
    if (this.depth > MAX_DEPTH) { this.uncertain = true; this.unresolve("unresolvable_shell_construct", "command lines nested too deeply"); return; }
    this.spendAgain(text.length * SECOND_READING_COST.sign);
    const lexed = lexShellLine(text, this.plainSh, this.simple, this.end, this.search);
    if (lexed.early) this.early = true;
    this.differs ||= lexed.differs;
    this.partly ||= READS_PARTLY.test(text);
    this.notFollowed ||= lexed.anomalies.includes(NOT_FOLLOWED);
    if (lexed.unread) this.notRead(lexed.anomalies.some((anomaly) => anomaly.startsWith(TOO_DEEP)) ? NESTED_TOO_DEEPLY : ENDS_NOT_CERTAIN);
    const onlyInPlainSh = this.plainSh && lexed.anomalies.length > 0 && lexShellLine(text, false, false, undefined, this.search).anomalies.length === 0;
    const doubts = onlyInPlainSh ? lexed.anomalies.filter((anomaly) => !anomaly.startsWith("unterminated ")) : lexed.anomalies, doubt = doubts[0];
    // Where such a text ends in an open quote, no shell runs what stands behind it.
    this.uncertain ||= doubts.some((anomaly) => anomaly !== SUBSTITUTION_AS_FILE && !(this.isTried && UNPARSED.test(anomaly)));
    if (!this.inScript && lexed.anomalies.includes(SUBSTITUTION_AS_FILE)) this.withFiles.push(text);
    if (doubt !== undefined) this.unresolve("unresolvable_shell_construct", `the line cannot be read with certainty (${doubt})`);
    // A quote or a bracket that only a plain `sh` finds without an end: it says so and has run no more than the lines before it.
    const cut = onlyInPlainSh && doubt === undefined && lexed.anomalies.some((anomaly) => UNPARSED.test(anomaly));
    const tokens = cut ? lexed.tokens.slice(0, lexed.tokens.map((token) => token.kind === "op" && token.op === "\n").lastIndexOf(true) + 1) : lexed.tokens;
    if (lexed.anomalies.includes(TOO_MANY_WAYS)) this.deny("a command line", TOO_MANY_WAYS);
    const names = withJoinedLines(text);
    if (CODE_VARIABLE_MENTION.test(names)) this.unresolve("unresolvable_shell_construct", "sets a variable bash or the loader runs as code");
    if (LAUNCHER_VARIABLE_ASSIGNMENT.test(names)) this.unresolve("unresolvable_shell_construct", "sets a variable naming a program git, an editor or a pager starts");
    if (/\b(?:shopt|GLOBIGNORE)\b/.test(names)) this.paths.globRelaxed = true;
    if (this.depth === 0 && this.isPlainShell && lexed.anomalies.length === 0 && !/[`]|[$<>]\(/.test(names) && !this.matches(MAY_RENAME)) {
      const events = parseShellEvents(tokens, this.plainSh);
      this.changesNothing = events.length > 0 && events.every((event) => event.kind !== "command" || (event.words.length > 0 && event.assignments.length === 0 && onlyReads(event.words.map(writtenText)))) && this.functionNames().size === 0;
    }
    if (this.depth === 0 && lexed.anomalies.length === 0) { this.spans ??= lexed.spans; this.innerSpans ??= lexed.innerSpans; if (this.hasComments && !this.namesLastWord()) this.passedOver.push(...lexed.comments); }
    this.mayReadBack ||= /[`]|[$<>]\(/.test(names) || parseShellEvents(tokens, this.plainSh).some((event) => event.kind === "command" && !event.array && event.words.length > 0 && !takesNoNames(event.words.map(writtenText)));
    this.readTokens.push(tokens);
    this.followPipes(tokens);
    collectShellVariableFacts(tokens, this.policy.env, this.functionNames().size > 0, this.facts, this.inScript);
    this.mayLackWords ||= !this.isBash && BASH_WORDS.test(names.replace(/["'\\]/g, ""));
    if (/\bfailglob\b/.test(names)) this.facts.doubtful.add("*"); // a command may not run
    for (const [, name] of text.matchAll(/\{([A-Za-z_]\w*)\}[<>]/g)) this.facts.doubtful.add(name!); // `{name}>file` sets it to a number
    // `$1…` keep their values in a line without `set` and `shift`. Either may be written in parts, as in `s''et`; see `program` too.
    const keeps = ![text, names.replace(/['"\\]/g, "")].some((written) => /\b(?:shift|set)\b/.test(written));
    const outer = this.keepsParameters;
    this.keepsParameters = keeps;
    try {
      await this.tokens(tokens, { positional: keeps ? positional : undefined });
    } finally {
      this.keepsParameters = outer;
    }
  }

  private async tokens(tokens: readonly ShellToken[], frame: Frame): Promise<void> {
    const marks = this.unsure.length;
    const loops = new Map<string, readonly [before: Held, mayBeEmpty: boolean]>();
    try {
      const steps = parseShellSteps(this.inScript ? withFilesOfRedirects(tokens) : tokens, this.plainSh);
      for (const step of steps) {
        if (this.denied !== undefined) return;
        this.spendAgain(SECOND_READING_COST.command);
        if (step.kind === "mark") this.unsure.push(new Map());
        else if (step.kind === "join") for (const [name, before] of this.unsure.pop() ?? []) this.mayHoldAgain(name, before);
        else if (step.kind === "done") {
          const [before, mayBeEmpty] = loops.get(step.name) ?? [undefined, false];
          if (before !== undefined && (mayBeEmpty || !step.certain || step.background === true || this.depth > this.ownDepth || this.subDepth > 0)) this.mayHoldAgain(step.name, before);
        } else if (step.kind === "for") {
          const before = this.held(step.name);
          this.remember(step.name);
          this.doubtful.delete(step.name); // the body runs only with a value of the list
          this.loopMayBeEmpty = step.select === true;
          this.loopIsShown = this.onlyShown(step.name, steps);
          await this.event(step, frame);
          if (step.select === true) this.setLoop(step.name, [""]);
          loops.set(step.name, [before, this.loopMayBeEmpty]);
        } else await this.event(step, frame);
      }
    } finally {
      this.unsure.length = marks;
    }
  }

  /** Whether the line has the variable of a `for` only in the text of an `echo` or `printf` that is shown: then the loop opens none of its words. */
  private onlyShown(name: string, steps: readonly ShellStep[]): boolean {
    if (this.depth > 0 || this.subDepth > 0 || this.piped || this.written.length > 0 || this.mayReadBack || this.renamed || this.functionNames().size > 0 || this.namesLastWord() || this.matches(MAY_RENAME)) return false;
    if ((this.loopsLookedThrough += 1) > MAX_SHOWN_LOOPS) return false;
    let uses = 1; // behind the `for`
    for (const step of steps) {
      const [program, first] = step.kind === "command" ? step.words : [];
      const text = program === undefined ? undefined : plainText(program);
      if (step.kind !== "command" || !(text === "echo" || (text === "printf" && first !== undefined && writtenText(first)?.startsWith("-") === false))) continue;
      uses += step.words.flatMap((word) => word.parts).filter((part) => part.kind === "param" && part.name === name).length;
    }
    return [...this.rawAll.matchAll(new RegExp(`(?<![\\w-])${name}(?!\\w)`, "g"))].length === uses;
  }

  /** An `echo` or `printf` whose text goes to the output of the line and nowhere else: what a variable in it holds changes nothing. */
  private onlyPrints(event: ShellEvent): boolean {
    if (event.kind !== "command" || !event.certain || this.depth > 0 || this.subDepth > 0 || event.assignments.length > 0 || event.redirects.length > 0) return false;
    const [program, first] = event.words.map((word) => plainText(word));
    if (program !== "echo" && !(program === "printf" && first !== undefined && !first.startsWith("-"))) return false;
    return event.words.every((word) => word.parts.every((part) => part.kind === "text" || part.kind === "param"))
      && this.functionNames().size === 0 && !this.matches(OUTPUT_READ_AGAIN);
  }

  /** What a variable holds at this point; what the environment gives it when the line has not set it. */
  private held(name: string): Held {
    if (this.values.has(name)) return { values: this.values.get(name), sure: !this.doubtful.has(name) };
    const values = this.initialValues(name);
    const unset = values === undefined && !this.untracked(name) && this.policy.env[name] === undefined && !SET_BY_THE_SHELL.has(name);
    return { values, sure: !this.doubtful.has(name), unset };
  }

  /** What changed `name` may not have run: from here on it may also hold what it held before. */
  private mayHoldAgain(name: string, before: Held): void {
    const values = this.values.get(name);
    const earlier = before.unset === true ? [""] : before.values;
    if (values !== undefined && earlier !== undefined) {
      const known = new Set(values);
      const added = new Set(earlier.filter((value) => !known.has(value)));
      if (added.size > 0) this.setValues(name, [...added, ...values]);
      this.earlier.set(name, added);
    }
    if (earlier === undefined || !before.sure || (before.unset === true && !this.readsNoProfile)) this.doubtful.add(name);
  }

  /** Before `name` changes: what it holds, for each part of the line that may not have run. */
  private remember(name: string): void {
    for (const changed of this.unsure) if (!changed.has(name)) changed.set(name, this.held(name));
  }

  private setValues(name: string, values: readonly string[] | undefined): void {
    this.remember(name);
    this.values.set(name, values !== undefined && values.length <= MAX_LOOP_BINDINGS ? values : undefined);
  }
  /**
   * One event, once per value of each loop variable it uses (`for f in *.log; do rm "$f"; done` is
   * checked for every file the glob names), up to {@link MAX_LOOP_BINDINGS} combinations; past that the
   * variables stay unknown.
   */
  private async event(event: ShellEvent, frame: Frame): Promise<void> {
    const read = [...new Set(variablesRead(event))];
    const doubted = read.some((name) => this.doubtful.has(name) || this.facts.doubtful.has(name) || this.facts.doubtful.has("*"));
    if ((doubted && !this.onlyPrints(event)) || (event.kind === "command" && readsItsOwnAssignment(event))) {
      this.unresolve("unresolvable_shell_construct", "a variable that may not hold what the line sets it to");
    }
    const names = read.filter((name) => this.values.get(name) !== undefined && !this.untracked(name));
    let combos: Array<ReadonlyArray<readonly [string, string]>> = [[]];
    for (const name of names) {
      combos = combos.flatMap((combo) => this.values.get(name)!.map((value) => [...combo, [name, value] as const]));
      if (combos.length > MAX_LOOP_BINDINGS) { combos = [[]]; break; }
    }
    // What the event assigns, over every combination: a value per combination (undefined: not literal).
    const assigned = new Map<string, Set<string> | undefined>();
    for (const combo of combos) {
      if (this.denied !== undefined) return;
      combo.forEach(([name, value]) => this.binding.set(name, value));
      try {
        for (const [name, value] of await this.eventOnce(event, frame, combos.length === 1)) {
          const seen = assigned.has(name) ? assigned.get(name) : new Set<string>();
          assigned.set(name, value === undefined || seen === undefined ? undefined : seen.add(value));
        }
      } finally {
        combo.forEach(([name]) => this.binding.delete(name));
      }
    }
    if (event.kind !== "command") return;
    // In a list that ends with `&`, or with a file that can not be opened, it does not set them here. Only bash does set `x=1 <file`, which has no command.
    const mayNotSet = event.background === true || this.mayLackWords || ((event.words.length > 0 || !this.isBash) && event.redirects.some(mayNotOpen))
      || (!this.isBash && event.words.some((word) => /^(?:declare|typeset|builtin|time)$/.test(plainText(word) ?? ""))); // a builtin another shell may not have
    this.bind(assigned, event.certain && this.depth === this.ownDepth && this.subDepth === 0, mayNotSet);
  }
  /**
   * Bind what a command assigned, from here on: a literal `x=5` / `export X=…` value REPLACES the
   * previous values when the command certainly runs, in order, in this shell (`certain`), and joins
   * them otherwise (`true && x=5`, a subshell, a pipeline, a nested line). Untrackable assignments are
   * unknown for the whole line already (`shell-line-variables.ts`).
   */
  private bind(assigned: ReadonlyMap<string, ReadonlySet<string> | undefined>, certain: boolean, mayNotSet: boolean): void {
    for (const [name, literals] of assigned) {
      const before = this.held(name);
      const previous = certain ? [] : before.values;
      this.setValues(name, literals === undefined || previous === undefined ? undefined : [...new Set([...previous, ...literals])]);
      if (certain) this.doubtful.delete(name);
      if (certain && (mayNotSet || this.facts.doubtful.has(name) || this.facts.doubtful.has("*"))) this.mayHoldAgain(name, before);
    }
  }

  /**
   * One event with the current bindings; returns what it assigns (name, literal value or undefined). `single`: the
   * event is read with one binding only, so its words have one value each.
   */
  private async eventOnce(event: ShellEvent, frame: Frame, single = false): Promise<Array<readonly [string, string | undefined]>> {
    const nested: (readonly ShellToken[])[] = [];
    const scope = this.scope(frame, nested);
    if (event.kind === "for") {
      await this.loop(event.name, event.words, frame, scope, nested);
      return [];
    }
    if (event.kind === "arith") {
      if (arithmeticHasSideEffects(event.body)) this.unresolve("unresolvable_shell_construct", "arithmetic with side effects");
      for (const body of event.nested) await this.body(body, frame);
      return [];
    }
    if (event.kind === "data" || event.kind === "pattern") {
      event.words.forEach((word) => this.inspectQuoted(word));
      // `[[ a -eq b ]]`, `[[ -v name ]]`: bash evaluates the operands as arithmetic or a subscript, which runs `$(…)`, whatever
      // the line's layout. Reported to an allowlist only (a denylist or approval sandbox lets the usual tests through).
      if (event.kind === "data" && event.cond === true && event.words.some((word) => COND_EVALUATING_OPERATOR.test(plainText(word) ?? ""))) {
        this.policy.onUnresolvableConstruct?.("`[[ ]]` with -eq, -ne, -lt, -le, -gt, -ge, -v or -R evaluates its operands as arithmetic or a subscript, which runs code");
      }
      const fields = event.words.flatMap((word) => this.fieldsOf(word, scope));
      for (const body of nested) await this.body(body, frame);
      // `[[ -f FILE ]]` opens nothing.
      const isTest = event.kind === "data" && event.cond === true;
      const passedOver = isTest && !this.namesLastWord();
      if (event.kind === "data") for (const field of fields) await this.checkPath(field, { mention: isTest ? "asks" : undefined, reads: isTest, passedOver });
      if (isTest) this.markMentioned(event.words, event.words.map(() => []), new Set());
      if (passedOver) this.markPassedOver(event.words, event.words.map(() => []), new Set());
      return [];
    }
    const pathFields: ShellFieldInfo[] = [];
    /** What the command gives `PATH`. */
    const searched: string[] = [];
    const assigned = new Map<ShellWord, ShellFieldInfo>();
    for (const assignment of event.assignments) {
      this.inspectQuoted(assignment);
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(leadingText(assignment))?.[0] ?? "";
      if (CODE_VARIABLES.test(name)) this.unresolve("unresolvable_shell_construct", `${name} is run by bash as code`);
      if (name === "GLOBIGNORE") this.paths.globRelaxed = true;
      const value = expandShellWord(assignment, scope, true).map(shellFieldInfo);
      if (value[0] !== undefined) assigned.set(assignment, value[0]);
      if (this.policy.unknownAs === "set" && event.words.length === 0 && value[0]?.literal !== undefined && /^\w+=/.test(leadingText(assignment))) this.lastSet.set(name, value[0].literal);
      pathFields.push(...value);
      if (name === "PATH" && value[0]?.literal !== undefined) searched.push(value[0].literal);
      await checkLauncherAssignment(this, name, value[0]?.literal); // `GIT_PAGER='rm f' git log`
    }
    event.words.forEach((word) => this.inspectQuoted(word));
    const expanded = event.words.map((word) => this.fieldsOf(word, scope));
    const fields = expanded.flat();
    const excluded = exclusionOperands(fields);
    const opened: ShellFieldInfo[] = [];
    const redirected: (readonly [ShellRedirect, readonly ShellFieldInfo[]])[] = [];
    let stdin: string | undefined;
    for (const redirect of event.redirects) {
      // In a script that is filled in, the word that ends a here-document is too: where that ends is not known.
      this.uncertain ||= /^<<-?$/.test(redirect.op) && redirect.target?.parts.every((part) => part.kind === "text") === false;
      if (redirect.heredoc !== undefined) {
        if (this.policy.unknownAs !== undefined) {
          const parts = redirect.heredoc.map((part) => ({ ...part, quoted: true }));
          stdin = expandShellWord({ kind: "word", parts }, scope).map((field) => shellFieldInfo(field).literal ?? "").join(" ");
          continue;
        }
        const texts: string[] = [];
        for (const part of redirect.heredoc) {
          if (part.kind === "text") texts.push(part.text);
          else if (part.kind === "command-sub" || part.kind === "process-sub") { nested.push(part.body); this.unresolve("unresolvable_shell_construct", "command substitution"); }
          else if (part.kind === "complex-param" || part.kind === "arith") nested.push(...part.nested);
        }
        stdin = texts.join("");
        continue;
      }
      if (redirect.target === undefined) continue;
      this.inspectQuoted(redirect.target);
      const targets = expandShellWord(redirect.target, scope).map(shellFieldInfo);
      if (redirect.op === "<<<") { stdin = targets.map((target) => target.literal ?? "").join(" "); continue; }
      if ((redirect.op === "<&" || redirect.op === ">&") && targets.every((target) => /^(?:\d+-?|-)$/.test(target.literal ?? "x"))) continue;
      opened.push(...targets);
      redirected.push([redirect, targets]);
    }
    for (const body of nested) await this.body(body, frame);
    await this.paths.enterCommand(fields);
    for (const field of pathFields) await this.checkPath(field);
    if (this.policy.namesOnly === true) {
      // `export PATH=…` and `env PATH=…` have it as a word. A program is looked for in each folder, so each is a place of its own.
      for (const { literal } of fields) if (literal?.startsWith("PATH=") === true) searched.push(literal.slice(5));
      for (const folder of searched.flatMap(foldersOfSearchPath)) await this.checkPath(literalShellField(folder), { opened: true, inside: "none" });
    }
    const git = readsGitObjects(fields.map((field) => field.literal));
    // Behind a pipe its files are known already; with a here-document it stands by itself.
    if (fields[0]?.literal === "tee") for (const { literal } of fields.slice(1)) if (literal?.startsWith("-") !== true && !this.written.includes(literal)) this.written.push(literal);
    const output = this.output(fields, event.certain, opened);
    const words = fields.map((field) => field.literal);
    const mentions = output === undefined ? new Map<number, ShellMention>() : mentionedWords(words, output);
    const patterns = output === undefined ? (): PatternUse => "yes" : patternUse(words);
    const messages = output === undefined ? new Set<number>() : messageWords(words);
    const reads = output === undefined ? new Set<number>() : readWords(words, output);
    const changes = (output === undefined && this.mayBeRenamed(words)) || changesFiles(words, reads, this.matches(CHANGES_NAMES));
    const refused = this.paths.hit !== undefined, started = output === undefined ? undefined : startedFile(words);
    // `$_` hands the last word of a command on, and what a variable in front sets may change how a program reads its options.
    const passed = output === undefined || this.namesLastWord() || event.assignments.length > 0 || this.optionsMayDiffer() ? new Set<number>() : wordsPassedOver(words, mentions, { shown: output.shown, reused: messages.size > 0 ? this.messageMayComeBack() : this.mayBeReadBack(event.certain, opened) }, (index) => excluded.has(fields[index]!));
    // Where only places count, one that is listed is one of them, and so is the folder whose names a pattern prints.
    if (this.policy.namesOnly === true) for (const index of passed) if (mentions.has(index)) await this.checkPath(fields[index]!, { opened: true, inside: "none", asWritten: mentions.get(index) === "names" ? "all" : "folder" });
    for (const [index, field] of fields.entries()) await this.checkPath(field, { passedOver: passed.has(index), excluded: excluded.has(field), starts: index === started, git, mention: mentions.get(index), patterns: patterns(index), reopens: mentions.get(index) === "writes" && this.namesOpenFile(), reads: reads.has(index), changes });
    if (!changes && reads.size === 0) for (const [index, field] of fields.entries()) if (mentions.get(index) === undefined && !passed.has(index)) await this.checkCode(field);
    for (const [index, mention] of mentions) {
      const text = fields[index]!.literal ?? "";
      if ((mention === "asks" || mention === "names") && !passed.has(index) && /\s/.test(text)) for (const part of text.split(/\s+/)) await this.checkPath(literalShellField(part), { mention, inText: messages.has(index) });
    }
    // `printf` and `echo -e` print more names than words: a sign such as `\n`, or a `%s`, ends one and begins the next.
    if (words.slice(0, 3).some((word) => PRINTS.test(word ?? ""))) for (const [index, { literal = "" }] of fields.entries()) {
      const mention = mentions.get(index), names = new Set(literal.split(PRINTED_BREAK));
      if (names.size > 1 && mention !== "text" && !passed.has(index)) for (const name of names) await this.checkPath(literalShellField(name), { mention, inText: messages.has(index) });
    }
    this.markMentioned(event.words, expanded, new Set([...mentions.keys(), ...passed].map((index) => fields[index]!)));
    this.markPassedOver(event.words, expanded, new Set([...passed].map((index) => fields[index]!)));
    this.markRead(event.words, expanded, new Set([...reads].map((index) => fields[index]!)));
    for (const [redirect, targets] of redirected) {
      const mention = output !== undefined && />/.test(redirect.op) && !/[<]/.test(redirect.op) ? "writes" : undefined;
      const read = output !== undefined && redirect.op === "<";
      if (read) this.markRead([redirect.target!], [targets], new Set(targets));
      for (const field of targets) await this.checkPath(field, { opened: true, reads: read, changes: !read, mention, reopens: mention !== undefined && this.namesOpenFile() });
      if (mention !== undefined) this.markMentioned([redirect.target!], [targets], new Set(targets));
    }
    if (!refused && this.paths.hit !== undefined) this.instead = insteadOfReading(fields.map((field) => field.literal)) ?? (this.paths.hit.byPattern === true ? insteadOfPattern(this.paths.hit.matched) : undefined);
    this.paths.leaveCommand();
    const effectiveStdin = stdin ?? ownField(this.policy, "stdin");
    const outer = this.gitIsCommand;
    this.gitIsCommand = this.depth === 0 && this.subDepth === 0 && path.basename(fields[0]?.literal ?? "") === "git";
    const reported = this.reports;
    this.namesGoOn = output === undefined || !output.listed;
    try {
      await checkShellPrograms(this, fields, 0, effectiveStdin, false, false, onlyIgnoresSignals(event.words));
      // `time -f %e CMD`: Bash looks for a program `-f`, but after a `|`, in its POSIX mode and in another shell the program `time` runs CMD.
      if (event.timed === true && fields[0]?.literal?.startsWith("-") === true) await checkShellPrograms(this, [literalShellField("time"), ...fields], 0, effectiveStdin);
    } finally {
      this.gitIsCommand = outer;
    }
    if (output !== undefined && this.reports === reported) await this.inputText(event.redirects, mentionOfInput(words, output));
    const home = this.param("HOME", { positional: undefined });
    // Only a `cd` that certainly runs here, as bash's own builtin, says where the shell is (`shell-line-paths.ts`).
    const plain = single && event.certain && event.background !== true && this.depth === 0 && this.subDepth === 0 && event.assignments.length === 0 && event.redirects.length === 0
      && this.functionNames().size === 0 && !this.matches(RENAMES);
    await this.paths.trackCd(fields, home.kind === "text" ? home.text : undefined, this.matches(NAMES_CDPATH), plain);
    const out: Array<readonly [string, string | undefined]> = [];
    for (const target of assignmentTargets(event, this.functionNames().size > 0).targets) {
      if (!target.trackable || target.word === undefined || this.untracked(target.name)) continue;
      out.push([target.name, (assigned.get(target.word) ?? expandShellWord(target.word, scope, true).map(shellFieldInfo)[0])?.literal]);
    }
    return out;
  }

  /** Whether the line names an open file: `/dev/fd/3` reads a file that is open for writing. Looked up once for each text. */
  private namesOpenFile(): boolean {
    if (this.openFileFor !== this.rawAll) {
      this.openFileFor = this.rawAll;
      const joined = this.joinedAll();
      this.openFile ||= this.outside?.namesOpenFile() === true || regExpTest(/\/(?:dev|proc)\b(?!\/null\b)/, joined.slice(this.openFileUpTo).replace(/['"\\]/g, ""));
      this.openFileUpTo = joined.length;
    }
    return this.openFile;
  }

  /** A variable's possible values before the line assigns it: its environment value, if it has one. */
  private initialValues(name: string): readonly string[] | undefined {
    const value = this.known(name, { positional: undefined });
    return value.kind === "text" ? [value.text] : undefined;
  }

  /** Walk command-bearing zsh syntax that the bash-shaped lexer cannot expose as a command word. */
  async zshOnlyConstructs(text: string): Promise<void> {
    for (const construct of zshOnlyConstructs(text)) {
      this.unresolve("unresolvable_shell_construct", construct.detail);
      if (construct.body !== undefined && !this.isDenied()) {
        await this.line(construct.body, undefined);
        if (!this.isDenied()) await this.zshOnlyConstructs(construct.body);
      }
    }
  }

  /**
   * A zsh line this walk cannot read the way zsh does: a denied program named anywhere in it is refused
   * (`ls *(e[rm f])`, `noglob rm f`, `=rm f`, `repeat 2 rm f`), however zsh would reach it.
   */
  zshDeniedNames(text: string): void {
    for (const name of zshProgramCandidates(text)) {
      if (this.denied !== undefined) return;
      // `zf_rm`, `zf_mv`, … are zsh/files builtins doing what the program after `zf_` does.
      const program = this.policy.deniedProgram(name) ? name : name.startsWith("zf_") && this.policy.deniedProgram(name.slice(3)) ? name.slice(3) : undefined;
      if (program !== undefined) this.deny(program, "named in zsh syntax the guard cannot read");
    }
  }

  /** A substitution body (`$(…)`, `<(…)`, inside `${…}` or `$((…))`): a subshell, walked in place. */
  private async body(tokens: readonly ShellToken[], frame: Frame): Promise<void> {
    this.subDepth += 1;
    try {
      await this.tokens(tokens, frame);
    } finally {
      this.subDepth -= 1;
    }
  }

  /** Record the values a `for` variable takes: literal words, and globs expanded as bash would. */
  private async loop(name: string, words: readonly ShellWord[] | undefined, frame: Frame, scope: ShellExpansionScope, nested: (readonly ShellToken[])[]): Promise<void> {
    if (words === undefined) {
      const given = frame.positional?.slice(1);
      this.loopMayBeEmpty ||= given === undefined || given.length === 0;
      this.setLoop(name, given);
      return;
    }
    words.forEach((word) => this.inspectQuoted(word));
    const expanded = words.map((word) => this.fieldsOf(word, scope));
    const fields = expanded.flat();
    const passedOver = this.loopIsShown;
    for (const body of nested) await this.body(body, frame);
    for (const field of fields) await this.checkPath(field, passedOver && this.policy.namesOnly === true ? { asWritten: "folder" } : { passedOver });
    if (passedOver) this.markPassedOver(words, expanded, new Set(fields));
    let values: string[] | undefined = [];
    for (const field of fields) {
      const found = await this.paths.loopValues(field);
      if (found === undefined) { values = undefined; break; }
      values.push(...found);
    }
    // with `nullglob` a pattern that matches nothing is no word
    this.loopMayBeEmpty ||= values?.length === 0 || (this.paths.globRelaxed && fields.every((field) => field.literal === undefined));
    this.setLoop(name, values);
  }

  private setLoop(name: string, values: readonly string[] | undefined): void {
    const earlier = this.earlier.get(name);
    const previous = earlier === undefined ? this.values.get(name) : this.values.get(name)?.filter((value) => !earlier.has(value));
    this.earlier.delete(name);
    const merged = this.values.has(name) ? (previous !== undefined && values !== undefined ? [...new Set([...previous, ...values])] : undefined) : values;
    this.setValues(name, merged);
  }
  /** What a `${X:=word}` set, where {@link ShellLineReadingPolicy.unknownAs} is given. */
  private readonly setByWord = new Map<string, string>();
  /** The last text that the line set a variable to, also where that is not followed (in a function): it counts where {@link UnknownAs} is `set`. */
  private readonly lastSet = new Map<string, string>();
  /** {@link param} for {@link ShellLineReadingPolicy.unknownAs}: a `"$@"` without a word is no word, every other value is empty. */
  private known(name: string, frame: Frame): ShellParamValue {
    const value = this.param(name, frame);
    if ((value.kind !== "unknown" && name !== "!") || this.policy.unknownAs === undefined) return value; // `$!` is empty before a first `&`
    return name === "@" ? { kind: "fields", fields: [] } : { kind: "text", text: this.setByWord.get(name) ?? this.lastSet.get(name) ?? "" };
  }
  /** The line sets `name`, a call of a function of the line does (`$1`), or it is one of {@link ShellLineReadingPolicy.given}. */
  private isGiven(name: string): boolean {
    return this.values.has(name) || this.untracked(name) || this.policy.given?.has(name) === true || (/^[0-9@*]/.test(name) && this.functionNames().size > 0);
  }
  private scope(frame: Frame, nested: (readonly ShellToken[])[]): ShellExpansionScope {
    const { unknownAs } = this.policy;
    const spend = (cost: number): void => {
      this.readingCost += cost;
      if (this.readingCost > MAX_READING_COST) throw new ReadingStopped();
    };
    return {
      spend,
      param: (name) => {
        const value = this.known(name, frame);
        spend(charactersIn(value));
        return value;
      },
      nested: (body) => { nested.push(body); },
      unresolved: (factor, detail) => this.unresolve(factor, detail),
      ifsMayChange: unknownAs === undefined && this.matches(NAMES_IFS),
      ...(unknownAs === undefined ? {} : { unknownAs, search: this.search, isGiven: (name: string) => this.isGiven(name), sets: (name: string, text: string) => { this.setByWord.set(name, text); } })
    };
  }

  /** A word's fields. A word with nothing to fill in reads the same each time around a loop, so it is read once. */
  private fieldsOf(word: ShellWord, scope: ShellExpansionScope): readonly ShellFieldInfo[] {
    const known = this.literalFields.get(word);
    if (known !== undefined) {
      scope.spend?.(KNOWN_WORD_COST);
      return known;
    }
    const fields = expandShellWord(word, scope).map(shellFieldInfo);
    if (word.parts.every((part) => part.kind === "text" && !part.text.includes("~"))) this.literalFields.set(word, fields);
    return fields;
  }
  private param(name: string, frame: Frame): ShellParamValue {
    const unknown: ShellParamValue = { kind: "unknown" };
    if (/^[0-9]+$/.test(name)) {
      // Inside a function body `$1…` are the CALL's arguments, which this walk does not track.
      if (frame.positional === undefined || this.functionNames().size > 0) return unknown;
      const index = Number(name);
      return { kind: "text", text: index === 0 ? frame.positional[0] ?? "bash" : frame.positional[index] ?? "" };
    }
    if (name === "@" || name === "*") return frame.positional === undefined || this.functionNames().size > 0 ? unknown : { kind: "fields", fields: frame.positional.slice(1) };
    if (name === "#" || name === "?" || name === "$" || name === "!") return { kind: "digits" };
    if (name === "-" || name === "_" || this.untracked(name)) return unknown;
    // `cd` changes both, and a static `cd` target is followed only for paths, not for these values.
    if ((name === "PWD" || name === "OLDPWD") && this.matches(NAMES_A_CD)) return unknown;
    const bound = this.binding.get(name);
    if (bound !== undefined) return { kind: "text", text: bound };
    if (this.values.has(name)) return unknown;
    if (name === "PWD") return { kind: "text", text: process.platform === "win32" ? withSlashes(this.policy.cwd) : this.policy.cwd };
    const given = this.policy.env[name], value = name === "HOME" && given !== undefined && process.platform === "win32" ? withSlashes(given) : given; // bash writes both with `/`
    if (value !== undefined) return { kind: "text", text: value };
    return DIGIT_VARIABLES.has(name) ? { kind: "digits" } : unknown;
  }

  /** Where the output of a command of the line goes, for {@link mentionedWords}; undefined when that, or its name, is not certain. */
  private output(fields: readonly ShellFieldInfo[], certain: boolean, opened: readonly ShellFieldInfo[]): Parameters<typeof mentionedWords>[1] | undefined {
    const words = fields.map((field) => field.literal);
    this.renamed ||= /^(?:alias|hash|enable)$/.test(words.find((word) => word !== "command" && word !== "builtin") ?? "");
    if (this.functionNames().size > 0 || this.mayBeRenamed(words)) return undefined;
    const shown = this.subDepth === 0 && ((certain && this.depth === 0) || !this.piped);
    return { shown, listed: shown && !this.kept && opened.every((target) => target.literal === "/dev/null"), reused: this.mayReadBack && this.written.some((file) => this.namedAgain(file)), patterns: new Set(fields.flatMap((field, index) => (field.literal === undefined && !field.unknown ? [index] : []))) };
  }

  /**
   * Whether what a command prints may go to a file of the line whose text is taken for names again. A command by itself, whose
   * output has no other place than that of the line, writes to none.
   */
  private mayBeReadBack(certain: boolean, opened: readonly ShellFieldInfo[]): boolean {
    const isByItself = certain && this.depth === 0 && !this.kept && opened.every((target) => target.literal === "/dev/null") && !this.matches(NAMES_EXEC);
    return this.mayReadBack && this.written.length > 0 && !isByItself;
  }

  /** The same for a message or a here-document, which git, gh or a file keeps: another command of the line may fetch it from there. */
  private messageMayComeBack(): boolean {
    const { taken, readTokens } = this;
    for (; !taken.found && taken.upTo < readTokens.length; taken.upTo += 1) taken.found = mayTakeKeptText(readTokens[taken.upTo]!);
    return taken.found || (this.mayReadBack && this.written.length > 0) || this.outside?.messageMayComeBack() === true;
  }

  /**
   * Whether the line may use the last word of a command again, or the text of one: `$_`, also through `${!x}`, `$BASH_COMMAND`, `fc -s`,
   * `!$`, or its own text as the system shows it (`/proc/$$/cmdline`, `ps`).
   */
  private namesLastWord(): boolean {
    return !this.isPlainShell || this.matches(NAMES_LAST_WORD);
  }

  /** Whether a variable that the line or its environment sets may give a program other options, or another way to read them. */
  private optionsMayDiffer(): boolean {
    this.environmentDiffers ??= Object.keys(this.policy.env).some((name) => regExpTest(NAMES_OPTIONS, name));
    return this.environmentDiffers || this.matches(NAMES_OPTIONS);
  }

  /** Whether a word of a command may be another program than it says: an alias, a function of the line, or a changed `PATH`. */
  private mayBeRenamed(words: readonly (string | undefined)[]): boolean {
    return this.renamed || words.some((word) => word !== undefined && this.functionNames().has(word)) || this.matches(MAY_RENAME);
  }

  /** The text of all lines, and once more with each name that a `\⏎` splits put together. */
  private joinedAll(): string {
    return (this.joined ??= withJoinedLines(this.rawAll));
  }

  private readonly matched = new Map<RegExp, { readonly found: boolean; readonly upTo: number }>();
  /**
   * Whether {@link joinedAll} matches `pattern`. Asked for every command: text only ever comes in behind the rest, so just that is
   * looked at then. No pattern reaches over a line break.
   */
  private matches(pattern: RegExp): boolean {
    const joined = this.joinedAll();
    const before = this.matched.get(pattern);
    if (before !== undefined && (before.found || before.upTo === joined.length)) return before.found;
    const found = (before === undefined && this.outside?.matches(pattern) === true) || regExpTest(pattern, joined.slice(before?.upTo ?? 0));
    this.matched.set(pattern, { found, upTo: joined.length });
    return found;
  }

  /** Whether a file the line writes stands in it a second time, where a program may read the names back. */
  private namedAgain(file: string | undefined): boolean {
    if (file === undefined || this.outside !== undefined) return true; // what stands in a script stands in the line around it too
    if (this.againFor !== this.rawAll) { this.againFor = this.rawAll; this.again.clear(); }
    let again = this.again.get(file);
    if (again === undefined) {
      const name = path.basename(file).replace(/[^\w]/g, "\\$&");
      again = [this.rawAll, joinedLines(this.rawAll)].some((all) => [...all.matchAll(new RegExp(`(?<![\\w.-])${name}(?![\\w-])`, "g"))].length > 1);
      this.again.set(file, again);
    }
    return again;
  }

  private followPipes(tokens: readonly ShellToken[]): void {
    const readers = tokens.flatMap((token, index) => {
      if (token.kind !== "op" || !/^\|&?$/.test(token.op)) return [];
      const rest = tokens.slice(index + 1);
      const end = rest.findIndex((next) => next.kind === "op");
      return [rest.slice(0, end < 0 ? undefined : end).map((next) => (next.kind === "word" ? plainText(next) : undefined))];
    });
    this.piped ||= readers.some((words) => !showsItsInput(words));
    const written = tokens.flatMap((token) => (token.kind === "redirect" && token.op.includes(">") ? [token.target === undefined ? undefined : plainText(token.target)] : []));
    this.written.push(...written.filter((file) => !/^(?:\/dev\/(?:null|stdout|stderr)|[12]|-)$/.test(file ?? "")).map((file) => (/^\d+$/.test(file ?? "") ? undefined : file)));
    this.kept ||= readers.length > 0 && this.written.length > 0;
    for (const [name, ...files] of readers) if (name === "tee") { this.kept = true; this.written.push(...files.filter((file) => !file?.startsWith("-"))); }
  }

  /** The here-documents of a command that does not run them as code: `mention` says what it does with their text. */
  private async inputText(redirects: readonly ShellRedirect[], mention: ShellMention): Promise<void> {
    for (const { heredoc, target } of redirects) {
      const span = target === undefined ? undefined : this.spans?.get(target);
      if (heredoc === undefined || span === undefined || this.depth > 0 || this.subDepth > 0) continue;
      if (!heredoc.every((part) => part.kind === "text")) continue;
      const text = heredoc.map((part) => (part.kind === "text" ? part.text : "")).join("");
      if (mention === "asks") for (const word of new Set(text.split(WORD_BREAK))) await this.checkPath(literalShellField(word), { mention, inText: true });
      this.mentioned.push(span);
      if (mention === "text" && !this.messageMayComeBack() && !this.namesLastWord()) this.passedOver.push(span);
    }
  }

  /** Remember the words whose every field is a mention, unless a substitution in one runs a command. */
  private markMentioned(words: readonly ShellWord[], expanded: readonly (readonly ShellFieldInfo[])[], mentions: ReadonlySet<ShellFieldInfo>): void {
    if (this.depth > 0 || this.subDepth > 0) return;
    this.mark(this.mentioned, words, expanded, mentions);
  }

  /** The same for the words that count as if they were not there ({@link wordsPassedOver}), in a substitution too. */
  private markPassedOver(words: readonly ShellWord[], expanded: readonly (readonly ShellFieldInfo[])[], passed: ReadonlySet<ShellFieldInfo>): void {
    if (this.depth === 0) this.mark(this.passedOver, words, expanded, passed);
  }

  /** The same for the words that name what a command only reads, in a substitution too: what it prints there is the file's text. */
  private markRead(words: readonly ShellWord[], expanded: readonly (readonly ShellFieldInfo[])[], reads: ReadonlySet<ShellFieldInfo>): void {
    if (this.depth === 0) this.mark(this.onlyRead, words, expanded, reads);
  }

  private mark(spans: (readonly [number, number])[], words: readonly ShellWord[], expanded: readonly (readonly ShellFieldInfo[])[], mentions: ReadonlySet<ShellFieldInfo>): void {
    for (const [index, word] of words.entries()) {
      const span = this.spans?.get(word) ?? (spans === this.onlyRead || spans === this.passedOver ? this.innerSpans?.get(word) : undefined);
      const plain = word.parts.every((part) => part.kind === "text" || (part.kind === "param" && part.quoted) || (part.kind === "command-sub" && showsOnlyText(part.body)));
      if (span !== undefined && plain && expanded[index]!.every((field) => mentions.has(field) && (field.literal !== undefined || field.unknown || spans === this.passedOver))) spans.push(span);
    }
  }

  /** The line with a blank for its comments and for each word that counts as if it were not there. */
  textNotPassedOver(text: string): string {
    return withBlanks(text, this.passedOver);
  }

  /** The line with a blank for each word remembered so. Line breaks stay, so every other word keeps its line. */
  unmentionedText(text: string): string {
    return withBlanks(text, [...this.mentioned, ...this.passedOver]);
  }

  /** The same with a blank too for each word that names what a command only reads. */
  unreadText(text: string): string {
    return withBlanks(text, [...this.mentioned, ...this.passedOver, ...this.onlyRead]);
  }

  /** Names the line defines as functions (`f() …`, `function f …`), anywhere in it. */
  functionNames(): ReadonlySet<string> {
    if (this.functionsFor !== this.rawAll) {
      this.functionsFor = this.rawAll;
      const joined = this.joinedAll();
      for (const name of collectFunctionNames(joined.slice(this.functionsUpTo))) this.functions.add(name);
      if (this.functionsUpTo === 0) for (const name of this.outside?.functionNames() ?? []) this.functions.add(name);
      this.functionsUpTo = joined.length;
    }
    return this.functions;
  }

  /** The line changes `name` in a way the guard cannot follow (`read x`, a nameref, `x+=…` …). */
  private untracked(name: string): boolean {
    return this.facts.all || this.facts.unknown.has(name);
  }

  /** Quoted text holding `$(` or a backtick is data now, but arithmetic, `eval` or `PS4` can run it. */
  private inspectQuoted(word: ShellWord): void {
    if (word.parts.some((part) => part.kind === "text" && part.quoted && QUOTED_SUBSTITUTION.test(part.text))) {
      this.unresolve("unresolvable_shell_construct", "quoted text holds a command that a later evaluation could run");
    }
  }

  /** A command line built from words (`eval a b`, `bash -c STRING`): analysed when static, and always reported. */
  async nestedText(words: readonly (string | undefined)[], positional: readonly string[] | undefined, why: string, namesAsWritten = false): Promise<void> {
    this.unresolve("unresolvable_shell_construct", why);
    if (words.some((word) => word === undefined)) return;
    const text = words.join(" ");
    const joined = this.joinedAll();
    const { isTried } = this;
    this.isTried ||= why === MAY_BE_RUN;
    this.rawAll += `\n${text}`;
    this.joined = `${joined}\n${withJoinedLines(text)}`; // only the new text: a line may hold thousands of them
    const around = this.namesAsWritten;
    this.namesAsWritten = namesAsWritten;
    this.depth += 1;
    try {
      await this.line(text, positional);
    } finally {
      this.depth -= 1;
      this.namesAsWritten = around;
      this.isTried = isTried;
    }
  }

  /**
   * Read in a walk of its own, which knows the variables of this one, and asks it (`outside`) what the text around the script holds: what else it finds, such as a path or a `cd`, changes nothing here.
   */
  async filledScript(text: string, positional?: readonly string[], namesAsWritten = false): Promise<void> {
    const { root, cwd, env, deniedProgram, askProgram, denylist, directoryOnHost, onScriptProgram, signal, unknownAs, given } = this.policy;
    if (this.denied !== undefined || (denylist.length === 0 && onScriptProgram === undefined)) return;
    for (const line of this.withFiles.splice(0)) await this.filledScript(line);
    const cost = this.inScript ? this.readingCost : this.scriptsCost;
    if (cost > MAX_READING_COST / 2) return this.scriptNotRead(TOO_LONG_TO_CHECK);
    const walk = new ShellLineWalk(ownCopy<ShellLineReadingPolicy>({
      root, cwd, env, denylist, deniedProgram,
      ...(askProgram !== undefined ? { askProgram } : {}),
      ...(onScriptProgram !== undefined ? { onProgram: onScriptProgram, onScriptProgram } : {}),
      ...(directoryOnHost !== undefined ? { directoryOnHost } : {}),
      ...(signal !== undefined ? { signal } : {}), ...(unknownAs !== undefined ? { unknownAs } : {}), ...(given !== undefined ? { given } : {})
    }), text, this.reads, this);
    for (const [name, values] of this.values) walk.values.set(name, values);
    walk.facts.all = this.facts.all;
    for (const facts of ["unknown", "doubtful", "fixed"] as const) for (const name of this.facts[facts]) walk.facts[facts].add(name);
    walk.isBash = this.isBash;
    walk.mayLackWords = this.mayLackWords;
    walk.plainSh = this.plainSh;
    walk.simple = this.simple;
    walk.end = this.end;
    walk.namesAsWritten = namesAsWritten;
    walk.depth = walk.ownDepth = this.depth + 1;
    walk.inScript = true;
    walk.readingCost = cost;
    walk.search = this.inScript ? this.search : searchOfScripts(this.search);
    try {
      await walk.start();
      await walk.line(text, positional);
    } catch (error) {
      if (!(error instanceof ReadingStopped)) throw error;
      walk.unread = TOO_LONG_TO_CHECK; // the line around the script is read on
    }
    if (this.inScript) this.readingCost = walk.readingCost;
    else this.scriptsCost = walk.readingCost;
    this.differs ||= walk.differs;
    this.partly ||= walk.partly;
    this.early ||= walk.early;
    // With the ends of Bash 3.2 a text for a person is read as commands: what is not certain in that says nothing of the script.
    const unread = walk.unread ?? (walk.uncertain || (this.uncertain && this.end === undefined) ? ENDS_NOT_CERTAIN : undefined);
    if (unread !== undefined) this.scriptNotRead(unread);
    this.denied ??= walk.denied;
    for (const { factor, detail } of walk.unresolved.values()) if (factor === "confined_file_delete") this.unresolve(factor, detail);
  }

  private notRead(why: string): void {
    if (this.depth === 0 || !this.isOpenByAnEmptyValue(why)) this.unread ??= why;
  }

  /** With {@link ShellLineReadingPolicy.unknownAs}, the text that a line runs can lose the end of a quote. That says nothing of the line. */
  private isOpenByAnEmptyValue(why: string): boolean {
    return this.policy.unknownAs !== undefined && why === ENDS_NOT_CERTAIN && !isSpent(this.search) && !isSpent(searchOfScripts(this.search));
  }

  private scriptNotRead(why: string): void {
    if (this.isOpenByAnEmptyValue(why)) return;
    this.policy.onScriptProgram?.(UNFOLLOWED_PROGRAMS);
    if (this.policy.denylist.length > 0) this.unread ??= why;
  }

  isDenied(): boolean {
    return this.denied !== undefined;
  }

  deniedProgram(program: string): boolean {
    return this.policy.deniedProgram(program);
  }

  deny(program: string, via?: string): void {
    if (this.policy.askProgram?.(program) === true) {
      this.unresolve("confined_file_delete", `runs ${via ?? program}, which deletes files — asked every time; the shell is kernel-confined and .git is write-protected, so committed work can be restored, but untracked or uncommitted files it deletes cannot`);
      return;
    }
    this.denied ??= { program, ...(via !== undefined ? { via } : {}) };
  }

  unresolve(factor: ShellLineUnresolvedFactor, detail: string, file?: string): void {
    if (factor === "unresolvable_shell_construct") { this.reports += 1; this.policy.onUnresolvableConstruct?.(detail); }
    const key = `${factor}:${detail}:${file ?? ""}`;
    if (!this.unresolved.has(key) && this.unresolved.size < MAX_UNRESOLVED) this.unresolved.set(key, { factor, detail, ...(file !== undefined ? { path: file } : {}) });
  }

  /** Report the paths that may be read inside a longer word, such as the code of `python3 -c`, for a program that may read or change them. */
  private async checkCode(field: ShellFieldInfo): Promise<void> {
    if (this.policy.mayRead === undefined || field.literal === undefined) return;
    const parts = withoutWebAddresses(field.literal).split(/[^\w.\/~+@%-]+/);
    if (parts.length > 1) for (const part of new Set(parts)) if (/[./]/.test(part)) await this.checkPath(literalShellField(part), { readableOnly: true });
  }

  private async checkPath(field: ShellFieldInfo, options?: PathCheckOptions): Promise<void> {
    if (this.denied === undefined) await this.paths.check(field, options);
  }
}

/** The folders of a `PATH`. On Windows Git Bash takes `:` between them as well; the one behind a drive belongs to it. */
function foldersOfSearchPath(value: string): string[] {
  return value.split(process.platform === "win32" ? /;|(?<!(?:^|[:;])[a-z]):/i : ":").filter((folder) => folder !== "");
}

function withBlanks(text: string, spans: readonly (readonly [number, number])[]): string {
  const pieces: string[] = [];
  let at = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    pieces.push(text.slice(at, from), text.slice(from, end).replace(/[^\n]/g, " "));
    at = end;
  }
  return pieces.join("") + text.slice(at);
}

/** Whether a substitution is `cat` with a here-document that expands nothing, which is how a message of several lines is often written. */
function showsOnlyText(body: readonly ShellToken[]): boolean {
  const tokens = body.filter((token) => token.kind !== "op" || token.op !== "\n");
  const [command, input] = tokens;
  return tokens.length === 2 && command?.kind === "word" && plainText(command) === "cat" && input?.kind === "redirect" && input.heredoc?.every((part) => part.kind === "text") === true;
}
/** The text that a word begins with. */
const leadingText = (word: ShellWord): string => (word.parts[0]?.kind === "text" ? word.parts[0].text : "");
const NOT_READ_TO_ITS_END = "the line could not be checked to its end";
/** Leaves the walk of a line past {@link MAX_READING_COST}. */
class ReadingStopped extends Error {}
/** The refusal of a line past {@link MAX_READING_COST}, where nobody can be asked. */
const TOO_LONG_TO_CHECK =
  "The command line is too long to check once its variables and loops are filled in, so it was not run. "
  + "Save it as a script file and run that file, or split it into shorter commands.";
/** The same for a line with a part that has no end, or ends where shells do not agree. */
const ENDS_NOT_CERTAIN =
  "The command line has a quote, a bracket or a here-document whose end is not certain, so it could not be checked and was not run. "
  + "Save it as a script file and run that file, or split it into shorter commands.";
/** The same for a line with more levels than the readers can follow. */
const NESTED_TOO_DEEPLY =
  "The command line is nested too deeply to check, so it was not run. "
  + "Save it as a script file and run that file, or split it into shorter commands.";

/** Words and arrays another shell may not have. */
const BASH_WORDS = /\b(?:declare|typeset|builtin|time)\b|\w\[/;
/** The output of a command may go to another one, or a name may stand for something else. */
const OUTPUT_READ_AGAIN = /(?:^|[^|])\|(?!\|)|[<>]\(|\b(?:exec|coproc|alias|enable|hash)\b/;
/** What else {@link ShellLineWalk.matches} looks for in the whole text: words that change what a name in it means. */
const RENAMES = /\b(?:alias|enable)\b/;
const NAMES_CDPATH = /\bCDPATH\b/;
const NAMES_A_CD = /\b(?:cd|pushd|popd)\b/;
const NAMES_A_GIT_FOLDER = /\bGIT_(?:COMMON_)?DIR\b/;
const NAMES_IFS = /\bIFS\b/;
const MAY_RENAME = /[<>]\(|\bcoproc\b|\bPATH=/;
const NAMES_LAST_WORD = /\$\{?[!#]?_(?!\w)|\bBASH_(?:ARGV|COMMAND|EXECUTION_STRING|REMATCH)\b|\bfc\s|\bhist(?:expand|ory)\b|\bset\s+-\w*H|\$\{!|\b(?:declare|local|typeset)\s+-\w*n|\/cmdline\b|\bp(?:grep|s|stree)\s/;
/** Options of a shell that change neither its comments nor what it keeps of its commands. */
const PLAIN_OPTIONS = /^(?:-[celux]+|-[eux]*o|pipefail|--(?:login|noprofile|norc))$/;
/** So many walks of one line are looked at. */
const MAX_WALKS = 4_096;
const PRINTS = /^(?:.*\/)?(?:echo|printf)$/;
/** Where one name of a printed text ends: a blank, an escape sign or a place that `printf` fills in. */
const PRINTED_BREAK = /\s+|\\(?:[abcefnrtv]|0?[0-7]{1,3}|x[\dA-Fa-f]{1,2})|%[-+ #\d.*]*[A-Za-z]/;
/** From so many names on they are looked at side by side first. */
const MANY_NAMES = 32;
const NAMES_GLOBSTAR = /\bglobstar\b/;
/** For a protected path that no word of the line names: the link that leads to it, in a folder that the command goes through. */
const followedLinks = new WeakMap<object, string>();
export const followedLinkTo = (found: NonNullable<ShellLineVerdict["protectedPath"]>): string | undefined => followedLinks.get(found);
/** What the readings of one line share. */
const linkLooks = new WeakMap<PathReads, { left: number; readonly found: Map<string, FolderLinks> }>();
/** The text of a word with a pattern of file names; empty for one whose text the line does not tell. */
const patternText = (field: ShellFieldInfo | undefined): string =>
  field === undefined || field.unknown ? "" : field.field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : "")).join("");
const NAMES_XARGS = /\bxargs\b/;
/** Beside `xargs`: what may take names out of what another command prints. */
const MAY_READ_NAMES = /`|[<>](?!&\d|\s*\/dev\/null)|\$\(|\b(?:mapfile|read|readarray|while)\b|(?<!\|)\|&?(?!\|)\s*(?!(?:cat|grep|head|sort|tail|tee|uniq|wc|xargs)\b)[^\s|&;]/;
/** Without one of these signs the output of a command only goes to the screen. */
const HANDS_ON = /(?:^|[^|])\|(?!\|)|[`>]|[$<]\(|\b(?:coproc|exec)\b/;
const NAMES_EXEC = /\bexec\b/;
/** Each look for the variable of a loop goes through the whole line. */
const MAX_SHOWN_LOOPS = 16;
const NAMES_OPTIONS = /\b(?:POSIXLY_CORRECT|(?:GREP|TAR)_OPTIONS|ZIPOPT)\b/;
/**
 * Whether the shell reads no startup file before the line: not a login or interactive shell (`bash -lc`, as the shell tool
 * starts it, is one), and no file named by the environment.
 */
function readsNoProfile(argv: readonly string[], command: number, env: ShellLineGuardPolicy["env"]): boolean {
  return /^(?:bash|dash|sh)$/.test(path.basename(argv[0]!)) && argv.slice(1, command).every((word) => /^-[a-z]+$/.test(word) && !/[ilo]/.test(word))
    && !env["BASH_ENV"] && !env["ENV"];
}
/** What a variable held at a point of the line; `values` undefined: not known, `sure` false: perhaps something else too. */
interface Held {
  readonly values: readonly string[] | undefined;
  readonly sure: boolean;
  /** The line has not set it so far, and it is not in the environment. */
  readonly unset?: boolean;
}

/** What the lexer says of text that is not whole. (A here-document without its end is run all the same.) */
const UNPARSED = /^unterminated (?!here-document)/;
const ONLY_IN_PLAIN_SH = "as an sh other than Bash reads this line: run the line with bash, or write it without the signs only Bash knows (`[[`, `((`, `&>`, `$'`)";
