// The workspace a project is a package of: one concern. npm, pnpm, yarn and bun put a workspace's packages into the root's
// `node_modules` and link the workspace's own packages to each other, so a package cannot load with its own folder alone.
// Only the root's own list decides: a folder above the project counts when its package.json `workspaces` or its
// pnpm-workspace.yaml `packages` names this very package. Nothing here is imported or run. What the worker may load of that
// root is decided in boundary/policy.ts (workspaceFolders).

import { existsSync, lstatSync, readFileSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { linkedWorkspacePackages } from "../boundary/policy.js";
import { withinRoot } from "../worker/installed-runtime.js";

const MAX_LIST_BYTES = 1024 * 1024;
/** Longer than any path that a pattern could stand for. */
const MAX_PATTERN_LENGTH = 4096;

/** The root of the workspace whose list names the package at `projectRoot` (both canonical), or undefined. */
export function studioWorkspaceRoot(projectRoot: string): string | undefined {
  if (!existsSync(path.join(projectRoot, "package.json"))) return undefined;
  for (let dir = path.dirname(projectRoot); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const parts = path.relative(dir, projectRoot).split(path.sep);
    if (!workspaceLists(dir, projectRoot).some((list) => names(list, parts))) continue;
    const modules = path.join(dir, "node_modules");
    if (!existsSync(modules) || ownEntry(modules, projectRoot) !== undefined) return dir;
  }
  return undefined;
}

/**
 * The workspace's packages that the project at `projectRoot` names in its package.json, and those that they name: `omega dev`
 * watches them with it. A workspace links all its packages into the root, so the links alone say nothing about use. A folder
 * around the project, or inside it, is left out: the project's own watch sees those files.
 */
export function studioLinkedPackages(projectRoot: string): readonly string[] {
  const workspace = studioWorkspaceRoot(projectRoot);
  if (workspace === undefined) return [];
  const linked = linkedWorkspacePackages(workspace, projectRoot).map((folder) => ({
    folder,
    ...packageNames(folder),
  }));
  const used = new Set<string>();
  const add = (names: readonly string[]): void => {
    for (const { folder, name, uses } of linked) {
      if (used.has(folder) || name === undefined || !names.includes(name)) continue;
      used.add(folder);
      add(uses);
    }
  };
  add(packageNames(projectRoot).uses);
  return [...used].filter(
    (folder) => !withinRoot(folder, projectRoot) && !withinRoot(projectRoot, folder),
  );
}

/** A package's own name, and the names of the packages it depends on. */
function packageNames(folder: string): {
  readonly name: string | undefined;
  readonly uses: readonly string[];
} {
  const manifest = parsed(listText(path.join(folder, "package.json"), folder) ?? "");
  const name = field(manifest, "name");
  const uses = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ].flatMap((kind) => Object.keys(field(manifest, kind) ?? {}));
  return { name: typeof name === "string" ? name : undefined, uses };
}

function workspaceLists(dir: string, projectRoot: string): readonly (readonly string[])[] {
  const pnpm = listText(path.join(dir, "pnpm-workspace.yaml"), projectRoot);
  const manifest = listText(path.join(dir, "package.json"), projectRoot);
  return [
    pnpm === undefined ? [] : pnpmPackages(pnpm),
    manifest === undefined ? [] : manifestWorkspaces(manifest),
  ];
}

/** The text of a list that is a file of its own and by somebody who may speak for the project ({@link ownEntry}). */
function listText(file: string, projectRoot: string): string | undefined {
  try {
    const stat = ownEntry(file, projectRoot);
    if (stat?.isFile() !== true || stat.size > MAX_LIST_BYTES) return undefined;
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * What stands at `file` itself, never what a link there leads to, when it belongs to the project's owner, to whoever starts
 * Omega or to the administrator. In a shared folder anybody can put a list or a `node_modules` above somebody's project, or a
 * link to a list of theirs. Windows gives every file the same owner here, so there it says nothing.
 */
function ownEntry(file: string, projectRoot: string): Stats | undefined {
  const stat = lstatSync(file);
  return [statSync(projectRoot).uid, process.getuid?.(), 0].includes(stat.uid) ? stat : undefined;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object"
    ? Object.getOwnPropertyDescriptor(value, name)?.value
    : undefined;
}

/** `workspaces` of a package.json: a list, or an object with one under `packages`. */
function manifestWorkspaces(text: string): readonly string[] {
  const workspaces = field(parsed(text), "workspaces");
  const list = Array.isArray(workspaces) ? workspaces : field(workspaces, "packages");
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
}

/** `packages` of a pnpm-workspace.yaml, written as a block list or in brackets. A list written in another way names nothing. */
function pnpmPackages(text: string): readonly string[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start === -1) return [];
  const inline = /^packages\s*:\s*\[(.*)\]\s*(?:#.*)?$/.exec(lines[start]!);
  if (inline !== null)
    return inline[1]!
      .split(",")
      .map(scalar)
      .filter((item) => item !== "");
  const packages: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item === null) break;
    packages.push(scalar(item[1]!));
  }
  return packages;
}

/** One value of a YAML list, without its quotes and a comment behind it. */
function scalar(text: string): string {
  const quoted = /^\s*(["'])(.*?)\1\s*(?:#.*)?$/.exec(text);
  return quoted === null ? text.replace(/\s#.*$/, "").trim() : quoted[2]!;
}

/** Whether a list names the folder `parts` (from the root). One pattern has to match, and none that begins with `!`. */
function names(list: readonly string[], parts: readonly string[]): boolean {
  if (parts.includes("node_modules")) return false;
  const matching = (patterns: readonly string[]): boolean =>
    patterns.some((pattern) => matchesFolder(pattern, parts));
  return (
    matching(list.filter((pattern) => !pattern.startsWith("!"))) &&
    !matching(list.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1)))
  );
}

/**
 * A list comes with a repository, and none may keep the start waiting. So this and {@link ends} never try one way after the
 * other: they keep every place where the pattern can stand after each of its pieces. `**` does not go through a hidden folder.
 */
function matchesFolder(pattern: string, parts: readonly string[]): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return false;
  let places: ReadonlySet<number> = new Set([0]);
  for (const segment of pattern.split("/")) {
    if (segment === "" || segment === ".") continue;
    places =
      segment === "**"
        ? onward(places, parts.length, (place) => !parts[place]?.startsWith("."))
        : step(places, (place) => matchesName(segment, parts[place]));
  }
  return places.has(parts.length);
}

/** `*`, `?` and `{a,b}` in one folder name. A wildcard at the start does not match a hidden folder. */
function matchesName(pattern: string, name: string | undefined): boolean {
  if (name === undefined || (/^[*?]/.test(pattern) && name.startsWith("."))) return false;
  return ends(pattern.replace(/\*+/g, "*"), name, new Set([0])).has(name.length);
}

/** Where in `name` the pattern can end when it begins at one of `starts`. */
function ends(pattern: string, name: string, starts: ReadonlySet<number>): ReadonlySet<number> {
  let places = starts;
  for (let index = 0; index < pattern.length && places.size > 0; index += 1) {
    const sign = pattern[index];
    const close = sign === "{" ? pattern.indexOf("}", index) : -1;
    if (close !== -1) {
      const from = places;
      const choices = pattern.slice(index + 1, close).split(",");
      places = new Set(choices.flatMap((choice) => [...ends(choice, name, from)]));
      index = close;
    } else if (sign === "*") places = onward(places, name.length, () => true);
    else
      places = step(
        places,
        (place) => place < name.length && (sign === "?" || name[place] === sign),
      );
  }
  return places;
}

function step(places: ReadonlySet<number>, fits: (place: number) => boolean): ReadonlySet<number> {
  return new Set([...places].filter(fits).map((place) => place + 1));
}

/** Every place from one of `places` on, as far as `passes` lets it go. */
function onward(
  places: ReadonlySet<number>,
  end: number,
  passes: (place: number) => boolean,
): ReadonlySet<number> {
  const reached = new Set<number>();
  for (let place = 0; place <= end; place += 1)
    if (places.has(place) || (reached.has(place - 1) && passes(place - 1))) reached.add(place);
  return reached;
}
