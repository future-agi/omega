// The account the page reads as, for what this browser keeps per account (the project kept beside Run, the "was in" notes, an agent's
// label): the server's origin and the caller its info names, by the caller's id when info gives one (two users may share a display name),
// else by its name. omega dev names no caller, so a stable "anonymous" marker stands in.
// The connection sets it (connection.ts); a new key or a sign-out starts from the anonymous marker until info names the caller.
import type { StudioInfo } from "@omega/studio-protocol/client";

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
