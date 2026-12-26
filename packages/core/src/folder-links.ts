/**
 * @module folder-links
 *
 * The links below a folder and where they lead, by names alone: no file is opened. A folder whose names did not change since the last
 * look is not listed again, so the second command in a large project costs little.
 */
import type { Dirent } from "node:fs";
import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { askDisk, isOnThisComputer } from "./disk-paths.js";

export interface FolderLink {
  /** The link as it stands below the folder that was looked at. */
  readonly below: string;
  /** Where it really leads. */
  readonly target: string;
  readonly leadsToFolder: boolean;
}

/** A folder or a link below the folder that is looked at, as the command that goes through it sees it. */
export interface FolderPlace {
  readonly below: string;
  readonly isLink: boolean;
  /** For a link: whether it leads to a folder. */
  readonly isFolder: boolean;
}

/** How a command goes through a folder. */
export interface FolderWay {
  /** Whether it opens a link, or something in a folder. What it does not open is not looked at. */
  readonly opens: (place: FolderPlace) => boolean;
  /** Whether it goes into a folder behind a link. */
  readonly goesIn: boolean;
  /** The project. Behind a link that leads up, a folder around the start is gone through as well when it lies in there. */
  readonly within?: string;
  /** The same place may be opened under one name and left out under another: a folder counts anew for each name. */
  readonly dependsOnPath?: boolean;
}

export interface FolderLinks {
  /** Where the folder really is; undefined for one that is not there. */
  readonly start?: string;
  readonly links: readonly FolderLink[];
  /** Links whose end is another one for each process (`/proc/self/cwd/x`): nobody can say here where the command gets. */
  readonly unclear: readonly string[];
  /** Links to another computer. Nobody has looked at what is there. */
  readonly far: readonly string[];
  /** Not everything could be looked at: there was no time left, or the disk gave an error. */
  readonly isIncomplete: boolean;
}

interface Listed {
  readonly ctimeMs: number;
  readonly folders: readonly string[];
  readonly links: readonly ListedLink[];
}

interface ListedLink {
  readonly place: string;
  /** What it says, as a full path. Undefined when a `..` in it may go back out of another link. */
  readonly says?: string;
  readonly isUnclear?: true;
}

/** How long the look for one command may take. */
export const FOLDER_LINKS_MS = 2_000;
const WIDTH = 64;
/** So many folders are remembered. Past it all are forgotten, and the next look lists them again. */
const MAX_REMEMBERED = 200_000;
/** A folder that changed so shortly ago may change once more under the same date. */
const CLOCK_LAG_MS = 2_000;
const remembered = new Map<string, Listed>();

/** A `..` behind another name: that name may be a link itself. */
const GOES_BACK = /[^./\\][\\/]+\.\.(?:[\\/]|$)/;
const OF_A_PROCESS = /^\/(?:proc|dev\/(?:fd|std(?:in|out|err)))(?:\/|$)/;
/** So often a folder that was looked at is gone through again under another name. */
const MAX_AGAIN = 2_000;

const NOTHING: Listed = { ctimeMs: 0, folders: [], links: [] };
/** Errors of a folder that the command cannot list either, or that is none. */
const NOT_FOR_THE_COMMAND = new Set(["EACCES", "ENOENT", "ENOTDIR", "EPERM"]);
const orNothing = (error: unknown): Listed | undefined =>
  NOT_FOR_THE_COMMAND.has((error as NodeJS.ErrnoException).code ?? "") ? NOTHING : undefined;

/** The folders and links in a folder, undefined when the disk does not say. */
async function listed(folder: string): Promise<Listed | undefined> {
  const info = await askDisk(folder, (each) => lstat(each)).catch(orNothing);
  if (info === undefined) return undefined;
  if (!("isDirectory" in info) || !info.isDirectory()) return NOTHING;
  const known = remembered.get(folder);
  if (known !== undefined && known.ctimeMs === info.ctimeMs) return known;
  const entries = await askDisk(folder, (each) => readdir(each, { withFileTypes: true })).catch(
    orNothing,
  );
  if (!Array.isArray(entries)) return entries;
  const named = (test: (entry: Dirent) => boolean): string[] =>
    entries.filter(test).map((entry) => path.join(folder, entry.name));
  const found = {
    ctimeMs: info.ctimeMs,
    folders: named((entry) => entry.isDirectory()),
    links: await Promise.all(
      named((entry) => entry.isSymbolicLink()).map(async (place): Promise<ListedLink> => {
        const text = await askDisk(place, (each) => readlink(each)).catch(() => "");
        if (OF_A_PROCESS.test(text)) return { place, isUnclear: true };
        return text === "" || GOES_BACK.test(text)
          ? { place }
          : { place, says: path.resolve(folder, text) };
      }),
    ),
  };
  if (Date.now() - info.ctimeMs > CLOCK_LAG_MS) {
    if (remembered.size >= MAX_REMEMBERED) remembered.clear();
    remembered.set(folder, found);
  }
  return found;
}

/** A folder still to be listed: the real one, and its name below the folder that is looked at. */
interface Pending {
  readonly place: string;
  readonly below: string;
  /** The places of the links on the way to it, where a folder is looked at once more under another name. */
  readonly way?: readonly string[];
}

/** The links below `root` that a command opens. `until`: when the look ends, as `performance.now()` tells it. */
export async function linksBelowFolder(
  root: string,
  { opens, goesIn, within, dependsOnPath = false }: FolderWay,
  until: number,
  signal?: AbortSignal,
): Promise<FolderLinks> {
  const links: FolderLink[] = [];
  const unclear: string[] = [];
  const far: string[] = [];
  let isIncomplete = false;
  // Windows calls another computer for the end of a link to it. Only the command itself may do that, once it runs.
  const realOf = async (place: string): Promise<string | undefined> =>
    isOnThisComputer(place)
      ? askDisk(place, (each) => realpath(each)).catch(() => undefined)
      : undefined;
  const start = await realOf(root);
  if (start === undefined) return { links, unclear, far, isIncomplete };
  const project = within === undefined ? undefined : await realOf(within);
  const folders: Pending[] = [{ place: start, below: "" }];
  // Links come after the folders: most lead to one that is known by then, and need no look of their own.
  const waiting: { readonly link: ListedLink; readonly from: Pending }[] = [];
  // Each folder once, whatever its name: a package manager puts every package behind a link as well.
  const seen = new Set<string>();
  const seenAgain = new Set<string>();
  const list = async (item: Pending): Promise<void> => {
    const { place, below, way } = item;
    if (way === undefined ? seen.has(place) : seenAgain.has(`${place}\0${below}`)) return;
    if (way === undefined) seen.add(place);
    else seenAgain.add(`${place}\0${below}`);
    const names = await listed(place);
    if (names === undefined) {
      isIncomplete = true;
      return;
    }
    for (const folder of names.folders) {
      const name = path.join(below, path.basename(folder));
      if (opens({ below: name, isLink: false, isFolder: true }))
        folders.push({ ...item, place: folder, below: name });
    }
    for (const link of names.links) waiting.push({ link, from: item });
  };
  const follow = async ({ link, from }: (typeof waiting)[number]): Promise<void> => {
    const below = path.join(from.below, path.basename(link.place));
    const mayOpen = (): boolean =>
      [true, false].some((isFolder) => opens({ below, isLink: true, isFolder }));
    if (link.isUnclear === true) {
      if (mayOpen()) unclear.push(below);
      return;
    }
    const isKnown = link.says !== undefined && seen.has(link.says);
    const target = isKnown ? link.says : await realOf(link.place);
    if (target === undefined) {
      if (!isOnThisComputer(link.place) && mayOpen()) far.push(below);
      return; // it leads nowhere on this computer
    }
    const leadsToFolder =
      isKnown ||
      (await askDisk(target, (each) => stat(each)).then(
        (info) => info.isDirectory(),
        () => false,
      ));
    if (!opens({ below, isLink: true, isFolder: leadsToFolder })) return;
    links.push({ below, target, leadsToFolder });
    if (!goesIn || !leadsToFolder) return;
    // A folder around the one that is looked at can be the whole disk. In the project it is not, and a link in it can lead on.
    if (isInFolder(target, start) && (project === undefined || !isInFolder(project, target)))
      return;
    const way = [...(from.way ?? []), link.place];
    if (!seen.has(target)) folders.push({ place: target, below });
    // A link back to a folder on the way ends there, as it does for the command.
    else if (dependsOnPath && !way.some((place) => isInFolder(target, place))) {
      if (seenAgain.size < MAX_AGAIN) folders.push({ place: target, below, way });
      else isIncomplete = true;
    }
  };
  while (folders.length > 0 || waiting.length > 0) {
    signal?.throwIfAborted();
    if (performance.now() > until) return { start, links, unclear, far, isIncomplete: true };
    if (folders.length > 0) await Promise.all(folders.splice(-WIDTH).map(list));
    else await Promise.all(waiting.splice(-WIDTH * 4).map(follow));
  }
  return { start, links, unclear, far, isIncomplete };
}

/**
 * Which of `places` are folders, for a command with very many words. Undefined when there was no time to look at all. `realPath` knows
 * what the check of the line has looked up: nothing more is asked about a name that is not there.
 */
export async function foldersAmong(
  places: readonly string[],
  until: number,
  realPath: (place: string) => Promise<string | undefined>,
): Promise<ReadonlySet<string> | undefined> {
  const found = new Set<string>();
  for (let from = 0; from < places.length; from += WIDTH * 4) {
    if (performance.now() > until) return undefined;
    await Promise.all(
      places.slice(from, from + WIDTH * 4).map(async (place) => {
        if ((await realPath(place)) === undefined) return;
        const info = await askDisk(place, (each) => stat(each)).catch(() => undefined);
        if (info?.isDirectory() === true) found.add(place);
      }),
    );
  }
  return found;
}

/** Whether `place` is `folder` or lies in it. Both are real paths. */
export const isInFolder = (folder: string, place: string): boolean =>
  place === folder || place.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);
