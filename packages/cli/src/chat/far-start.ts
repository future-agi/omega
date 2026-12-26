/**
 * @module chat/far-start
 *
 * The first thing of every chat on Windows, before the first screen and before anything of the folder is looked at. It runs without
 * @omega/core, so a link is only read here. Where one could lead to another computer the quick start steps aside, and
 * `chatCommand` finds out and asks (far-folder.ts).
 */
import { type Dirent, lstatSync, readdirSync, readlinkSync } from "node:fs";
import path from "node:path";
import { regExpTest } from "../own-fields.js";
import { askTrustForPrograms, directoryTrustAllowsRelaxations } from "./directory-trust.js";

/**
 * What a start follows in a folder that is not trusted, by its way from there. A link with any other name is only a name to it,
 * such as `data` or `Makefile`, and asks nothing. Whoever lets the start read one more file of the folder adds it here.
 */
const FOLLOWED =
  /^(?:agents(?:\.local|\.override)?\.md|claude\.md|gemini\.md|\.cursorrules|package\.json|\.omega(?:\/.+)?|\.claude|\.agents|\.cursor(?:\/rules(?:\/.+)?)?|\.github(?:\/copilot-instructions\.md)?)$/i;
/** The folders among them that can hold such links. What lies in a worktree (`.omega/worktrees/NAME`) is read by the chat that opens it. */
const LOOKED_THROUGH =
  /^\.(?:omega(?!\/worktrees\/.)(?:\/.+)?|cursor(?:\/rules(?:\/.+)?)?|github)$/i;
const DEEPEST = 4;
const MOST_ENTRIES = 5_000;

export interface FollowedLink {
  /** Its way from the open folder, with `/`. */
  readonly name: string;
  readonly at: string;
}

/**
 * The links in `folder` that Omega follows while a chat starts there. `isHere`: whether one of them stays on this computer; then a
 * folder that it leads to is looked through as well.
 */
export function followedLinksIn(
  folder: string,
  isHere: (at: string) => boolean = () => false,
): readonly FollowedLink[] {
  const found: FollowedLink[] = [];
  let left = MOST_ENTRIES;
  const look = (dir: string, before: string, depth: number): void => {
    for (const entry of entriesOf(dir)) {
      if (depth > 0 && (left -= 1) < 0) return;
      const at = path.join(dir, entry.name);
      const name = `${before}${entry.name}`;
      const isLink = entry.isSymbolicLink();
      if (isLink && regExpTest(FOLLOWED, name)) found.push({ name, at });
      if (depth === DEEPEST || !regExpTest(LOOKED_THROUGH, name)) continue;
      if (entry.isDirectory() || (isLink && isHere(at))) look(at, `${name}/`, depth + 1);
    }
  };
  look(path.resolve(folder), "", 0);
  return found;
}
function entriesOf(dir: string): readonly Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Whether a link plainly names a file in `folder`, such as `AGENTS.md -> CLAUDE.md`, with no other link on the way. */
function staysInside(folder: string, { at }: FollowedLink): boolean {
  try {
    const target = path.resolve(path.dirname(at), readlinkSync(at));
    const parts = path.relative(folder, target).split(path.sep);
    if (path.isAbsolute(path.relative(folder, target)) || parts[0] === ".." || parts[0] === "")
      return false;
    let place = folder;
    for (const [n, part] of parts.entries()) {
      place = path.join(place, part);
      const found = lstatSync(place, { throwIfNoEntry: false });
      if (found === undefined) return true; // it leads to nothing
      if (n === parts.length - 1 ? !found.isFile() : !found.isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Called first by every way into a chat. From here on Omega's own git and the programs of the model go by whether the person
 * trusts the folder (own-programs.ts).
 */
export function chatBegins(env: NodeJS.ProcessEnv = process.env): void {
  askTrustForPrograms(env, true);
}

/** Whether `chatCommand` has to look at this folder before a chat opens in it. */
export function canLeadAway(folder: string): boolean {
  if (process.platform !== "win32") return false;
  const top = path.resolve(folder);
  return followedLinksIn(top).some((link) => !staysInside(top, link));
}

/** In a folder that the person trusts nobody is asked, so there a link costs nothing. */
export const isTrustedFolder = (folder: string): boolean =>
  directoryTrustAllowsRelaxations({ workspaceRoot: folder, env: process.env });
