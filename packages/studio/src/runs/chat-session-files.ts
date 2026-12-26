// The record files of the project's saved `omega chat` sessions: what the Runs page and the transcript route may read. A
// cloned project can bring a link to another folder's chats, which are not this project's, so a link that git tracks and
// that leads out of the repository is not followed: `.omega`, the store's folders and a single record file alike. A link
// the person made is followed, as `omega chat` does. The CLI asks the same in chat/chats-place.ts, where such chats are
// kept apart until the folder is trusted; Studio does not know about trust, so here the link stays closed.

import { existsSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { gitTrackedLinks } from "./git-tracked-links.js";

/** The folder `omega chat` keeps its session records in, under the project. */
export const CHAT_SESSION_RECORDS = path.join(".omega", "chat-sessions.v2", "records");

/** The names of the record files in the project's {@link CHAT_SESSION_RECORDS}; none when there is no such folder or it is not the project's own. */
export async function chatSessionRecordNames(projectRoot: string): Promise<string[]> {
  const records = path.join(projectRoot, CHAT_SESSION_RECORDS);
  const store = path.dirname(records);
  for (const folder of [path.dirname(store), store, records]) {
    if ((await linksOfOthers(path.dirname(folder), [path.basename(folder)])).size > 0) return [];
  }
  const files = await readdir(records, { withFileTypes: true }).catch(() => []);
  const linked = files.filter((file) => file.isSymbolicLink()).map((file) => file.name);
  const others = await linksOfOthers(records, linked);
  return files
    .map((file) => file.name)
    .filter((name) => name.endsWith(".json") && !others.has(name));
}

/** Those of `names` in `directory` that are links out of the repository which git tracks, or cannot tell about. */
async function linksOfOthers(
  directory: string,
  names: readonly string[],
): Promise<ReadonlySet<string>> {
  const folder = await realpath(directory).catch(() => directory);
  const top = repositoryOf(folder);
  if (top === undefined) return new Set();
  const leadingOut = new Map<string, string>();
  for (const name of names) {
    const link = path.join(folder, name);
    const entry = await linkAt(link);
    if (entry === undefined) continue;
    const place = await realpath(link).catch(() => undefined);
    if (place === undefined || !isIn(place, top)) leadingOut.set(name, entry);
  }
  if (leadingOut.size === 0) return new Set();
  const tracked = await trackedLinks(top).catch(() => undefined);
  return new Set(
    [...leadingOut]
      .filter(([, entry]) => tracked === undefined || tracked.has(entry))
      .map(([name]) => name),
  );
}

/** What the disk knows the link at `file` by (the link itself, not where it leads); undefined when no link is there. */
async function linkAt(file: string): Promise<string | undefined> {
  const info = await lstat(file, { bigint: true }).catch(() => undefined);
  return info?.isSymbolicLink() === true ? `${info.dev}:${info.ino}` : undefined;
}

/**
 * The links git tracks in the repository at `top`, as {@link linkAt} gives them. Not by name: a disk of macOS or Windows opens `.omega` also where git
 * lists `.OMEGA`. Throws when git cannot tell.
 */
async function trackedLinks(top: string): Promise<ReadonlySet<string>> {
  const entries = new Set<string>();
  for (const name of await gitTrackedLinks(top)) {
    const entry = await linkAt(path.join(top, name));
    if (entry !== undefined) entries.add(entry);
  }
  return entries;
}

/** The folder with `.git` that holds `folder`; undefined outside a repository. */
function repositoryOf(folder: string): string | undefined {
  for (let at = folder; ; at = path.dirname(at)) {
    if (existsSync(path.join(at, ".git"))) return at;
    if (path.dirname(at) === at) return undefined;
  }
}

function isIn(place: string, folder: string): boolean {
  const relative = path.relative(folder, place);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
