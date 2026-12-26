/**
 * @module shell-line-folders
 *
 * The folders a command line may be in. A relative path means another file after a `cd`, so the guard follows every
 * `cd`, `pushd` and `popd` and checks a relative path from each folder the shell may have been in by then.
 *
 * Two sets are kept. `at` holds the folders the shell may stand in now: the next `cd` starts from these. What is on disk
 * decides where a `cd` leads, unless the line itself makes, moves or removes that folder. `seen` holds every folder the shell
 * was or may have been in: as long as they are few, a path is checked from all of them ({@link current}). Past
 * {@link MAX_FOLDERS} no further folder is followed, and a relative path that comes later is reported.
 *
 * A `cd` may fail although its folder is there now: a program that ran before it may have removed the folder. `stayed` holds
 * where the shell would stand then. A path is checked from there, too, but that alone never makes the line one that is reported.
 */
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import path from "node:path";
import { lookupSpelling } from "./disk-paths.js";
import { regExpExec, regExpTest } from "./own-fields.js";
import type { ShellFieldInfo } from "./shell-line-paths.js";

/** Folders one line may be in; past this they are not followed. */
const MAX_FOLDERS = 1_024;
/** How many folders deep the shell is followed into folders that are not there yet. */
const MAX_NEW_DEPTH = 40;
/** With more folders than this a path is checked only from those the shell may stand in, and from the line's own. */
const FEW_FOLDERS = 64;
/** How much is read from more folders than that, in commands times folders; then the shell is not followed any more. */
const MAX_READ_WIDE = 100_000;
/** The same for the folders the shell stands in only if a `cd` failed: fewer paths are checked from these. */
const MAX_READ_STAYED = 600_000;
/** How much of a line is read again, in commands times the folders each is checked from. */
const MAX_READ_AGAIN = 200_000;
/** What reading one command costs besides its folders. */
const COMMAND_COST = 20;
/** Folders reached from one the line has made that are followed; after more of them the place of the shell is not known. */
const MAX_NESTED = MAX_FOLDERS;
/** More `..` than this in one path are not followed. */
const MAX_UP = 200;
/** From no more new folders than this one path is checked. */
const MAX_NEW = 2_048;
/** Stands for a folder the line makes, whatever its name is. */
const NEW_FOLDER = "-new-folder-";
/** Programs that make, move or remove the folders they are given. */
const CHANGES_ITS_OPERANDS = new Set([
  "chgrp",
  "chmod",
  "chown",
  "cp",
  "ditto",
  "install",
  "ln",
  "mkdir",
  "mount",
  "mv",
  "rename",
  "rimraf",
  "rm",
  "rmdir",
  "rsync",
  "setfacl",
  "trash",
  "umount",
  "unlink",
  "gchgrp",
  "gchmod",
  "gchown",
  "gcp",
  "ginstall",
  "gln",
  "gmkdir",
  "gmv",
  "grm",
  "grmdir",
  "gunlink", // GNU's names on macOS
]);
/** Those of them that make the folders they are given, and leave alone what is there. */
const MAKES_ITS_OPERANDS = new Set(["mkdir", "gmkdir"]);
/** Programs that may do so with any folder below the one they run in. */
const CHANGES_ANY_BELOW = new Set(["7z", "bsdtar", "cpio", "gtar", "patch", "pax", "tar", "unzip"]);
const GIT_MAKES_FOLDERS = new Set(["clone", "submodule", "worktree"]);
const GIT_CHANGES_FOLDERS = new Set([
  "am",
  "apply",
  "checkout",
  "clean",
  "merge",
  "mv",
  "pull",
  "rebase",
  "reset",
  "restore",
  "rm",
  "stash",
  "switch",
]);
const FIND_CHANGES_FOLDERS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir"]);
const PLAIN_CD_OPTION = /^-(?:[LP]+|-)$/;
/** A path longer than this leads nowhere. */
const LONGEST_PATH = 4_096;
/** What a pattern is written with; a list of them (`@(a|b)`) is read as a word that ends before it. */
const PATTERN = /[()|*?[\]]|[@!+]$/;
/** `..`, `../..`: only upwards. */
const ONLY_UP = /^\.\.?(?:\/+\.\.?)*\/*$/;
/** A link to the folder, the root or an open file of a program. */
const PROC_LINK = /(?:^|\/)proc\/.*\/(?:cwd|fd|root)(?:\/|$)/;
const LEAVES_EARLY = new Set(["break", "continue", "return"]);

/** How the paths of a line are looked up. */
export interface ShellFolderDisk {
  /** Where `cd TEXT` leads from `base`: first as bash reads it, then as anything else may. */
  readonly targets: (base: string, text: string) => Promise<readonly string[]>;
  /** Where a folder really is. */
  readonly real: (folder: string) => Promise<readonly string[]>;
  /** For a line that runs in a container: the folder on this disk, if it has it. */
  readonly onHost?: (folder: string) => Promise<string | undefined>;
}

/** Where the shell stood at one point of the line. */
export interface ShellFolderState {
  readonly seen: ReadonlySet<string>;
  readonly at: Set<string>;
  readonly left: ReadonlySet<string>;
  readonly stayed: ReadonlySet<string>;
  readonly nested: ReadonlySet<string>;
  readonly below: ReadonlySet<string>;
  readonly passed: ReadonlySet<string>;
  readonly either: boolean;
  /** What a second reading of the same words depends on, besides where it starts. */
  readonly facts: string;
  readonly moves: number;
  readonly unknown: boolean;
  readonly full: boolean;
}

/** The builtin or program a command runs, past `builtin` and `command`, and the index of its first own word. */
function programOf(fields: readonly ShellFieldInfo[]): {
  readonly name?: string;
  readonly at: number;
} {
  let i = 0;
  while (fields[i]?.literal === "builtin" || fields[i]?.literal === "command") {
    i += 1;
    while (regExpTest(/^-p*$/, fields[i]?.literal ?? "")) i += 1;
    if (fields[i]?.literal === "--") i += 1;
  }
  const name = fields[i]?.literal;
  return { ...(name !== undefined ? { name } : {}), at: i + 1 };
}

/** The folder a `cd` or `pushd` is given. */
export function folderOperand(fields: readonly ShellFieldInfo[]): ShellFieldInfo | undefined {
  const { name, at } = programOf(fields);
  if (name !== "cd" && name !== "pushd") return undefined;
  let i = at;
  while (fields[i]?.literal?.startsWith("-") === true && fields[i]!.literal !== "-")
    if (fields[i++]!.literal === "--") break;
  return fields[i];
}

/** Something the line did for certain, for what comes after it in the same part of the line. */
interface Certain {
  readonly block: number;
  /** After a `&&` or `||`: it counts only in the same list. */
  readonly inList: boolean;
}

export class ShellFolders {
  /** Every folder the shell reading this part may have been in, the line's own first. */
  private readonly seen = new Set<string>();
  /** The folders it may stand in now. */
  private at = new Set<string>();
  /** Where it may stand after the list being read, when `&&` or `||` passes over the rest of it. */
  private passed = new Set<string>();
  /** That list has a `||`: a part of it may have been passed over although a later one runs. */
  private either = false;
  /** Where a `break`, `continue` or `return` may have left a loop or a function. */
  private left = new Set<string>();
  /** Where it stands if an earlier `cd` failed all the same. */
  private stayed = new Set<string>();
  /**
   * When the line, or a program it runs, makes a folder of a name that another folder has, only the run tells where the shell
   * stands, and how deep. It may stand in any new folder below one of these. Nothing is lost by that: a path from there leads to something
   * that was there before only by its `..`, and {@link current} goes through all folders these may lead to.
   */
  private below = new Set<string>();
  /** The folders on disk that a `cd` from {@link below} leads to. After {@link MAX_NESTED} the place is unknown. */
  private nested = new Set<string>();
  /** Counts the parts of the line, as they begin and end. */
  private block = 0;
  /** The folders a `mkdir` just made, before the next `cd`. */
  private made: (Certain & { readonly folders: ReadonlySet<string> }) | undefined;
  /** The last `cd`, when it certainly went from one of `from` to one of `to`: a `cd -` goes back. */
  private last:
    | (Certain & { readonly from: ReadonlySet<string>; readonly to: ReadonlySet<string> })
    | undefined;
  /** The same for every `pushd` that has no `popd` yet. */
  private pushed: readonly (Certain & { readonly from: ReadonlySet<string> })[] = [];
  /** After a `cd` that cannot be followed. */
  unknown = false;
  /** There were more folders than are followed. */
  full = false;
  /** From here on a path is checked only from the line's own folder ({@link narrow}). */
  narrowed = false;
  /** Whether the line's own folder is on this disk, so that the disk tells which folders there are. */
  private onDisk = false;
  /** How many of {@link seen} are the folder the line starts in, as given and as it really is. */
  private startsIn = 0;
  private depth = 0;
  /** Folders the line may make, move or remove; folders below which it may do so; and folders below which it may only move or remove them. */
  private readonly changed = new Set<string>();
  private readonly changedBelow = new Set<string>();
  private readonly removedBelow = new Set<string>();
  /** Folders the line may make with nothing in them, and the folders above {@link changed}: `mkdir -p a/b` makes `a`, too. */
  private readonly mayBeMade = new Set<string>();
  private readonly folders = new Map<string, boolean>();
  private readonly files = new Map<string, boolean>();
  private readonly realFolders = new Map<string, readonly string[]>();
  /** How often a `cd` was read, or a function was called that may have one. */
  private moves = 0;
  /** > 0 while a part of the line is read again. */
  private again = 0;
  private readAgain = 0;
  private readWide = 0;
  private readStayed = 0;

  constructor(private readonly disk: ShellFolderDisk) {}

  /** The line starts in `folder`. */
  async start(folder: string): Promise<void> {
    this.onDisk = (await this.isThere(folder)) === true;
    for (const each of [folder, ...(await this.disk.real(folder))]) {
      this.seen.add(each);
      this.at.add(each);
    }
    this.startsIn = this.seen.size;
    this.depth = folder.split(path.sep).length;
  }

  /** The folders the relative path `text` is checked from. */
  current(text = ""): ReadonlySet<string> {
    const few = this.seen.size <= FEW_FOLDERS;
    const { nested, below } = this;
    if (few && this.stayed.size === 0 && nested.size === 0 && below.size === 0) return this.seen;
    return new Set([
      ...(few ? this.seen : [...[...this.seen].slice(0, this.startsIn), ...this.at]),
      ...this.stayed,
      ...nested,
      ...this.newBelow(text),
    ]);
  }

  /** For each folder of {@link below} so many new ones, one in the other, that the `..` of `text` lead to every folder they can lead to. */
  private newBelow(text: string): string[] {
    if (this.below.size === 0) return []; // an absolute path may lead to where the shell stands, too: /proc/self/cwd
    const count = (part: string): number => part.split("..").length - 1;
    let ups = count(text);
    if (ups > MAX_NEW_DEPTH)
      // a long text, such as a script: the word in it that has the most
      ups = text
        .split(/[\s"'`=,:;(){}<>|&@]+/)
        .reduce((most, part) => Math.max(most, count(part)), 0);
    if (ups > MAX_UP || ups * this.below.size > MAX_NEW) this.unknown = this.full = true;
    const out: string[] = [];
    for (const top of this.below) {
      let folder = top;
      for (let deep = Math.min(ups, MAX_UP); deep > 0 && out.length < MAX_NEW; deep -= 1)
        out.push((folder = path.join(folder, NEW_FOLDER)));
    }
    return out;
  }

  /** Whether `folder` is one the line makes, or stands for one ({@link newBelow}). */
  isNew(folder: string): boolean {
    if (path.basename(folder) === NEW_FOLDER) return true;
    return this.onDisk && !this.isFolder(folder) && this.isNamed(folder);
  }

  /** The folders the line starts in, as given and as it really is. */
  get first(): readonly string[] {
    return [...this.seen].slice(0, this.startsIn);
  }

  /** Whether `file` is there and no folder, and the line does not change that. */
  isFile(file: string): boolean {
    if (!this.onDisk || this.disk.onHost !== undefined || this.isFolder(file)) return false;
    let known = this.files.get(file);
    if (known === undefined) {
      try {
        known = statSync(here(file), { throwIfNoEntry: false })?.isDirectory() === false;
      } catch {
        known = false;
      }
      this.files.set(file, known);
    }
    return known && !this.isNamed(file) && !this.mayBeChanged(file, new Set());
  }

  /** Whether the shell may have left the folder the line starts in. */
  get moved(): boolean {
    return this.seen.size > this.startsIn;
  }

  /** Whether a part of the line is being read again. */
  get readsAgain(): boolean {
    return this.again > 0;
  }

  /** Whether a path is checked from more than a few folders. */
  get wide(): boolean {
    return this.at.size + this.stayed.size + this.nested.size + this.below.size > FEW_FOLDERS;
  }

  /** These are too many: from here on only the line's own folder is known. */
  narrow(): void {
    this.unknown = this.full = this.narrowed = true;
    this.at = new Set([...this.seen].slice(0, this.startsIn));
    this.passed = new Set();
    this.left = new Set();
    this.stayed = new Set();
    this.nested = new Set();
    this.below = new Set();
    this.block += 1;
  }

  /** That costs too much: it ends here, and what follows is not known. */
  stop(): void {
    this.readAgain = Infinity;
    this.unknown = true;
  }

  /** One command is about to be read. False when a part of the line that is read again has taken too long: it is left there. */
  goOn(): boolean {
    if (this.at.size > FEW_FOLDERS && this.again === 0) {
      this.readWide += this.at.size;
      if (this.readWide > MAX_READ_WIDE) this.narrow();
    }
    if (this.again > 0) this.readAgain += this.current().size + COMMAND_COST;
    else if (!this.goThroughStayed()) this.narrow();
    if (this.again === 0 || this.readAgain <= MAX_READ_AGAIN) return true;
    this.unknown = true;
    return false;
  }

  /** In how many folders the shell may stand. */
  get places(): number {
    return this.at.size;
  }

  /** From here on nothing is known about where the shell stands. */
  lose(): void {
    this.unknown = this.full = true;
  }

  /** Why a relative path is asked about once the folder is {@link unknown}. */
  get why(): string {
    return this.full || this.cutShort
      ? "more folders than the guard follows in one line"
      : "a relative path after a cd the guard cannot follow";
  }

  /** Whether some part of the line was not read as often as it may run. */
  get cutShort(): boolean {
    return this.readAgain > MAX_READ_AGAIN;
  }

  state(): ShellFolderState {
    return {
      seen: new Set(this.seen),
      at: new Set(this.at),
      left: new Set(this.left),
      passed: this.passed,
      either: this.either,
      stayed: new Set(this.stayed),
      nested: new Set(this.nested),
      below: new Set(this.below),
      facts: this.facts(),
      moves: this.moves,
      unknown: this.unknown,
      full: this.full,
    };
  }

  /** A subshell ended: the shell stands where it stood before. */
  back(to: ShellFolderState): void {
    this.seen.clear();
    for (const folder of to.seen) this.seen.add(folder);
    this.at = new Set(to.at);
    this.left = new Set(to.left);
    this.stayed = new Set(to.stayed);
    this.nested = new Set(to.nested);
    this.below = new Set(to.below);
    this.block += 1;
  }

  /** What was read since `before` does not count. */
  undo(before: ShellFolderState): void {
    this.back(before);
    this.resume(before);
    this.unknown = before.unknown;
    this.full = before.full;
  }

  /** The shell may stand where it stood at `before`, too. */
  join(before: ShellFolderState | undefined): void {
    this.block += 1;
    for (const folder of before?.at ?? []) this.at.add(folder);
  }

  /** A part of the line begins: it has lists of its own. */
  enter(): ShellFolderState {
    const before = this.state();
    this.block += 1;
    this.passed = new Set();
    this.either = false;
    return before;
  }

  /** The part that began at `before` ended, and may not have run. A subshell has gone {@link back}: that changes nothing then. */
  leave(before: ShellFolderState): void {
    this.join(before);
    this.resume(before);
  }

  /** The list goes on that was being read before. */
  resume(before: ShellFolderState): void {
    this.passed = new Set(before.passed);
    this.either = before.either;
  }

  /** The condition of an `if` or a loop that began at `before` was read: what follows may be passed over. */
  mayStart(before: ShellFolderState | undefined): void {
    this.block += 1;
    for (const folder of this.at) before?.at.add(folder);
  }

  /** What follows runs only after what came before it. */
  and(): void {
    if (this.either) {
      for (const folder of this.passed) this.at.add(folder);
      this.block += 1;
    }
    for (const folder of this.at) this.passed.add(folder);
  }

  /** What follows runs when something before it failed. */
  or(): void {
    this.either = true;
    this.and();
  }

  end(): void {
    if (this.made?.inList === true) this.made = undefined;
    if (this.last?.inList === true) this.last = undefined;
    if (this.pushed.some(({ inList }) => inList)) this.pushed = [];
    for (const folder of this.passed) this.at.add(folder);
    this.passed = new Set();
    this.either = false;
  }

  private facts(): string {
    return `${this.full ? "full" : this.unknown}:${this.changed.size}:${this.changedBelow.size}:${this.removedBelow.size}:${this.mayBeMade.size}:${this.stayed.size}:${this.nested.size}:${this.below.size}`;
  }

  /**
   * A loop ended that began at `before`: `read` reads its body once more, from wherever a round may have left the shell, until
   * no round leads to a new folder. A body without a `cd` leads to none, whatever it does to the folders on disk.
   * `rounds`: how often the loop runs at most.
   */
  async rounds(before: ShellFolderState, rounds: number, read: () => Promise<void>): Promise<void> {
    const starts = new Set(before.at);
    let facts = before.facts;
    for (let round = 1; ; round += 1) {
      for (const folder of this.left) this.at.add(folder);
      const now = this.facts();
      const wasFull = facts.startsWith("full");
      const same =
        [...this.at].every((folder) => starts.has(folder)) &&
        (facts === now || this.moves === before.moves);
      for (const folder of this.at) starts.add(folder);
      this.at = new Set(starts);
      if (same || round >= rounds || wasFull || this.cutShort) break;
      facts = now;
      await this.once(read);
    }
  }

  /** Reads a part of the line one more time. */
  async once(read: () => Promise<void>): Promise<void> {
    this.again += 1;
    this.block += 1;
    try {
      await read();
    } finally {
      this.again -= 1;
      this.block += 1;
    }
  }

  /** The body of a function: `read` reads it from where the shell stands. */
  function(before: ShellFolderState, read: () => Promise<void>): ShellFunctionBody {
    const ends = new Set([...this.at, ...this.left]);
    this.join(before);
    return {
      read,
      starts: new Set(before.at),
      ends,
      facts: this.facts(),
      running: false,
      callsItself: false,
    };
  }

  /** A function is called: its body is read again when it has not been read from here. `sure`: the call certainly happens. */
  async call(body: ShellFunctionBody, sure: boolean): Promise<void> {
    const from = new Set(this.at);
    this.block += 1;
    if (this.moves > 0) this.moves += 1;
    if (body.running) body.callsItself = true;
    else {
      body.running = true;
      const starts = new Set(from);
      while (
        !this.cutShort &&
        ([...starts].some((folder) => !body.starts.has(folder)) ||
          (body.facts !== this.facts() && this.moves > 0))
      ) {
        for (const folder of starts) body.starts.add(folder);
        body.facts = this.facts();
        this.at = new Set(starts);
        try {
          await this.once(body.read);
        } catch (error) {
          body.running = false;
          throw error;
        }
        for (const folder of [...this.at, ...this.left]) {
          body.ends.add(folder);
          if (body.callsItself) starts.add(folder);
        }
        if (!body.callsItself) break; // one call runs it once
      }
      body.running = false;
    }
    this.at = new Set(sure ? body.ends : [...from, ...body.ends]);
  }

  /** `read` handles one value of a loop variable after the other: each starts where the shell stood before the command. */
  async each<T>(values: Iterable<T>, read: (value: T) => Promise<boolean>): Promise<void> {
    const { at: from, block, made, last, pushed } = this;
    const to = new Set<string>();
    const ways: {
      readonly made: typeof made;
      readonly last: typeof last;
      readonly pushed: typeof pushed;
    }[] = [];
    for (const value of values) {
      this.at = new Set(from);
      Object.assign(this, { made, last, pushed });
      const goOn = await read(value);
      for (const folder of this.at) to.add(folder);
      ways.push({ made: this.made, last: this.last, pushed: this.pushed });
      if (!goOn) break;
    }
    this.at = to;
    if (this.block !== block || ways.length === 0) return;
    // Each value did the same: a `mkdir`, a `cd` or a `pushd` from where the shell stood, or nothing of that.
    const [way] = ways;
    this.made = ways.every((each) => each.made !== undefined)
      ? { ...way!.made!, folders: new Set(ways.flatMap((each) => [...each.made!.folders])) }
      : undefined;
    if (ways.some((each) => each.last !== last))
      this.last = ways.every((each) => each.last !== undefined && each.last !== last)
        ? { ...way!.last!, to }
        : undefined;
    if (ways.some((each) => each.pushed.length !== way!.pushed.length)) this.pushed = [];
  }

  /**
   * What one command changes: the folder of the shell, or the folders on disk. `sure`: the command certainly runs, in this
   * shell. True when the shell may stand in a new folder.
   */
  async command(
    fields: readonly ShellFieldInfo[],
    options: {
      readonly home: string | undefined;
      readonly sure: boolean;
      readonly cdPath: boolean;
      /** Where the environment says the shell was before, and whether the line may say something else. */
      readonly previous: string | undefined;
      readonly previousMayDiffer: boolean;
      /** `cd NAME` may go to the folder that a variable names. */
      readonly byVariable: boolean;
    },
  ): Promise<boolean> {
    const program = programOf(fields);
    const { name } = program;
    if (name !== undefined && LEAVES_EARLY.has(name))
      for (const folder of this.at) this.left.add(folder);
    if (name !== "cd" && name !== "pushd" && name !== "popd") {
      this.change(fields, options);
      return false;
    }
    this.moves += 1;
    const before = this.at;
    const size = before.size;
    const plainFrom = program.at;
    let i = plainFrom;
    while (fields[i]?.literal?.startsWith("-") === true && fields[i]!.literal !== "-")
      if (fields[i++]!.literal === "--") break;
    const target = fields[i];
    if (
      name === "popd" ||
      target?.literal === "-" ||
      (name === "pushd" && (target === undefined || target.literal?.startsWith("+") === true))
    ) {
      if (this.goesBack(name, fields.length > (target === undefined ? i : i + 1), options))
        return true;
      this.last = undefined;
      this.pushed = [];
      this.at = new Set([...before, ...this.seen]); // a folder it was in
      if (target?.literal === "-") {
        if (options.previousMayDiffer) this.unknown = true;
        if (options.previous !== undefined && path.isAbsolute(options.previous)) {
          for (const each of [options.previous, ...(await this.real(options.previous))]) {
            this.seen.add(each);
            this.at.add(each);
          }
        }
      }
      return this.at.size > size;
    }
    const text = target === undefined ? options.home : target.literal;
    if (text === undefined || options.cdPath) this.unknown = true;
    if (text === undefined) for (const folder of this.seen) this.at.add(folder);
    if (text === undefined) return this.at.size > size;
    const plain =
      !options.cdPath &&
      fields.length <= i + 1 &&
      fields.slice(plainFrom, i).every((field) => regExpTest(PLAIN_CD_OPTION, field.literal ?? ""));
    const certain = await this.move(
      text,
      options.sure && plain,
      options.byVariable || regExpTest(PATTERN, text),
    );
    const from = { ...this.now(), from: before };
    this.last = certain ? { ...from, to: this.at } : undefined;
    if (name === "pushd") this.pushed = certain ? [...this.pushed, from] : [];
    if (!certain || before.size > 1 || this.at.size > 1) this.made = undefined; // from the one folder it stood in, they are still there
    return [...this.at].some((folder) => !before.has(folder));
  }

  private now(): Certain {
    return { block: this.block, inList: this.passed.size > 0 };
  }

  /** `cd -` and `popd` after a `cd` or `pushd` that certainly went well, in the same part of the line: back to where that came from. */
  private goesBack(
    name: string,
    more: boolean,
    options: {
      readonly sure: boolean;
      readonly cdPath: boolean;
      readonly previousMayDiffer: boolean;
    },
  ): boolean {
    const { last, at } = this;
    const pushed = this.pushed.at(-1);
    const way = name === "popd" ? pushed : name === "cd" ? last : undefined;
    if (
      way === undefined ||
      way.block !== this.block ||
      more ||
      !options.sure ||
      options.cdPath ||
      options.previousMayDiffer
    )
      return false;
    if (
      way === last &&
      (last!.to.size !== at.size || ![...at].every((folder) => last!.to.has(folder)))
    )
      return false;
    for (const folder of way.from) {
      if (
        this.disk.onHost !== undefined ||
        this.mayBeChanged(folder, this.changedBelow) ||
        this.mayBeChanged(folder, this.removedBelow)
      )
        return false;
      if (!this.isFolder(folder) && !this.mayBeMade.has(folder)) return false;
    }
    if (name === "popd") this.pushed = this.pushed.slice(0, -1);
    for (const folder of at) if (!way.from.has(folder)) this.remember(folder);
    this.at = new Set(way.from);
    this.last = { ...this.now(), from: at, to: this.at };
    this.made = undefined;
    return true;
  }

  /** Follows a `cd` to `text`. Whether it certainly goes well, from every folder the shell may stand in. */
  private async move(text: string, sure: boolean, mayName: boolean): Promise<boolean> {
    const from = [...this.at];
    const made = this.made?.block === this.block ? this.made.folders : undefined;
    let certain = true;
    if (this.again > 0) this.readAgain += from.length;
    const targets: {
      readonly base: string;
      readonly target: string;
      readonly others: readonly string[];
      readonly there: boolean | undefined;
      readonly otherThere: boolean;
    }[] = [];
    for (const base of from) {
      const [target = base, ...others] = await this.disk.targets(base, text);
      targets.push({
        base,
        target,
        others,
        there: this.onDisk ? await this.isThere(target) : undefined,
        otherThere:
          this.onDisk &&
          (await Promise.all(others.map((other) => this.isThere(other)))).includes(true),
      });
    }
    const nowhere = !targets.some(({ there, otherThere }) => there === true || otherThere);
    if (nowhere && mayName) this.unknown = true; // no folder of that name: the text stands for another one
    if (regExpTest(PROC_LINK, text)) this.unknown = true; // it goes to where a program stands
    const to = new Set<string>();
    const inNew: string[] = [];
    // Where the line stands further up, and has or makes a folder of that name: `mkdir x; cd x` again does not lead to x/x.
    const found = targets.filter(({ there, target }) => there === true || this.isNamed(target));
    const isNested = (base: string): boolean =>
      found.some((other) => other.base !== base && base.startsWith(other.base + path.sep));
    for (const { base, target, others, there, otherThere } of targets) {
      if (there === false && !otherThere && this.isFile(target)) {
        to.add(base); // it fails, unless a program made it a folder
        this.below.add(this.folderAbove(target));
        certain = false;
        continue;
      }
      const isMade = made?.has(target) === true;
      const mayChange = there === undefined || this.mayBeChanged(target, this.changedBelow);
      // Whether a container's shell may enter a folder is not known here.
      if (
        !sure ||
        (!isMade &&
          (there !== true || mayChange || this.mayBeChanged(target, this.removedBelow))) ||
        this.disk.onHost !== undefined ||
        !(await this.passes(base, text))
      ) {
        to.add(base);
        certain = false;
      }
      // A folder that is not there now, of a name another folder has: a program of the line may make it.
      if (
        there === false &&
        !otherThere &&
        (isMade || this.isNamed(target)
          ? isNested(base)
          : !(nowhere && (mayChange || this.again === 0 || (await this.isThere(base)) === true)))
      ) {
        inNew.push(target);
        certain &&= isMade;
        continue;
      }
      if (
        (this.seen.size >= MAX_FOLDERS && !this.seen.has(target)) ||
        (there !== true && this.isTooDeep(target))
      ) {
        if (there === false && !otherThere) inNew.push(target);
        else this.unknown = this.full = true;
        to.add(base);
        certain = false;
        continue;
      }
      for (const folder of [target, ...others]) {
        for (const each of [folder, ...(await this.real(folder))]) {
          // `cd -P`, or a name that leads nowhere, goes by where a folder really is.
          this.seen.add(each);
          to.add(each);
        }
      }
    }
    if (!this.full) await this.stay(text, targets, to, nowhere);
    if (!this.full) await this.fromNew(text, to, inNew);
    this.at = to;
    return certain;
  }

  /** Follows the `cd` from the new folders the shell may stand in, too. `found`: those it leads to from elsewhere. */
  private async fromNew(
    text: string,
    to: ReadonlySet<string>,
    found: readonly string[],
  ): Promise<void> {
    const next = [...found];
    for (const base of [...this.nested, ...this.newBelow(text)])
      for (const folder of await this.disk.targets(base, text))
        if ((await this.isThere(folder)) !== false || this.isNamed(folder)) next.push(folder);
    for (const each of next) {
      if (!this.isFolder(each)) this.below.add(this.folderAbove(each));
      else
        for (const folder of [each, ...(await this.real(each))])
          if (!to.has(folder)) this.nested.add(folder);
    }
    if (this.nested.size + this.below.size > MAX_NESTED) this.unknown = this.full = true;
  }

  /** The nearest folder above `folder` that is on disk. */
  private folderAbove(folder: string): string {
    let above = path.dirname(folder);
    while (!this.isFolder(above) && above !== path.dirname(above)) above = path.dirname(above);
    return above;
  }

  /** The shell stands in `folder` if a `cd` failed. After {@link MAX_FOLDERS} of them its place is unknown. */
  private remember(folder: string): void {
    if (this.stayed.size < MAX_FOLDERS) this.stayed.add(folder);
    else if (!this.stayed.has(folder)) this.unknown = this.full = true;
  }

  /** All of {@link stayed} is gone through once more. False when that takes too long: the place of the shell is unknown then. */
  private goThroughStayed(): boolean {
    if (this.stayed.size <= FEW_FOLDERS) return true;
    this.readStayed += this.stayed.size;
    if (this.readStayed <= MAX_READ_STAYED) return true;
    this.unknown = this.full = true;
    return false;
  }

  /**
   * Where the same `cd` leaves the shell if it fails, and from where an earlier one that failed left it; `to`: where it may
   * stand anyway. `nowhere`: there is no such folder from where the shell stands, so it may be one from where it was before.
   */
  private async stay(
    text: string,
    targets: readonly { readonly base: string; readonly target: string }[],
    to: ReadonlySet<string>,
    nowhere: boolean,
  ): Promise<void> {
    const stayed: string[] = [];
    for (const { base, target } of targets) {
      const above =
        base === target || base.startsWith(target.endsWith(path.sep) ? target : target + path.sep);
      if (!above || (!regExpTest(ONLY_UP, text) && text.includes(".."))) stayed.push(base); // a folder above is there as long as this one is
    }
    if (!this.goThroughStayed()) return;
    for (const base of this.stayed) {
      for (const folder of await this.disk.targets(base, text))
        if ((await this.isThere(folder)) !== false)
          stayed.push(folder, ...(await this.real(folder)));
        else if (this.isNamed(folder) && !to.has(folder)) this.below.add(this.folderAbove(folder));
    }
    if (nowhere) {
      for (const base of this.seen) {
        const folder = path.resolve(base, text);
        if ((await this.isThere(folder)) === true)
          stayed.push(folder, ...(await this.real(folder)));
      }
    }
    for (const folder of stayed) if (!to.has(folder)) this.remember(folder);
  }

  /** Whether each folder that `text` goes through and leaves by a `..` is there: a `cd` fails otherwise. */
  private async passes(base: string, text: string): Promise<boolean> {
    if (!text.includes("..") || regExpTest(ONLY_UP, text)) return true;
    if (text.length > LONGEST_PATH) return false;
    const start = path.isAbsolute(text) ? path.parse(base).root : base;
    let folder = start;
    for (const part of text.split("/")) {
      if (
        part === ".." &&
        folder !== start &&
        ((await this.isThere(folder)) !== true ||
          this.mayBeChanged(folder, this.changedBelow) ||
          this.mayBeChanged(folder, this.removedBelow))
      )
        return false;
      folder = path.resolve(folder, part);
    }
    return true;
  }

  /** Notes the folders a command may make, move or remove. */
  private change(fields: readonly ShellFieldInfo[], options: { readonly sure: boolean }): void {
    const names = fields.map((field) =>
      field.literal === undefined ? "" : path.basename(field.literal),
    );
    const at = names.findIndex(
      (name, i) =>
        CHANGES_ITS_OPERANDS.has(name) ||
        CHANGES_ANY_BELOW.has(name) ||
        (name === "git" &&
          names
            .slice(i + 1)
            .some((next) => GIT_CHANGES_FOLDERS.has(next) || GIT_MAKES_FOLDERS.has(next))) ||
        (name === "find" && names.slice(i + 1).some((next) => FIND_CHANGES_FOLDERS.has(next))),
    );
    if (at < 0) return;
    const operands = CHANGES_ITS_OPERANDS.has(names[at]!) ? fields.slice(at + 1) : undefined;
    const somewhereBelow =
      names[at] === "find" ||
      (names[at] === "git" && !names.some((next) => GIT_MAKES_FOLDERS.has(next)))
        ? this.removedBelow
        : this.changedBelow;
    const makes = MAKES_ITS_OPERANDS.has(names[at]!);
    if (makes && at === 0 && options.sure) this.noteCertainlyMade(fields.slice(1));
    else this.made = undefined;
    if (names.includes("xargs")) this.changedBelow.add("/"); // the operands are read when the line runs
    const ups = `./${fields.map((field) => field.literal ?? "").join("/")}`;
    for (const base of new Set([
      ...this.at,
      ...(operands === undefined ? [] : [...this.nested, ...this.newBelow(ups)]),
    ])) {
      if (operands === undefined) somewhereBelow.add(base);
      for (const field of operands ?? fields.slice(at + 1)) {
        if (field.unknown) {
          this.changedBelow.add("/");
          continue;
        }
        const text = field.literal ?? "";
        if (field.literal === undefined) {
          const fixed = field.field.pieces.findIndex((piece) => piece.kind !== "lit");
          const start = field.field.pieces
            .slice(0, fixed)
            .map((piece) => (piece.kind === "lit" ? piece.text : ""))
            .join("");
          this.changedBelow.add(
            path.resolve(base, start.endsWith("/") ? start : path.dirname(start)),
          );
          continue;
        }
        const option = regExpExec(/^-(?:-[^=]*=|[A-Za-z])(.+)$/, text)?.[1];
        const named = option ?? (text.startsWith("-") ? undefined : text);
        if (named === undefined) continue;
        if (operands === undefined) somewhereBelow.add(path.resolve(base, named));
        else if (makes) this.noteMade(path.resolve(base, named));
        else this.noteChanged(path.resolve(base, named));
      }
    }
  }

  /** A `mkdir` that certainly runs: which of its folders are there afterwards. */
  private noteCertainlyMade(words: readonly ShellFieldInfo[]): void {
    const known = this.made?.block === this.block ? this.made.folders : undefined;
    this.made = undefined;
    if (!this.onDisk || this.disk.onHost !== undefined) return;
    let withParents = false;
    const names: string[] = [];
    for (const { literal } of words) {
      if (literal === undefined) return;
      if (!literal.startsWith("-")) names.push(literal);
      else if (!regExpTest(/^-[pv]+$/, literal)) return;
      else withParents ||= literal.includes("p");
    }
    const folders = new Set(known);
    for (const base of this.at)
      for (const name of names) {
        if (name === "" || path.isAbsolute(name) || name.split("/").includes("..")) continue;
        const ways: string[] = [];
        for (let each = path.resolve(base, name); each !== base; each = path.dirname(each))
          ways.push(each);
        const parents = ways.slice(1);
        if (ways.some((each) => this.exists(each) && !this.isFolder(each))) continue;
        if (!withParents && !parents.every((each) => this.isFolder(each) || folders.has(each)))
          continue;
        for (const each of withParents ? ways : ways.slice(0, 1)) folders.add(each);
      }
    this.made = { ...this.now(), folders };
  }

  private exists(file: string): boolean {
    try {
      return lstatSync(here(file), { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true;
    }
  }

  /** Whether the line names it as a folder it makes, moves or removes. */
  private isNamed(folder: string): boolean {
    return this.changed.has(folder) || this.mayBeMade.has(folder);
  }

  private isTooDeep(folder: string): boolean {
    return folder.split(path.sep).length > this.depth + MAX_NEW_DEPTH;
  }

  private mayBeChanged(folder: string, below: ReadonlySet<string>): boolean {
    for (let each = folder; ; ) {
      if (this.changed.has(each) || (each !== folder && below.has(each))) return true;
      const parent = path.dirname(each);
      if (parent === each) return false;
      each = parent;
    }
  }

  private noteChanged(folder: string): void {
    this.changed.add(folder);
    this.noteMade(path.dirname(folder));
  }

  private noteMade(folder: string): void {
    for (let each = folder; !this.mayBeMade.has(each); each = path.dirname(each))
      this.mayBeMade.add(each);
  }

  /** Where a folder really is. */
  private async real(folder: string): Promise<readonly string[]> {
    let known = this.realFolders.get(folder);
    if (known === undefined) {
      known = await this.disk.real(folder);
      this.realFolders.set(folder, known);
    }
    return known;
  }

  /** Whether there is a folder of that name the shell can enter; undefined when that is not known here. */
  private async isThere(folder: string): Promise<boolean | undefined> {
    if (this.disk.onHost === undefined)
      return lookupSpelling(folder) === undefined ? undefined : this.isFolder(folder);
    const onHost =
      (await this.disk.onHost(folder)) ?? (await this.disk.onHost(this.byGivenName(folder)));
    return onHost === undefined ? undefined : this.isFolder(onHost);
  }

  /** The line's own folder may have two names, one of them through a link. A container knows what is below it by the given one. */
  private byGivenName(folder: string): string {
    const [given = folder, ...others] = this.first;
    const name = others.find((each) => folder === each || folder.startsWith(each + path.sep));
    return name === undefined ? folder : given + folder.slice(name.length);
  }

  private isFolder(folder: string): boolean {
    let known = this.folders.get(folder);
    if (known === undefined) {
      try {
        known = statSync(here(folder), { throwIfNoEntry: false })?.isDirectory() === true;
        if (known) accessSync(here(folder), constants.X_OK);
      } catch {
        known = false;
      }
      this.folders.set(folder, known);
    }
    return known;
  }
}

/** How to ask the disk about `file`; throws for one on another computer, which is not looked up. */
function here(file: string): string {
  const spelling = lookupSpelling(file);
  if (spelling === undefined) throw new Error("A path on another computer is not looked up.");
  return spelling;
}

/** A function the line defines. */
export interface ShellFunctionBody {
  readonly read: () => Promise<void>;
  /** The folders its body has been read from, and the ones it may end in. */
  readonly starts: Set<string>;
  readonly ends: Set<string>;
  facts: string;
  running: boolean;
  callsItself: boolean;
}
