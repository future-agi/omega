import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { isOwnMemoryKey } from "../own-memory-keys.js";
import type { DirectoryTrustInventory } from "./directory-trust-inventory.js";
import { resolveDirectoryKey, resolveDirectoryTrust } from "./directory-trust.js";

/** Said once when the folder question at the start was answered, and the answer is kept. */
export const TRUSTED_FROM_NOW_ON = "Trusted from now on. /trust takes it back.";
export const NOT_TRUSTED_FROM_NOW_ON = "Not trusted from now on. /trust changes it.";
/** Said when somebody wrote a message at that question. The chat goes on as after "Not now", and nothing is kept. */
export const FOLDER_NOT_SAID =
  "You have not said whether you trust this folder, so Omega asks before each step. /trust changes that.";

/** Said on the card where one key does not trust for good. */
export const HOME_NOT_KEPT =
  "Your home folder is more than one project, so this counts for this chat only.";
export const HOME_IN_GIT_NOT_KEPT =
  "Your home folder is one git project, so this counts for this chat only.";

/**
 * Whether the folder question at the start keeps the answer without being told to, and the words for the card where it
 * does not. Not where the log of earlier answers fails its check. And not for the home folder or a folder above it: those
 * hold far more than one project. What counts is the folder that gets trusted, which is the whole git project of the
 * folder the chat was started in (`gitRoot`). Space on the card still keeps it.
 */
export function startAnswerIsKept(
  workspaceRoot: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  gitRoot?: string,
): { readonly kept: boolean; readonly why?: string } {
  if (workspaceRoot === undefined) return { kept: true };
  const homes = homesOf(env);
  const holdsHome = (folder: string): boolean =>
    homes.some((home) => holds(resolveDirectoryKey(folder), resolveDirectoryKey(home)));
  if (holdsHome(workspaceRoot)) return { kept: false, why: HOME_NOT_KEPT };
  if (gitRoot !== undefined && gitRoot !== "" && holdsHome(gitRoot))
    return { kept: false, why: HOME_IN_GIT_NOT_KEPT };
  return {
    kept: resolveDirectoryTrust({ workspaceRoot, ...(env !== undefined ? { env } : {}) }).chainOk,
  };
}

/** Whether `inner` is `outer` or lies in it. */
function holds(outer: string, inner: string): boolean {
  const way = path.relative(outer, inner);
  return way === "" || (way !== ".." && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way));
}

function homesOf(env: NodeJS.ProcessEnv | undefined): readonly string[] {
  return [env?.HOME, env?.USERPROFILE, homedir()].filter((home): home is string => home !== undefined && home !== "");
}

/**
 * What may stand in the `.omega` of a folder that brings nothing but files to read: what Omega writes there by itself, and skills. Everything
 * else in it runs by itself, loosens a question, adds a tool or a model service, or may do so in a later version.
 */
const ONLY_READ = new Set([
  ".gitignore",
  "chat-sessions.v2",
  "chat.config.json.bak",
  "config-history.json",
  "trajectories.jsonl",
  "skills",
]);
/** A chat's memory in this folder, and what lies beside it. */
const MEMORY = new Set([
  "chat-memory.json",
  "chat-memory.json.key",
  "chat-memory.json.tombstones.json",
  "chat-memory.json.dreams.json",
  "chat-memory.json.dreams.json.undo",
]);
/**
 * What Omega writes into a project's settings by itself: the version of the file, the model that was chosen, and when its setup was closed or
 * finished. The model is used with every answer, and the rest only says whether the setup opens.
 */
const OWN_SETTINGS = new Set(["_configVersion", "backend", "model", "setup"]);
const OWN_SETUP = new Set(["dismissedAt", "completedAt", "pendingProvider"]);
/** Settings that are longer than this (bytes) hold more. */
const LARGEST_OWN_SETTINGS = 4_096;

/**
 * Whether "Yes" may be marked before the person chose: the folder brings nothing but instruction files and skills, a yes covers no more than
 * this folder, and it is no place for what was just fetched. Named is what is harmless, never what is not, so what a later version learns to
 * load is not marked either. The home folder and earlier answers that cannot be read are {@link startAnswerIsKept}'s.
 */
export function yesMayBeMarked(
  directory: string,
  inventory: DirectoryTrustInventory,
  env: NodeJS.ProcessEnv | undefined,
): boolean {
  const reads = inventory.groups.every(
    ({ kind, items }) => items.length === 0 || kind === "instructions" || kind === "skills",
  );
  return reads && usedAfterYes(directory, env).length === 0 && !isPassingPlace(directory, env ?? process.env);
}

function holdsOnly(value: unknown, names: ReadonlySet<string>): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([name, held]) => {
    if (!names.has(name)) return false;
    return names === OWN_SETTINGS && name === "setup"
      ? holdsOnly(held, OWN_SETUP)
      : typeof held !== "object";
  });
}

/** Whether the project's settings hold nothing but what Omega wrote there by itself. */
export function settingsAreOwn(directory: string): boolean {
  const file = path.join(directory, ".omega", "chat.config.json");
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > LARGEST_OWN_SETTINGS) return false;
    return holdsOnly(JSON.parse(readFileSync(file, "utf8")), OWN_SETTINGS);
  } catch {
    return false;
  }
}

/**
 * What the folder's own `.omega` holds besides files to read, by name; the whole folder where it is no plain one or cannot be read. Not what
 * Omega wrote there itself while the question was still open: its marks in the settings, and a memory with a key that it made for this person,
 * which a chat uses without a yes too.
 */
export function usedAfterYes(
  directory: string,
  env: NodeJS.ProcessEnv | undefined,
): readonly string[] {
  const own = path.join(directory, ".omega");
  try {
    if (!lstatSync(own).isDirectory()) return [".omega"];
    const names = readdirSync(own).filter((name) => !ONLY_READ.has(name));
    const isOwn = (name: string): boolean =>
      name === "chat.config.json"
        ? settingsAreOwn(directory)
        : MEMORY.has(name) &&
          isOwnMemoryKey(path.join(own, "chat-memory.json.key"), env ?? process.env);
    return names
      .filter((name) => !isOwn(name))
      .sort()
      .map((name) => `.omega/${name}`);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [".omega"];
  }
}

/** Whether the `.omega` of this folder is Omega's own home, as in the home folder: Omega uses that with every answer, and the folder brings nothing with it. */
export function holdsOmegaHome(directory: string, env: NodeJS.ProcessEnv | undefined): boolean {
  return resolveDirectoryKey(path.join(directory, ".omega")) === resolveDirectoryKey(connectHomeDir(env ?? process.env));
}

/** The downloads folder and the folders for temporary files. Not where Omega's own home lies in such a folder: there everything does. */
function isPassingPlace(directory: string, env: NodeJS.ProcessEnv): boolean {
  const here = resolveDirectoryKey(directory);
  const omega = resolveDirectoryKey(connectHomeDir(env));
  const temporary = [env.TMPDIR, env.TEMP, tmpdir(), "/tmp", "/var/tmp"]
    .filter((place): place is string => place !== undefined && place !== "")
    .map(resolveDirectoryKey)
    .filter((place) => !holds(place, omega));
  const downloads = homesOf(env).map((home) => resolveDirectoryKey(path.join(home, "Downloads")));
  return [...temporary, ...downloads].some((place) => holds(place, here));
}
