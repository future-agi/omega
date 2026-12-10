/**
 * A byte-level oracle for the secret scrubber: does any decoding of a scrubbed text still hold the bytes of a value?
 * It compares bytes, not strings, so a literal `%FF` in a value is not lost to a lenient UTF-8 decode.
 */

/** WHATWG percent-decode of a byte string: a valid `%HH` becomes that byte, every other byte stays. */
export function percentDecodeBytes(input: Uint8Array): Buffer {
  const out: number[] = [];
  for (let at = 0; at < input.length; at += 1) {
    const hex = Buffer.from(input.subarray(at + 1, at + 3)).toString("latin1");
    if (input[at] === 0x25 && /^[0-9A-Fa-f]{2}$/u.test(hex)) { out.push(Number.parseInt(hex, 16)); at += 2; } else out.push(input[at] as number);
  }
  return Buffer.from(out);
}

const fold = (bytes: Uint8Array): Buffer => Buffer.from(bytes).map((byte) => (byte === 0x20 ? 0x2b : byte)) as Buffer;

/** The byte strings that stand for a value: its UTF-8, that decoded once, and each without trailing spaces and control characters. */
export function valueNeedles(value: string): Buffer[] {
  const out: Buffer[] = [];
  for (const text of [value, value.replace(/[\u0000- ]+$/u, "")]) {
    const raw = Buffer.from(text, "utf8");
    for (const bytes of [raw, percentDecodeBytes(raw)]) if (bytes.length >= 4) out.push(bytes);
  }
  return out;
}

/** A description of the first decoding of `scrubbed` (depth 0 to 3, exact or with a space and a plus equal) that holds the value's bytes, or undefined. */
export function leakOf(scrubbed: string, value: string): string | undefined {
  const needles = valueNeedles(value);
  let level: Buffer = Buffer.from(scrubbed, "utf8");
  for (let depth = 0; depth <= 3; depth += 1) {
    for (const equal of [false, true]) {
      const hay = equal ? fold(level) : level;
      for (const needle of needles) if (hay.includes(equal ? fold(needle) : needle)) return `depth ${depth}${equal ? " with space and plus equal" : ""} holds ${JSON.stringify(needle.toString("latin1"))}`;
    }
    level = percentDecodeBytes(level);
  }
  return undefined;
}
