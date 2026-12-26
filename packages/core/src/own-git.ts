/**
 * @module own-git
 *
 * Whether git that Omega starts by itself could ask another computer, in a folder that nobody trusts yet (own-programs.ts asks). On
 * Windows that signs the person in there. Settings and links of the repository are read first (git-leads-away.ts), then the names
 * in its index (git-index.ts) and the folders of the project (project-look.ts). A long look goes on beside the chat, and git waits
 * for its end.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isOnThisComputer } from "./disk-paths.js";
import { namesInIndex } from "./git-index.js";
import { idSizeOf, repositoryLeadsAway } from "./git-leads-away.js";
import { storeOf } from "./git-store.js";
import { askWhereGitLeads } from "./own-programs.js";
import { ProjectLook } from "./project-look.js";

/** Commands that read the repository and nothing of the files beside it. */
const READS_NO_FILES = new Set(
  "rev-parse symbolic-ref for-each-ref config remote rev-list merge-base cat-file check-ref-format version --version branch".split(
    " ",
  ),
);
/** With no other options than these `ls-files` only lists the index. */
const LISTS_THE_INDEX = new Set("-c --cached -s --stage -v -z --full-name --".split(" "));
const readsNoFiles = ([command = "", ...more]: readonly string[]): boolean =>
  READS_NO_FILES.has(command) ||
  (command === "ls-files" &&
    more.every((word) => !word.startsWith("-") || LISTS_THE_INDEX.has(word)));

/** `closed`: git would go away, or could. `looking`: nobody knows yet. */
export type OwnGit = "open" | "looking" | "closed";

const isHere = (place: string): boolean => isOnThisComputer(place);
/** Whether something has this name. A link is not followed. */
export function isThere(place: string): boolean {
  try {
    return lstatSync(place, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true; // it is, and cannot be read
  }
}

/**
 * Git goes up from the real folder, also when a link led there. On a drive that stands for a share the real one is on another
 * computer, and there the folder counts as the person opened it.
 */
function realOf(folder: string): string | undefined {
  if (!isHere(folder)) return undefined;
  try {
    const real = realpathSync.native(folder);
    return isHere(real) ? real : folder;
  } catch {
    return undefined;
  }
}

/**
 * The folder around `folder` that has a `.git`. Undefined without one, and `null` when it is on another computer or the folder is a
 * repository itself, as after `git init --bare`.
 */
function topOf(folder: string): string | undefined | null {
  const from = realOf(path.resolve(folder));
  if (from === undefined) return null;
  for (let top = from; ; top = path.dirname(top)) {
    const git = path.join(top, ".git");
    if (!isHere(git)) return null;
    if (isThere(git)) return top;
    const has = (name: string): boolean => isThere(path.join(top, name));
    if (has("HEAD") && (has("objects") || has("commondir"))) return null;
    if (path.dirname(top) === top) return undefined;
  }
}

/** What Omega's own git may do in `folder` with the words behind its options, such as `status --short`. */
export function ownGitAt(folder: string, words: readonly string[] = ["status"]): OwnGit {
  if (process.platform !== "win32") return "open";
  try {
    return askAt(folder, words);
  } catch {
    return "closed"; // what cannot be read could lead anywhere
  }
}
function askAt(folder: string, words: readonly string[]): OwnGit {
  const top = topOf(folder);
  if (top === undefined) return "open";
  if (top === null || settingsLeadAway(top)) return "closed";
  // For these no look is begun; one that has ended counts.
  if (readsNoFiles(words)) return projects.get(top)?.isAway === true ? "closed" : "open";
  const isAway = isAwayFrom(top);
  return isAway === undefined ? "looking" : isAway ? "closed" : "open";
}

const SETTINGS_MS = 1_000;
const settings = new Map<string, { readonly isAway: boolean; readonly until: number }>();
/** Settings and links in `.git` are few, and git reads them with every command. */
function settingsLeadAway(top: string): boolean {
  const known = settings.get(top);
  if (known !== undefined && performance.now() < known.until) return known.isAway;
  if (settings.size > 100) settings.clear();
  const isAway = repositoryLeadsAway(top, undefined, true, true) || !isRepository(top);
  settings.set(top, { isAway, until: performance.now() + SETTINGS_MS });
  return isAway;
}
/** Git goes past a `.git` that is no repository, and takes the one around it. */
function isRepository(top: string): boolean {
  const store = storeOf(top);
  if (store === undefined) return false;
  const isFolder = (name: string): boolean => {
    const place = path.join(store.common, name);
    return isHere(place) && statSync(place, { throwIfNoEntry: false })?.isDirectory() === true;
  };
  try {
    const head = path.join(store.own, "HEAD");
    const isHead =
      lstatSync(head).isFile() &&
      /^(?:ref:[ \t\r\n]{0,9}refs\/|[\da-f]{40})/.test(readFileSync(head, "latin1"));
    return isHead && isFolder("objects") && isFolder("refs");
  } catch {
    return false;
  }
}

/** So long the first look holds up whoever asks; a small project is through by then. */
const FIRST_MS = 150;
/** So long an answer counts at least, or so many times the length of the look. The one before counts until a new look has ended. */
const HOLDS_MS = 30_000;
const HOLDS_TIMES = 20;
interface Looked {
  isAway?: boolean;
  isLooking: boolean;
  until: number;
}
const projects = new Map<string, Looked>();

function isAwayFrom(top: string): boolean | undefined {
  let looked = projects.get(top);
  if (looked === undefined) {
    if (projects.size > 100) projects.clear();
    looked = { isLooking: false, until: 0 };
    projects.set(top, looked);
    look(looked, top, FIRST_MS);
  } else if (!looked.isLooking && performance.now() > looked.until) look(looked, top, 0);
  return looked.isAway;
}
function look(looked: Looked, top: string, firstMs: number): void {
  const start = performance.now();
  const end = (isAway: boolean): void => {
    looked.isAway = isAway;
    looked.isLooking = false;
    const now = performance.now();
    looked.until = now + Math.max(HOLDS_MS, HOLDS_TIMES * (now - start));
  };
  const names = namesOf(top);
  if (names === undefined) {
    end(true); // one name that leads elsewhere is enough to know
    return;
  }
  const project = new ProjectLook(top, names, {
    leadsAway: (link) => !isHere(link),
    namesBelow: (folder, isKnown) => {
      const isAway =
        repositoryLeadsAway(folder, undefined, isKnown, isKnown) ||
        (isKnown && !isRepository(folder));
      return isAway ? undefined : namesOf(folder);
    },
  });
  if (firstMs > 0) project.begin(firstMs);
  if (project.isAway !== undefined) {
    end(project.isAway);
    return;
  }
  looked.isLooking = true;
  void project.rest().then(() => end(project.isAway !== false));
}
function namesOf(top: string): ReadonlySet<string> | undefined {
  const store = storeOf(top);
  return store && namesInIndex(path.join(store.own, "index"), idSizeOf(store), isHere);
}

askWhereGitLeads(ownGitAt);
