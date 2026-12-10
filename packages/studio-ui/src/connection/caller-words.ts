// The words that name the signed-in caller, in one place for the chip and its popover. The server reports the name in info
// (`caller`): a person the project authorization file signed in, a key, or the platform's service identity. A principal the
// server reports only by its id may be a person or a key (a project auth hook reports kind "user" for both), so it is named
// by its id, said to have no display name, and never claimed as a person.

import type { StudioCaller } from "@omega/studio-protocol/client";

/** The server's cap on a caller's name (STUDIO_CALLER_NAME_MAX in the protocol's info.ts, which the client entry does not export). */
export const CALLER_NAME_CAP = 64;

/** What omega serve's token is called in info (the server's name for it); it is the one key with no label of its own. */
const TOKEN_NAME = "Deployment token";
/** What the page calls omega serve's token, on the key page and here alike. */
const TOKEN_WORDS = "Server token";

/** Whether this caller signed in with omega serve's own token. */
export function isServerToken(caller: StudioCaller): boolean {
  return caller.kind === "key" && caller.name === TOKEN_NAME;
}

/** What a key is called: "Server token" for omega serve's token, or "API key: <label>" for any other key. */
export function keyLabel(caller: StudioCaller): string {
  return isServerToken(caller) ? TOKEN_WORDS : `API key: ${caller.name}`;
}

/** An id that reads as an email address: on its own it would pass for a display name, so it is said as "ID <id>". */
function emailId(caller: StudioCaller): boolean {
  return caller.kind === "user" && caller.unnamed === true && /^[^\s@]+@[^\s@]+$/.test(caller.name);
}

/**
 * The caller as the chip shows it: a person by name, a key by its label, an id-only principal by its bare id (its title and label
 * say "<id> (no display name)"), or as "ID <id>" when the id is an email address, which would otherwise read as a name.
 */
export function chipWords(caller: StudioCaller): string {
  if (caller.kind === "key") return keyLabel(caller);
  return emailId(caller) ? unnamedWords(caller) : caller.name;
}

/** The server cut the name at its cap: it is the cap's length and ends in the cap marker "…". */
export function shortenedByServer(caller: StudioCaller): boolean {
  return caller.name.endsWith("…") && [...caller.name].length === CALLER_NAME_CAP;
}

/**
 * A principal the server knows only by id: the id is labelled wherever it shows and never claimed as a person. An email address
 * says who it is by itself, so it reads "ID <id>" with no "(no display name)" after it.
 */
function unnamedWords(caller: StudioCaller): string {
  return emailId(caller) ? `ID ${caller.name}` : `${caller.name} (no display name)`;
}

/** "Signed in as Ada"; "Signed in as u_1 (no display name)" when the server has only an id; a key is not a person: "Signed in with API key: CI". */
export function signedInWords(caller: StudioCaller): string {
  if (isServerToken(caller)) return "Signed in with the server token";
  if (caller.kind === "key") return `Signed in with ${keyLabel(caller)}`;
  if (caller.kind === "user" && caller.unnamed === true) return `Signed in as ${unnamedWords(caller)}`;
  return `Signed in as ${caller.name}`;
}

/**
 * The chip's title and accessible name: the name whole, "(shortened by the server)" after a name the server capped, then
 * "What you may do", with one stop between them (a name that ends in "…" or "." gets no second one).
 */
export function chipTitleWords(caller: StudioCaller): string {
  const said = `${signedInWords(caller)}${shortenedByServer(caller) ? " (shortened by the server)" : ""}`;
  return `${said}${/[.…!?]$/.test(said) ? "" : "."} What you may do`;
}

/**
 * A person a record names by id, in the same words everywhere: the signed-in caller as "<name> (<id>)" (an id-only caller by its
 * bare id), anyone else by the bare id. The server writes the caller's id escaped and capped (STUDIO_CALLER_NAME_MAX), so only an
 * id it gave whole, with nothing written out, is matched.
 */
export function personWords(id: string, caller: StudioCaller | null | undefined): string {
  const whole = (shown: string | undefined) => shown === id && !shown.includes("\\u") && [...shown].length < CALLER_NAME_CAP;
  if (caller?.kind !== "user") return id;
  if (caller.unnamed === true) return id;
  return whole(caller.id) ? `${caller.name} (${id})` : id;
}

/** The action that ends this sign-in: a key is replaced, a person signs out. */
export function signOutWords(caller: StudioCaller | null): string {
  if (caller !== null && isServerToken(caller)) return "Use a different server token";
  return caller?.kind === "key" ? "Use a different key" : "Sign out";
}
