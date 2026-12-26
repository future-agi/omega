/**
 * Projects with a build that Omega made in this chat, and the page their build wrote.
 *
 * A page that Vite or its like builds first is empty or broken when it is opened as it lies there. The built one can be
 * opened. Omega starts no build for it, for that is a program of the project. A project that was there before this chat, or
 * that somebody else made, is left alone: its page may need a server that Omega knows nothing of.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { commandsWrittenIn, type ToolCall } from "@omega/core";
import { ownField } from "../own-fields.js";
import { isOnAnotherComputer } from "./outside-folder-refusal.js";
import { fileOf } from "./page-look.js";

const NEEDS_BUILD =
  /"(?:vite|webpack|webpack-dev-server|parcel|rollup|esbuild|snowpack|browserify|gulp|next|nuxt|astro|gatsby|react-scripts|electron|@angular\/cli|@sveltejs\/kit|@vue\/cli-service|@11ty\/eleventy)"\s*:/u;
/** Their build writes no page that opens by itself, or only when it is told to. */
const NEEDS_MORE_THAN_A_BUILD = /"(?:next|nuxt|electron|@sveltejs\/kit|gulp|browserify)"\s*:/u;
const BUILT_INTO = ["dist", "build", "out"];
const PAGE_BEFORE_THE_BUILD = ["index.html", "public/index.html", "src/index.html"];
const SOURCE = /\.(?:html?|[mc]?[jt]sx?|css|s[ac]ss|less|vue|svelte|json)$/iu;
const NO_SOURCE =
  /^(?:node_modules|tests?|__tests__|e2e|docs?)$|\.(?:test|spec)\.|^(?:package(?:-lock)?|[jt]sconfig.*)\.json$/iu;
const FILES_AT_MOST = 3_000;
/** Each folder that a command goes to is looked at with each of its words, before and after it runs. */
const PLACES_AT_MOST = 20;
const WORDS_AT_MOST = 100;

export const NOT_BUILT =
  "this project has to be built first, and there is no built page in dist, build or out";
export const BUILT_BEFORE =
  "this project has to be built first, and its built page is older than the last change";

/** The page of a project, or why there is none to open, and when its newest file was changed. */
export type BuiltPage = { readonly at: number } & (
  | { readonly page: string }
  | { readonly instead: string; readonly why: string }
);

export function needsBuild(root: string, folder: string): boolean {
  return NEEDS_BUILD.test(textOf(path.join(root, folder, "package.json")));
}

/**
 * Each `package.json` at or above a path that this call names, by its folder below `root`, with its text. It runs before
 * anybody said yes, so no name on another computer (`\\\\server\\share`) is looked at: Windows would sign in there.
 */
export function packagesNamedBy(
  root: string,
  call: ToolCall,
  isTeam: boolean,
): Map<string, string> {
  const found = new Map<string, string>();
  const seen = new Set<string>();
  const given = (name: string): string => {
    const value = ownField(call.arguments ?? {}, name);
    return typeof value === "string" ? value : "";
  };
  const at = (place: string, name: string): string | undefined => {
    if (/^[\\/]{2}/u.test(name)) return undefined;
    const full = path.resolve(place, name.replace(/^~(?=[\\/]|$)/u, homedir()));
    try {
      return isOnAnotherComputer(full, [root]) ? undefined : full;
    } catch {
      return undefined; // a folder on the way that this person may not read
    }
  };
  const foldersAt = (places: readonly string[], name: string): string[] =>
    places.flatMap((place) => at(place, name) ?? []).filter(isFolder);
  const note = (place: string): void => {
    for (
      let folder = path.relative(root, place);
      !seen.has(folder);
      folder = path.dirname(folder)
    ) {
      seen.add(folder);
      const text = isInstalled(folder) ? "" : textOf(path.join(root, folder, "package.json"));
      if (text !== "") found.set(folder === "." ? "" : folder, text);
      if (folder === "" || folder === "." || isOutside(folder)) return;
    }
  };
  if (isTeam) {
    note(root);
    for (const entry of entriesIn(root))
      if (entry.isDirectory() && !entry.name.startsWith(".")) note(path.join(root, entry.name));
  } else if (isCommand(call)) {
    const command = commandOf(call);
    const start = at(root, given("cwd"));
    if (start === undefined) return found;
    const places = new Set([start]);
    let last = start;
    for (const [, ...one] of command.matchAll(/\bcd\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|)]+))/gu)) {
      const folder = one.find((name) => name !== undefined)!;
      const next = foldersAt([last, start], folder);
      for (const place of next) if (places.size < PLACES_AT_MOST) places.add(place);
      last = next[0] ?? last;
    }
    const words = new Set(
      [...command.matchAll(/"([^"\n]{1,200})"|'([^'\n]{1,200})'|[\p{L}\p{N}_@~.\/\\-]{1,200}/gu)]
        .map(([word, one, two]) => one ?? two ?? word)
        .filter((word) => /\p{L}/u.test(word)),
    );
    for (const place of places) {
      note(place);
      for (const word of [...words].slice(0, WORDS_AT_MOST)) foldersAt([place], word).forEach(note);
    }
  } else
    for (const name of ["path", "from", "to"]) {
      const file = given(name) === "" ? undefined : at(root, given(name));
      if (file !== undefined) note(file);
    }
  return found;
}

/**
 * The folders whose `package.json` came into being in this call, below `root`. What was cloned, unpacked, copied, moved or
 * brought by another branch is somebody else's, and a project that only got its first build tool was there before.
 */
export function projectsBegunBy(
  root: string,
  call: ToolCall,
  isTeam: boolean,
  before: ReadonlyMap<string, string>,
  isOwn: (folder: string) => boolean,
): string[] {
  const texts = new Set([...before].flatMap(([folder, text]) => (isOwn(folder) ? [] : [text])));
  const begun = [...packagesNamedBy(root, call, isTeam)].flatMap(([folder, text]) =>
    before.has(folder) || texts.has(text) || isOutside(folder) ? [] : [folder],
  );
  return begun.length > 0 && isCommand(call) && fetches(commandOf(call)) ? [] : begun;
}

const isCommand = (call: ToolCall): boolean =>
  call.name === "shell" || call.name === "terminal_exec";

function commandOf(call: ToolCall): string {
  const [command, args] = [
    ownField(call.arguments ?? {}, "command"),
    ownField(call.arguments ?? {}, "args"),
  ];
  return [typeof command === "string" ? command : "", ...(Array.isArray(args) ? args : [])].join(
    " ",
  );
}

/** A command that brings files somebody else made. A new branch brings none. */
const FETCHES = [
  /^(?:\S*[\\/])?(?:jj\s+git|git|hg|svn)(?:\.exe)?(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+(?:clone|pull|merge|rebase|cherry-pick|restore|reset|worktree|stash|submodule|subtree|update|export|(?:switch|checkout|co)(?!\s+-[bc]\s+\S+\s*$))(?:\s|$)/iu,
  /^(?:\S*[\\/])?gh(?:\.exe)?\s+(?:repo\s+(?:clone|fork)|pr\s+checkout|release\s+download)\b/iu,
  /^(?:\S*[\\/])?(?:unzip|tar|bsdtar|7za?|unrar|rsync|scp)(?:\.exe)?\s/iu,
  /(?:^|[\s\\/])(?:degit|tiged|giget)(?:@\S+)?\s/iu,
];
const fetches = (command: string): boolean =>
  commandsWrittenIn(command).commands.some((one) => FETCHES.some((form) => form.test(one)));

/** What this project has to open, when it changed since `since`. */
export function builtPageOf(root: string, folder: string, since: number): BuiltPage | undefined {
  const sources = newestIn(path.join(root, folder), true);
  const built = BUILT_INTO.map((name) => path.join(folder, name, "index.html"))
    .filter((page) => fileOf(root, page) !== undefined)
    .map((page) => ({ page, at: newestIn(path.join(root, path.dirname(page)), false) }))
    .sort((a, b) => b.at - a.at)[0];
  const at = Math.max(sources, built?.at ?? 0);
  if (at < since) return undefined;
  if (built !== undefined && built.at >= sources) return { at, page: built.page };
  if (NEEDS_MORE_THAN_A_BUILD.test(textOf(path.join(root, folder, "package.json"))))
    return undefined;
  const instead = PAGE_BEFORE_THE_BUILD.map((page) => path.join(folder, page)).find(
    (page) => fileOf(root, page) !== undefined,
  );
  return instead === undefined
    ? undefined
    : { at, instead, why: built === undefined ? NOT_BUILT : BUILT_BEFORE };
}

/** When the newest file of a folder was changed; of its sources only when `isSource`. */
function newestIn(folder: string, isSource: boolean): number {
  let newest = 0;
  let left = FILES_AT_MOST;
  const folders = [folder];
  for (const one of folders)
    for (const entry of entriesIn(one)) {
      left -= 1;
      if (left === 0) return newest;
      const isLeftOut =
        isSource &&
        (NO_SOURCE.test(entry.name) || (one === folder && BUILT_INTO.includes(entry.name)));
      if (entry.name.startsWith(".") || isLeftOut) continue;
      const full = path.join(one, entry.name);
      if (entry.isDirectory()) folders.push(full);
      else if (!isSource || SOURCE.test(entry.name)) newest = Math.max(newest, changedAt(full));
    }
  return newest;
}

function entriesIn(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

const isInstalled = (folder: string): boolean => /(?:^|[\\/])node_modules(?:[\\/]|$)/u.test(folder);
const isOutside = (folder: string): boolean =>
  path.isAbsolute(folder) || /^\.\.(?:[\\/]|$)/u.test(folder);

function isFolder(place: string): boolean {
  try {
    return statSync(place, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

function changedAt(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function textOf(file: string): string {
  try {
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    return size === 0 || size > 1_000_000 ? "" : readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
