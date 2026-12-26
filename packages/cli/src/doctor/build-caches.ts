/** The `omega doctor` row for what build tools have downloaded in chats: the folder and how much is in it. */
import { type Dirent, lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { buildCachesFolder } from "../chat/build-caches.js";
import type { DoctorCheckResult } from "./checks.js";

/** Counting stops after this time: the row then says "more than". */
const LONGEST_MS = 2_000;

const entriesOf = (folder: string): readonly Dirent[] => {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** The bytes on the disk below `folder`. No link is followed. */
function sizeOf(
  folder: string,
  until: number,
): { readonly bytes: number; readonly whole: boolean } {
  let bytes = 0;
  const folders = [folder];
  for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
    for (const entry of entriesOf(at)) {
      const place = path.join(at, entry.name);
      if (entry.isDirectory()) folders.push(place);
      bytes += (lstatSync(place, { throwIfNoEntry: false })?.blocks ?? 0) * 512;
    }
    if (Date.now() > until && folders.length > 0) return { bytes, whole: false };
  }
  return { bytes, whole: true };
}

const words = (bytes: number): string =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`;

/** No row while there is no such folder. */
export function checkBuildCaches(
  env: NodeJS.ProcessEnv,
  longestMs = LONGEST_MS,
): DoctorCheckResult | undefined {
  const folder = buildCachesFolder(env);
  if (folder === undefined) return undefined;
  const projects = entriesOf(folder).filter((entry) => entry.isDirectory()).length;
  if (projects === 0) return undefined;
  const { bytes, whole } = sizeOf(folder, Date.now() + longestMs);
  const home = homedir();
  const shown = folder.startsWith(`${home}${path.sep}`) ? `~${folder.slice(home.length)}` : folder;
  return {
    id: "build-caches",
    group: "core",
    label: "build caches",
    status: "ok",
    measured: `${whole ? "" : "more than "}${words(bytes)} of ${projects} project${projects === 1 ? "" : "s"} in ${shown}`,
    expected: "what build tools download in chats; Omega does not delete it",
    fixHint: `when you need the room, close your chats and delete ${shown}; the next build downloads what it needs`,
  };
}
