/**
 * An open field (an address, a search, the name of a model) that somebody types or pastes a key into. The key is known by how it begins
 * long before it is whole, and the pieces that follow belong to it: nothing of it is drawn.
 */
import { useRef } from "react";
import { regExpTest } from "../../own-fields.js";
import { hasSecretShape } from "../../environment-variable-name.js";
import { msSince } from "./typing-pause.js";
import { carriesKey } from "../key-in-address.js";
import { VENDOR_START } from "../../secret-key-starts.js";

/** How the keys of the companies begin. No address, no company and no model begins so. */
const KEY_BEGINS = new RegExp(
  String.raw`^(?:${VENDOR_START}|sk-|tgp_|r8_|gh[pousr]_|github_pat_|glpat-|AKIA|eyJ|Bearer\s)`,
  "u",
);
/** What comes within this time (ms) behind a piece of a key is the next piece of it. */
const PIECE_MS = 1_000;
/** The same for text that comes in one go and could stand in a key: a second paste, or a slow connection. */
const LATE_PIECE_MS = 6_000;
const PIECE_OF_KEY = /^(?=.*(?:\d|[a-z][A-Z]|[A-Z]{2}[a-z]))[\w-]{6,}$/u;

/** Whether `text` is a key, or the beginning of one. */
export function mayBeKey(text: string): boolean {
  const parts = text.split(/[\s/:]+/u);
  return (
    hasSecretShape(text) ||
    parts.some((part) => regExpTest(KEY_BEGINS, part) || carriesKey(part)) ||
    regExpTest(KEY_BEGINS, text.trim())
  );
}

/** Words of a person that wait for the message line, as they may stand on the screen: without what may be a key. Undefined: all of it may be one. */
export function wordsToShow(text: string): string | undefined {
  const kept = text.trim().split(/\s+/u).map((word) => (mayBeKey(word) ? "••••••" : word));
  const words = kept.includes("••••••") || !mayBeKey(text) ? kept : ["••••••"]; // `password: …` is none word by word
  return words.length === 1 && words[0] === "••••••" ? undefined : words.join(" ");
}

/** Said in its place. */
export const KEY_NOT_SHOWN = "•••••• · this looks like a key, so it is not shown. Paste it where a key is asked for.";

/** The same for an address, whose path may hold the number of an account (`/v1/0123…/openai`). */
export function isKeyNotAddress(typed: string): boolean {
  const [host = ""] = typed
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "")
    .split("/");
  return hasSecretShape(typed) || regExpTest(KEY_BEGINS, host) || carriesKey(host);
}

/** A whole address: a name with a dot or a port, perhaps with a path that does not end in a slash. */
const WHOLE_ADDRESS = /^(?:https?:\/\/)?(?=[^/]*[.:]\w)[\w.:[\]-]+(?:\/\S*[^/\s])?$/iu;

/**
 * Whether `text`, pasted behind an address that is whole already, is no part of it: an address goes on with a sign (`/v1`, `.com`,
 * `:8080`). Who thinks that the field for the key stands open pastes the key there.
 */
export const isPastedBehindAddress = (address: string, text: string): boolean =>
  text.trim().length >= 6 &&
  regExpTest(WHOLE_ADDRESS, address.trim()) &&
  !regExpTest(/[./:?=&%]/u, text);

/** Says for each new `text` whether it is part of a key: `isKey` decides about what stands in the field then. */
export function useKeyPieces(): (isKey: boolean, text: string) => boolean {
  const at = useRef<number | undefined>(undefined);
  return (isKey, text) => {
    const goesOn =
      at.current !== undefined &&
      msSince(at.current) < (regExpTest(PIECE_OF_KEY, text.trim()) ? LATE_PIECE_MS : PIECE_MS);
    if (isKey || goesOn) at.current = Date.now();
    return isKey || goesOn;
  };
}
