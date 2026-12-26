import { redactSecretValuesInText, SECRET_VALUE_PATTERNS } from "@omega/core";
import { regExpExec, regExpMatchAll, regExpTest } from "../own-fields.js";
import { alsoHide, BEGINNING, namedPlaces } from "./hidden-keys.js";

/**
 * Whether a key stands in `text` that somebody typed or pasted. `@omega/core` decides what a key is, by the same rule that
 * masks what is stored: a known beginning with a long body behind it, never a word that is only long or random. So a commit
 * number, an id or a file name is no key here. A long value is one where its name says so (`aws_secret_access_key=…`).
 */
export const holdsKey = (text: string): boolean =>
  redactSecretValuesInText(text) !== text || namedPlaces(text).length > 0;

const PATTERNS = SECRET_VALUE_PATTERNS.map(({ source }) => new RegExp(source, "g"));
/** The same inside a word, for a key behind a line break or a sign as code writes it, `\\nsk-…`. */
const INSIDE_A_WORD = PATTERNS.map(({ source }) => new RegExp(source.replace(/^\\b/u, ""), "g"));

type Place = readonly [from: number, to: number];

/** Where the keys stand. Two patterns can each find a part of the same key: together they are one. */
function placesOf(text: string, patterns = PATTERNS): readonly Place[] {
  const found = patterns
    .flatMap((pattern) =>
      regExpMatchAll(text, pattern).map(({ index, 0: key }): [number, number] => [
        index,
        index + key.length,
      ]),
    )
    .concat(namedPlaces(text).map(([from, to]): [number, number] => [from, to]))
    .sort(([a], [b]) => a - b);
  const places: [number, number][] = [];
  for (const [from, to] of found) {
    const last = places.at(-1);
    if (last !== undefined && from < last[1]) last[1] = Math.max(last[1], to);
    else places.push([from, to]);
  }
  const areAll = patterns === INSIDE_A_WORD || !holdsKey(around(text, places, () => " "));
  return areAll ? places : placesOf(text, INSIDE_A_WORD);
}

/** `text` with something else in the place of each key. */
function around(text: string, places: readonly Place[], write: (key: string) => string): string {
  let out = "";
  let from = 0;
  for (const [start, end] of places) {
    out += text.slice(from, start) + write(text.slice(start, end));
    from = end;
  }
  return out + text.slice(from);
}

/** The keys in `text`, each one once. */
export function keysIn(text: string): readonly string[] {
  if (!holdsKey(text)) return [];
  return [...new Set(placesOf(text).map(([from, to]) => text.slice(from, to)))];
}

/** `sk-ant-…9f2c`: enough to know which key it is, and too little to use it. Without a known beginning, the first four characters. */
function shortKey(key: string): string {
  const beginning = regExpExec(BEGINNING, key)?.[0] ?? key.slice(0, 4);
  return `${beginning}…${beginning.startsWith("-----") ? "" : key.slice(-4)}`;
}

/** The short form of a key in a text that was stored. */
export const SHORT_KEYS =
  /(?:\b(?:[A-Za-z][\w.-]{0,15}[-_.]|AIza|AKIA|ASIA|ABSK|eyJ.)…[\w+/=.-]{4}|-----BEGIN …)/gu;

/** `text` as it is shown and stored: of a key only its beginning and its end. */
export function withShortKeys(text: string): string {
  return holdsKey(text) ? redactSecretValuesInText(around(text, placesOf(text), shortKey)) : text;
}

const ONLY_A_KEY =
  /^\s*(?:(?:export\s+|set\s+|\$env:)?[A-Z][A-Z0-9_]*\s*[=:])?\s*(?:Bearer\s+)?["'`]*\s*;?\s*$/iu;

/** A message whose key went elsewhere: nothing is left when it was only the key, else its words with the short form. */
export function restOfMessage(text: string): string {
  return regExpTest(
    ONLY_A_KEY,
    around(text, placesOf(text), () => ""),
  )
    ? ""
    : withShortKeys(text);
}

/** Whether a key stands in what is written in the message box, or in what was pasted there. */
export const draftHoldsKey = (draft: {
  readonly text: string;
  readonly held?: string | undefined;
  readonly pastes: readonly { readonly payload: string }[];
}): boolean =>
  [draft.text, draft.held ?? "", ...draft.pastes.map(({ payload }) => payload)].some(holdsKey);

alsoHide((text) => (holdsKey(text) ? placesOf(text) : []));
