/**
 * The files of the open project for the `@` menu, so that `@cart` finds src/cart.js. In a git repository git names them, what the
 * project ignores left out; elsewhere they are read folder by folder, the nearest first. Both have a bound of number and time.
 * The names are searched in memory at each letter, a part of them at a time, so that no key waits for it.
 */
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { SandboxDirectoryEntry, SandboxListEntriesOptions } from "@omega/core";
import { execFile } from "../own-programs.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";
import { classifyCompletionEntry, type ChatCompletionPathEntry } from "./input-completion.js";

export interface ProjectFilesSource {
  /** Names and kinds of one folder of the project (`.` is its root). Throws where the chat may not look. */
  readonly list: (
    folder: string,
  ) => Promise<readonly { readonly name: string; readonly kind: string }[]>;
  /** All files as git names them, or undefined where it does not. */
  readonly named: () => Promise<readonly string[] | undefined>;
  /** What stands at a path now; undefined when it is gone or a message may not name it, which sending would refuse. */
  readonly kindOf: (path: string) => Promise<"file" | "directory" | undefined>;
}

export interface FoundPaths {
  readonly entries: readonly ChatCompletionPathEntry[];
  /** False while there is more to read or to look at: asking again finds more. */
  readonly complete: boolean;
  /** Whether every file of the project was looked at. */
  readonly all: boolean;
}

export interface ProjectFiles {
  readonly find: (query: string) => Promise<FoundPaths>;
}

const MOST_PATHS = 50_000;
/** Names from git cost next to nothing to have. */
const MOST_NAMED = 200_000;
const MOST_FOUND = 24;
/** So many paths are looked at for one answer: each costs 10 ms and more, and only the first rows are seen at once. */
const LOOKED_AT_ONCE = 8;
/** So many names are gone through before keys and the screen get their turn. */
const NAMES_AT_ONCE = 5_000;
/** The folders are read for this long at the most, so many at once. */
const READ_MS = 3_000;
const FOLDERS_AT_ONCE = 16;
/** An answer waits this long for a reading that is not at its end. */
const WAIT_MS = 200;
/** After this time the next search reads the folders again, and goes on with the old names until that is done. */
const FRESH_MS = 5_000;
/** Reading again may take a tenth of the time at the most. */
const REST = 10;
const NEVER = new Set([".git", ".omega", "node_modules"]);

interface KnownPath {
  readonly path: string;
  readonly kind: "file" | "directory";
  /** The path in small letters. */
  readonly lower: string;
}
const knownPath = (where: string, kind: KnownPath["kind"]): KnownPath => ({
  path: where,
  kind,
  lower: where.toLowerCase(),
});
const letOthersRun = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function createProjectFiles(source: ProjectFilesSource): ProjectFiles {
  let known: readonly KnownPath[] = [];
  let all = false;
  /** What stands at the paths that were found since the last reading. */
  const kinds = new Map<string, "file" | "directory" | undefined>();
  let reading: { readonly paths: KnownPath[]; readonly done: Promise<void> } | undefined;
  let freshUntil = 0;
  /** The best paths for the letters that were asked for last, so that asking again for more costs nothing. */
  let last:
    | {
        readonly query: string;
        readonly of: readonly KnownPath[];
        readonly best: readonly KnownPath[];
      }
    | undefined;

  /** Whether it came to the end. */
  const read = async (paths: KnownPath[]): Promise<boolean> => {
    const named = await source.named();
    if (named !== undefined) {
      await addWithFolders(named, paths);
      return named.length <= MOST_NAMED;
    }
    const until = performance.now() + READ_MS;
    const isOver = (): boolean => paths.length >= MOST_PATHS || performance.now() > until;
    let folders = ["."];
    while (folders.length > 0 && !isOver()) {
      const below: string[] = [];
      for (let at = 0; at < folders.length && !isOver(); at += FOLDERS_AT_ONCE) {
        const some = folders.slice(at, at + FOLDERS_AT_ONCE);
        for (const [index, entries] of (await Promise.all(some.map(entriesOf))).entries()) {
          const folder = some[index]!;
          for (const { name, kind } of entries) {
            // A link can lead out of the project, or to another computer: it is not followed and not offered.
            if (NEVER.has(name) || (kind !== "file" && kind !== "directory")) continue;
            const where = folder === "." ? name : `${folder}/${name}`;
            if (paths.length < MOST_PATHS) paths.push(knownPath(where, kind));
            if (kind === "directory") below.push(where);
          }
        }
      }
      folders = below;
    }
    return !isOver();
  };
  const entriesOf = async (folder: string): ReturnType<ProjectFilesSource["list"]> => {
    try {
      return await source.list(folder);
    } catch {
      return []; // it may not be looked into, or it is gone
    }
  };
  const refresh = (): void => {
    if (reading !== undefined || performance.now() < freshUntil) return;
    const from = performance.now();
    const paths: KnownPath[] = [];
    const done = read(paths)
      .catch(() => false)
      .then((isWhole) => {
        known = paths;
        all = isWhole;
        kinds.clear();
        last = undefined;
        reading = undefined;
        const now = performance.now();
        freshUntil = now + Math.max(FRESH_MS, REST * (now - from));
      });
    reading = { paths, done };
  };

  /** The best paths; what was found so far when other letters are asked for meanwhile: nobody waits for these any more. */
  const bestOf = async (
    paths: readonly KnownPath[],
    query: string,
  ): Promise<readonly KnownPath[]> => {
    if (last?.query === query && last.of === paths) return last.best;
    const best = bestPaths<KnownPath>(query, MOST_FOUND);
    asked = query;
    for (let at = 0; at < paths.length && asked === query; at += NAMES_AT_ONCE) {
      if (at > 0) await letOthersRun();
      for (const one of paths.slice(at, at + NAMES_AT_ONCE)) best.look(one, one.lower);
    }
    const found = best.take();
    if (paths === known && asked === query) last = { query, of: paths, best: found };
    return found;
  };
  let asked = "";

  return {
    async find(query) {
      refresh();
      const isFirst = known.length === 0;
      if (isFirst && reading !== undefined) {
        await Promise.race([reading.done, new Promise((resolve) => setTimeout(resolve, WAIT_MS))]);
      }
      const now = isFirst && reading !== undefined ? reading : undefined;
      const best = await bestOf(now?.paths ?? known, query);
      if (asked !== query) return { entries: [], complete: false, all: false };
      // A file that the project ignores is offered when its whole path is typed.
      const names = best.length > 0 ? best.map(({ path: where }) => where) : [query];
      const some = names.filter((name) => !kinds.has(name)).slice(0, LOOKED_AT_ONCE);
      const looked = await Promise.all(some.map(source.kindOf));
      for (const [index, name] of some.entries()) kinds.set(name, looked[index]);
      const next = names.findIndex((name) => !kinds.has(name));
      return {
        entries: names.slice(0, next < 0 ? names.length : next).flatMap((name) => {
          const kind = kinds.get(name);
          return kind === undefined ? [] : [{ name, kind }];
        }),
        complete: now === undefined && next < 0,
        all,
      };
    },
  };
}

/** Files, and the folders they stand in. git names a file in the middle of a merge more than once. */
async function addWithFolders(files: readonly string[], paths: KnownPath[]): Promise<void> {
  const had = new Set<string>();
  const add = (where: string, kind: KnownPath["kind"]): boolean => {
    if (had.has(where)) return false;
    had.add(where);
    paths.push(knownPath(where, kind));
    return true;
  };
  for (const [index, file] of files.slice(0, MOST_NAMED).entries()) {
    if (index % NAMES_AT_ONCE === NAMES_AT_ONCE - 1) await letOthersRun();
    const where = file.endsWith("/") ? file.slice(0, -1) : file;
    add(where, where === file ? "file" : "directory");
    let at = where.lastIndexOf("/");
    while (at > 0 && add(where.slice(0, at), "directory")) at = where.lastIndexOf("/", at - 1);
  }
}

/** The paths that hold `query`, the best first: the name itself, its beginning, a word in it, then the rest of the path. */
export function matchPaths<T extends { readonly path: string; readonly kind: string }>(
  paths: readonly T[],
  query: string,
  most: number,
): readonly T[] {
  const best = bestPaths<T>(query, most);
  for (const one of paths) best.look(one, one.path.toLowerCase());
  return best.take();
}

/** Keeps the `most` best of the paths it is shown, without putting all of them in order. */
function bestPaths<T extends { readonly path: string; readonly kind: string }>(
  query: string,
  most: number,
): { readonly look: (one: T, lower: string) => void; readonly take: () => T[] } {
  const letters = query.toLowerCase();
  const byWords = /^[a-z0-9]{4,}$/u.test(letters);
  const best: { readonly one: T; readonly rank: number }[] = [];
  const isBehind = (
    a: { readonly one: T; readonly rank: number },
    one: T,
    rank: number,
  ): boolean =>
    a.rank !== rank
      ? a.rank > rank
      : a.one.path.length !== one.path.length
        ? a.one.path.length > one.path.length
        : a.one.path > one.path;
  return {
    look(one, lower) {
      const found = letters === "" ? undefined : rankOf(one.path, lower, letters, byWords);
      if (found === undefined) return;
      // A folder comes behind the files that fit as well.
      const rank = found * 2 + (one.kind === "directory" ? 1 : 0);
      if (best.length === most && !isBehind(best[most - 1]!, one, rank)) return;
      let at = best.length;
      while (at > 0 && isBehind(best[at - 1]!, one, rank)) at -= 1;
      best.splice(at, 0, { one, rank });
      if (best.length > most) best.pop();
    },
    take: () => best.map(({ one }) => one),
  };
}

function rankOf(where: string, lower: string, asked: string, byWords: boolean): number | undefined {
  const from = where.lastIndexOf("/") + 1;
  const first = lower.indexOf(asked);
  if (first < 0) {
    if (!byWords || !holdsInOrder(lower, asked)) return undefined;
    const ofName = wordsBegunBy(asked, where, lower, from);
    const words = ofName ?? wordsBegunBy(asked, where, lower, 0);
    // Three letters of a word on the average: with fewer, a person's name finds a file in every large project.
    if (words === undefined || words > 1 + asked.length / 3) return undefined;
    return (ofName === undefined ? 16 : lower[from] === asked[0] ? 4 : 10) + Math.min(words, 5);
  }
  const at = first >= from ? first : lower.indexOf(asked, from);
  if (at < 0) return 4;
  if (at > from) return isWordStart(where, at) ? 2 : 3;
  const end = from + asked.length;
  return lower.length === end || lower[end] === "." ? 0 : 1;
}

/** 0: no letter and no digit; 1: a digit; 2: a small letter; 3: a capital one. */
function sortOf(text: string, at: number): 0 | 1 | 2 | 3 {
  const code = text.charCodeAt(at);
  if (code >= 97 && code <= 122) return 2;
  if (code >= 65 && code <= 90) return 3;
  return code >= 48 && code <= 57 ? 1 : 0;
}

/** Whether a word begins there: behind a sign, a capital letter behind a small one, digits behind letters and letters behind digits. */
function isWordStart(text: string, at: number): boolean {
  const now = sortOf(text, at);
  const before = at === 0 ? 0 : sortOf(text, at - 1);
  if (before === 0) return true;
  return now !== before && !(before === 3 && now === 2);
}

/**
 * `livecont` for live-controller.ts: the letters are the beginnings of words, in the order in which the words stand. Says how many
 * words it takes, at the least. Letters that are only scattered over a path say nothing, and in a large project nearly every word
 * would find a file.
 */
function wordsBegunBy(
  asked: string,
  where: string,
  lower: string,
  from: number,
): number | undefined {
  /** The fewest words for so many of the letters. */
  const words: number[] = [0];
  for (let at = from; at < where.length; at += 1) {
    if (sortOf(where, at) === 0 || !isWordStart(where, at)) continue;
    // From the longest beginning to the shortest: a word is used once.
    for (let had = words.length - 1; had >= 0; had -= 1) {
      const count = words[had];
      if (count === undefined) continue;
      for (
        let more = 0;
        had + more < asked.length && lower[at + more] === asked[had + more];
        more += 1
      ) {
        if (more > 0 && (sortOf(where, at + more) === 0 || isWordStart(where, at + more))) break;
        words[had + more + 1] = Math.min(count + 1, words[had + more + 1] ?? Infinity);
      }
    }
  }
  return words[asked.length];
}

function holdsInOrder(text: string, letters: string): boolean {
  let at = -1;
  for (const letter of letters) {
    at = text.indexOf(letter, at + 1);
    if (at < 0) return false;
  }
  return true;
}

interface LooksIntoFolders {
  listEntries(
    folder: string,
    options?: SandboxListEntriesOptions,
  ): Promise<readonly SandboxDirectoryEntry[]>;
  listFiles(folder: string): Promise<readonly string[]>;
}

/** The search for a chat in the folder `root`. `looks` is undefined until the chat has started. */
export function chatProjectFiles(
  root: string,
  looks: () => LooksIntoFolders | undefined,
): ProjectFiles {
  // A home folder is no project: its folders are many, and macOS asks the person before a program reads some of them.
  const inside = path.relative(path.resolve(root), homedir());
  const holdsHome = !inside.startsWith("..") && !path.isAbsolute(inside);
  const files = createProjectFiles({
    list: async (folder) =>
      (await looks()?.listEntries(folder, { maxFileMetadataEntries: 0 })) ?? [],
    named: () => namedByGit(root),
    kindOf: async (where) => {
      const look = looks();
      if (look === undefined || !(await isPlain(root, where))) return undefined;
      let isGone = false;
      const kind = await classifyCompletionEntry(where, async (one) => {
        try {
          return await look.listFiles(one);
        } catch (error) {
          isGone = error instanceof Error && "code" in error && error.code === "ENOENT";
          throw error;
        }
      });
      return isGone || kind === "denied" ? undefined : kind;
    },
  });
  return {
    async find(query) {
      if (holdsHome) return { entries: [], complete: true, all: false };
      if (looks() !== undefined) return files.find(query);
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
      return { entries: [], complete: false, all: false };
    },
  };
}

/**
 * Whether the path stands in the project and no part of it is a link. A link can lead out of it, on Windows to another computer, and
 * nobody asked for that by typing a letter. git names links as it names files.
 */
async function isPlain(root: string, where: string): Promise<boolean> {
  const parts = where.split("/");
  if (parts.includes("..")) return false;
  try {
    for (let count = 1; count <= parts.length; count += 1) {
      if ((await lstat(path.join(root, ...parts.slice(0, count)))).isSymbolicLink()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Tracked files and new ones that are not ignored. Only names: git reads no file for it. */
function namedByGit(root: string): Promise<readonly string[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...NO_GIT_PROGRAMS, "ls-files", "-c", "-o", "--exclude-standard", "-z"],
      {
        cwd: root,
        env: { ...process.env, ...NO_GIT_FETCH },
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: READ_MS,
      },
      (error, stdout) =>
        resolve(error === null ? stdout.split("\0").filter((name) => name !== "") : undefined),
    );
  });
}
