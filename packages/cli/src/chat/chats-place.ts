/**
 * Where the chats of a project are saved. A folder that came from elsewhere can bring its `.omega/`, or the chat store in it, as a link to another project of
 * the same person. Until the person trusts the folder the chats there are neither shown nor continued, and new ones are kept in the Omega home.
 */
import { createHash } from "node:crypto";
import { type Dirent, existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { chatsApartNotice, chatsLeadOutside, chatsLeftNotice } from "../project-data-gate.js";

/** The stores in the Omega home that this process opened: such a chat stays where it began, also when the folder is trusted meanwhile. */
const openedApart = new Set<string>();

/** The single file of an older chat, the folder of the chats beside it (session-store-v2.ts), and every link in that folder. */
function filesOf(own: string): [string, ...string[]] {
  const store = storeFolder(own);
  return [own, store, ...linksIn(store)];
}

/** The folder with one file per chat beside the single file `store`. */
const storeFolder = (store: string): string => store.replace(/\.json$/u, ".v2");

function linksIn(folder: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return []; // not there, or the store itself says why it cannot be read
  }
  return entries.flatMap((entry) => {
    const at = path.join(folder, entry.name);
    if (entry.isSymbolicLink()) return [at];
    return entry.isDirectory() ? linksIn(at) : [];
  });
}

/**
 * `own` with the real path of the project's folder, so that a project has one name however its path is typed. Its `.omega` is kept as it is named: that can be
 * the link.
 */
function byRealFolder(own: string): string {
  const file = path.resolve(own);
  const state = path.dirname(file);
  try {
    return path.join(
      realpathSync.native(path.dirname(state)),
      path.basename(state),
      path.basename(file),
    );
  } catch {
    return file; // the folder has no real path
  }
}

/** The store in the Omega home for the chats of the project whose own store is `own`. */
function apartOf(own: string, env: NodeJS.ProcessEnv): string {
  return path.join(
    connectHomeDir(env),
    "chats-apart",
    createHash("sha256").update(byRealFolder(own)).digest("hex").slice(0, 16),
    path.basename(own),
  );
}

/** The store of a project's chats: `own` (`<project>/.omega/chat-sessions.json`), or one in the Omega home while a link leads that out of the project. */
export function chatsPlace(own: string, env: NodeJS.ProcessEnv): string {
  const apart = apartOf(own, env);
  if (openedApart.has(apart)) return apart;
  return chatsLeadOutside(filesOf(own), env) ? apart : own;
}

/** {@link chatsPlace} for a chat that opens the store now: said in one line, once, when it is not the project's own. */
export function openChatsPlace(own: string, env: NodeJS.ProcessEnv): string {
  const place = chatsPlace(own, env);
  if (place !== own && !openedApart.has(place)) {
    openedApart.add(place);
    process.stderr.write(`${chatsApartNotice(filesOf(own), place, env)}\n`);
  }
  return place;
}

/**
 * The stores that hold the chats of the project whose own store is `own`, for an erase: that store, and the one in the Omega home when a chat was ever kept
 * apart there, also after the folder was trusted. While a link leads the own store out of the project, it is the other project's: `left` says that it stays.
 * One linked file in an own store is passed over by the erase itself.
 */
export function chatsToErase(
  own: string,
  env: NodeJS.ProcessEnv,
): { readonly stores: readonly string[]; readonly left?: string } {
  const file = path.resolve(own);
  const folder = storeFolder(file);
  const whole = [
    file,
    folder,
    path.join(folder, "records"),
    path.join(folder, "tool-output"),
  ] as const;
  const apart = apartOf(file, env);
  const kept = [apart, storeFolder(apart)].some((one) => existsSync(one)) ? [apart] : [];
  return chatsLeadOutside(whole, env)
    ? { stores: kept, left: chatsLeftNotice(whole, env) }
    : { stores: [own, ...kept] };
}

/**
 * Every store that can hold a chat of the project whose own stores are `own`, for a check that only reads: each own one, also behind a link, and its one in the
 * Omega home. One that is not there is left out, and when there is none the first own one is named.
 */
export function chatStoresOf(
  own: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
): readonly [string, ...string[]] {
  const isThere = (store: string): boolean =>
    [store, storeFolder(store)].some(
      (one) => lstatSync(one, { throwIfNoEntry: false }) !== undefined,
    );
  const [first, ...rest] = own.flatMap((store) => [store, apartOf(store, env)]).filter(isThere);
  return first === undefined ? [own[0]] : [first, ...rest];
}
