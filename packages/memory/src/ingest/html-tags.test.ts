import { describe, expect, it } from "vitest";
import { readHtmlNodes } from "./connector-html.js";
import { sanitizeHtml } from "./html-sanitize.js";

/**
 * The regex both HTML modules used before the shared scanner, kept here verbatim as the reference.
 * Its `[^>]` alternative overlaps the quoted ones, so a tag with many quotes and no closing `>`
 * backtracks exponentially. Every case below is small enough for it to finish.
 */
const REFERENCE_TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>])*?)(\/?)>/g;

type Row = readonly [index: number, end: number, g1: string, g2: string, g3: string, g4: string];

/** Every match the reference regex reports, driven the way the callers drive it (lastIndex = 0, exec to null). */
function referenceTags(html: string): Row[] {
  const rows: Row[] = [];
  REFERENCE_TAG_RE.lastIndex = 0;
  for (let m = REFERENCE_TAG_RE.exec(html); m !== null; m = REFERENCE_TAG_RE.exec(html)) {
    rows.push([m.index, m.index + m[0].length, m[1] ?? "", m[2] ?? "", m[3] ?? "", m[4] ?? ""]);
  }
  return rows;
}

// Imported per test, so that before the scanner exists each test fails by its own name instead of the file failing to load.
async function scannerTags(html: string): Promise<Row[]> {
  const { htmlTagScanner } = await import("./html-tags.js");
  const rows: Row[] = [];
  const next = htmlTagScanner(html);
  for (let tag = next(); tag !== null; tag = next()) {
    rows.push([tag.index, tag.end, tag.closing ? "/" : "", tag.name, tag.attributes, tag.selfClosing ? "/" : ""]);
  }
  return rows;
}

/** mulberry32: a seeded, deterministic PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = ["<", "<", "<", ">", ">", "/", "/", "\"", "\"", "'", "'", "=", " ", "a", "b", "Z", "1", ":", "-", "\n", "x"];

function randomHtmlish(random: () => number): string {
  const length = Math.floor(random() * 41);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[Math.floor(random() * ALPHABET.length)];
  }
  return out;
}

const FIXED_CASES = [
  "",
  "plain text",
  "<p>hello</p>",
  "<br/>",
  "<br />",
  "</ p>",
  "</p >",
  "<a/b>",
  "<a href=\"x>y\">link</a>",
  "<a href='x>y'>link</a>",
  "<img alt=don't src=x>after<b>bold</b>",
  "<img alt=\"don't\">",
  "<a title=\"unterminated>rest</a>",
  "<a title='unterminated>rest</a>",
  "<a \"\" '' \"'\" '\"'>",
  "<a \"x\"/>",
  "<a \"/>",
  "<a/>",
  "<a//>",
  "<1a>",
  "<<a>>",
  "< a>",
  "<a\n\tb=\"c\"\n>",
  "<x:y-z1 q>",
  "<a \"\"\"\"\"\" >",
  "<p>hello</p><a \"\"\"\"",
  "<a \"><b \"><c \">",
  "<a '><b '><c '>",
  "<a \"'>\"'>"
];

describe("html tag scanner: identical to the reference regex", () => {
  it("matches the reference regex on fixed edge cases (lone quotes, quoted >, self-closing, malformed)", async () => {
    for (const html of FIXED_CASES) {
      expect(await scannerTags(html), JSON.stringify(html)).toEqual(referenceTags(html));
    }
  });

  it("matches the reference regex on 20,000 seeded random HTML-ish strings (length <= 40)", async () => {
    const random = prng(0x7a6e);
    let cases = 0;
    let tags = 0;
    for (; cases < 20_000; cases += 1) {
      const html = randomHtmlish(random);
      const expected = referenceTags(html);
      tags += expected.length;
      const actual = await scannerTags(html);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        expect(actual, JSON.stringify(html)).toEqual(expected);
      }
    }
    expect(cases).toBe(20_000);
    // The corpus must actually exercise matches, not only non-matches.
    expect(tags).toBeGreaterThan(4_000);
  });
});

/** A generous bound: the scanner is linear, the old regex takes seconds at N = 20 and never finishes at N = 2,000. */
const BOUND_MS = 100;

const SHAPES: ReadonlyArray<readonly [string, (n: number) => string]> = [
  ["double quotes", (n) => "\"\"".repeat(n)],
  ["single quotes", (n) => "''".repeat(n)],
  ["mixed quotes", (n) => "\"\"''\"'".repeat(Math.ceil(n / 3))]
];

describe("html tag scanner: linear worst case", () => {
  for (const [shape, body] of SHAPES) {
    for (const n of [20, 2_000, 200_000]) {
      it(`scans '<a ' + ${shape} x ${n} with no closing > in under ${BOUND_MS} ms`, { timeout: 10_000 }, async () => {
        const { htmlTagScanner } = await import("./html-tags.js");
        const html = `<p>hello</p><a ${body(n)}`;
        const started = performance.now();
        const next = htmlTagScanner(html);
        const found: number[] = [];
        for (let tag = next(); tag !== null; tag = next()) found.push(tag.index);
        expect(performance.now() - started).toBeLessThan(BOUND_MS);
        expect(found).toEqual([0, 8]);
      });

      it(`scans '<a ' + ${shape} x ${n} + '>' in under ${BOUND_MS} ms`, { timeout: 10_000 }, async () => {
        const { htmlTagScanner } = await import("./html-tags.js");
        const html = `<a ${body(n)}>`;
        const started = performance.now();
        const next = htmlTagScanner(html);
        const tag = next();
        expect(next()).toBeNull();
        expect(performance.now() - started).toBeLessThan(BOUND_MS);
        expect(tag?.end).toBe(html.length);
      });
    }

    for (const n of [20, 2_000]) {
      it(`sanitizeHtml and readHtmlNodes finish on '<p>hello</p><a ' + ${shape} x ${n} in under ${BOUND_MS} ms`, { timeout: 10_000 }, async () => {
        // Guard first: before the shared scanner exists this input would block the worker for seconds or forever.
        await import("./html-tags.js");
        const html = `<p>hello</p><a ${body(n)}`;
        const started = performance.now();
        const sanitized = sanitizeHtml(html);
        const nodes = readHtmlNodes(sanitized.html);
        expect(performance.now() - started).toBeLessThan(BOUND_MS);
        expect(nodes).toContainEqual({ kind: "text", text: "hello" });
      });
    }
  }
});
