/**
 * Where the chats of a project are saved. A folder that came from elsewhere can bring its `.omega/`, or the chat store in it, as a link to another project of
 * the same person. Until the person trusts the folder the chats there are neither shown nor continued, and new ones are kept in the Omega home.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { chatsApartNotice, chatsLeadOutside } from "../project-data-gate.js";

/** The project stores that this process opened apart: such a chat stays where it began, also when the folder is trusted meanwhile. */
const openedApart = new Map<string, string>();

/** The single file of an older chat, and the folder of the chats beside it (session-store-v2.ts). */
const filesOf = (own: string): [string, string] => [own, own.replace(/\.json$/u, ".v2")];

/** The store of a project's chats: `own` (`<project>/.omega/chat-sessions.json`), or one in the Omega home while a link leads that out of the project. */
export function chatsPlace(own: string, env: NodeJS.ProcessEnv): string {
  const apart = path.join(
    connectHomeDir(env),
    "chats-apart",
    createHash("sha256").update(own).digest("hex").slice(0, 16),
    path.basename(own),
  );
  if (openedApart.get(own) === apart) return apart;
  return chatsLeadOutside(filesOf(own), env) ? apart : own;
}

/** {@link chatsPlace} for a chat that opens the store now: said in one line, once, when it is not the project's own. */
export function openChatsPlace(own: string, env: NodeJS.ProcessEnv): string {
  const place = chatsPlace(own, env);
  if (place !== own && openedApart.get(own) !== place) {
    openedApart.set(own, place);
    process.stderr.write(`${chatsApartNotice(filesOf(own), place, env)}\n`);
  }
  return place;
}
