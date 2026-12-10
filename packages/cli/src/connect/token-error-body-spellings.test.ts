/**
 * Spellings of a request secret that an error body can carry past the token-endpoint screen: a percent run with an
 * invalid byte, four or more percent layers, NUL / zero-width / UTF-16 interleaving, HTML named entities, and escapes
 * that percent decoding reveals. Each one withholds the body. Secrets are built at run time (random hex plus a fixed
 * non-secret fragment), so no secret-shaped literal is committed. CLI copy of the core screen's spellings test.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { TOKEN_ERROR_BODY_WITHHELD, screenTokenErrorBody } from "./token-error-body.js";

/** A run-time secret whose percent, form and entity spellings differ from the raw value ("/", "+", "="). */
function secret(): string {
  return `${randomBytes(12).toString("hex")}Ab/+=`;
}

/** Every UTF-8 byte of `text` as a `%XX` escape (letters and digits included). */
function everyBytePercent(text: string): string {
  return [...new TextEncoder().encode(text)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

/** `text` percent-encoded `layers` times (the first layer escapes every byte; each further layer escapes "%"). */
function layered(text: string, layers: number): string {
  let out = everyBytePercent(text);
  for (let layer = 1; layer < layers; layer += 1) out = out.replaceAll("%", "%25");
  return out;
}

function body(detail: string): string {
  return `{"error":"invalid_client","error_description":"request rejected near ${detail}"}`;
}

describe("screenTokenErrorBody: spellings past the mask and the withhold", () => {
  it("(a) withholds a fully percent-encoded value in a run that also carries an invalid byte", () => {
    const value = secret();
    expect(screenTokenErrorBody(body(`%FF${everyBytePercent(value)}%80`), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(a) withholds a value whose run carries an invalid byte between valid escapes", () => {
    const value = secret();
    expect(screenTokenErrorBody(body(`%41%C0${everyBytePercent(value)}%E2%82`), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(b) withholds a value percent-encoded four times", () => {
    const value = secret();
    expect(screenTokenErrorBody(body(layered(value, 4)), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(b) withholds a value percent-encoded six times", () => {
    const value = secret();
    expect(screenTokenErrorBody(body(layered(value, 6)), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(c) withholds a value interleaved with raw NUL characters", () => {
    const value = secret();
    expect(screenTokenErrorBody(body([...value].join("\u0000")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(c) withholds a value interleaved with %00 (UTF-16LE style)", () => {
    const value = secret();
    const utf16 = [...value].map((char) => `${encodeURIComponent(char)}%00`).join("");
    expect(screenTokenErrorBody(body(utf16), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(c) withholds a value interleaved with zero-width characters", () => {
    const value = secret();
    expect(screenTokenErrorBody(body([...value].join("\u200b")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(screenTokenErrorBody(body([...value].join("\ufeff")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(d) withholds a value spelled with HTML named entities", () => {
    const value = secret();
    const named = value.replaceAll("/", "&sol;").replaceAll("+", "&plus;").replaceAll("=", "&equals;");
    expect(screenTokenErrorBody(body(named), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(d) withholds a value spelled with other ASCII named entities and their upper-case forms", () => {
    const value = `${randomBytes(12).toString("hex")}&_.:%"<>`;
    const named = value
      .replaceAll("&", "&AMP;")
      .replaceAll("_", "&lowbar;")
      .replaceAll(".", "&period;")
      .replaceAll(":", "&colon;")
      .replaceAll("%", "&percnt;")
      .replaceAll('"', "&QUOT;")
      .replaceAll("<", "&LT;")
      .replaceAll(">", "&GT;");
    expect(screenTokenErrorBody(`<p>${named}</p>`, [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(e) withholds a value whose JSON \\u escape is revealed by percent decoding", () => {
    const value = secret();
    expect(screenTokenErrorBody(body(value.replace("Ab", "%5Cu0041b")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(e) withholds a value whose HTML numeric entity is revealed by percent decoding", () => {
    const value = secret();
    expect(screenTokenErrorBody(body(value.replace("/", "%26%2347%3B")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(e) withholds a value whose HTML named entity is revealed by percent decoding", () => {
    const value = secret();
    expect(screenTokenErrorBody(body(value.replace("/", "%26sol%3B")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: returns an ordinary body without the value unchanged", () => {
    const value = secret();
    const text = '{"error":"invalid_grant","error_description":"The grant is invalid or expired."}';
    expect(screenTokenErrorBody(text, [value])).toBe(text);
  });

  it("control: does not withhold a body that only carries look-alike text", () => {
    const value = secret();
    const other = `${value.slice(0, 5)}${value[5] === "0" ? "1" : "0"}${value.slice(6)}`;
    const text = body(
      [
        `%FF${everyBytePercent(other)}`,
        layered(other, 5),
        [...other].join("\u200b"),
        other.replaceAll("/", "&sol;"),
        other.replace("Ab", "%5Cu0041b"),
        "&amp;&sol;&plus;&equals;&percnt;&lowbar;&period;&colon;"
      ].join(" ")
    );
    expect(screenTokenErrorBody(text, [value])).toBe(text);
  });
});

describe("screenTokenErrorBody: spellings an independent review found past the first fix", () => {
  /** A run-time value of letters and digits, so each character maps to one reference or one interleave step. */
  function plain(): string {
    return `Zq${randomBytes(8).toString("hex")}`;
  }

  it("(f) withholds a value spelled as HTML numeric references with leading zeros", () => {
    const value = plain();
    const hex = [...value].map((char) => `&#x${char.charCodeAt(0).toString(16).padStart(7, "0")};`).join("");
    const dec = [...value].map((char) => `&#${String(char.charCodeAt(0)).padStart(8, "0")};`).join("");
    expect(screenTokenErrorBody(body(hex), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(screenTokenErrorBody(body(dec), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(g) withholds a value interleaved with C1 controls, the combining grapheme joiner or variation selectors", () => {
    const value = plain();
    for (const filler of ["\u0080", "\u009b", "\u034f", "\ufe0f", "\u{e0100}"]) {
      expect(screenTokenErrorBody(body([...value].join(filler)), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    }
  });

  it("(h) withholds a value interleaved with ANSI SGR escape sequences", () => {
    const value = plain();
    expect(screenTokenErrorBody(body([...value].join("\u001b[0m")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(screenTokenErrorBody(body([...value].join("\u001b[1;31m")), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: ANSI-coloured and accented ordinary text without the value is kept as written", () => {
    const value = plain();
    const text = body("\u001b[1;31minvalid\u001b[0m caf\u00e9 &#x000041;");
    expect(screenTokenErrorBody(text, [value])).toBe(text);
  });
});

describe("screenTokenErrorBody: JSON escapes undone in one left-to-right pass", () => {
  /** A run-time value of 8+ characters whose tail holds the characters an HTML-safe JSON encoder writes as `\u00XX`. */
  function htmlSafeValue(): string {
    return `${secret()}'&<>`;
  }

  /** `text` with each of + = ' & < > written as `\u00XX`, as an HTML-safe JSON encoder writes them. */
  function htmlSafeEscaped(text: string): string {
    return text.replace(/[+='&<>]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }

  it("(i) withholds an HTML-safe JSON echo of a value that is JSON-escaped again (\\\\u002b)", () => {
    const value = htmlSafeValue();
    // JSON-in-JSON: the inner string's "+" becomes "\\u002b" in the outer string.
    const inner = htmlSafeEscaped(value);
    const doubly = JSON.stringify(inner).slice(1, -1);
    expect(doubly).toContain("\\\\u002b");
    expect(doubly).not.toContain(value);
    expect(screenTokenErrorBody(body(doubly), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("(i) withholds the doubly escaped echo with upper-case hex digits inside a nested JSON error object", () => {
    const value = htmlSafeValue();
    const inner = htmlSafeEscaped(value).replace(/\\u([0-9a-f]{4})/gu, (_, hex: string) => `\\u${hex.toUpperCase()}`);
    const nested = JSON.stringify({ error: "invalid_client", error_description: JSON.stringify({ client_secret: inner }) });
    expect(nested).not.toContain(value);
    expect(screenTokenErrorBody(nested, [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: a singly escaped HTML-safe JSON echo of the value is still withheld", () => {
    const value = htmlSafeValue();
    expect(screenTokenErrorBody(body(htmlSafeEscaped(value)), [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: an ordinary body with JSON short escapes and doubly escaped references, without the value, is kept as written", () => {
    const value = htmlSafeValue();
    const text = body("line one\\nline two\\t\\\"quoted\\\" a\\\\u002bb \\\\\\\\ \\/path \\u003cok\\u003e");
    expect(screenTokenErrorBody(text, [value])).toBe(text);
  });
});

describe("screenTokenErrorBody: a value holding a backslash, echoed with HTML references only", () => {
  it("withholds a value with a backslash before t, n or b whose + ' < are written as HTML references", () => {
    const backslash = String.fromCharCode(92);
    for (const letter of ["t", "n", "b"]) {
      const value = `${randomBytes(6).toString("hex")}${backslash}${letter}x+y'z<`;
      const echoed = value.replaceAll("+", "&#43;").replaceAll("'", "&#39;").replaceAll("<", "&lt;");
      expect(echoed).not.toContain(value);
      expect(screenTokenErrorBody(`<p>request rejected near ${echoed}</p>`, [value])).toBe(TOKEN_ERROR_BODY_WITHHELD);
    }
  });
});
