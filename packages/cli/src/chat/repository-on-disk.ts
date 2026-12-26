/**
 * @module chat/repository-on-disk
 *
 * The folder of a repository as its files say it, on Windows, where git could be led to another computer. The check before the
 * first screen asks for it too, and that one starts without @omega/core, which other-computer.ts needs. Until that file is loaded
 * no git is started here, and the folder that holds `.git` counts.
 */
import { lstatSync } from "node:fs";
import path from "node:path";
import { canLeadGitAway } from "../own-programs.js";

type OnDisk = (folder: string) => { readonly top?: string; readonly branch?: string } | undefined;
let tell: OnDisk | undefined;
/** Tells how to find it out (other-computer.ts). */
export function tellRepositoryOnDisk(how: OnDisk): void {
  tell = how;
}

/** Undefined where git can be asked. */
export const repositoryOnDisk: OnDisk = (folder) =>
  process.platform === "win32"
    ? (tell?.(folder) ??
      (canLeadGitAway(folder, ["rev-parse"]) ? folderWithGit(folder) : undefined))
    : undefined;

/** The folder with a `.git`, whatever that is. It is not followed. */
function folderWithGit(folder: string): { readonly top?: string } {
  for (let top = path.resolve(folder); ; top = path.dirname(top)) {
    if (hasGit(top)) return { top };
    if (path.dirname(top) === top) return {};
  }
}
/** Whether something in `folder` has the name `.git`: a folder, a file, or a link, which is not followed. */
export const hasGit = (folder: string): boolean => isThere(path.join(folder, ".git"));
function isThere(place: string): boolean {
  try {
    return lstatSync(place, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}
