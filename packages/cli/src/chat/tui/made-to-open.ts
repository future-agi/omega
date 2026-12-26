/**
 * What a person wants to see after an answer: the page, the picture or the document that Omega has just made. It is offered
 * first in the list under Down, so that nobody has to look for it in a folder or needs to know a command.
 */
import { statSync } from "node:fs";
import path from "node:path";
import {
  type FileOfChat,
  type FilePlaces,
  fileNow,
  filesOfChat,
  isPage,
  placeInFolder,
} from "./answer-files.js";
import type { TuiMessage } from "./types.js";

/** What the last message has done, for the look at its files. */
export interface LastWork {
  /** The files that it made or changed, helpers' files among them. */
  readonly names: readonly string[];
  readonly since: number;
}

/** Whether a browser shows a page as it lies there (made-pages.ts). `page` is its name below `root`. */
export type OpensAlone = (root: string, page: string) => boolean;

/** Files of one message that are looked at. */
const LOOKED_AT = 60;
/** The clock of a disk can be some milliseconds behind. */
const DISK_CLOCK_LAG_MS = 20;

/** A page that needs a build, a server or a template opens empty or broken. */
export function opensAsItIs(
  file: FileOfChat,
  opensAlone: OpensAlone | undefined,
  places?: FilePlaces,
): boolean {
  if (file.isToLookAt !== true) return false;
  if (!isPage(file.path) || opensAlone === undefined) return true;
  const place = placeInFolder(file.path, places);
  return place !== undefined && opensAlone(place.root, place.name);
}

/**
 * The one file to open: a page that the message made or changed, the one that the answer names before any other; without a page
 * a picture, a table or a document that the answer names and that is of this message.
 */
export function madeToOpen(
  messages: readonly Pick<TuiMessage, "role" | "text">[],
  last: LastWork | undefined,
  opensAlone: OpensAlone,
  places?: FilePlaces,
): FileOfChat | undefined {
  if (last === undefined) return undefined;
  let at = messages.length - 1;
  while (at >= 0 && messages[at]!.role !== "assistant") at -= 1;
  const named = (at < 0 ? [] : filesOfChat([messages[at]!], places).files).filter(
    (file) => file.isToLookAt === true && isSince(file.path, last.since),
  );
  const own = last.names.slice(-LOOKED_AT).flatMap((name) => {
    const file = fileNow({ name, path: name, showsItself: false }, places);
    return file?.isToLookAt === true && !named.some(({ path: one }) => one === file.path)
      ? [file]
      : [];
  });
  const firstPage = (files: readonly FileOfChat[]): FileOfChat | undefined =>
    files
      .filter((file) => isPage(file.path) && opensAsItIs(file, opensAlone, places))
      .sort((a, b) => far(a.path) - far(b.path))[0];
  return firstPage(named) ?? firstPage(own) ?? named.find((file) => !isPage(file.path));
}

/** The start page of a site before its other pages, one higher up before one in a folder below. */
const far = (file: string): number =>
  (/^index\.html?$/iu.test(path.basename(file)) ? 0 : 1_000) + file.split(path.sep).length;

function isSince(file: string, since: number): boolean {
  try {
    return statSync(file).mtimeMs >= since - DISK_CLOCK_LAG_MS;
  } catch {
    return false;
  }
}
