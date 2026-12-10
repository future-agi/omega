import { describe, expect, it } from "vitest";
import { decodeEntities, extractTitle, sanitizeHtml, stripRaw } from "./html-sanitize.js";

/** Elements the sanitizer strips as raw content; copied from html-sanitize.ts so the oracle is self-contained. */
const RAW_ELEMENTS = ["script", "style", "noscript", "template", "svg", "canvas", "object", "iframe", "math"];

/** The regex implementation used before the linear scanners, kept verbatim as the oracle. */
function legacyStripRaw(html: string): string {
  let out = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "").replace(/<![^>]*>/g, "");
  for (const element of RAW_ELEMENTS) {
    out = out.replace(new RegExp(`<${element}\\b[^>]*>[\\s\\S]*?<\\/${element}\\s*>`, "gi"), " ");
    out = out.replace(new RegExp(`<${element}\\b[^>]*>[\\s\\S]*$`, "gi"), " ");
  }
  return out;
}

/** Oracle for the title regex, including the text clean-up applied to its capture. */
function legacyExtractTitle(html: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (match === null) {
    return undefined;
  }
  const title = decodeEntities((match[1] ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  return title.length === 0 ? undefined : title;
}

const SHAPES: Record<string, (n: number) => string> = {
  "unclosed comment openers": (n) => "<p>x</p>" + "<!--".repeat(n),
  "unclosed title openers": (n) => "<p>x</p>" + "<title>a".repeat(n),
  "unclosed script openers": (n) => "<p>x</p>" + "<script>".repeat(n)
};

/** Best of three, so a scheduling pause on a loaded machine does not read as super-linear growth. */
function timeOf(html: string): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run += 1) {
    const start = performance.now();
    sanitizeHtml(html);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

describe("html sanitizer linear scanners: timing", () => {
  for (const [name, build] of Object.entries(SHAPES)) {
    it(`${name}: 10x input takes < 15x time and under 1 s`, () => {
      sanitizeHtml(build(400));
      const small = Math.max(timeOf(build(4_000)), 2);
      const large = timeOf(build(40_000));
      expect(large, `N=${small.toFixed(1)} ms, 10N=${large.toFixed(1)} ms`).toBeLessThan(small * 15);
      expect(large).toBeLessThan(1_000);
    }, 60_000);
  }
});

const FRAGMENTS = [
  "<!--", "-->", "<![CDATA[", "]]>", "<!", ">", "<", "/", "<script", "<SCRIPT", "</script", "</script >", "<scriptx",
  "<style>", "</style>", "<title", "<TITLE>", "</title>", "</title >", "<p>", "x", " ", "\n", 'a="b"', ...RAW_ELEMENTS,
  ...RAW_ELEMENTS.flatMap((e) => [`<${e}`, `<${e}>`, `</${e}>`, `</${e} `, `<${e.toUpperCase()}>`])
];

/** Deterministic xorshift so a failure is reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };
}

describe("html sanitizer linear scanners: differential against the regex oracle", () => {
  it("stripRaw and extractTitle match the oracle on 60,000 random fragment inputs", () => {
    const next = rng(20260719);
    let mismatches = 0;
    let first = "";
    for (let i = 0; i < 60_000; i += 1) {
      const parts = 1 + Math.floor(next() * 14);
      let html = "";
      for (let p = 0; p < parts; p += 1) {
        html += FRAGMENTS[Math.floor(next() * FRAGMENTS.length)];
      }
      const rawOk = stripRaw(html) === legacyStripRaw(html);
      const legacyTitle = legacyExtractTitle(html);
      const titleOk = extractTitle(html) === legacyTitle;
      if (!rawOk || !titleOk) {
        mismatches += 1;
        first ||= JSON.stringify(html);
      }
    }
    expect(mismatches, `first mismatch: ${first}`).toBe(0);
  }, 120_000);

  it("matches the oracle on the three adversarial shapes at a size the oracle can finish", () => {
    for (const build of Object.values(SHAPES)) {
      const html = build(300);
      expect(stripRaw(html)).toBe(legacyStripRaw(html));
      expect(extractTitle(html)).toBe(legacyExtractTitle(html));
    }
  });

  it("keeps the title text exactly (entities, tags, case) for closed titles", () => {
    for (const html of ["<TITLE a=1>A &amp; <b>B</b> </Title >", "<title>x</title><title>y</title>", "<titlex>no</titlex><title>yes</title>", "<title>unclosed"]) {
      expect(sanitizeHtml(html).title).toBe(legacyExtractTitle(html));
    }
  });
});
