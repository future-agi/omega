/**
 * Text for Postgres. It cannot hold two things a model or a person can write: a NUL character, and half of an emoji (one
 * half of a surrogate pair, left when a text is cut). `json` and `jsonb` refuse both, a text column refuses the first, and
 * then nothing of the record is saved. They are stored as U+FFFD, the sign for a character that cannot be shown.
 */
const UNSTORABLE = /\\u(?:0000|d[89a-f])/;
const ESCAPES = /\\(?:u0000|ud[89a-f][0-9a-f]{2}|[^])/g;

/** `JSON.stringify(value)` as a `json` or `jsonb` parameter takes it. JSON without such a character is given back as it is. */
export function jsonbText(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined || !UNSTORABLE.test(json)) return json;
  // JSON.stringify escapes a surrogate only when its other half is missing. Every escape is matched, so that an escaped
  // backslash with "u0000" behind it stays the text it is.
  return json.replace(ESCAPES, (escape) => (escape.length > 2 ? "\ufffd" : escape));
}

/** A parameter for a text column. */
export function columnText(value: unknown): unknown {
  return typeof value === "string" && value.includes("\0")
    ? value.replaceAll("\0", "\ufffd")
    : value;
}
