/**
 * The JSON of `value`, with U+FFFD in the place of each half character. A lone half of a UTF-16 pair, such as the start of
 * an emoji cut in two, is no text: PostgreSQL refuses it in `jsonb`, and so do several model services in a request.
 */
export function wellFormedJson(value: unknown): string {
  return wellFormedJsonText(JSON.stringify(value));
}

/** {@link wellFormedJson} for text that already is JSON. JSON writes a lone half, and no whole character, as `\ud…`. */
export function wellFormedJsonText(json: string): string {
  // Each escape is taken as one piece, so the text of an escaped backslash before `ud83d` stays.
  return json?.includes("\\ud")
    ? json.replace(/\\(?:ud[89a-f][0-9a-f]{2}|.)/g, (escape) =>
        escape.length === 6 ? "\ufffd" : escape,
      )
    : json;
}

/** `value` itself when it holds no half character, else its JSON copy with U+FFFD in the place of each. For what is hashed before it is stored. */
export function wellFormedValue<T>(value: T): T {
  const json = JSON.stringify(value);
  const whole = wellFormedJsonText(json);
  return whole === json ? value : (JSON.parse(whole) as T);
}
