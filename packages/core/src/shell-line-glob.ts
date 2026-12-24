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
import path from "node:path"; import { askDisk } from "./disk-paths.js";
import { cannotBeResolved, type PathLookup } from "./path-lookups.js";
import type { ShellPiece } from "./shell-line-expand.js";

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
  blank: /[ \t]/, punct: /[!-/:-@[-`{-~]/, xdigit: /[0-9A-Fa-f]/, word: /\w/
};

/**
 * Split a field (no `unknown` pieces) into path segments of glob tokens. Returns undefined when the
 * field has no active wildcard: it is then an ordinary literal path.
 */
export function fieldGlobSegments(pieces: readonly ShellPiece[]): { readonly absolute: boolean; readonly segments: GlobSegment[] } | undefined {
  if (!pieces.some((piece) => piece.kind === "digits" || (piece.kind === "lit" && piece.glob && /[*?[]/.test(piece.text)))) return undefined;
  const atoms: CharAtom[] = [];
  for (const piece of pieces) {
    if (piece.kind === "digits") atoms.push({ digits: true });
    else if (piece.kind === "lit") for (const ch of piece.text) atoms.push({ ch, active: piece.glob });
  }
  const segments: GlobToken[][] = [[]];
  let wildcard = false;
  for (let i = 0; i < atoms.length; i += 1) {
    const atom = atoms[i]!;
    const segment = segments[segments.length - 1]!;
    if ("digits" in atom) { segment.push({ kind: "digits" }); wildcard = true; continue; }
    if (atom.ch === "/") { segments.push([]); continue; }
    if (atom.active && atom.ch === "*") { if (segment[segment.length - 1]?.kind !== "star") segment.push({ kind: "star" }); wildcard = true; continue; }
    if (atom.active && atom.ch === "?") { segment.push({ kind: "one" }); wildcard = true; continue; }
    if (atom.active && atom.ch === "[") {
      const parsed = parseClass(atoms, i + 1);
      if (parsed !== undefined) { segment.push({ kind: "class", test: parsed.test }); i = parsed.end; wildcard = true; continue; }
    }
    segment.push({ kind: "char", ch: atom.ch });
  }
  if (!wildcard) return undefined;
  const absolute = segments[0]!.length === 0 && segments.length > 1;
  return { absolute, segments: segments.filter((segment) => segment.length > 0) };
}

/** A bracket expression starting after `[`; quoted members are literal, the closing `]` is unquoted. */
function parseClass(atoms: readonly CharAtom[], from: number): { readonly end: number; readonly test: (ch: string) => boolean } | undefined {
  let i = from;
  let negate = false;
  const first = atoms[i];
  if (first !== undefined && "ch" in first && first.active && (first.ch === "!" || first.ch === "^")) { negate = true; i += 1; }
  const tests: Array<(ch: string) => boolean> = [];
  let firstMember = true;
  for (; i < atoms.length; i += 1) {
    const atom = atoms[i]!;
    if ("digits" in atom) return { end: skipToClose(atoms, i), test: () => true };
    if (atom.ch === "/") return undefined;
    if (atom.active && atom.ch === "]" && !firstMember) {
      return { end: i, test: (ch) => negate !== tests.some((test) => test(ch)) };
    }
    firstMember = false;
    if (atom.active && atom.ch === "[" && atoms[i + 1] !== undefined && "ch" in atoms[i + 1]! && (atoms[i + 1] as { ch: string }).ch === ":") {
      const rest = atoms.slice(i + 2).map((a) => ("ch" in a ? a.ch : "\u0000")).join("");
      const name = /^([a-z]+):\]/.exec(rest)?.[1];
      if (name !== undefined) {
        const regex = POSIX_CLASSES[name];
        tests.push(regex !== undefined ? (ch) => regex.test(ch) : () => true);
        i += name.length + 3;
        continue;
      }
    }
    const next = atoms[i + 1];
    const after = atoms[i + 2];
    if (next !== undefined && "ch" in next && next.active && next.ch === "-" && after !== undefined && "ch" in after && !(after.active && after.ch === "]")) {
      const low = atom.ch;
      const high = after.ch;
      tests.push((ch) => ch >= low && ch <= high);
      i += 2;
      continue;
    }
    const member = atom.ch;
    tests.push((ch) => ch === member);
  }
  return undefined;
}

function skipToClose(atoms: readonly CharAtom[], from: number): number {
  for (let i = from; i < atoms.length; i += 1) {
    const atom = atoms[i]!;
    if ("ch" in atom && atom.active && atom.ch === "]") return i;
  }
  return atoms.length - 1;
}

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

/** Normalise `.` / `..` segments of an absolute pattern (`..` removes the segment before it). */
export function normalizeGlobSegments(base: string, segments: readonly GlobSegment[]): GlobSegment[] {
  const out: GlobSegment[] = base.split(path.sep).filter(Boolean).map((part) => [...part].map((ch) => ({ kind: "char" as const, ch })));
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
  const parts = target.split(path.sep).filter(Boolean);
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
}

/**
 * Expand the pattern against the filesystem, from `base` (`/` for an absolute pattern), the way bash
 * would. Literal segments (`..` too, never normalised: `wb/..` is the link's real parent) are joined without checking
 * they exist. Returns the matching paths (unnormalised), `overflow` once the budget is spent, or `unread` for a folder whose
 * path is too long to be looked up.
 */
export async function expandGlobOnDisk(base: string, segments: readonly GlobSegment[], leadingDot: boolean, budget: GlobBudget): Promise<string[] | "overflow" | "unread"> {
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
      if (budget.signal?.aborted === true || budget.listed.cost > MAX_LISTED) return "overflow";
      budget.listed.cost += FOLDER_COST; // a folder that cannot be read costs as much
      let names: string[];
      try {
        names = await askDisk((await budget.directoryOnHost?.(dir)) ?? dir, (each) => readdir(each));
      } catch {
        if (await cannotBeResolved(dir, budget.realPath)) return "unread";
        names = [];
      }
      budget.listed.cost += names.length;
      if (budget.listed.cost > MAX_LISTED) return "overflow";
      for (const name of names) {
        if (matchGlobSegment(segment, name, leadingDot, false, budget.listed)) next.push(joinKept(dir, name));
        if (budget.listed.cost > MAX_LISTED) return "overflow";
      }
      if (budget.named + named + next.length > MAX_NAMED) return "overflow"; // its matches are not looked up, so not counted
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
  return text.split("/").filter(Boolean).map((part) => [...part].map((ch) => ({ kind: "char" as const, ch })));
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
  return patterns === "overflow" ? patterns : patterns.map((segments) => `/${segments.map(text).join("/")}`);
}
