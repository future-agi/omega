// The account the page reads as, for what this browser keeps per account (the project kept beside Run, the "was in" notes, an agent's
// label): the server's origin and the caller its info names, by the caller's id when info gives one (two users may share a display name),
// else by its name. omega dev names no caller, so a stable "anonymous" marker stands in.
// The connection sets it (connection.ts); a new key or a sign-out starts from the anonymous marker until info names the caller.
import type { StudioInfo } from "@omega/studio-protocol/client"; import type { StudioConnection } from "./connection.js";

export const ANONYMOUS_CALLER = "anonymous";
/** `previous` is the account before the change, in the activeAccount() form. */
type Listener = (signedOut: boolean, previous: string) => void;
const listeners = new Set<Listener>();
let active = `|${ANONYMOUS_CALLER}`;

// What this browser keeps per account under "<prefix>@<account>" and "<prefix>@<account>:<more>", and once kept for no account under
// "<prefix>" and "<prefix>:<more>". A sign-out drops the signed-out account's and the ones kept for no account; other accounts' stay.
// Kept here, not in the pages that write them, so a sign-out drops them before those pages are loaded.
const DROPPED_AT_SIGN_OUT = ["omega.studio.runs-was-in"];

function dropKept(account: string): void {
  try {
    const gone: string[] = [];
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (key === null) continue;
      for (const prefix of DROPPED_AT_SIGN_OUT) {
        const own = `${prefix}@${account}`;
        if (key === prefix || key.startsWith(`${prefix}:`) || key === own || key.startsWith(`${own}:`)) gone.push(key);
      }
    }
    for (const key of gone) window.localStorage.removeItem(key);
  } catch { /* storage is unavailable: nothing is kept there */ }
}

/** The account the server last accepted on this page: a key that is refused, and the card that asks for another one, leave it as it was. */
let person = active;
export function setPerson(next: string): void { person = next; }

/**
 * What the page holds in memory for its life, once for each person who signs in on it: the next one gets a store of their own, and
 * finds nothing of the one before, who has everything back after signing in again. Read it at each use.
 */
export function perPerson<T>(make: () => T): () => T {
  const kept = new Map<string, T>();
  return () => {
    const own = kept.get(person) ?? make();
    kept.set(person, own);
    return own;
  };
}

/** The page's one connection behind what a person's views hold (connection.ts forPerson): what waits for a person's return is kept under it. */
export const pageOf = (connection: object): object => (connection as Partial<StudioConnection>).page ?? connection;

/** What the views of the person who is here now hold. */
export const heldNow = (page: object): StudioConnection => (page as Partial<StudioConnection>).forPerson?.() ?? page as StudioConnection;

/** The person as a part of a storage key: empty where the server names nobody, as omega dev. */
export const personKey = (): string => person.slice(person.indexOf("|") + 1) === ANONYMOUS_CALLER ? "" : `@${encodeURIComponent(person)}`;

/** "<origin>|<kind>:<id or name>", or "<origin>|anonymous" when info names no caller. The id is used when the caller has one. */
export function accountOf(origin: string, info: StudioInfo | undefined): string {
  const caller = info?.caller;
  if (caller === undefined || caller === null) return `${origin}|${ANONYMOUS_CALLER}`;
  const who = typeof caller.id === "string" && caller.id !== "" ? caller.id : caller.name;
  return `${origin}|${caller.kind}:${who}`;
}

/** The account as a part of a storage key: no ":" of its own, so the key's other parts stay apart. */
export const activeAccount = (): string => encodeURIComponent(active);

/** `signedOut` is true at a sign-out: what the signed-out account kept in this browser is dropped (DROPPED_AT_SIGN_OUT). */
export function setActiveAccount(next: string, signedOut = false): void {
  if (next === active && !signedOut) return;
  const previous = activeAccount();
  active = next;
  if (signedOut) dropKept(previous);
  for (const listener of [...listeners]) listener(signedOut, previous);
}

export function onAccountChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
