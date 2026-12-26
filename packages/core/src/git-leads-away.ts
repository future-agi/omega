/**
 * @module git-leads-away
 *
 * Whether git would ask another computer by itself: it follows links in `.git`, reads each file that the settings of the
 * repository include, and takes objects from other places that a file there names. On Windows that signs the person in there. Omega
 * starts git on its own before anybody has said yes, so it goes through the text of those links and files first.
 */
import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isOnThisComputer } from "./disk-paths.js";
import { type GitStore, isSame, storeOf } from "./git-store.js";
import { regExpExec, regExpReplace, regExpTest } from "./own-fields.js";

/** What git reads of a repository as soon as it starts there. Each can be a link. */
const READ_FIRST: readonly string[] =
  "HEAD commondir config config.worktree hooks index info info/attributes info/exclude logs logs/HEAD objects objects/info objects/info/alternates objects/pack packed-refs refs refs/heads refs/remotes refs/tags shallow".split(
    " ",
  );

type IsHere = (place: string) => boolean;

/**
 * Whether git asks another computer in the repository of the folder `top`, or keeps it there. With `all` for everything that git
 * can read there: each link, however deep, and the places that objects come from. `unread`: what a repository counts as whose
 * modules are too many to be looked through in {@link OTHERS_MS}.
 */
export function repositoryLeadsAway(
  top: string,
  isHere: IsHere = (place) => isOnThisComputer(place),
  all = false,
  unread = false,
): boolean {
  const store = storeOf(top, isHere);
  if (store === undefined) return true;
  const folders = [...new Set([store.common, store.own])];
  if (!folders.every((dir) => READ_FIRST.every((name) => isHere(path.join(dir, name)))))
    return true;
  const [common, own = common] = folders as [string, string?];
  const branch = regExpExec(/^ref:\s*(\S+)/, textOf(path.join(own, "HEAD")))?.[1];
  if (branch !== undefined && !isHere(path.join(common, branch))) return true;
  const settings = [path.join(common, "config"), path.join(own, "config.worktree")];
  const remotes: Remotes = { isPartial: false, addresses: [], worktrees: [] };
  if (settings.some((file) => settingsLeadAway(file, top, isHere, 0, remotes))) return true;
  if (remotes.isPartial) {
    const all = [...remotes.addresses, ...oldAddresses(common, isHere)];
    if (all.some((one) => HAS_NUMBERS.test(one) || !isHere(path.resolve(top, asPath(one)))))
      return true;
  }
  // The files of the project lie in another folder than the one that is looked through.
  if (unread && remotes.worktrees.some((one) => !isSame(path.resolve(own, one), top, isHere)))
    return true;
  if (!all) return false;
  // A list of the files with branches: each lies beside it, and has no other folder in its name.
  const lists = folders.map((dir) => path.join(dir, "reftable", "tables.list"));
  if (lists.some((file) => regExpTest(/[\\/]/, textOf(file, isHere)))) return true;
  return (
    folders.some((dir) => hasLinkAway(dir, isHere, unread)) ||
    objectsLeadAway(path.join(common, "objects"), isHere, 0)
  );
}

/** Folders in `.git` that hold other repositories. */
const OTHERS = new Set(["modules", "worktrees"]);
/** So long those are looked through, with every git line. In a project with very many of them the rest stays unread, and git goes there as before. */
const OTHERS_MS = 300;
/** The same in a repository below, and in the place of a linked worktree: git reads their settings and looks for their files. */
function partLeadsAway(folder: string, names: ReadonlySet<string>, isHere: IsHere): boolean {
  if (names.has("gitdir") && names.has("commondir")) {
    const worktree = regExpReplace(textOf(path.join(folder, "gitdir"), isHere), /[\r\n]+$/, "");
    return !isHere(path.resolve(folder, worktree));
  }
  if (!names.has("head") || !names.has("objects")) return false;
  const remotes: Remotes = { isPartial: false, addresses: [], worktrees: [] };
  return (
    settingsLeadAway(path.join(folder, "config"), folder, isHere, 0, remotes) ||
    objectsLeadAway(path.join(folder, "objects"), isHere, 0)
  );
}
/** Whether a link somewhere in a folder of git leads away. The files of Git LFS are not git's own. */
function hasLinkAway(dir: string, isHere: IsHere, unread: boolean): boolean {
  const seen = new Set<string>();
  const others: string[] = [];
  let until = Number.POSITIVE_INFINITY;
  const isInWalk = (folders: string[]): boolean => {
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
      if (performance.now() > until) return unread;
      if (seen.has(folder)) continue;
      seen.add(folder);
      const entries = entriesOf(folder);
      if (entries === undefined) return true; // what cannot be read is not followed
      const names = new Set(entries.map(({ name }) => name.toLowerCase()));
      if (unread && until < Number.POSITIVE_INFINITY && partLeadsAway(folder, names, isHere))
        return true;
      for (const entry of entries) {
        const place = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) {
          if (!isHere(place)) return true;
          const target = realFolder(place);
          if (target !== undefined) folders.push(target);
        } else if (!entry.isDirectory()) continue;
        else if (folder !== dir) folders.push(place);
        else if (OTHERS.has(entry.name.toLowerCase())) others.push(place);
        else if (entry.name !== "lfs") folders.push(place);
      }
    }
    return false;
  };
  if (isInWalk([dir])) return true;
  until = performance.now() + OTHERS_MS;
  return isInWalk(others);
}

/** Whether a folder of objects names another one, in `info/alternates`, that is away. Such a place can name more of them. */
function objectsLeadAway(objects: string, isHere: IsHere, depth: number): boolean {
  if (depth > MOST_ALTERNATES) return true;
  const rows = textOf(path.join(objects, "info", "alternates")).split(/\r?\n/);
  return rows
    .filter((row) => row !== "" && !row.startsWith("#"))
    .some((row) => {
      // Git writes one with special signs in quotes, those as numbers.
      const isPlain = regExpTest(/^(?:[^"]|"[^"\\]*"$)/, row) && !regExpTest(UNCLEAR, row);
      const place = path.resolve(objects, regExpReplace(row, /^"|"$/g, ""));
      return (
        !isPlain ||
        !isHere(place) ||
        !isHere(path.join(place, "info", "alternates")) ||
        objectsLeadAway(place, isHere, depth + 1)
      );
    });
}
/** So many times git goes from one place of objects to the next. */
const MOST_ALTERNATES = 5;

/** How deep git follows files that include others. */
const MOST_INCLUDES = 10;
/**
 * Settings that git reads only to reach another repository or to start a program; those programs are held back where Omega starts
 * git (git-programs.ts in the cli). Any other value can be a file that git opens by itself: `diff.orderFile`, `core.excludesFile`.
 */
const NO_FILE =
  /^(?:(?:remote|url|branch|submodule|lfs|credential|https?|alias|pager|filter|merge|mergetool|difftool|hook|gui|sendemail|trailer)\.|core\.(?:hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy)$|diff\.(?:external|command|textconv|tool|guitool)$|sequence\.editor$|gpg\.program$|commit\.template$)/i;

/** What the settings say of other repositories. */
interface Remotes {
  /** A partial clone: git fetches an object that is missing by itself, also for `git status`. */
  isPartial: boolean;
  readonly addresses: string[];
  /** The folders that hold the files, when the settings name one. */
  readonly worktrees: string[];
}
/** The addresses in `remotes` and `branches`, where git kept them long ago and still looks. */
const oldAddresses = (common: string, isHere: IsHere): readonly string[] =>
  ["remotes", "branches"].flatMap((dir) =>
    (entriesOf(path.join(common, dir)) ?? []).flatMap(({ name }) =>
      textOf(path.join(common, dir, name), isHere)
        .split(/\r?\n/)
        .map((row) => regExpReplace(row, /^URL:\s*|#.*$/gi, "").trim()),
    ),
  );
/** `%2F` in the address of a file is a slash for git. */
const HAS_NUMBERS = /^file:.*%/is;
/** `file://server/share/x` and `file:////server/share/x` are paths for git on Windows. */
const asPath = (address: string): string =>
  regExpReplace(address, /^file:(?:\/\/(?=[\\/]{2})|(?=\/\/[^\\/]))/i, "");

/** Whether a file with settings of git names a path on another computer, itself or in a file it includes, whatever the condition. */
function settingsLeadAway(
  file: string,
  top: string,
  isHere: IsHere,
  depth: number,
  remotes: Remotes,
): boolean {
  if (!isHere(file) || depth > MOST_INCLUDES) return true;
  const settings = settingsIn(textOf(file));
  const isWindows = process.platform === "win32";
  if (settings === undefined) return isWindows; // git stops there as well, or reads more in it than we do
  for (const { head, part, key, value } of settings) {
    // `[remote.origin]` is an old way to write `[remote "origin"]`.
    const section = head.toLowerCase().split(".")[0]!;
    // `[url "//server/share/"] insteadOf = x:`
    if (section === "url" && part !== undefined) remotes.addresses.push(part);
    const name = `${section}.${key}`;
    // Newer versions of git take a path that need not be there: `:(optional)~/x`.
    const named = regExpReplace(value, /^:\(optional\)/, "");
    const place = regExpReplace(named, /^~(?=[\\/])/, homedir());
    if (regExpTest(/^(?:remote\.promisor|extensions\.partialclone)$/i, name))
      remotes.isPartial = true;
    if (regExpTest(/^remote\.(?:push)?url$/i, name)) remotes.addresses.push(place);
    if (regExpTest(/^core\.worktree$/i, name)) remotes.worktrees.push(place);
    // Newer versions of git take an address of the branches here: `files://...`.
    if (isWindows && regExpTest(/^extensions\.refstorage$/i, name) && value.includes(":"))
      return true;
    const isInclude = regExpTest(/^include(?:if)?$/, section) && key.toLowerCase() === "path";
    if (!isInclude && regExpTest(NO_FILE, name)) continue;
    if (isWindows && regExpTest(UNCLEAR, place) && section !== "user") return true;
    // Older versions of git read a tab in there as a blank.
    if (isWindows && isInclude && place.includes("\t")) return true;
    if (isInclude) {
      const more = path.resolve(path.dirname(file), place);
      if (settingsLeadAway(more, top, isHere, depth + 1, remotes)) return true;
    } else {
      // From the folder of the project, or from the one of the settings.
      const bases = path.isAbsolute(place) ? [top] : [top, path.dirname(file)];
      if (bases.some((base) => !isHere(path.resolve(base, place)))) return true;
    }
  }
  return false;
}

/**
 * Bytes that are no UTF-8, for which git on Windows takes other signs, and a NUL, where git stops reading: nobody can say here
 * which file is meant.
 */
const UNCLEAR = /[\0\uFFFD]/;

interface Setting {
  readonly head: string;
  readonly part: string | undefined;
  readonly key: string;
  readonly value: string;
}
/** The settings in a text, read as git reads them: sign by sign, not row by row. Undefined where git stops with an error. */
function settingsIn(text: string): readonly Setting[] | undefined {
  const all = `${regExpReplace(text, /^\uFEFF/, "").replaceAll("\r\n", "\n")}\n`;
  const found: Setting[] = [];
  let at = 0;
  const take = (sticky: RegExp): RegExpExecArray | null => {
    sticky.lastIndex = at;
    const next = regExpExec(sticky, all);
    at += next?.[0].length ?? 0;
    return next;
  };
  let head = "";
  let part: string | undefined;
  for (;;) {
    while (take(/[ \t\r\n]+|[#;][^\n]*\n/y) !== null);
    if (at >= all.length) return found;
    const start = take(/\[([\w.-]+)(?:[ \t\r]+"([^"\\\n]*(?:\\[^\n][^"\\\n]*)*)")?\]/y);
    if (start !== null) {
      head = start[1]!;
      part = start[2] === undefined ? undefined : regExpReplace(start[2], /\\([^])/g, "$1");
      continue;
    }
    const key = take(/([a-z][a-z0-9-]*)[ \t]*(?:=|(?=\n))/iy)?.[1];
    const value = key === undefined ? undefined : valueAt(all, at);
    if (key === undefined || value === undefined) return undefined;
    at = value.end;
    found.push({ head, part, key, value: value.text });
  }
}

/** How many bytes the name of an object has in a repository. Git reads that from its own settings only, and the last row counts. */
export function idSizeOf({ common }: GitStore): 20 | 32 {
  const said = settingsIn(textOf(path.join(common, "config")))?.filter(
    ({ head, part, key }) =>
      part === undefined && regExpTest(/^extensions\.objectformat$/i, `${head}.${key}`),
  );
  return (said?.at(-1)?.value ?? "sha1") === "sha1" ? 20 : 32;
}

const ESCAPES: ReadonlyMap<string | undefined, string> = new Map([
  ["n", "\n"],
  ["t", "\t"],
  ["b", "\b"],
]);
/** The value that begins at `from`, without its quotes, its escapes, the blanks around it and a comment behind it. */
function valueAt(
  all: string,
  from: number,
): { readonly text: string; readonly end: number } | undefined {
  let text = "";
  let kept = 0;
  let isQuoted = false;
  for (let at = from; at < all.length; at += 1) {
    const sign = all[at]!;
    const isBlank = !isQuoted && (sign === " " || sign === "\t" || sign === "\r");
    if (sign === "\n") return isQuoted ? undefined : { text: text.slice(0, kept), end: at + 1 };
    if (sign === '"') isQuoted = !isQuoted;
    else if (!isQuoted && (sign === "#" || sign === ";")) at = all.indexOf("\n", at) - 1;
    else if (sign === "\\") {
      const next = all[(at += 1)];
      if (next !== "\n") text += ESCAPES.get(next) ?? next;
      kept = text.length;
    } else if (!isBlank || text !== "") {
      text += sign;
      if (!isBlank) kept = text.length;
    }
  }
  return undefined;
}

function textOf(file: string, isHere?: IsHere): string {
  if (isHere?.(file) === false) return "";
  try {
    return statSync(file).isFile() ? readFileSync(file, "utf8") : "";
  } catch {
    return ""; // not there, or a folder; git says what is wrong with it
  }
}

function entriesOf(folder: string): readonly Dirent[] | undefined {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return undefined;
  }
}
function realFolder(place: string): string | undefined {
  try {
    return statSync(place).isDirectory() ? realpathSync(place) : undefined;
  } catch {
    return undefined;
  }
}

/** So long the folders of a project are looked through for a repository below that leads away. */
const LOOK_MS = 150;

/**
 * Whether git, when it lists the new files of a project, asks another computer because of a repository below `root`. A project
 * too large for {@link LOOK_MS} is looked through as far as it goes.
 */
export function hasFarRepositoryBelow(root: string): boolean {
  if (process.platform !== "win32") return false;
  const now = performance.now();
  if (seen === undefined || seen.root !== root || now > seen.until)
    seen = { root, isFar: looksForFarRepository(root), until: performance.now() + SEEN_MS };
  return seen.isFar;
}
/** So long the last answer counts: one line of git asks several times. */
const SEEN_MS = 1_000;
let seen: { readonly root: string; readonly isFar: boolean; readonly until: number } | undefined;

function looksForFarRepository(root: string): boolean {
  const isHere: IsHere = (place) => isOnThisComputer(place);
  const until = performance.now() + LOOK_MS;
  const folders = [root];
  const later: string[] = []; // git seldom lists what is in there
  for (;;) {
    const folder = folders.pop() ?? later.pop();
    if (folder === undefined || performance.now() > until) return false;
    for (const entry of entriesOf(folder) ?? []) {
      const place = path.join(folder, entry.name);
      if (entry.name.toLowerCase() === ".git") {
        if (folder !== root && repositoryLeadsAway(folder, isHere)) return true;
      } else if (entry.isDirectory()) (entry.name === "node_modules" ? later : folders).push(place);
    }
  }
}
