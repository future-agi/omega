// A key link opened in a tab that already shows Studio: one concern. Pasting a link with `#t=<key>` into the address bar of
// such a tab only changes the fragment, so the browser does not load the page again and the key read at load (token.ts)
// would never see it. Here the page takes the key out of the address bar as soon as it arrives (the history entry it made is
// replaced, so the key is in neither the address bar nor history). A tab that holds no key uses it, as a load would, and so
// does a tab holding only a key omega dev answered 401 for when the link carries omega dev's own key shape (a refused key
// leaves this tab's slot). Any other tab, a refused key elsewhere included (a failing authenticate hook answers 401 too), keeps
// its key and asks first (link-offer.ts), so a crafted link never switches who this tab is on its own. A key used without asking in
// a tab that was signed in before in this page load is said aloud once accepted ("Signed in as <name> from a link", link-offer.ts),
// so a tab does not change who it is unseen. A fragment with no key changes nothing here (the router follows it).

import { storeToken, takeLinkKey, type StorageLike } from "./token.js";

interface EventSource {
  addEventListener(type: "hashchange" | "popstate", listener: () => void): void;
  removeEventListener(type: "hashchange" | "popstate", listener: () => void): void;
}
interface LocationLike { readonly hash: string; readonly pathname: string; readonly search: string }
interface HistoryLike { replaceState(data: unknown, unused: string, url?: string): void }

/** The page's connection, as far as a link's key concerns it. */
export interface KeyHolder {
  readonly hasKey: boolean;
  holdsKey(token: string): boolean;
  useKey(token: string): unknown;
  /** Whether a probe answered ready in this page load (StudioConnection.wasReady). */
  readonly wasReady?: boolean;
  /** Whether the held key is one omega dev refused and `token` may replace it without a question (StudioConnection). */
  refusedKeyYieldsTo?(token: string): boolean;
}

/** What became of a link's key: used (the tab held none), the key the tab already holds, or offered (asked about first). */
export type LinkKeyOutcome = "used" | "same" | "offered";

/**
 * A link's key reached a tab: used only where the tab holds no key, or a key omega dev refused; another key is offered, never
 * switched to here. A key used in a tab that was ever ready hands `signedIn` the answer to its use (useKey's), so the page can say so.
 */
export function linkKeyArrived(token: string, holder: KeyHolder, offer: (token: string) => void, signedIn?: (answer: unknown) => void): LinkKeyOutcome {
  if (!holder.hasKey || holder.refusedKeyYieldsTo?.(token) === true) {
    const before = holder.wasReady === true;
    const answer = holder.useKey(token);
    if (before) signedIn?.(answer);
    return "used";
  }
  if (holder.holdsKey(token)) return "same";
  offer(token);
  return "offered";
}

/** The name of this tab, kept with its key (sessionStorage), and under it the mark that each change of the tab's key leaves (localStorage). */
export const TAB_STORAGE_KEY = "omega-studio-tab";
/**
 * Back can bring a page out of the browser's own cache as it was left: the views, the words in its boxes and its key, all alive. Somebody
 * else may have signed in in this tab since, or the person signed out. Such a page still sees the tab's own storage as it was, and so does
 * a reload of it (measured in Chromium): the slot cannot tell it, and would sign the first person in again. Each change of the tab's key
 * leaves a mark in localStorage, which it does see. A mark is random and says nothing about the key.
 */
export function tabKeyMarks(tab: StorageLike | undefined, shared: StorageLike | undefined): { moved(): void; movedSince(): boolean } {
  const random = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  let place: string | undefined;
  try {
    let name = tab?.getItem(TAB_STORAGE_KEY) ?? undefined;
    if (name === undefined && tab !== undefined) tab.setItem(TAB_STORAGE_KEY, name = random());
    if (name !== undefined) place = `${TAB_STORAGE_KEY}:${name}`;
  } catch { /* the tab keeps nothing: nor does it keep a key */ }
  const read = () => { try { return place === undefined ? null : shared?.getItem(place) ?? null; } catch { return null; } };
  let seen = read();
  return {
    moved: () => { try { if (place !== undefined) shared?.setItem(place, seen = random()); } catch { /* no mark can be left */ } },
    movedSince: () => read() !== seen
  };
}

/**
 * A page out of the browser's cache whose tab has had another key since is hidden at once, lets go of its own key where it still finds it in
 * the slot (then a key is asked for), and is loaded anew. True when it is.
 */
export function startsAnewFromCache(
  persisted: boolean, marks: { movedSince(): boolean },
  page: { readonly root: { readonly style: { visibility: string } }; dropOwnKey(): void; reload(): void }
): boolean {
  if (!persisted || !marks.movedSince()) return false;
  page.root.style.visibility = "hidden";
  page.dropOwnKey();
  page.reload();
  return true;
}

/**
 * Follows the fragment for a key. Register it before the router does: listeners run in the order they were added, so
 * the router then sees the address without the key. Returns the function that stops following.
 */
export function followKeyLinks(target: EventSource, location: LocationLike, history: HistoryLike, arrived: (token: string) => void): () => void;
/**
 * The same, for a caller that keeps this tab's slot in step itself: the link's key is stored as it is taken, before `arrived`
 * (StudioConnection.offerKey keeps the tab's own key there while it asks).
 */
export function followKeyLinks(
  target: EventSource, location: LocationLike, history: HistoryLike, storage: StorageLike | undefined, arrived: (token: string) => void
): () => void;
export function followKeyLinks(
  target: EventSource, location: LocationLike, history: HistoryLike,
  storageOrArrived: StorageLike | undefined | ((token: string) => void), maybeArrived?: (token: string) => void
): () => void {
  const stores = typeof storageOrArrived !== "function";
  const storage = stores ? storageOrArrived : undefined;
  const arrived = stores ? maybeArrived! : storageOrArrived;
  const follow = () => {
    const token = takeLinkKey(location, history);
    if (token === undefined) return;
    if (stores) storeToken(storage, token);
    arrived(token);
  };
  // A fragment navigation fires popstate, then hashchange: whichever comes first takes the key, the other finds none.
  target.addEventListener("popstate", follow);
  target.addEventListener("hashchange", follow);
  return () => {
    target.removeEventListener("popstate", follow);
    target.removeEventListener("hashchange", follow);
  };
}
