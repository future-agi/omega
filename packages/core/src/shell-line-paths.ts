/**
 * @module shell-line-paths
 *
 * The PATH half of the shell-line guard: does an expanded word or redirect target name a protected
 * path once bash has expanded it?
 *
 * - A literal is resolved from every directory the line may be in by then — the starting cwd, and
 *   each static `cd`/`pushd` target earlier in the line (both branches of `&&`/`||` count) — both
 *   lexically and the way the kernel resolves `..` through a symlink; each result goes through the
 *   sandbox's own protected-path matcher (which realpaths it). A path glued to an option counts too:
 *   `--file=.env`, `-f.env`; so does one after `@`, in a `file:` address, in git's `REV:FILE`, in quoted code, the source of a volume mapping, and what a
 *   quoted pattern reaches (`find -name '.env*'`).
 * - A glob is expanded against the disk with bash's rules and every match is checked like a literal;
 *   independently, a pattern that could name a protected path by its spelling is
 *   treated as naming it (`.en?` names `.env`; `s?crets` names `secrets`).
 * - A QUOTED pattern (`'./.git/*'`) is not globbed by bash: the program receives the characters. If
 *   they name no existing file but sit under a protected path, the program itself may expand them
 *   (`find -path`, `zip -x`, `tar --exclude`), so the line is asked about (`unresolvable_path_shape`)
 *   rather than refused — and not at all when the word is an EXCLUSION (`find -not -path P`, `-path P
 *   -prune`, `--exclude=P`, `zip -x P`), which only keeps the program away from the protected path.
 *   A redirect target is opened by bash itself as written, so it is always checked as a plain path.
 * - A word whose value is unknown, or a relative path after a `cd` whose target is not static: reported
 *   as `unresolvable_path_shape` for the approval gate.
 * - A path or glob through a process's `/proc/P/root` or `/proc/P/cwd` link is also checked as the
 *   path it names from `/` or from the cwd (`/proc/self/root/w/.env` as `/w/.env`), which a container
 *   path does not reach through the host's own `/proc`.
 * - The guard looks at a bounded number of paths and directories per line. Past that, the rest of the
 *   line was never checked, so with protected paths set it counts as naming one: the line is refused.
 */
import { access, constants, lstat, stat } from "node:fs/promises";
import path from "node:path"; import { askDisk } from "./disk-paths.js";
import { ownCopy } from "./own-fields.js";
import type { ShellField, ShellPiece } from "./shell-line-expand.js";
import { ShellFolders } from "./shell-line-folders.js";
import type { PatternUse, ShellMention } from "./shell-line-mentions.js";
import { expandGlobOnDisk, fieldGlobSegments, literalSegments, matchGlobSegment, normalizeGlobSegments, patternCouldReference, procLinkPaths, procLinkPatterns, type FieldGlob, type GlobBudget, type GlobSegment } from "./shell-line-glob.js";
import { LONGEST_PATH, type PathLookup, type PathReads } from "./path-lookups.js";
import { shellProgramName } from "./shell-line-wrappers.js";
import type { SandboxCommandUnresolved } from "./types.js";

export interface ShellFieldInfo {
  readonly field: ShellField;
  /** The exact text when the field has no wildcard and no unknown part. */
  readonly literal?: string;
  readonly unknown: boolean;
  /** Set when the field has groups such as `@(a|b)`, see {@link FieldGlob}. */
  readonly groups?: FieldGlob["groups"];
}

export function shellFieldInfo(field: ShellField): ShellFieldInfo {
  const unknown = field.pieces.some((piece) => piece.kind === "unknown");
  const glob = unknown ? undefined : fieldGlobSegments(field.pieces);
  if (unknown || glob !== undefined) return { field, unknown, ...(glob?.groups !== undefined ? { groups: glob.groups } : {}) };
  return { field, literal: field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : "")).join(""), unknown: false };
}

/** Whether the word holds a group such as `@(a|b)`: with `extglob` on it is a file name pattern. */
export function hasPatternGroup(field: ShellField): boolean {
  const text = field.pieces.map((piece) => (piece.kind === "lit" && (piece.glob || piece.text === "") ? piece.text : " ")).join("");
  return /[?*+@!]\(/.test(text);
}

/** What stands between the brackets and bars of the groups in a word: a shell without `extglob`, and `[[ ]]` or `case`, make no file names of the whole. */
export function partsOfPattern({ field }: ShellFieldInfo): ShellFieldInfo[] {
  const parts: ShellPiece[][] = [[]];
  for (const piece of field.pieces) {
    const texts = piece.kind === "lit" && piece.glob ? piece.text.split(/[|()]/) : undefined;
    if (texts === undefined) parts[parts.length - 1]!.push(piece);
    else texts.forEach((text, index) => {
      if (index > 0) parts.push([]);
      if (text !== "") parts[parts.length - 1]!.push({ kind: "lit", text, glob: true });
    });
  }
  return parts.filter((pieces) => pieces.length > 0).map((pieces) => shellFieldInfo({ pieces, unstable: false }));
}

/** A word that reaches the program exactly as given (a direct argv entry: no shell, no globbing). */
export function literalShellField(text: string): ShellFieldInfo {
  return { field: { pieces: [{ kind: "lit", text, glob: false }], unstable: false }, literal: text, unknown: false };
}

/** The word as it is written, with `*` for what is not known. */
function literalText(field: ShellFieldInfo): string {
  return field.field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : "*")).join("");
}

export interface ShellPathPolicy {
  /** The workspace: git reads `REV:FILE` from the top of a repository, a folder between the command's and this one. */
  readonly root?: string;
  readonly protectedPathOf?: (absolutePath: string) => Promise<string | undefined>;
  /** See `ShellLineGuardPolicy.mayRead`. */
  readonly mayRead?: (absolutePath: string) => Promise<boolean>;
  readonly protectedTargets?: readonly { readonly path: string; readonly matched: string }[];
  readonly protectedNames?: readonly string[];
  readonly protectedPaths?: readonly string[];
  readonly signal?: AbortSignal;
  /** See {@link GlobBudget.directoryOnHost}: a Docker run lists its workspace, and reads each `..`, through the links the container follows. */
  readonly directoryOnHost?: (directory: string) => Promise<string | undefined>;
}

type Report = (factor: SandboxCommandUnresolved["factor"], detail: string, path?: string) => void;

/**
 * Programs that change their own working directory before they open their operands: `env -C DIR`, `git -C DIR`,
 * `make -C DIR`, `tar -C DIR`, `sudo -D DIR`, `pnpm -C DIR`, `ninja -C DIR`, `go -C DIR`, `cargo -C DIR`, `meson -C DIR`.
 */
const CHDIR_PROGRAMS = new Set(["env", "git", "make", "gmake", "bmake", "tar", "gtar", "bsdtar", "sudo", "pnpm", "ninja", "go", "cargo", "meson"]);
/** Long options naming that directory, and their abbreviations (`--dir=`, `--ch`): getopt takes any unique prefix. */
const CHDIR_LONG = ["directory", "chdir", "dir"];
/** Builtins that can move the shell, or run code in it, where no plain `cd DIR` shows. */
const SHELL_STATE_PROGRAMS = new Set(["cd", "pushd", "popd", "builtin", "command", "source", ".", "eval", "exec", "trap", "mapfile", "readarray", "enable"]);
/**
 * The most directories the guard follows at once, for the line (`cd`) or for one command (`-C` hops). Each hop is
 * followed from every directory before it, so the set can double per hop; past this the guard gives up on the line.
 */
const MAX_DIRECTORIES = 1_024;
const TOO_LARGE_A_GLOB = "a glob too large to expand in advance";
/** Leaves the reading of a line, or of the part of it with very many words, that has cost too much. */
export class ReadingStopped extends Error {}

/** What is reported for a path that may be read and not changed, in a command that may do either. */
const MAY_CHANGE = "the command names this protected path, which may be read, and it is not known to leave it unchanged";

export class ShellPathTracker {
  /** The directories the line may be in, and where the shell stands. */
  readonly folders: ShellFolders;
  /** Where the current command's program moves to (`-C DIR`): its operands resolve from there too. */
  private commandCwds: string[] = [];
  /** Where the shell is after a plain `cd DIR` that is the line's first command, until something may move it again. */
  private only: string[] | undefined;
  private walked = false;
  /** bash's leading-dot rule is off (`shopt -s dotglob`, `GLOBIGNORE`): `*` may match `.env`. */
  globRelaxed = false;
  /** The line may turn `dotglob` on, or set GLOBIGNORE: a pattern with groups finds names with a leading `.` too. {@link globRelaxed} is set for any `shopt`. */
  dotGlob = false;
  /** The literal words already checked, and from which directories: a loop's repeated words cost one check for each. */
  private readonly checked = new Map<string, Set<string>>();
  /** Whether a part of the line was left unchecked, and then as much of the rest read as before: nothing more is looked at. */
  private left = false;
  private over = false;
  /** The first protected path found. `inWord`: read out of a longer word ({@link namedPlaces}). */
  private found: { readonly matched: string; readonly inWord?: boolean; /** Read out of a quoted pattern that also matches it. */ readonly byPattern?: boolean; /** Matched by a pattern with a part that counts as a `*` ({@link FieldGlob}). */ readonly widened?: boolean; /** It may be read, by a command that only reads. */ readonly readable?: boolean } | undefined;
  /** Set once a loop runs over the files a pattern with a group may find: a path the line names from there on is one it may name, which this is told instead. */
  mayFind: (() => void) | undefined;
  get hit(): ShellPathTracker["found"] {
    return this.found;
  }
  set hit(hit: ShellPathTracker["found"]) {
    if (hit !== undefined && this.mayFind !== undefined) this.mayFind();
    else this.found = hit;
  }
  /**
   * The line's ONE budget of paths resolved or checked. Past it nothing more is looked at, and the guard gives up on
   * the line ({@link giveUp}). What its patterns list is counted beside it: past that limit a pattern is asked about.
   */
  private budget: GlobBudget;
  /** The same for what is read again ({@link ShellFolders.readsAgain}). */
  private readonly againBudget: GlobBudget;
  /** The same for a line that may be in many directories ({@link ShellFolders.wide}). */
  private readonly wideBudget: GlobBudget;
  /** The same for {@link tryMany}, and whether it is in use. */
  private readonly manyBudget: GlobBudget;
  private many = false;
  /** Real paths, each read once for the line. */
  readonly realPath: PathLookup<string>;
  private readonly policy: ShellPathPolicy;

  constructor(given: ShellPathPolicy, private readonly report: Report, reads: PathReads, private readonly leave: (detail: string) => void) {
    this.realPath = reads.realPath;
    const { protectedPathOf, directoryOnHost } = given;
    // no prototype, like the policy it is given: a field nobody set stays unset
    const policy = this.policy = ownCopy<ShellPathPolicy>({
      ...given,
      ...(protectedPathOf !== undefined ? { protectedPathOf: reads.once(protectedPathOf) } : {}),
      ...(directoryOnHost !== undefined ? { directoryOnHost: reads.once(directoryOnHost) } : {})
    });
    const listed = { cost: 0 };
    const budget = (): GlobBudget => ownCopy<GlobBudget>({ entries: 0, maxEntries: 20_000, listed, named: 0, realPath: this.realPath, ...(policy.signal !== undefined ? { signal: policy.signal } : {}), ...(policy.directoryOnHost !== undefined ? { directoryOnHost: policy.directoryOnHost } : {}) });
    this.budget = budget();
    this.manyBudget = budget();
    this.againBudget = ownCopy<GlobBudget>({ ...budget(), maxEntries: 50_000 });
    this.wideBudget = ownCopy<GlobBudget>({ ...budget(), maxEntries: 100_000 });
    this.folders = new ShellFolders({
      targets: (base, text) => this.physical(fromDirectory(base, text)),
      real: (folder) => this.realDirectories(folder),
      ...(policy.directoryOnHost !== undefined ? { onHost: policy.directoryOnHost } : {})
    });
  }
  /**
   * What is looked up from here on is counted apart from the rest of the line, and running out leaves the reading
   * ({@link ReadingStopped}). The caller ends it: `whole` false puts the directories back to what they were.
   */
  tryMany(): (whole: boolean) => void {
    const { budget, commandCwds, only, walked } = this;
    const folders = this.folders.state();
    this.budget = this.manyBudget;
    this.many = true;
    return (whole) => {
      this.budget = budget;
      this.many = false;
      if (whole) return;
      this.folders.undo(folders);
      Object.assign(this, { commandCwds, only, walked });
    };
  }

  /**
   * A part of the line goes unchecked. With paths to protect the line is left ({@link leave}): a person is asked, and it does not run where
   * nobody can be. As much again is read of the rest, so that a protected path in it is found all the same.
   */
  private giveUp(detail: string): void {
    if (this.many) throw new ReadingStopped();
    this.report("unresolvable_path_shape", detail);
    if (this.folders.readsAgain) { this.folders.stop(); return; } // it was read whole before
    if (this.folders.moved && !this.folders.narrowed) { // what is left is read from the line's own directory, this word again
      this.folders.narrow();
      this.budget.entries = 0;
      return;
    }
    if (this.policy.protectedPathOf === undefined) return;
    if (this.left) this.over = true;
    this.left = true;
    this.leave(detail);
    this.budgetNow.entries = 0;
  }

  /** Nothing more is looked up. */
  private get done(): boolean {
    return this.hit !== undefined || this.over;
  }

  private get budgetNow(): GlobBudget {
    if (this.many) return this.budget;
    return this.folders.readsAgain ? this.againBudget : this.folders.wide ? this.wideBudget : this.budget;
  }

  /** Spend `count` steps of the budget; false, and the guard gives up, once it is spent. */
  private spend(count: number): boolean {
    const budget = this.budgetNow;
    budget.entries += count;
    if (budget.entries <= budget.maxEntries) return true;
    this.giveUp("more paths than the guard reads for one line");
    return false;
  }

  /** Whether only a pattern that starts with a `.` finds a name that does. */
  private leadingDot({ groups }: FieldGlob): boolean {
    return groups === undefined ? !this.globRelaxed : !this.dotGlob;
  }

  /** {@link expandGlobOnDisk} within the line's budget. A pattern past it is asked about; the paths it may name are still compared. */
  private async expand(base: string, segments: readonly GlobSegment[], leadingDot: boolean): Promise<string[] | "overflow"> {
    const matches = await expandGlobOnDisk(base, segments, leadingDot, this.budgetNow);
    if (matches === "overflow") this.report("unresolvable_path_shape", TOO_LARGE_A_GLOB);
    if (matches !== "unread") return matches;
    this.giveUp(TOO_LARGE_A_GLOB);
    return "overflow";
  }

  /** The directory the line starts in. */
  async start(directory: string): Promise<void> {
    await this.folders.start(directory);
  }

  /** Whether it matters where the shell goes: there are paths to protect, and none was found yet. */
  get follows(): boolean {
    return this.policy.protectedPathOf !== undefined && !this.done;
  }

  /** Where a directory really is: through the host's links, and through the links a container follows. */
  private async realDirectories(directory: string): Promise<string[]> {
    const real = [await this.realPath(directory), await this.policy.directoryOnHost?.(directory)];
    return real.filter((each) => each !== undefined);
  }

  /**
   * Check one expanded field, the way the file it names would be opened. `opened`: a redirect target,
   * which bash opens exactly as written. `excluded`: an exclusion operand ({@link exclusionOperands}). `entered`: the folder of a `cd`. `git`: a word of a command
   * that {@link readsGitObjects}. `mention`: a word that names no file the command reads ({@link mentionedWords}); it counts only
   * when it is itself one of the policy's `protectedPaths`. `patterns`: whether the program expands it ({@link patternUse}).
   * `reads`: the command only reads what the word names ({@link readWords}). `inText`: a
   * word out of a message or a here-document, which counts only for a name protected in every folder. The file of a build secret is judged so too: a build can copy
   * it from its folder anyway.
   */
  async check(field: ShellFieldInfo, options: { readonly opened?: boolean; readonly entered?: boolean; readonly excluded?: boolean; readonly git?: boolean; readonly mention?: ShellMention | undefined; readonly patterns?: PatternUse; readonly inText?: boolean; readonly reopens?: boolean; readonly reads?: boolean; readonly changes?: boolean; readonly readableOnly?: boolean } = {}): Promise<void> {
    const { full, narrowed } = this.folders;
    await this.checkOnce(field, options);
    if ((!full && this.folders.full) || (!narrowed && this.folders.narrowed)) await this.checkOnce(field, options);
  }

  private async checkOnce(field: ShellFieldInfo, options: Parameters<ShellPathTracker["check"]>[1] & object): Promise<void> {
    const protectedPathOf = this.policy.protectedPathOf;
    if (protectedPathOf === undefined || this.done) return;
    if (field.unknown) { this.report("unresolvable_path_shape", "a word whose value is known only when the line runs"); return; }
    if (field.literal !== undefined) {
      const seen = `${options.entered === true}:${options.mention}:${options.git === true}:${options.opened === true}:${options.excluded === true}:${options.patterns}:${options.inText === true}:${options.reads === true}:${options.changes === true}:${options.readableOnly === true}:${this.elsewhere}:${this.folders.unknown}:${field.literal}`;
      const checked = this.checked.get(seen) ?? new Set<string>();
      const from = this.commandCwds.length === 0 ? [...this.folders.current(field.literal)].filter((directory) => !checked.has(directory)) : [...this.folders.current(field.literal), ...this.commandCwds];
      if (from.length === 0) return;
      const equals = field.literal.indexOf("=");
      const glued = /^-[^-]/.test(field.literal) ? field.literal.slice(2) : "";
      const candidates = [field.literal.startsWith("-") ? "" : field.literal, equals > 0 ? field.literal.slice(equals + 1) : "", glued];
      const pattern = options.opened !== true && /[*?[]/.test(field.literal);
      const expands = options.opened !== true && options.excluded !== true && options.patterns !== "no" && /[*?[{]/.test(field.literal);
      const inGit = new Set(options.git === true ? candidates.flatMap(gitPlaces) : []);
      const quoted = new Set(options.excluded === true ? [] : this.quotedPlaces(field.literal));
      const reach = expands ? candidates.map((candidate) => patternReach(candidate, this.policy.protectedNames ?? [])) : [];
      const named = reach.flatMap((each) => each.places);
      const secret = options.mention === "loads" ? (/(?:^|[=,])(?:source|src)=([^,]*)/.exec(field.literal)?.[1] ?? "") : ""; // `docker build --secret id=ID,src=FILE`
      const places = new Set([...named, ...inGit, ...candidates.flatMap(namedPlaces), ...quoted, secret].filter((entry) => entry.length > 0));
      for (const candidate of places) {
        for (const absolute of await this.resolve(candidate, inGit.has(candidate) || (options.git === true && named.includes(candidate)), from)) {
          if (!this.spend(1)) return;
          const matched = await protectedPathOf(absolute);
          if (matched === undefined || ((options.reads === true || options.mention === "loads") && (await this.policy.mayRead?.(absolute)) === true)) continue;
          if (options.entered === true && this.isNoFolder(absolute, candidate)) continue;
          if (options.readableOnly === true && (await this.policy.mayRead?.(absolute)) !== true) continue;
          if (named.includes(candidate) && !path.basename(candidate).startsWith(".") && (await this.realPath(absolute)) === undefined) continue; // a pattern finds only what is there
          if ((options.inText === true || candidate === secret) && (this.policy.protectedPaths?.includes(matched) ?? true)) continue;
          if (options.mention !== undefined && !(candidates.includes(candidate) && (this.policy.protectedPaths?.includes(matched) ?? true))) {
            if (options.mention === "asks") this.report("unresolvable_path_shape", "a protected name in a command that lists names or searches for text", matched);
            if (options.mention === "loads") this.report("unresolvable_path_shape", "a program is given this protected file: it can read the file and may show its values", matched);
            if (options.mention === "writes") this.report("unresolvable_path_shape", `the command creates or changes this protected file${options.reopens === true ? ", and may read it back and show it" : ""}`, matched);
            continue;
          }
          if (pattern && !named.includes(candidate) && !quoted.has(candidate) && !(await askDisk(absolute, (each) => lstat(each)).then(() => true, () => false))) {
            if (options.excluded !== true) this.report("unresolvable_path_shape", "a quoted pattern under a protected path, which the program it is given may expand");
            continue;
          }
          if (options.patterns === "maybe" && named.includes(candidate) && !quoted.has(candidate) && expands) {
            this.report("unresolvable_path_shape", "a quoted pattern that matches this protected file, which the program it is given may expand", matched);
            continue;
          }
          const readable = (await this.policy.mayRead?.(absolute)) === true ? { readable: true } : {};
          if (options.changes !== true && readable.readable === true) {
            this.report("unresolvable_path_shape", MAY_CHANGE, matched);
            continue;
          }
          this.hit = candidates.includes(candidate) ? { matched, ...readable } : { matched, inWord: true, ...(pattern && named.includes(candidate) ? { byPattern: true } : {}), ...readable };
          return;
        }
      }
      if (options.mention !== "text" && reach.some((each) => each.asks)) this.report("unresolvable_path_shape", "a quoted pattern that may match a protected path, which the program it is given may expand");
      if (this.commandCwds.length === 0) for (const directory of from) checked.add(directory);
      this.checked.set(seen, checked);
      return;
    }
    const glob = fieldGlobSegments(field.field.pieces);
    if (glob === undefined) return;
    if (!glob.absolute && this.folders.unknown) this.report("unresolvable_path_shape", this.folders.why);
    const reading = { ...options, widened: glob.widened === true, leadingDot: this.leadingDot(glob) };
    const cwds = [...this.folders.current(literalText(field)), ...this.commandCwds];
    for (const base of glob.absolute ? ["/"] : cwds) {
      const [from, up] = this.outOfNew(base, glob.segments);
      if (await this.checkGlob(from, glob.segments.slice(up), protectedPathOf, reading)) return;
      const absolute = glob.absolute ? glob.segments : [...literalSegments(base), ...glob.segments];
      for (const spelling of this.linked(procLinkPatterns(absolute, cwds))) if (await this.checkGlob("/", spelling, protectedPathOf, reading)) return;
      if (this.done) return;
    }
  }

  /**
   * Check the glob, expanded from `base` and read as a pattern, for a protected path (recorded as the hit). True when
   * nothing more of the word needs checking.
   */
  private async checkGlob(base: string, segments: readonly GlobSegment[], protectedPathOf: (absolutePath: string) => Promise<string | undefined>, options: { readonly reads?: boolean; readonly changes?: boolean; readonly widened: boolean; readonly leadingDot: boolean }): Promise<boolean> {
    const widened = options.widened ? { widened: true } : {};
    if (!this.spend(1)) return true;
    const matches = await this.expand(base, segments, options.leadingDot);
    if (matches !== "overflow") for (const match of matches) {
      for (const absolute of await this.physical(match)) {
        const matched = await protectedPathOf(absolute);
        if (matched === undefined) continue;
        const readable = (await this.policy.mayRead?.(absolute)) === true;
        if (readable && options.reads === true) continue;
        if (readable && options.changes !== true) { this.report("unresolvable_path_shape", MAY_CHANGE, matched); continue; }
        this.hit = { matched, ...widened, ...(readable ? { readable } : {}) };
        return true;
      }
      if (this.done) return true;
    }
    const pattern = normalizeGlobSegments(base, segments);
    const target = (this.policy.protectedTargets ?? []).find((entry) => patternCouldReference(pattern, entry.path, options.leadingDot));
    if (target !== undefined) this.hit = { matched: target.matched, ...widened };
    return this.done;
  }

  /** Where a pattern read from `base` starts, and how many `..` lead there: a folder the line makes is not on disk yet. */
  private outOfNew(base: string, segments: readonly GlobSegment[]): readonly [from: string, up: number] {
    let from = base;
    let up = 0;
    while (this.folders.isNew(from) && segments[up]?.length === 2 && segments[up]!.every((token) => token.kind === "char" && token.ch === ".")) {
      from = path.dirname(from);
      up += 1;
    }
    return [from, up];
  }

  /** What a path or glob also names through `/proc` links, each at a step of the budget; past it the guard gives up. */
  private linked<T>(spellings: T[] | "overflow"): T[] {
    if (spellings !== "overflow") return spellings.length === 0 || this.spend(spellings.length) ? spellings : [];
    this.giveUp("a path through more /proc links than the guard follows");
    return [];
  }

  /** A `cd` to a file reads nothing. One that is named from the folder the line starts in counts all the same. */
  private isNoFolder(absolute: string, text: string): boolean {
    return this.folders.isFile(absolute) && !this.folders.first.some((folder) => path.resolve(folder, text) === absolute);
  }

  /** The values `for x in WORD` gives `x`: the literal, or what bash's glob expands to. */
  async loopValues(field: ShellFieldInfo): Promise<string[] | undefined> {
    if (field.literal !== undefined) return [field.literal];
    const glob = field.unknown ? undefined : fieldGlobSegments(field.field.pieces);
    if (glob === undefined || field.field.pieces.some((piece) => piece.kind === "digits")) return undefined;
    const found = new Set<string>();
    for (const base of glob.absolute ? ["/"] : this.folders.current(literalText(field))) {
      const [from, up] = this.outOfNew(base, glob.segments);
      const matches = await this.expand(from, glob.segments.slice(up), this.leadingDot(glob));
      if (matches === "overflow") return undefined;
      if (matches.length === 0) found.add(field.field.pieces.map((piece) => (piece.kind === "lit" ? piece.text : "")).join(""));
      for (const match of matches) found.add(glob.absolute ? match : "../".repeat(up) + match.slice(from.length + (from.endsWith(path.sep) ? 0 : 1)));
    }
    return [...found];
  }

  /**
   * Every directory the line may be in at this point (the caller looks at each, so each costs a step), or undefined after
   * a `cd` the guard cannot follow. `command`: asked for a program that is itself a top-level command of the line
   * (`cd nested && git commit`), which starts where the shell is: after a plain first `cd DIR`, only there.
   */
  possibleCwds(command = false): readonly string[] | undefined {
    if (this.folders.unknown) return undefined;
    if (command && this.only !== undefined) return this.only;
    const directories = [...this.folders.current()];
    return this.spend(directories.length) ? directories : undefined;
  }

  /**
   * Before one command's words are checked: the directories its program moves to (`env -C config cat master.key`
   * reads `config/master.key`). Each `-C` hop is followed from every directory the line may be in, and from the hops
   * before it (`git -C a -C b`, `tar -C a … -C b`). Past {@link MAX_DIRECTORIES}, or the budget, the guard gives up on
   * the line. True when the command has one.
   */
  async enterCommand(fields: readonly ShellFieldInfo[]): Promise<boolean> {
    this.commandCwds = [];
    if (this.policy.protectedPathOf === undefined || this.done) return false;
    const at = fields.findIndex((field) => field.literal !== undefined && CHDIR_PROGRAMS.has(programOf(field.literal)));
    if (at < 0) return false;
    const sudo = fields.some((field) => field.literal !== undefined && programOf(field.literal) === "sudo");
    const here = this.folders.current(`./${fields.map((field) => field.literal ?? "").join("/")}`);
    let bases = [...here];
    for (let i = at + 1; i < fields.length; i += 1) {
      const word = fields[i]!.literal ?? "";
      const long = /^--([a-z-]+)(?:=(.*))?$/su.exec(word);
      const short = /^-[A-Za-z]*?([CD])(.*)$/su.exec(word); // `-D` moves only sudo; elsewhere it defines (`cmake -DNAME=1`)
      let value: ShellFieldInfo | undefined;
      if (long !== null && long[1]!.length >= 2 && CHDIR_LONG.some((name) => name.startsWith(long[1]!))) {
        value = long[2] !== undefined ? literalShellField(long[2]) : fields[++i];
      } else if (short !== null && (short[1] === "C" || sudo)) {
        value = short[2]!.length > 0 ? literalShellField(short[2]!) : fields[++i];
      } else continue;
      if (value?.literal === undefined) continue; // a word known only when the line runs is reported when it is checked
      if (bases.length * 3 > MAX_DIRECTORIES) { // a hop can add a few directories per base
        this.giveUp("more directory changes in one command than the guard follows");
        return false;
      }
      if (!this.spend(bases.length)) return false;
      const next = new Set(bases);
      for (const base of bases) {
        for (const directory of await this.physical(fromDirectory(base, value.literal))) {
          next.add(directory);
          for (const real of await this.realDirectories(directory)) next.add(real);
        }
      }
      bases = [...next];
    }
    this.commandCwds = bases.filter((base) => !here.has(base));
    return this.commandCwds.length > 0;
  }

  /** After one command's words were checked. */
  leaveCommand(): void {
    this.commandCwds = [];
  }

  /**
   * Called for every command of the line. `plain`: the command certainly runs, once, in this shell, with no assignment or
   * redirect of its own; when it is the line's first command and reads `cd DIR` into a directory that exists, the shell is in
   * DIR afterwards ({@link only}). Where else it may be is told by {@link folders}.
   */
  async trackCd(fields: readonly ShellFieldInfo[], home: string | undefined, plain: boolean): Promise<void> {
    const first = !this.walked;
    this.walked = true;
    const program = fields[0]?.literal;
    if (fields.length > 0 && (program === undefined || SHELL_STATE_PROGRAMS.has(program))) this.only = undefined;
    if (!first || !plain || program !== "cd" || !this.follows) return;
    let i = 1;
    while (fields[i]?.literal?.startsWith("-") === true && fields[i]!.literal !== "-") i += 1;
    const target = fields[i];
    const text = target === undefined ? home : target.literal;
    const options = fields.slice(1, i).map((field) => field.literal ?? "");
    if (text === undefined || text === "-" || fields.length !== i + 1 || !options.every((option) => PLAIN_CD_OPTIONS.has(option))) return;
    if (this.policy.directoryOnHost !== undefined) return; // whether a container's cd succeeds is not read from the host
    const [base] = this.folders.current(); // the line's own directory: nothing ran before this cd
    if (base === undefined || !(await enters(path.resolve(base, text)))) return; // the cd fails and the shell stays
    this.only = [];
    for (const directory of [path.resolve(base, text), await physical(base, text, this.realPath)]) {
      this.only.push(directory, (await this.realPath(directory)) ?? directory);
    }
  }

  /**
   * The paths quoted code in a word names. The sandbox's own scan reads the same ones from the line's first directory, so here
   * they count once the line may be in another one, when they are absolute, and in a container, whose words have no other scan.
   */
  private quotedPlaces(text: string): string[] {
    return codePathPieces(text).filter((piece) => this.elsewhere || path.isAbsolute(piece));
  }

  private get elsewhere(): boolean {
    return this.policy.directoryOnHost !== undefined || this.folders.moved || this.commandCwds.length > 0;
  }

  /** The folders above the directories the line may be in, up to the workspace. */
  private foldersAbove(from: readonly string[]): string[] {
    const root = this.policy.root;
    const out = new Set<string>();
    if (root !== undefined) for (let directory of from) {
      while (directory !== root && directory.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)) out.add(directory = path.dirname(directory));
    }
    return [...out];
  }

  /** Every absolute path a word can name (`above`: also from the {@link foldersAbove}): from each directory of `from`, lexically, through symlinked `..` and through `/proc` links. */
  private async resolve(candidate: string, above: boolean, from: readonly string[]): Promise<string[]> {
    if (!path.isAbsolute(candidate) && this.folders.unknown) this.report("unresolvable_path_shape", this.folders.why);
    const out = new Set<string>();
    const higher = above ? this.foldersAbove([...this.folders.current()]) : [];
    const cwds = [...this.folders.current(candidate), ...this.commandCwds, ...higher];
    for (const base of path.isAbsolute(candidate) ? ["/"] : [...from, ...higher]) {
      const spelling = fromDirectory(base, candidate);
      for (const each of [spelling, ...this.linked(procLinkPaths(spelling, cwds))]) for (const absolute of await this.physical(each)) out.add(absolute);
    }
    return [...out];
  }

  /**
   * Where an absolute, unnormalised spelling can lead: lexically and, when it has a `..`, as the kernel resolves it (`..`
   * leaves the REAL parent of a symlink) and as the sandbox's process does ({@link ShellPathPolicy.directoryOnHost}).
   */
  private async physical(spelling: string): Promise<string[]> {
    const out = new Set([path.resolve(spelling)]);
    const parents = spelling.split(SEPARATOR).filter((segment) => segment === "..").length; // each reads a real path
    if (parents === 0 || !this.spend(parents)) return [...out];
    out.add(await kernelPath(spelling, this.realPath));
    const onHost = await this.policy.directoryOnHost?.(spelling);
    if (onHost !== undefined) out.add(onHost);
    return [...out];
  }
}

const FIND_NAME_TESTS = new Set(["-path", "-ipath", "-name", "-iname", "-wholename", "-iwholename", "-regex", "-iregex"]);
const EXCLUDE_ATTACHED = /^--(?:exclude|exclude-dir|ignore|ignore-dir|ignore-pattern)=/;
const EXCLUDE_OPTION = /^--(?:exclude|exclude-dir|ignore|ignore-dir|ignore-pattern)$/;

const isNot = (word: string | undefined): boolean => word === "!" || word === "-not";
const isOr = (word: string | undefined): boolean => word === "-o" || word === "-or";
/** What `find` does with a file: without one of these it prints every file for which the whole expression is true. */
const FIND_ACTS = /^-(?:f?print0?|f?printf|f?ls|exec|execdir|ok|okdir|delete)$/;
/** How many tests of one command are read for {@link findLeavesOut}; each reads the whole expression. Past it a test counts as reading. */
const MAX_FIND_TESTS = 256;
const FIND_RUNS = /^-(?:exec|ok)(?:dir)?$/;

/** The words of a `find` expression, without those of the commands it runs (`-exec grep -o … ;`). */
function findExpression(words: readonly (string | undefined)[]): (string | undefined)[] {
  let runs = false;
  return words.map((word) => {
    const inside = runs;
    runs = runs ? word !== ";" && word !== "+" : FIND_RUNS.test(word ?? "");
    return inside ? undefined : word;
  });
}

/**
 * Whether `find` is sure to leave out what its name test at `at` matches: `! TEST` with no other branch around it (one before it
 * is fine when this one says what to print or run), or a branch
 * `TEST -prune` with `-o` and what is printed or run after it. Anything else counts as reading, such as a second `!`, a negated
 * group, a `,`, a test before `TEST -prune`, or something run earlier in the expression.
 */
function findLeavesOut(words: readonly (string | undefined)[], at: number): boolean {
  const before = words.slice(words.findIndex((word) => word !== undefined && path.basename(word) === "find") + 1, at);
  if (words.includes(",") || before.some((word, index) => FIND_ACTS.test(word ?? "") || (isNot(word) && before[index + 1] === "("))) return false;
  if (isNot(words[at - 1])) {
    return !isNot(words[at - 2]) && !otherBranch(words.slice(at + 2), "(", ")", true) && !otherBranch(before.slice(0, -1).reverse(), ")", "(", !words.slice(at + 2).some((word) => FIND_ACTS.test(word ?? "")));
  }
  const branch = [...before].reverse().find((word) => word !== "(");
  const startsBranch = isOr(branch) || before.every((word) => word !== undefined && (!word.startsWith("-") || /^-(?:[HLP]|maxdepth|xdev|mount)$/.test(word)));
  if (!startsBranch || words.some((word) => word === "-depth" || word === "-d" || word === "-delete")) return false; // -prune does nothing with -depth
  const past = (index: number): number => (words[index] === ")" ? past(index + 1) : index);
  let next = at + 2;
  while (isOr(words[next]) && FIND_NAME_TESTS.has(words[next + 1] ?? "")) next += 3; // ( TEST -o -name OTHER ) -prune
  if (next > at + 2 && words[next] !== ")") return false;
  next = past(next);
  if (words[next] !== "-prune") return false;
  next = past(next + 1);
  const opened = words.slice(0, next).filter((word) => word === "(").length - words.slice(0, next).filter((word) => word === ")").length;
  return opened === 0 && isOr(words[next]) && words.slice(next).some((word) => FIND_ACTS.test(word ?? ""));
}

/** Whether an `-o` stands beside the place `words` lead away from: in its group or one around it. Outside every group, `outermost` says whether it counts. */
function otherBranch(words: readonly (string | undefined)[], opens: string, closes: string, outermost: boolean): boolean {
  let depth = 0;
  let found = false;
  for (const word of words) {
    if (word === opens) depth += 1;
    else if (word === closes && depth > 0) depth -= 1;
    else if (word === closes) { if (found) return true; }
    else if (isOr(word) && depth === 0) found = true;
  }
  return found && outermost;
}

/**
 * The words of one command that only EXCLUDE paths from what a program walks: `find … -not -path P`
 * / `! -name P`, `find … -path P -prune -o`, `--exclude=P` / `--exclude P` (and `-dir`, `--ignore`, `--ignore-pattern`), and
 * `zip … -x P…`. Used only for quoted patterns (see {@link ShellPathTracker.check}).
 */
export function exclusionOperands(fields: readonly ShellFieldInfo[]): Set<ShellFieldInfo> {
  const out = new Set<ShellFieldInfo>();
  const words = findExpression(fields.map((field) => field.literal));
  const zip = fields.some((field) => field.literal !== undefined && programOf(field.literal) === "zip");
  const prunes = words.includes("-prune");
  let tests = 0;
  for (let i = 0; i < fields.length; i += 1) {
    const word = fields[i]!.literal;
    const next = fields[i + 1];
    if (word === undefined) continue;
    if (FIND_NAME_TESTS.has(word) && next !== undefined) {
      if ((prunes || isNot(words[i - 1])) && (tests += 1) <= MAX_FIND_TESTS && findLeavesOut(words, i)) out.add(next);
    }
    else if (EXCLUDE_ATTACHED.test(word)) out.add(fields[i]!);
    else if (EXCLUDE_OPTION.test(word) && next !== undefined) out.add(next);
    else if (zip && (word === "-x" || word === "--exclude")) {
      for (let j = i + 1; j < fields.length && fields[j]!.literal?.startsWith("-") !== true; j += 1) out.add(fields[j]!);
    }
  }
  return out;
}

/** The git commands that take a repository's address (`host:repo`) or a branch mapping (`a:b`), not `REV:FILE`. */
const GIT_REMOTE_COMMANDS = new Set(["clone", "remote", "fetch", "pull", "push", "ls-remote", "submodule", "send-pack", "fetch-pack"]);

/** Whether the words are a git command in which `REV:FILE` and `:/FILE` name files. */
export function readsGitObjects(words: readonly (string | undefined)[]): boolean {
  let at = words.findIndex((word) => word !== undefined && programOf(word) === "git");
  if (at < 0) return false;
  do at += /^(?:-[Cc]|--(?:git-dir|work-tree|namespace))$/.test(words[at] ?? "") ? 2 : 1;
  while (words[at]?.startsWith("-") === true);
  return !GIT_REMOTE_COMMANDS.has(words[at] ?? "");
}

/** The files a word of such a command names: after a `:`, up to the next one, without pathspec magic (`:/`, `:(top)`). git skips what follows `:!` or `:(exclude)`. */
function gitPlaces(word: string): string[] {
  if (/^:(?:[!^]|\([^)]*exclude)/.test(word)) return [];
  const places = withoutWebAddresses(word).replace(/^:\([^)]*\)/, ":").split(":").slice(1);
  return places.map((place) => (word.startsWith(":") ? place.replace(/^\/+/, "") : place)).filter(couldBePath);
}

/** `text` without the `https://host/path` of its web addresses, which names no file; `file:` and a drive (`C://`) stay. */
export const withoutWebAddresses = (text: string): string => text.replace(/(?<![\w.\/~+@%-])(?!fileb?:)[a-z][a-z0-9+-]+:\/\/(?!\/)[\w.\/~+@%-]*/giu, " ");

/** No file has a longer path or name. */
const couldBePath = (text: string): boolean => text.length > 0 && text.length <= 4_096 && !/[^/]{256}/.test(text);

/**
 * A word, and the paths a tool reads out of it: after an `@` (curl's `@FILE`), in a `file:` address, and before the `:/` of a
 * volume mapping (`FILE:/in/container`). What follows another `:` is on another machine (`host:FILE`), a field or a list.
 */
function namedPlaces(word: string): string[] {
  const out = [word];
  const add = (place: string | undefined): void => { if (place !== undefined && couldBePath(place)) out.push(place); };
  const at = word.indexOf("@");
  if (at >= 0) { add(word.slice(at + 1)); add(word.slice(word.lastIndexOf("@") + 1)); }
  add(/(?:^|[=@])fileb?:(?:\/\/)?(.+)/su.exec(word)?.[1]);
  const mapped = word.indexOf(":/");
  if (mapped > 0) add(word.slice(0, mapped));
  return out;
}

/** Where a command's text breaks into words, for the sandbox's own scan of it. */
export const WORD_BREAK = /[\s;&|<>(){}\[\]]+/g;

/**
 * The paths in a word that holds code, such as `'.env','utf8'`: between quotes or backticks, as the value of a comma-separated
 * `key=value` list (`type=bind,source=.ssh`), and where {@link namedPlaces} says. A bare `.git` is not one of them, because
 * lists of folders to skip name it (`['.git','node_modules']`); a path inside it is. `git`: see {@link readsGitObjects}.
 */
export function quotedPathPieces(word: string, git: boolean): string[] {
  return word.split(/(?:\\*["'`])+/)
    .flatMap((part) => (part.includes(",") ? [...part.matchAll(/(?:^|,)\w[\w-]*=([^,]*)/g)].map((match) => match[1]!) : [part]))
    .flatMap((part) => [...namedPlaces(part), ...(git ? gitPlaces(part) : [])])
    .map((place) => (place.indexOf("=") > 0 ? place.slice(place.indexOf("=") + 1) : place))
    .filter((place) => place !== "" && place !== "." && place !== ".." && place !== ".git");
}

/** {@link quotedPathPieces} of a whole text, for the words that hold a quote, a backtick or a comma. */
function codePathPieces(text: string): string[] {
  if (!/["'`,]/.test(text)) return [];
  const git = readsGitObjects(text.split(/[\s"'`,()[\]{}]+/));
  return text.split(WORD_BREAK).filter((word) => /["'`,]/.test(word)).flatMap((word) => quotedPathPieces(word, git)).filter((piece) => !/^-|[*?$]/.test(piece));
}

/**
 * What a quoted pattern that a tool expands (`find -name '.env*'`) may reach: the protected `names` its parts match, and the
 * text before its first wildcard, as a word on its own would. `asks`: only a part with a wildcard among its first two characters
 * matches one (`*env*`), and not another file with the same ending: `*`, `*.test.*` and `*.local` are for files in general.
 * `.git` counts with a path behind it, since `.git*` is mostly `.gitignore`. A pattern that leaves files out (`!P`, git's `:!P`)
 * reaches nothing.
 */
function patternReach(pattern: string, names: readonly string[]): { readonly places: readonly string[]; readonly asks: boolean } {
  if (/^(?:!|:(?:[!^]|\([^)]*exclude))/.test(pattern)) return { places: [], asks: false };
  if (pattern.length > 4_096) return { places: [], asks: !/[\s"'`]/.test(pattern) }; // code and data have one of these
  const places = new Set<string>();
  let asks = false;
  // A `/` in brackets does not end a part. No name has one, so `?` matches at least as much.
  for (const text of braceChoices(pattern.replace(/^:(?:\([^)]*\)|\/)/, "").replace(/\[[^\]/]*\/[^\]]*\]/g, "?"))) {
    const parts = text.split("/");
    const first = parts.findIndex((part) => /[*?[]/.test(part));
    if (first === -1) { places.add(text); continue; }
    const [start, wildcard] = parts[first]!.split(/([*?[])/, 2);
    // `.env.*` starts with `.env`; `secrets.*key` and `secrets?` are mostly text to search for.
    const begins = start!.startsWith(".") ? start!.replace(/\.$/, "") : wildcard === "*" ? start! : "";
    // Without a folder before it, the beginning counts only when it is a protected name.
    const counts = first > 0 || names.some((name) => path.basename(name).toLowerCase() === begins.toLowerCase());
    const reached = new Set(counts ? [begins] : []);
    for (const [index, part] of parts.entries()) {
      if (index < first) continue;
      const last = index === parts.length - 1;
      // A program that is given a pattern does not know groups such as `@(a|b)`.
      const glob = fieldGlobSegments(part.split(/([(\\])/).map((text) => ({ kind: "lit", text, glob: text !== "(" && text !== "\\" })))?.segments[0];
      const matches = (name: string): boolean => (glob === undefined ? name === part : matchGlobSegment(glob, name, false, true));
      const matched = names.filter((name) => !(last && name === ".git") && matches(name));
      if (!/^.?[*?[]/su.test(part)) matched.forEach((name) => reached.add(name));
      else asks ||= matched.some((name) => (name.startsWith(".") || !/^[^*?[]\*$/su.test(part)) && !matches(name.replace(/[a-z]+/i, (stem) => "z".repeat(stem.length))));
    }
    if (first === parts.length - 1) reached.delete(".git");
    reached.delete("");
    for (const name of reached) places.add([...parts.slice(0, first), name].join("/"));
  }
  return { places: [...places], asks };
}

/** `a{b,c}` as `ab` and `ac`. Past 64 of them, whatever follows the first `{` may match anything. */
function braceChoices(pattern: string): string[] {
  let texts = [pattern];
  for (;;) {
    const next = texts.flatMap((text) => {
      const group = /^(.*)\{([^{}]*)\}(.*)$/su.exec(text);
      return group === null ? [text] : group[2]!.split(",").map((choice) => `${group[1]}${choice}${group[3]}`);
    });
    if (next.length > 64) return [pattern.replace(/\{.*$/su, "*")];
    if (next.every((text, index) => text === texts[index])) return next;
    texts = next;
  }
}

const PLAIN_CD_OPTIONS = new Set(["-L", "-P", "--"]);

/** Whether `cd` into `directory` succeeds: it is a directory the shell may search. */
async function enters(directory: string): Promise<boolean> {
  const isDirectory = await askDisk(directory, (each) => stat(each)).then((info) => info.isDirectory(), () => false);
  return isDirectory && (await askDisk(directory, (each) => access(each, constants.X_OK)).then(() => true, () => false));
}

const SEPARATOR = path.sep === "/" ? "/" : /[\\/]/;

/** The absolute, unnormalised spelling of `candidate` seen from `base`: its `..` are kept for {@link kernelPath}. */
function fromDirectory(base: string, candidate: string): string {
  return path.isAbsolute(candidate) ? candidate : `${base}/${candidate}`;
}

/** Resolve `candidate` from `base` the way the kernel does ({@link kernelPath}). */
export function physical(base: string, candidate: string, realPath: PathLookup<string>): Promise<string> {
  return kernelPath(fromDirectory(base, candidate), realPath);
}

/** Resolve an absolute spelling the way the kernel does: `..` leaves the REAL parent of a symlink. */
async function kernelPath(spelling: string, realPath: PathLookup<string>): Promise<string> {
  const { root } = path.parse(spelling);
  let current = root;
  for (const segment of spelling.slice(root.length).split(SEPARATOR)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") current = path.dirname((await realPath(current)) ?? current);
    else current = current.length > LONGEST_PATH ? `${current}${path.sep}${segment}` : path.join(current, segment); // joining rereads it all
  }
  return current;
}

/** The program a word names. Windows also finds it by the name without `.exe`. */
function programOf(word: string): string {
  return process.platform === "win32" ? shellProgramName(word) : path.basename(word);
}
