/**
 * A key that somebody types or pastes into the message box is drawn hidden as soon as it shows: `sk-••••••`. Only the drawing
 * changes, the text in the box stays as it is. This file loads nothing of `@omega/core`, because the first screen draws the box
 * before core is there; typed-keys.ts hands in core's own rule when it is loaded.
 */
import { regExpExec, regExpMatchAll, regExpTest } from "../own-fields.js";
import { VENDOR_START } from "../secret-key-starts.js";

export type KeyPlace = readonly [from: number, to: number];

/** What a maker writes before every key of his. */
export const BEGINNING =
  /^(?:sk-(?:ant|proj|svcacct|admin|or|lf)-|github_pat_|(?:tgp|dop|doo|dor)_v1_|(?:AIza|AKIA|ASIA|ABSK)|[A-Za-z][A-Za-z0-9]{0,7}[-_.]|-----BEGIN )/u;

/**
 * The first piece of a key, long before it is whole: a known beginning, then a run of eight letters and digits with both in it, at
 * most three short pieces later (`sk-ant-api03-…`, `sk-or-v1-…`). `sk-learn` and `xai-grok-4-fast` have no such run. Behind a
 * beginning that no other word has, `sk-proj-` or `ghp_`, eight letters are enough.
 */
const FIRST_PIECE = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?:${VENDOR_START}|sk-(?:lf-)?|gh[pousr]_|github_pat_|r8_|glpat-|AKIA|ASIA|ABSK|tvly-|pcsk_|lsv2_|xox[abposr]-|npm_|eyJ|[sr]k_live_|whsec_)(?:(?<=sk-(?:ant|proj|svcacct)-|gh[pousr]_|github_pat_|glpat-|gsk_|AIza)(?=[A-Za-z0-9]{8})|(?=(?:[A-Za-z0-9]{0,7}[-_.]){0,3}(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{8}))[A-Za-z0-9_+/.=~-]*[A-Za-z0-9_=~-]`,
  "gu",
);

/**
 * A long value behind a name that says what it is: `aws_secret_access_key=…`, `"clientSecret": "…"`. In it stand ten letters and
 * digits in a row with both of them, which a word and `process.env.API_KEY` have not, and no `(` follows. A bare `token` is no
 * such name: the next page of a list has one. Nor is a name that says it is a place or a label: `private_key_path`, `api_key_id`.
 */
const NAMED =
  /(?:secret|passwo?r?d|passphrase|api[-_]?key|access[-_]?key|private[-_]?key|signing[-_]?key|(?:access|auth|api|bearer|refresh|session|bot)[-_]?token)[\w-]{0,24}(?<!path|file|dir|folder|ur[il]|endpoint|name|label|alias|ref|id|version|arn|hash|digest|fingerprint|checksum)["'`]?[ \t]{0,3}[=:][ \t]{0,3}["'`]?([A-Za-z0-9+/](?=[A-Za-z0-9+/_.~=-]{0,60}?(?=[A-Za-z]{0,60}\d)(?=\d{0,60}[A-Za-z])[A-Za-z0-9]{10})[A-Za-z0-9+/_.~=-]{14,}[A-Za-z0-9+/_~=-](?![A-Za-z0-9+/_~=(-]))/giu;

/** A path or a file: it begins with a folder, has a slash and no capital letter, or ends as a file does. */
const A_PLACE =
  /^\/[A-Za-z][\w.-]*\/|^[^A-Z/]*\/[^A-Z]*$|\.(?:pem|key|pub|crt|cer|p12|pfx|jks|json|ya?ml|env|txt|toml|ini)$/u;

/** Where the values stand that have such a name. */
export function namedPlaces(text: string): readonly KeyPlace[] {
  return regExpMatchAll(text, NAMED)
    .filter(({ 1: value = "" }) => !regExpTest(A_PLACE, value))
    .map(({ index, 0: whole, 1: value = "" }): KeyPlace => {
      const to = index + whole.length;
      return [to - value.length, to];
    });
}

let byCore: ((text: string) => readonly KeyPlace[]) | undefined;

/** Takes the rule of core, which knows more keys, but only whole ones. */
export function alsoHide(places: (text: string) => readonly KeyPlace[]): void {
  byCore = places;
}

/** Where a key stands, or the first piece of one. */
function placesOf(text: string): readonly KeyPlace[] {
  const found = [
    ...regExpMatchAll(text, FIRST_PIECE).map(
      ({ index, 0: key }): KeyPlace => [index, index + key.length],
    ),
    ...namedPlaces(text),
    ...(byCore?.(text) ?? []),
  ].sort(([a], [b]) => a - b);
  const places: [number, number][] = [];
  for (const [from, to] of found) {
    const last = places.at(-1);
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else places.push([from, to]);
  }
  return places;
}

const DOTS = "••••••";

export interface KeysHidden {
  readonly text: string;
  /** Where the cursor stands in `text`. */
  readonly cursor: number;
  /** Nothing is written behind the last key. */
  readonly isLast: boolean;
}

/** `text` as it is drawn when a key stands in it; undefined without one. */
export function keysHidden(text: string, cursor = text.length): KeysHidden | undefined {
  const places = placesOf(text);
  if (places.length === 0) return undefined;
  let out = "";
  let at = cursor;
  let from = 0;
  for (const [start, end] of places) {
    const shown = (regExpExec(BEGINNING, text.slice(start, end))?.[0] ?? "") + DOTS;
    out += text.slice(from, start);
    if (cursor > start)
      at =
        cursor < end
          ? out.length + Math.min(cursor - start, shown.length - 1)
          : cursor - end + out.length + shown.length;
    out += shown;
    from = end;
  }
  const rest = text.slice(from);
  return { text: out + rest, cursor: at, isLast: rest.trim() === "" };
}

/** `text` for a field that has no cursor of its own. */
export const withHiddenKeys = (text: string): string => keysHidden(text)?.text ?? text;

/** What stands behind a hidden key, or in the row below the box when words follow it there. */
export const LOOKS_LIKE_A_KEY = "looks like a key";
