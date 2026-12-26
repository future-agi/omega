/**
 * @module sandbox-build-cache-links
 *
 * Links from a project's folder for caches (`sandbox-build-caches.ts`) to what the person has already, so that nothing is
 * downloaded twice. A command can read through such a link and not write: the kernel looks at the place itself.
 *
 * Commands can write in that folder. So Omega itself only looks there and writes down in {@link CacheLinks} what is missing;
 * {@link CACHE_LINKS_SCRIPT} makes it, under the same hold as the command. Names that come from the project's lock files are
 * checked letter by letter before they become a path.
 */
import { regExpTest } from "./own-fields.js";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

interface Project {
  readonly root: string;
  readonly cwd: string;
}

/** The most entries that one tool gets linked at one time. */
const MOST = 20_000;

/** What is still to be done in the folder `base`: every place is one below it. */
export interface CacheLinks {
  readonly base: string;
  /** `[place, what it leads to]` */
  readonly make: [string, string][];
  /** Links whose target is gone: a download needs their name. */
  readonly drop: string[];
}

/**
 * Does what {@link cacheLinksText} says on stdin, in the folder `$1`. It is for the shell of a held command, which can write in that
 * folder, the project and the temp directory only. Nothing that is there is replaced.
 */
export const CACHE_LINKS_SCRIPT = `umask 077; cd -- "$1" || exit 0; set --
while IFS= read -r line; do case $line in
  -*) at=\${line#-}; [ -L "$at" ] && [ ! -e "$at" ] && rm -f -- "$at" ;;
  =) mkdir -p -- "$@"; set -- ;;
  +*) ln -s -- "$@" "\${line#+}/"; set -- ;;
  *) set -- "$@" "$line" ;;
esac; done 2>/dev/null; exit 0`;

/** So many names go to one call of a program. */
const AT_ONCE = 200;

/**
 * `links` for {@link CACHE_LINKS_SCRIPT}, line by line: `-<dead link>`; folders to make, and `=`; what to link, and
 * `+<folder>` for it. A link has the name of what it leads to.
 */
export function cacheLinksText({ make, drop }: CacheLinks): string {
  const folders = new Map<string, string[]>();
  for (const [place, target] of make) {
    if (/[\r\n]/u.test(`${place}${target}`)) continue;
    const folder = path.dirname(place),
      there = folders.get(folder);
    if (there === undefined) folders.set(folder, [target]);
    else there.push(target);
  }
  const parts = <T>(all: readonly T[]): T[][] =>
    Array.from({ length: Math.ceil(all.length / AT_ONCE) }, (_, at) =>
      all.slice(at * AT_ONCE, (at + 1) * AT_ONCE),
    );
  return [
    ...drop.filter((place) => !/[\r\n]/u.test(place)).map((place) => `-${place}`),
    ...parts([...folders.keys()]).flatMap((some) => [...some, "="]),
    ...[...folders].flatMap(([folder, targets]) =>
      parts(targets).flatMap((some) => [...some, `+${folder}`]),
    ),
    "",
  ].join("\n");
}

export function namesIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

const isFolder = (at: string): boolean => {
  try {
    return statSync(at).isDirectory();
  } catch {
    return false;
  }
};

/** Whether `at` is a link whose target is gone. */
function isDead(at: string): boolean {
  try {
    return lstatSync(at).isSymbolicLink() && statSync(at, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** Everything that is `depth` folders below `theirs`, linked at the same place in `folder`. Hidden names stay out. */
export function linkEach(
  links: CacheLinks | undefined,
  theirs: string,
  folder: string,
  depth: number,
): void {
  if (links === undefined) return;
  const here = new Set(namesIn(path.join(links.base, folder)));
  const there = namesIn(theirs).slice(0, MOST);
  for (const name of [...here].slice(0, MOST))
    if (!there.includes(name) && isDead(path.join(links.base, folder, name)))
      links.drop.push(path.join(folder, name));
  for (const name of there) {
    if (name.startsWith(".")) continue;
    const from = path.join(theirs, name);
    if (depth > 1 && isFolder(from)) linkEach(links, from, path.join(folder, name), depth - 1);
    else if (!here.has(name)) links.make.push([path.join(folder, name), from]);
  }
}

/** The files or folders `names` of `theirs`, linked into `folder`: the tool's settings. */
export function linkFiles(
  links: CacheLinks | undefined,
  theirs: string,
  folder: string,
  names: readonly string[],
): void {
  if (links === undefined) return;
  const here = new Set(namesIn(path.join(links.base, folder))),
    there = new Set(namesIn(theirs));
  for (const name of names) {
    const place = path.join(folder, name);
    if (there.has(name) && !here.has(name)) links.make.push([place, path.join(theirs, name)]);
    else if (!there.has(name) && here.has(name) && isDead(path.join(links.base, place)))
      links.drop.push(place);
  }
}

/**
 * The versions of Gradle or Maven that a project's wrapper has downloaded: `wrapper/dists/<name>/<number>/...`. The wrapper
 * makes a file for its lock beside them, so the last folder is a real one and only what is in it is linked.
 */
export function linkWrapper(links: CacheLinks | undefined, theirs: string, folder: string): void {
  linkEach(links, path.join(theirs, "wrapper", "dists"), path.join(folder, "wrapper", "dists"), 3);
}

/** The files `name` in the folder the command starts in, in the project and in the folders right below it. */
function filesNamed(
  name: string,
  { root, cwd }: Project,
): { readonly at: string; readonly stamp: string }[] {
  const below = namesIn(root)
    .filter(
      (entry) =>
        !entry.startsWith(".") &&
        entry !== "node_modules" &&
        entry !== "target" &&
        entry !== "vendor",
    )
    .slice(0, 200)
    .map((entry) => path.join(root, entry));
  return [...new Set([cwd, root, ...below])].flatMap((folder) => {
    const at = path.join(folder, name);
    const found = statSync(at, { throwIfNoEntry: false });
    return found?.isFile() === true && found.size < 8_000_000
      ? [{ at, stamp: `${at} ${found.mtimeMs} ${found.size}` }]
      : [];
  });
}

/** The lock files as they were when a folder was last looked through for them: after that, a command costs a look at the files. */
const seen = new Map<string, string>();

const changed = (key: string, files: readonly { readonly stamp: string }[]): boolean => {
  const now = files.map(({ stamp }) => stamp).join("\n");
  if (now === "" || seen.get(key) === now) return false;
  seen.set(key, now);
  return true;
};

/** Lets the screen and the keys have their turn. */
const pause = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const SAFE_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/u;
/** A module's or package's name as a path: no empty part, none that starts with a point. */
const SAFE_PATH = /^(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*)(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/u;

/** The modules of the project's `go.sum`, as go keeps them after a download: it looks there before it asks anybody. */
export async function linkGoModules(
  links: CacheLinks | undefined,
  theirs: string,
  folder: string,
  project: Project,
): Promise<void> {
  if (links === undefined) return;
  const files = [...filesNamed("go.sum", project), ...filesNamed("go.work.sum", project)];
  if (!changed(`${links.base} go ${theirs}`, files)) return;
  const modules = new Set<string>();
  for (const { at } of files)
    for (const line of readFileSync(at, "utf8").split("\n")) {
      const [name = "", version = ""] = line.split(" "),
        plain = version.replace(/\/go\.mod$/u, "");
      if (regExpTest(SAFE_PATH, name) && regExpTest(SAFE_VERSION, plain) && modules.size < MOST)
        modules.add(`${name} ${plain}`);
    }
  let count = 0;
  for (const module of modules) {
    if (++count % 50 === 0) await pause();
    const [name = "", version = ""] = module.split(" ").map(escaped);
    const inside = path.join("cache", "download", ...name.split("/"), "@v");
    linkFiles(
      links,
      path.join(theirs, inside),
      path.join(folder, inside),
      ["info", "mod", "zip", "ziphash"].map((ending) => `${version}.${ending}`),
    );
  }
}

/** Go writes a capital letter in such a path as `!` and the small one. */
const escaped = (text: string): string =>
  text.replace(/[A-Z]/gu, (letter) => `!${letter.toLowerCase()}`);

interface Crate {
  readonly file: string;
  /** The first letters of the commit, for a package from git. */
  readonly commit?: string;
}

/** The packages that a `Cargo.lock` names from elsewhere, and the names of all of them. */
function cratesOf(text: string): {
  readonly crates: readonly Crate[];
  readonly names: ReadonlySet<string>;
} {
  const crates: Crate[] = [],
    names = new Set<string>();
  for (const part of text.split("[[package]]").slice(1, MOST)) {
    const of = (field: string): string =>
      new RegExp(`^${field} = "([^"]*)"`, "mu").exec(part)?.[1] ?? "";
    const name = of("name"),
      version = of("version"),
      source = of("source");
    names.add(name.replaceAll("_", "-"));
    if (source === "" || !regExpTest(SAFE_VERSION, name) || !regExpTest(SAFE_VERSION, version))
      continue;
    const commit = source.startsWith("git+")
      ? /#([0-9a-f]{7})[0-9a-f]*$/u.exec(source)?.[1]
      : undefined;
    if (source.startsWith("git+") && commit === undefined) continue;
    crates.push({ file: `${name}-${version}.crate`, ...(commit === undefined ? {} : { commit }) });
  }
  return { crates, names };
}

/** The names under `[dependencies]` and its like in a `Cargo.toml`, but for those that say more than a version. */
function dependenciesOf(text: string): readonly string[] {
  const found: string[] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    const table = /^\s*\[([^\]]+)\]/u.exec(line)?.[1];
    if (table !== undefined) {
      inside = /(?:^|\.)(?:dev-|build-)?dependencies$/u.test(table);
      continue;
    }
    const name = inside
      ? /^\s*([A-Za-z0-9_-]+)\s*(?:\.workspace)?\s*=/u.exec(line)?.[1]
      : undefined;
    if (name !== undefined && !/\bpackage\s*=/u.test(line)) found.push(name.replaceAll("_", "-"));
  }
  return found;
}

/** The last answer of {@link cargoHasAll} for a project, with the files it came from. */
const answered = new Map<string, { readonly from: string; readonly all: boolean }>();

/** Whether cargo needs to download nothing: each package of the lock files is in the person's folder, and none is new in a `Cargo.toml`. */
export function cargoHasAll(theirs: string, project: Project): boolean {
  const locks = filesNamed("Cargo.lock", project),
    manifests = filesNamed("Cargo.toml", project);
  if (locks.length === 0 || manifests.length === 0) return false;
  const cache = path.join(theirs, "registry", "cache"),
    checkouts = path.join(theirs, "git", "checkouts");
  const stores = [
    ...namesIn(cache).map((name) => path.join(cache, name)),
    ...namesIn(checkouts).map((name) => path.join(checkouts, name)),
  ];
  const times = stores.map((at) => statSync(at, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  const from = [...locks, ...manifests]
      .map(({ stamp }) => stamp)
      .concat(times.join(" "))
      .join("\n"),
    key = `${project.root}\n${project.cwd}`;
  const last = answered.get(key);
  if (last?.from === from) return last.all;
  const all = holdsAll(theirs, locks, manifests);
  answered.set(key, { from, all });
  return all;
}

type Files = readonly { readonly at: string }[];

function holdsAll(theirs: string, locks: Files, manifests: Files): boolean {
  try {
    const stores = storesOf(theirs),
      commits = new Set(namesBelow(path.join(theirs, "git", "checkouts"), 2));
    const names = new Set<string>();
    for (const { at } of locks) {
      const found = cratesOf(readFileSync(at, "utf8"));
      for (const name of found.names) names.add(name);
      for (const { file, commit } of found.crates)
        if (
          commit === undefined ? !stores.some(({ files }) => files.has(file)) : !commits.has(commit)
        )
          return false;
    }
    return manifests.every(({ at }) =>
      dependenciesOf(readFileSync(at, "utf8")).every((name) => names.has(name)),
    );
  } catch {
    return false;
  }
}

/** The downloaded packages of each registry. */
function storesOf(
  theirs: string,
): readonly { readonly name: string; readonly files: ReadonlySet<string> }[] {
  const cache = path.join(theirs, "registry", "cache");
  return namesIn(cache).map((name) => ({ name, files: new Set(namesIn(path.join(cache, name))) }));
}

const namesBelow = (folder: string, depth: number): readonly string[] =>
  depth === 1
    ? namesIn(folder)
    : namesIn(folder).flatMap((name) => namesBelow(path.join(folder, name), depth - 1));

/** The packages that the project's `Cargo.lock` names and the person has downloaded. */
export function linkCargo(
  links: CacheLinks | undefined,
  theirs: string,
  folder: string,
  project: Project,
): void {
  if (links === undefined) return;
  const files = filesNamed("Cargo.lock", project);
  if (!changed(`${links.base} cargo ${theirs}`, files)) return;
  const wanted = files.flatMap(({ at }) => cratesOf(readFileSync(at, "utf8")).crates);
  for (const { name } of storesOf(theirs)) {
    const inside = path.join("registry", "cache", name);
    linkFiles(
      links,
      path.join(theirs, inside),
      path.join(folder, inside),
      wanted.map(({ file }) => file),
    );
  }
}
