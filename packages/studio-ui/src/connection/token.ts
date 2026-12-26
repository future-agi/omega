// The project's key: one concern. `omega dev` prints the page link with the key in its fragment (`#t=...`), and behind
// `omega serve` the same link carries the server token or an access key the project's sign-in gives (isPageKey).
// The page takes it out of the address bar before anything else runs. A tab that holds no key uses a link's key and keeps it
// for this tab only; a tab that already holds another key keeps its own and asks before switching (link-offer.ts). The key lives
// in this tab's sessionStorage (a reload in the same tab still works); it never goes in a URL, a cookie or
// localStorage, and it is sent only as an Authorization header. Framed by a host (omega-embed/1) the page keeps
// the key in memory only: it neither reads nor writes the tab's slot (keyStorage), so a reloaded frame needs its
// host to hand the key over again, and a key a standalone visit left in the same tab is removed, never used.

import { STUDIO_TOKEN_FRAGMENT_KEY } from "@omega/studio-protocol/client";

export const TOKEN_STORAGE_KEY = "omega-studio-token";

/** The shortest and longest key the page takes. */
export const PAGE_KEY_MIN = 8;
export const PAGE_KEY_MAX = 2048;
/** Bearer token characters (RFC 6750 b64token): no whitespace, and nothing that would end a fragment part (`&`, `#`). */
const PAGE_KEY_CHARS = /^[A-Za-z0-9._~+/-]+=*$/;

/** A key typed into the key field: printable ASCII (no whitespace, no control character), as an Authorization header carries it. */
const TYPED_KEY_CHARS = /^[\x21-\x7e]+$/;

/**
 * Whether the page takes this as a key from a link (or a link pasted whole): omega dev's own key (43 base64url
 * characters), omega serve's token, or an access key a project's sign-in gives ("sk-ada-0001"). Only the shape is checked
 * here; the server alone decides whether a key is accepted, so a looser shape on the page grants nothing.
 */
export function isPageKey(value: unknown): boolean {
  return typeof value === "string" && value.length >= PAGE_KEY_MIN && value.length <= PAGE_KEY_MAX && PAGE_KEY_CHARS.test(value);
}

/**
 * Whether the page takes this as a key someone typed or pasted bare into the key field (and kept in this tab for a reload):
 * any printable key within the same length bounds. The server decides whether it is accepted; a link's key keeps isPageKey.
 */
export function isTypedKey(value: unknown): value is string {
  return typeof value === "string" && value.length >= PAGE_KEY_MIN && value.length <= PAGE_KEY_MAX && TYPED_KEY_CHARS.test(value);
}

/** Pasted text that reads as a link or a fragment, so it gives up only a link's key (isPageKey), never itself as a key. */
const LINK_LIKE = /^(#|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/;

/**
 * The key a location hash carries (`#t=<key>`, other `&`-separated parts kept) and the hash once every `t=` part is
 * removed, so the address bar never keeps a key, a malformed one included.
 */
export function pageKeyFromHash(hash: string): { readonly token: string | undefined; readonly rest: string } {
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  let token: string | undefined;
  const kept = body.split("&").filter((part) => {
    if (part === "") return false;
    const at = part.indexOf("=");
    if ((at < 0 ? part : part.slice(0, at)) !== STUDIO_TOKEN_FRAGMENT_KEY) return true;
    const value = at < 0 ? undefined : part.slice(at + 1);
    if (isPageKey(value)) token = value;
    return false;
  });
  return { token, rest: kept.length === 0 ? "" : `#${kept.join("&")}` };
}

interface LocationLike { readonly hash: string; readonly pathname: string; readonly search: string }
interface HistoryLike { replaceState(data: unknown, unused: string, url?: string): void }
export interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

export interface TokenIntake {
  readonly token: string | undefined;
  /** The key came from this page's own link (rather than from this tab's earlier visit). */
  readonly fromLink: boolean;
  /**
   * A link's key this tab did not take: the tab already holds another key. It is neither used nor stored; the page asks first
   * (link-offer.ts), so a crafted link cannot sign this tab in as someone else on its own.
   */
  readonly offered?: string;
  /** The address held a `t=` part whose value is no key (dropped from the address bar unused), so the page can say the link's token was not taken. */
  readonly linkRefused?: true;
}

/** Takes a link's key out of the address bar (keeping the rest of the fragment) and returns it, if the fragment held one. */
export function takeLinkKey(location: LocationLike, history: HistoryLike): string | undefined {
  const { token, rest } = pageKeyFromHash(location.hash);
  if (location.hash !== rest) history.replaceState(null, "", `${location.pathname}${location.search}${rest}`);
  return token;
}

/**
 * Takes the key out of the address bar, or reads this tab's stored one. A link's key is used (and stored) only by a tab that holds
 * no key, or that same key; a tab with another key keeps it and hands the link's key back as `offered`, unstored.
 */
export function intakeToken(location: LocationLike, history: HistoryLike, storage: StorageLike | undefined): TokenIntake {
  const linked = hasKeyPart(location.hash);
  const token = takeLinkKey(location, history);
  const refused = linked && token === undefined ? { linkRefused: true as const } : {};
  const stored = readToken(storage);
  keptBefore = stored !== undefined;
  keyProject = undefined;
  if (token !== undefined && (stored === undefined || stored === token)) {
    storeToken(storage, token);
    return { token, fromLink: true };
  }
  // A key read back from this tab's slot was not refused when it was last used (a 401 takes it out, forgetTokenIf): a refusal
  // of it now is the server's key that changed (connection.ts), not a paste.
  if (stored !== undefined) keptKeys.add(stored);
  return { token: stored, fromLink: false, ...refused, ...(token === undefined ? {} : { offered: token }) };
}

/** Keys this page load read back from the tab's slot (intakeToken). */
const keptKeys = new Set<string>();
/** Whether `token` came back from this tab's slot in this page load (a key the tab signed in with before a reload). */
export function keptFromSlot(token: string | undefined): boolean {
  return token !== undefined && keptKeys.has(token);
}

/** This page load started with a key this tab had kept from before (intakeToken), rather than none or a link's new key. */
let keptBefore = false;

/** Whether this page load started with a key this tab had kept: a refusal of it, nothing pasted, is a key that stopped working. */
export function startedWithKeptKey(): boolean { return keptBefore; }

/** Where this tab keeps the name of the project its key opened, so a key that stops working is named on a reload. */
export const KEY_PROJECT_STORAGE_KEY = "omega-studio-token-project";
/** The project this page load's key last opened (also kept in the tab's storage, where there is one). */
let keyProject: string | undefined;

/** Keeps the name of the project the accepted key opened. */
export function rememberKeyProject(storage: StorageLike | undefined, name: string): void {
  keyProject = name;
  try { storage?.setItem(KEY_PROJECT_STORAGE_KEY, name); } catch { /* storage is off: the name lives in memory only */ }
}

/** The name of the project the key this tab was using opened, when this page load or this tab knows it. */
export function keyProjectName(storage: StorageLike | undefined): string | undefined {
  if (keyProject !== undefined) return keyProject;
  try {
    const name = storage?.getItem(KEY_PROJECT_STORAGE_KEY) ?? undefined;
    return name === undefined || name.trim() === "" ? undefined : name;
  } catch { return undefined; }
}

/** Whether a location hash has a `t=` part at all, a malformed one included. */
function hasKeyPart(hash: string): boolean {
  return (hash.startsWith("#") ? hash.slice(1) : hash).split("&").some((part) => part.split("=", 1)[0] === STUDIO_TOKEN_FRAGMENT_KEY);
}

/**
 * A key from what someone pasted: the whole printed link, a `#t=` fragment (their key of the link shape, isPageKey), or the bare
 * key (any printable key, isTypedKey). `accepts` narrows the shape where the page knows the server's own (omega dev's
 * 43-character key, isStudioToken); by default the server decides.
 */
export function tokenFromPaste(text: string, accepts: (value: string) => boolean = isTypedKey): string | undefined {
  const trimmed = text.trim();
  if (isPageKey(trimmed)) return accepts(trimmed) ? trimmed : undefined;
  const at = trimmed.indexOf("#");
  const token = at < 0 ? undefined : pageKeyFromHash(trimmed.slice(at)).token;
  if (token !== undefined) return accepts(token) ? token : undefined;
  if (LINK_LIKE.test(trimmed)) return undefined;
  return isTypedKey(trimmed) && accepts(trimmed) ? trimmed : undefined;
}

export function storeToken(storage: StorageLike | undefined, token: string): void {
  try { storage?.setItem(TOKEN_STORAGE_KEY, token); } catch { /* storage is off: the key lives in memory only */ }
}

export function forgetToken(storage: StorageLike | undefined): void {
  keyProject = undefined;
  try { storage?.removeItem(TOKEN_STORAGE_KEY); storage?.removeItem(KEY_PROJECT_STORAGE_KEY); } catch { /* storage is off: there is nothing to remove */ }
}

/** Removes this tab's key after the server refused it (a 401), only while the slot still holds that same key. */
export function forgetTokenIf(storage: StorageLike | undefined, refused: string): void {
  try { if (storage?.getItem(TOKEN_STORAGE_KEY) === refused) storage.removeItem(TOKEN_STORAGE_KEY); } catch { /* storage is off: there is nothing to remove */ }
}

/** The key that this tab's slot holds now, as it stands there; undefined for none. */
export function slotKey(storage: StorageLike | undefined): string | undefined {
  try { return storage?.getItem(TOKEN_STORAGE_KEY) ?? undefined; } catch { return undefined; }
}

function readToken(storage: StorageLike | undefined): string | undefined {
  try {
    const value = storage?.getItem(TOKEN_STORAGE_KEY) ?? undefined;
    // A key this tab kept (from a link or typed) is used again on a reload, whichever server's shape it has (isTypedKey).
    return isTypedKey(value) ? value : undefined;
  } catch { return undefined; }
}

/**
 * Where the page keeps its key: this tab's storage standalone; none when framed by a host, after removing any key an
 * earlier standalone visit left in this tab (never read first, so it can never be used).
 */
export function keyStorage(embedded: boolean, storage: StorageLike | undefined): StorageLike | undefined {
  if (!embedded) return storage;
  try { storage?.removeItem(TOKEN_STORAGE_KEY); storage?.removeItem(KEY_PROJECT_STORAGE_KEY); } catch { /* storage is off: there is nothing left to remove */ }
  return undefined;
}

/** This tab's sessionStorage, or undefined where the browser refuses it. */
export function tabStorage(): StorageLike | undefined {
  try { return window.sessionStorage; } catch { return undefined; }
}
