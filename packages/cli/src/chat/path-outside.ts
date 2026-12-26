/**
 * PATH for a program that may not come from a project: a hook of the company's settings, in a folder that nobody trusted.
 *
 * A folder of PATH is left out when it lies in the project. That is asked of the disk (device and file number) and not of the name: on Windows one
 * folder has several spellings. The project is the whole repository of the open folder, as the question about the folder says it. `npm run` puts the
 * programs of every package above the folder on PATH, so those are left out as well.
 *
 * Not where the project is the home folder, a folder above it or a whole disk: there the person's own programs lie in it too, and without them no
 * hook of the company's would start.
 */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { hasGit } from "./repository-on-disk.js";

export function pathOutside(
  folders: readonly string[],
  value: string,
  home: string = homedir(),
): string {
  const homeAndAbove = new Set(upFrom(home).map(idOf));
  const projects = folders
    .flatMap((folder) => upFrom(folder).filter((place, index) => index === 0 || hasGit(place)))
    .filter((place) => !homeAndAbove.has(idOf(place)) && path.dirname(place) !== place);
  const inProject = new Set(projects.map(idOf));
  const packages = new Set(
    folders
      .flatMap((folder) => upFrom(folder))
      .map((place) => idOf(path.join(place, "node_modules", ".bin"))),
  );
  const isOutside = (entry: string): boolean =>
    path.isAbsolute(entry) &&
    ![...upFrom(entry), ...upFrom(realOf(entry))].some((place) => inProject.has(idOf(place))) &&
    !(projects.length > 0 && packages.has(idOf(entry)));
  return value.split(path.delimiter).filter(isOutside).join(path.delimiter);
}

/** `place` and every folder above it. */
function upFrom(place: string): readonly string[] {
  const found = [path.resolve(place)];
  for (let above = path.dirname(found[0]!); above !== found.at(-1); above = path.dirname(above))
    found.push(above);
  return found;
}

function realOf(place: string): string {
  try {
    return realpathSync(place);
  } catch {
    return place;
  }
}

/** One folder has one of these, whatever way leads there. What is not there, or has no number, goes by its name. */
function idOf(place: string): string {
  try {
    const { dev, ino } = statSync(place, { bigint: true });
    if (ino !== 0n) return `${dev}:${ino}`;
  } catch {
    // It is not there, or nobody can look.
  }
  return process.platform === "win32" ? place.toLowerCase() : place;
}
