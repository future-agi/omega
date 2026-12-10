import { ownField, regExpReplace, splitLiteral } from "./own-fields.js";

export class BearerKeyCollision extends Error {
  constructor(message = "Redacting this response would produce duplicate JSON keys.") { super(message); }
}

/** The caller has validated an ASCII RFC 6750 bearer. Preserve all nonmatching text, including its original escaping. */
export function bearerMask(token: string) {
  const marker = "[redacted]";
  let encoded: RegExp | undefined;
  const redact = (text: string): string => {
    if (text.length < token.length) return text;
    if (!text.includes("%")) return splitLiteral(text, token).join(marker);
    // Each byte can be literal or %HH. Fold only hex digits in escapes, never literal bearer letters.
    // Hex-escaping the literal alternative also keeps regexp metacharacters out of the pattern.
    encoded ??= new RegExp([...token].map(ch => {
      const hex = ch.charCodeAt(0).toString(16);
      const digits = regExpReplace(hex, /[a-f]/g, d => `[${d}${d.toUpperCase()}]`);
      return `(?:\\x${hex}|%${digits})`;
    }).join(""), "g");
    return regExpReplace(text, encoded, marker);
  };
  const redactValue = (value: unknown): unknown => {
    if (typeof value === "string") return redact(value);
    if (typeof value === "number") return redact(String(value)) === String(value) ? value : marker;
    if (Array.isArray(value)) return value.map(redactValue);
    if (value === null || typeof value !== "object") return value;
    const masked: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value)) {
      const safe = redact(key);
      if (Object.hasOwn(masked, safe)) throw new BearerKeyCollision();
      masked[safe] = redactValue(ownField(value, key));
    }
    return masked;
  };
  // Serialization can join an escape with following text (a value ending "\n" + the rest of a bearer
  // that starts with "n" serializes as `\n…`). Masking that text would leave an invalid escape, so
  // refuse the whole output instead.
  const serialized = (text: string): string => {
    if (redact(text) !== text) throw new BearerKeyCollision("The serialized response would spell this session's token; nothing was written.");
    return text;
  };
  return { redact, redactValue, serialized };
}
