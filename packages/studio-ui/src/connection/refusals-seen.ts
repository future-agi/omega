// The refusals this page has met from a served Studio: one concern. Behind omega serve each 403 carries the reason the project's
// authorization gave; the page keeps the latest reason per action for this page's life, so the header's signed-in popover can list
// what this sign-in was refused without asking the server anything more. Nothing is stored in the browser.

import { perPerson } from "./account.js";

const seen = perPerson(() => new Map<string, string>());
const listeners = new Set<() => void>();
let version = 0;

/** Records that `action` ("prices", "assistants:create", ...) was refused, with the server's reason (may be empty). */
export function recordRefusal(action: string, reason: string): void {
  if (seen().get(action) === reason) return;
  seen().set(action, reason);
  version += 1;
  for (const listener of listeners) listener();
}

/** The refusals met so far, oldest first, as [action, reason]. */
export function refusalsSeen(): ReadonlyArray<readonly [string, string]> {
  return [...seen().entries()];
}

export function forgetRefusals(): void {
  if (seen().size === 0) return;
  seen().clear();
  version += 1;
  for (const listener of listeners) listener();
}

export function subscribeRefusals(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A number that moves whenever the list does (for useSyncExternalStore). */
export function refusalsVersion(): number {
  return version;
}
