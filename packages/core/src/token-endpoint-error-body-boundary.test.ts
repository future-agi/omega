import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { TOKEN_ERROR_BODY_LIMIT, TOKEN_ERROR_BODY_READ_LIMIT, TOKEN_ERROR_BODY_WITHHELD, screenedTokenErrorBody } from "./token-endpoint-error-body.js";

// Values are built at run time (random hex around a fixed "Ab/+=" fragment), so no secret-shaped literal is committed.
function valueOfLength(length: number): string {
  const head = `${randomBytes(12).toString("hex")}Ab/+=`;
  return `${head}${randomBytes(Math.ceil(length / 2)).toString("hex")}`.slice(0, length);
}

describe("token endpoint error body: a value cut at a boundary shows no part of itself", () => {
  it("a value of which only a prefix sits before the 64 KiB read cap, after heavy masking, leaves no prefix", async () => {
    // The first copy fills the read up to 10 bytes before the cap and is masked whole; the second copy starts 9 bytes
    // before the cap, so only its first 9 characters are read: no full match, nothing to mask, nothing to withhold.
    const value = valueOfLength(TOKEN_ERROR_BODY_READ_LIMIT - 10);
    const body = `${value} ${value} after`;
    expect(body.indexOf(value, 1)).toBe(TOKEN_ERROR_BODY_READ_LIMIT - 9);
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value]);
    expect(out.length).toBeLessThan(TOKEN_ERROR_BODY_LIMIT);
    expect(out).not.toContain(value.slice(0, 6));
    expect(out).not.toContain("after");
  });

  it("a value that straddles the display cut leaves no prefix before the truncation marker", async () => {
    // Ordinary text up to 10 characters before the cut, then a value the request did not send (so it is not masked).
    const padding = "word ".repeat((TOKEN_ERROR_BODY_LIMIT - 10) / 5);
    const value = valueOfLength(40);
    const out = await screenedTokenErrorBody(new Response(`${padding}${value} end`, { status: 400 }), []);
    expect(out).not.toContain(value.slice(0, 6));
    expect(out).toBe(`${padding} [truncated]`);
  });

  it("control: a short body ending in a word is kept whole (no cap, no cut)", async () => {
    const body = '{"error":"invalid_grant","error_description":"grant expired"} retry later';
    expect(await screenedTokenErrorBody(new Response(body, { status: 400 }), [valueOfLength(40)])).toBe(body);
  });

  it("control: a cut that lands on a space keeps the text before it", async () => {
    const padding = "word ".repeat(TOKEN_ERROR_BODY_LIMIT / 5);
    expect(await screenedTokenErrorBody(new Response(`${padding}more words`, { status: 400 }), [])).toBe(`${padding} [truncated]`);
  });
});

describe("a value that holds a run-ending character, cut by the read cap, shows no part of itself", () => {
  /**
   * A body of masked copies of `spelled` (the value as the body spells it), padded by a second masked value so the last
   * copy of `spelled` starts 15 bytes before the read cap: only its first 15 characters are read.
   */
  function capBody(prefix: string, spelled: string, after: string): { body: string; pad: string } {
    const n = Math.floor((TOKEN_ERROR_BODY_READ_LIMIT - 24 - prefix.length) / (spelled.length + 1));
    const padLength = TOKEN_ERROR_BODY_READ_LIMIT - 15 - prefix.length - n * (spelled.length + 1) - 1;
    const pad = randomBytes(padLength).toString("hex").slice(0, padLength);
    const body = `${prefix}${`${spelled} `.repeat(n)}${pad} ${spelled}${after}`;
    expect(body.lastIndexOf(spelled)).toBe(TOKEN_ERROR_BODY_READ_LIMIT - 15);
    return { body, pad };
  }

  it("a value with a bracket inside, cut by the cap after heavy masking, is withheld", async () => {
    const head = randomBytes(4).toString("hex");
    const value = `${head}(${"r".repeat(3000)}`;
    const { body, pad } = capBody("", value, " end");
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value, pad]);
    expect(out).not.toContain(head);
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("a value with a quote inside, JSON-escaped and cut by the cap after heavy masking, is withheld", async () => {
    const head = randomBytes(4).toString("hex");
    const value = `${head}"${"Q".repeat(3000)}`;
    const { body, pad } = capBody('{"error_description":"', JSON.stringify(value).slice(1, -1), '"}');
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value, pad]);
    expect(out).not.toContain(head);
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: a capped body whose tail is not the start of a value is shown", async () => {
    const head = randomBytes(4).toString("hex");
    const value = `${head}(${"r".repeat(3000)}`;
    const other = `${randomBytes(4).toString("hex")}(${"r".repeat(3000)}`;
    const { body: masked, pad } = capBody("", value, " end");
    // The masked copies stay; the copy cut by the cap is replaced by text that is not the value.
    const body = `${masked.slice(0, TOKEN_ERROR_BODY_READ_LIMIT - 15)}${other} end`;
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value, pad]);
    expect(out).not.toBe(TOKEN_ERROR_BODY_WITHHELD);
    expect(out).not.toContain(head);
    expect(out).toContain(other.slice(0, 9));
  });
});

describe("a value whose spelling the read cap cuts inside an escape shows no part of itself", () => {
  /** A run-time value of letters and digits, so each character is one reference or one interleave step. */
  function plain(): string {
    return `Zq${randomBytes(12).toString("hex")}`;
  }

  /**
   * Ordinary words, then `spelled` (the value as the body spells it) placed so the read cap falls `cutAt` characters
   * into it; the rest of the spelling and " end" lie past the cap. The value is nowhere whole before the cap.
   */
  function capInside(spelled: string, cutAt: number): string {
    const padLength = TOKEN_ERROR_BODY_READ_LIMIT - cutAt;
    const pad = `${"word ".repeat(Math.ceil(padLength / 5)).slice(0, padLength - 1)} `;
    const body = `${pad}${spelled} end`;
    expect(body.indexOf(spelled)).toBe(TOKEN_ERROR_BODY_READ_LIMIT - cutAt);
    return body;
  }

  it("a value spelled as HTML numeric references, cut by the cap inside a reference, is withheld", async () => {
    const value = plain();
    const references = [...value].map((char) => `&#${char.charCodeAt(0)};`);
    // Ten whole references, then "&#" and one digit of the eleventh: the read ends inside it.
    const cutAt = references.slice(0, 10).join("").length + 3;
    const body = capInside(references.join(""), cutAt);
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 3, TOKEN_ERROR_BODY_READ_LIMIT)).toMatch(/^&#\d$/u);
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value]);
    expect(out).not.toContain(value.slice(0, 6));
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("a value interleaved with ANSI SGR sequences, cut by the cap inside a sequence, is withheld", async () => {
    const value = plain();
    const interleaved = [...value].join("\u001b[0m");
    // Ten characters with their sequences, then "ESC [ 0" of the tenth sequence: the read ends inside it.
    const cutAt = "x\u001b[0m".length * 9 + 1 + 3;
    const body = capInside(interleaved, cutAt);
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 4, TOKEN_ERROR_BODY_READ_LIMIT)).toBe(`${value[9]}\u001b[0`);
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value]);
    expect(out).not.toContain(value.slice(0, 6));
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });

  it("control: a capped body ending inside a reference or sequence that spells no value is shown", async () => {
    const value = plain();
    const other = plain();
    for (const spelled of [[...other].map((char) => `&#${char.charCodeAt(0)};`).join(""), [...other].join("\u001b[0m")]) {
      const body = capInside(spelled, 30);
      const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value]);
      expect(out).not.toBe(TOKEN_ERROR_BODY_WITHHELD);
      expect(out).toBe(`${body.slice(0, TOKEN_ERROR_BODY_LIMIT)} [truncated]`);
    }
  });
});

describe("a value whose three-layer spelling the read cap cuts inside an escape shows no part of itself", () => {
  it("a value with a space, as HTML references inside JSON escapes inside HTML references, cut inside a layer, is withheld", async () => {
    const head = randomBytes(3).toString("hex");
    const value = `${head} ${randomBytes(3).toString("hex")}`;
    // Layer 1: the space as "&#32;". Layer 2: each of [a-z0-9&#;] as a JSON \u00XX escape. Layer 3: each backslash as "&#92;".
    const layer1 = value.replace(" ", "&#32;");
    const layer2 = layer1.replace(/[a-z0-9&#;]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const spelled = layer2.replaceAll("\\", "&#92;");
    // Each character of layer 1 is 10 characters here; the cap falls 8 characters into the "#" after the head and "&".
    const cutAt = 10 * (head.length + 1) + 8;
    const padLength = TOKEN_ERROR_BODY_READ_LIMIT - cutAt;
    const body = `${"word ".repeat(Math.ceil(padLength / 5)).slice(0, padLength - 1)} ${spelled} end`;
    expect(body.indexOf(spelled)).toBe(padLength);
    expect(body.slice(TOKEN_ERROR_BODY_READ_LIMIT - 8, TOKEN_ERROR_BODY_READ_LIMIT)).toBe("&#92;u00");
    const out = await screenedTokenErrorBody(new Response(body, { status: 400 }), [value], TOKEN_ERROR_BODY_READ_LIMIT);
    expect(out).toBe(TOKEN_ERROR_BODY_WITHHELD);
  });
});
