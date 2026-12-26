/**
 * @module shell-line-glob
 *
 * Pathname expansion for the shell-line guard: which files could an expanded field name once bash
 * globs it? Two answers, both used:
 *
 * - {@link expandGlobOnDisk} does what bash does — walks the directories and matches entries with
 *   bash's default rules (`*` `?` `[…]`, a leading `.` only matched by a literal `.`, `/` never
 *   matched) — so a match can be realpath-checked like any literal path (a symlink named `x` that
 *   points at `.env` is caught). It is bounded: past the budget it reports `overflow`.
 * - {@link patternCouldReference} asks, with no I/O, whether the pattern could name a given protected
 *   path or anything under it (case-insensitively, which only over-matches).
 */
import { readdir } from "node:fs/promises";
import path from "node:path"; import { askDisk } from "./disk-paths.js"; import { driveReadings } from "./windows-paths.js";
import { cannotBeResolved, type PathLookup } from "./path-lookups.js";
import { ownField } from "./own-fields.js";
import type { ShellPiece } from "./shell-line-expand.js";

/** What stands between the names of a path: on Windows the host's own separator, or the `/` of a path of a container. */
const SEPARATOR = path.sep === "/" ? "/" : /[\\/]/;

type GlobToken =
  | { readonly kind: "char"; readonly ch: string }
  | { readonly kind: "star" }
  | { readonly kind: "one" }
  | { readonly kind: "class"; readonly test: (ch: string) => boolean }
  | { readonly kind: "digits" };

export type GlobSegment = readonly GlobToken[];

type CharAtom = { readonly ch: string; readonly active: boolean } | { readonly digits: true };

const POSIX_CLASSES: Record<string, RegExp> = {
  alpha: /[A-Za-z]/, digit: /[0-9]/, alnum: /[A-Za-z0-9]/, upper: /[A-Z]/, lower: /[a-z]/, space: /\s/,
  blank: /[ \t]/, punct: /[!-/:-@[-`{-~]/, xdigit: /[0-9A-Fa-f]/, word: /\w/,
  cntrl: /[^ -~]/, graph: /[^ ]/, print: /./s, ascii: /[\0-\x7F]/
};

/** A pattern by its path segments. `widened`: a bracket expression that shells may read in different ways counts as a `*` in it. */
export interface FieldGlob {
  readonly absolute: boolean;
  /** How many `/` it starts with: with two it names a share on Windows. */
  readonly slashes: number;
  readonly segments: GlobSegment[];
  readonly widened?: boolean;
}

/**
 * Split a field (no `unknown` pieces) into path segments of glob tokens. Returns undefined when the
 * field has no active wildcard: it is then an ordinary literal path.
 */
export function fieldGlobSegments(pieces: readonly ShellPiece[]): FieldGlob | undefined {
  if (!pieces.some((piece) => piece.kind === "digits" || (piece.kind === "lit" && piece.glob && /[*?[]/.test(piece.text)))) return undefined;
  const atoms: CharAtom[] = [];
  for (const piece of pieces) {
    if (piece.kind === "digits") atoms.push({ digits: true });
    else if (piece.kind === "lit") for (const ch of piece.text) atoms.push({ ch, active: piece.glob });
  }
  const segments: GlobToken[][] = [[]];
  let wildcard = false;
  let widened = false;
  let ends: ReturnType<typeof classEnds> | undefined;
  for (let i = 0; i < atoms.length; i += 1) {
    const atom = atoms[i]!;
    const segment = segments[segments.length - 1]!;
    if ("digits" in atom) { segment.push({ kind: "digits" }); wildcard = true; continue; }
    if (atom.ch === "/" || (path.sep === "\\" && atom.ch === "\\")) { segments.push([]); continue; } // on Windows a `\` that is still there stood in quotes or in a value
    if (atom.active && atom.ch === "*") { if (segment[segment.length - 1]?.kind !== "star") segment.push({ kind: "star" }); wildcard = true; continue; }
    if (atom.active && atom.ch === "?") { segment.push({ kind: "one" }); wildcard = true; continue; }
    if (atom.active && atom.ch === "[") {
      const parsed = parseClass(atoms, i + 1, (ends ??= classEnds(atoms)));
      if (parsed !== undefined) { segment.push(parsed.token); i = parsed.end; wildcard = true; widened ||= parsed.token.kind === "star"; continue; }
    }
    segment.push({ kind: "char", ch: atom.ch });
  }
  if (!wildcard) return undefined;
  const absolute = segments[0]!.length === 0 && segments.length > 1;
  const slashes = segments.findIndex((segment) => segment.length > 0);
  return { absolute, slashes: slashes < 0 ? segments.length - 1 : slashes, segments: segments.filter((segment) => segment.length > 0), ...(widened ? { widened } : {}) };
}

/** Where the bracket expression ends that has a member at a place: "open" where shells may differ, undefined where it does not end. */
type ClassEnds = readonly (number | "open" | undefined)[];

/**
 * A bracket expression starting after `[`; quoted members are literal, the closing `]` is unquoted. Where shells may read its end
 * or its members in different ways, everything up to the last `]` of the name counts as a `*`. Which letters outside ASCII a class
 * or a range has depends on the locale, so it may have any of them.
 */
function parseClass(atoms: readonly CharAtom[], from: number, ends: ClassEnds): { readonly end: number; readonly token: GlobToken } | undefined {
  const negate = isActive(atoms[from], "!") || isActive(atoms[from], "^");
  const start = negate ? from + 1 : from;
  // A `]` that comes first is a member.
  const first = isActive(atoms[start], "]") ? classMember(atoms, start) : { next: start };
  const end = first === undefined ? "open" : ends[first.next];
  if (end === undefined) return undefined;
  if (end === "open") {
    let last = start;
    for (let i = start; i < atoms.length && charAt(atoms, i) !== "/"; i += 1) if (isActive(atoms[i], "]")) last = i;
    return { end: last, token: { kind: "star" } };
  }
  const tests: Array<(ch: string) => boolean> = [];
  let byLocale = false;
  for (let i = start; i !== end; ) {
    const member = classMember(atoms, i);
    if (member === undefined) return { end, token: { kind: "class", test: () => true } }; // a number not known here
    tests.push(member.test);
    byLocale ||= member.next > i + 1;
    i = member.next;
  }
  return { end, token: { kind: "class", test: (ch) => (byLocale && ch > "\x7F") || negate !== tests.some((test) => test(ch)) } };
}

function classEnds(atoms: readonly CharAtom[]): ClassEnds {
  const ends = new Array<number | "open" | undefined>(atoms.length).fill(undefined);
  let last: number | undefined;
  let closes = 0;
  for (let i = atoms.length - 1; i >= 0; i -= 1) {
    const atom = atoms[i]!;
    if (isActive(atom, "]")) {
      ends[i] = i;
      last ??= i;
      closes += 1;
    } else if (charAt(atoms, i) === "/") {
      last = undefined;
      closes = 0;
    } else {
      const member = classMember(atoms, i);
      if (member !== undefined) ends[i] = ends[member.next];
      else if (last !== undefined) ends[i] = "digits" in atom && closes === 1 ? last : "open";
    }
  }
  return ends;
}

/** The member of a bracket expression that starts at `i`, and where the next one starts; undefined for one that is not known, or not read alike by every shell. */
function classMember(atoms: readonly CharAtom[], i: number): { readonly next: number; readonly test: (ch: string) => boolean } | undefined {
  const low = charAt(atoms, i);
  if (low === undefined) return undefined;
  if (startsNamed(atoms, i)) {
    let name = "";
    for (let at = i + 2; charAt(atoms, at) !== undefined && /^[a-z]$/.test(charAt(atoms, at)!) && isActive(atoms[at], charAt(atoms, at)!); at += 1) name += charAt(atoms, at)!;
    const after = i + 2 + name.length;
    const known = isActive(atoms[i + 1], ":") && isActive(atoms[after], ":") && isActive(atoms[after + 1], "]") ? ownField(POSIX_CLASSES, name) : undefined;
    return known === undefined ? undefined : { next: after + 2, test: (ch) => known.test(ch) };
  }
  if (isActive(atoms[i + 1], "-") && atoms[i + 2] !== undefined && !isActive(atoms[i + 2], "]") && charAt(atoms, i + 2) !== "/") {
    const high = charAt(atoms, i + 2);
    return high === undefined || startsNamed(atoms, i + 2) ? undefined : { next: i + 3, test: (ch) => ch >= low && ch <= high };
  }
  return { next: i + 1, test: (ch) => ch === low };
}

/** Whether `[:`, `[=` or `[.` stands at `i`. */
const startsNamed = (atoms: readonly CharAtom[], i: number): boolean => isActive(atoms[i], "[") && [":", "=", "."].includes(charAt(atoms, i + 1) ?? "");
const charAt = (atoms: readonly CharAtom[], i: number): string | undefined => {
  const atom = atoms[i];
  return atom !== undefined && "ch" in atom ? atom.ch : undefined;
};
const isActive = (atom: CharAtom | undefined, ch: string): boolean => atom !== undefined && "ch" in atom && atom.active && atom.ch === ch;

export function segmentHasWildcard(segment: GlobSegment): boolean {
  return segment.some((token) => token.kind !== "char");
}

/** How many places of a name are read at the price of one name ({@link GlobBudget.listed}). */
const READ_FOR_ONE = 128;
const SURROGATE = /[\ud800-\udfff]/;

/** Whether `token`, which is no star, stands for the character. */
function isOne(token: GlobToken, ch: string, foldCase: boolean): boolean {
  if (token.kind === "char") return ch === token.ch || (foldCase && ch.toLowerCase() === token.ch.toLowerCase());
  if (token.kind === "digits") return /[0-9-]/.test(ch);
  return token.kind !== "class" || token.test(ch) || (foldCase && (token.test(ch.toLowerCase()) || token.test(ch.toUpperCase())));
}

/**
 * Does `name` match the segment? `leadingDot`: bash's default that a name starting with `.` is only
 * matched by a pattern starting with a literal `.`. `work` is charged for a long name or pattern.
 */
export function matchGlobSegment(segment: GlobSegment, name: string, leadingDot: boolean, foldCase: boolean, work?: { cost: number }): boolean {
  if (leadingDot && name.startsWith(".")) {
    const first = segment.find((token) => token.kind !== "digits"); // a number that is not set is empty
    if (first?.kind !== "char" || first.ch !== ".") return false;
  }
  const chars = SURROGATE.test(name) ? [...name] : name;
  // Where the part of the pattern read so far can end in the name, in order. After a star also everywhere behind the first one.
  let places = [0];
  let star = false;
  let read = chars.length;
  for (const token of segment) {
    if (token.kind === "star") {
      star = true;
      continue;
    }
    const first = places[0]!;
    const count = star ? chars.length + 1 - first : places.length;
    const after: number[] = [];
    let next = 0;
    for (let k = 0; k < count; k += 1) {
      let place = star ? first + k : places[k]!;
      if (token.kind !== "digits") {
        if (place < chars.length && isOne(token, chars[place]!, foldCase)) after.push(place + 1);
      } else if (place >= next) { // not in the number that was read from an earlier place
        for (after.push(place); place < chars.length && isOne(token, chars[place]!, foldCase); after.push(place)) place += 1;
        next = place + 1;
      }
    }
    read += count + 1;
    places = after;
    star = false;
    if (places.length === 0) break;
  }
  if (work !== undefined) work.cost += Math.floor(read / READ_FOR_ONE);
  return places.length > 0 && (star || places.at(-1) === chars.length);
}

const PARENT: GlobSegment = [{ kind: "char", ch: "." }, { kind: "char", ch: "." }];
/**
 * The pattern with `..` in place of each part that an older bash also takes for the folder above, such as `.?`, `.[!a]` and `.*`.
 * Undefined when there is none. `hidden`: a `.*` or `.?*` at the end is not one of them: so the
 * hidden files of a folder are listed, and of the folder above a list shows names at most.
 */
export function withParents(segments: readonly GlobSegment[], hidden = false): GlobSegment[] | undefined {
  const isParent = segments.map((segment, index) =>
    segmentHasWildcard(segment) && matchGlobSegment(segment, "..", true, false) && !(hidden && index === segments.length - 1 && segment.at(-1)!.kind === "star" && segment.slice(1).every((token) => token.kind === "star" || token.kind === "one")));
  return isParent.includes(true) ? segments.map((segment, index) => (isParent[index] === true ? PARENT : segment)) : undefined;
}

/** A part of a pattern as text. A sign that stands for others is a `*`. */
export const textOfSegment = (segment: GlobSegment): string => segment.map((token) => (token.kind === "char" ? token.ch : "*")).join("");

/** Normalise `.` / `..` segments of an absolute pattern (`..` removes the segment before it). */
export function normalizeGlobSegments(base: string, segments: readonly GlobSegment[]): GlobSegment[] {
  const out: GlobSegment[] = base.split(SEPARATOR).filter(Boolean).map((part) => [...part].map((ch) => ({ kind: "char" as const, ch })));
  for (const segment of segments) {
    const text = segmentHasWildcard(segment) ? undefined : segment.map((token) => (token.kind === "char" ? token.ch : "")).join("");
    if (text === ".") continue;
    if (text === "..") { out.pop(); continue; }
    out.push(segment);
  }
  return out;
}

/** Could the (absolute, normalised) pattern name `target` or something under it? */
export function patternCouldReference(pattern: readonly GlobSegment[], target: string, leadingDot: boolean): boolean {
  const parts = target.split(SEPARATOR).filter(Boolean);
  if (pattern.length < parts.length) return false;
  return parts.every((part, index) => matchGlobSegment(pattern[index]!, part, leadingDot, true));
}

/** What listing folders for the patterns of one line may cost ({@link GlobBudget.listed}): about half a second. */
const MAX_LISTED = 500_000;
/** Reading a folder, however few names it has. */
const FOLDER_COST = 50;
/** How many files the patterns of one line may name; each is looked up afterwards. */
const MAX_NAMED = 20_000;

export interface GlobBudget {
  /** From how many spellings of one folder the line is read: every limit counts for one. */
  readonly starts?: number;
  /** What the names in the listed folders have cost so far: a name one, and more for a long name or pattern. */
  readonly listed: { cost: number };
  /** How many names matched so far, without those of a pattern past a limit. */
  named: number;
  /** Real paths, as the rest of the check reads them. */
  readonly realPath: PathLookup<string>;
  /** A cancelled command stops the walk (reported as `overflow`); the sandbox then never spawns it. */
  readonly signal?: AbortSignal;
  /** Where `directory` (`..` kept) is listed when it is not the host directory of that name (a container's path, or one through a link it follows). */
  readonly directoryOnHost?: (directory: string) => Promise<string | undefined>;
  /** A name in `directory` that the host does not list there: the one that leads to the workspace of a container (`workspace` in `/`). */
  readonly nameTowardsWorkspace?: (directory: string) => Promise<string | undefined>;
}

/**
 * Expand the pattern against the filesystem, from `base` (`/` for an absolute pattern), the way bash
 * would. Literal segments (`..` too, never normalised: `wb/..` is the link's real parent) are joined without checking
 * they exist. Returns the matching paths (unnormalised), `overflow` once the budget is spent, or `unread` for a folder whose
 * path is too long to be looked up.
 */
export async function expandGlobOnDisk(base: string, segments: readonly GlobSegment[], leadingDot: boolean, budget: GlobBudget): Promise<string[] | "overflow" | "unread"> {
  const { starts = 1 } = budget;
  let current = [base];
  let named = 0;
  for (const segment of segments) {
    if (!segmentHasWildcard(segment)) {
      const text = segment.map((token) => (token.kind === "char" ? token.ch : "")).join("");
      current = current.map((dir) => joinKept(dir, text));
      continue;
    }
    const next: string[] = [];
    for (const dir of current) {
      if (budget.signal?.aborted === true || budget.listed.cost > MAX_LISTED * starts) return "overflow";
      budget.listed.cost += FOLDER_COST; // a folder that cannot be read costs as much
      const mounted = await budget.nameTowardsWorkspace?.(dir);
      let names: string[];
      try {
        names = await askDisk((await budget.directoryOnHost?.(dir)) ?? dir, (each) => readdir(each));
      } catch {
        if (mounted === undefined && await cannotBeResolved(dir, budget.realPath)) return "unread";
        names = [];
      }
      if (mounted !== undefined && !names.includes(mounted)) names = [...names, mounted];
      budget.listed.cost += names.length;
      if (budget.listed.cost > MAX_LISTED * starts) return "overflow";
      for (const name of names) {
        if (matchGlobSegment(segment, name, leadingDot, false, budget.listed)) next.push(joinKept(dir, name));
        if (budget.listed.cost > MAX_LISTED * starts) return "overflow";
      }
      if (budget.named + named + next.length > MAX_NAMED * starts) return "overflow"; // its matches are not looked up, so not counted
    }
    named += next.length;
    current = next;
    if (current.length === 0) break;
  }
  budget.named += named;
  return current;
}

/** `dir/name` with no `..` resolved away: `path.join` would read `wb/..` lexically, where the kernel leaves the link's real parent. */
function joinKept(dir: string, name: string): string {
  return dir.endsWith(path.sep) ? `${dir}${name}` : `${dir}${path.sep}${name}`;
}

/** The segments of a literal path (`/a/b` -> `a`, `b`), each matching only itself. */
export function literalSegments(text: string): GlobSegment[] {
  return text.split(SEPARATOR).filter(Boolean).map((part) => [...part].map((ch) => ({ kind: "char" as const, ch })));
}

/** The text of a part without a wildcard, undefined for any other. */
const literalPart = (segment: GlobSegment): string | undefined => (segmentHasWildcard(segment) ? undefined : segment.map((token) => (token.kind === "char" ? token.ch : "")).join(""));

/** Whether a pattern starts with a drive (`C:/work/*`): on Windows that is a full path, too. */
export const startsAtDrive = (segments: readonly GlobSegment[]): boolean => segments.length > 1 && /^[a-z]:$/i.test(literalPart(segments[0]!) ?? "");

/** A folder on a drive that a pattern is read from. */
export interface PatternStart {
  readonly folder: string;
  /** The folder as the pattern writes it, with a `/` at its end. */
  readonly written: string;
  /** What is left of the pattern. */
  readonly segments: readonly GlobSegment[];
}

/** The folders on a drive a full pattern leads to on Windows (`windows-paths.ts`); for one that starts with a drive that drive comes first. */
export function patternStarts(segments: readonly GlobSegment[], isShare: boolean, temp: readonly string[]): PatternStart[] | "overflow" {
  const names = segments.map(literalPart);
  if (!startsAtDrive(segments)) {
    const found = driveReadings(names, isShare, temp);
    return found === "overflow" ? found : found.readings.map(({ folder, from, written }) => ({ folder, written, segments: segments.slice(from) }));
  }
  const drive = names[0]!.slice(0, 1);
  const out: PatternStart[] = [{ folder: `${drive.toUpperCase()}:\\`, written: `${drive}:/`, segments: segments.slice(1) }];
  if (!names.includes("..")) return out;
  // The drive is `/c` in Git Bash and `/mnt/c` in WSL. After `cd /usr` it is none at all: that folder was read as one on the drive.
  for (const above of [[drive], ["mnt", drive], []]) {
    const found = driveReadings([...above, ...names.slice(1)], false, temp);
    if (found === "overflow") return found;
    const own = above.length > 0 ? 1 : 0; // the first reading is the pattern itself
    out.push(...found.readings.slice(own).map(({ folder, from, written }) => ({ folder, written, segments: segments.slice(from - above.length + 1) })));
  }
  return out;
}

/**
 * The other spellings an absolute, unnormalised pattern has through a process's `/proc` links: under `/proc/P/root`
 * (P a pid, `self` or `thread-self`; also `/proc/P/task/T/root`) the rest is named from `/`, and under `/proc/P/cwd`
 * from each of `cwds`, so `/proc/self/root/w/s*`, `/proc/1/root/../w/s*` and `/proc/self/cwd/s*` are also read as
 * `/w/s*` and `CWD/s*`. Links are followed until none is left (root links however deep, cwd links up to 4 deep), and each
 * result is absolute and unnormalised: `..` after a root link stays at `/`, as the kernel keeps it. A pattern that needs
 * more than {@link PROC_LINK_STEPS} steps is `overflow`.
 */
export function procLinkPatterns(segments: readonly GlobSegment[], cwds: readonly string[]): GlobSegment[][] | "overflow" {
  const out: GlobSegment[][] = [];
  const queue = [{ segments, cwdLinks: 0 }];
  for (let steps = 0, next = queue.shift(); next !== undefined; steps += 1, next = queue.shift()) {
    if (steps + queue.length > PROC_LINK_STEPS) return "overflow"; // each queued pattern takes a step
    const parts = next.segments.filter((segment) => !(segment.length === 1 && segment[0]!.kind === "char" && segment[0]!.ch === "."));
    const named = (index: number, name: string): boolean => parts[index] !== undefined && matchGlobSegment(parts[index]!, name, false, false);
    const linked: { segments: readonly GlobSegment[]; cwdLinks: number }[] = [];
    for (const link of named(0, "proc") && parts[1] !== undefined ? (named(2, "task") && parts[3] !== undefined ? [2, 4] : [2]) : []) {
      const rest = parts.slice(link + 1);
      if (named(link, "root")) linked.push({ segments: rest, cwdLinks: next.cwdLinks });
      if (named(link, "cwd") && next.cwdLinks < 4) for (const cwd of cwds) linked.push({ segments: [...literalSegments(cwd), ...rest], cwdLinks: next.cwdLinks + 1 });
    }
    if (linked.length === 0 && next.segments !== segments) out.push([...next.segments]);
    queue.push(...linked);
  }
  return out;
}
export const PROC_LINK_STEPS = 4096;

/** {@link procLinkPatterns} for a literal path: the absolute paths it also names (unnormalised, `..` kept). */
export function procLinkPaths(absolute: string, cwds: readonly string[]): string[] | "overflow" {
  const text = (segment: GlobSegment): string => segment.map((token) => (token.kind === "char" ? token.ch : "")).join("");
  const patterns = procLinkPatterns(literalSegments(absolute), cwds);
  return patterns === "overflow" ? patterns : patterns.map((segments) => {
    const named = segments.map(text).join("/");
    return path.isAbsolute(named) ? named : `/${named}`; // the folder a `cwd` link names has a drive or a share on Windows
  });
}
