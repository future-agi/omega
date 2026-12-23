import { describe, expect, it } from "vitest";

import { normalizeDeckSpec } from "./normalize.js";
import { deckGenerator } from "./generator.js";
import { deckToPptx, normalizeHex, fontName } from "./pptx.js";
import { createZip, crc32 } from "./zip.js";

const SAMPLE_DECK = {
  title: "Series A: Omega",
  subtitle: "The agent operating system",
  theme: { preset: "midnight", mode: "dark" },
  slides: [
    { layout: "title", title: "Omega", subtitle: "The agent operating system" },
    { layout: "statement", title: "Agents run blind in production", eyebrow: "The problem" },
    {
      layout: "two-column",
      title: "Problem and solution",
      sections: [
        { heading: "Today", bullets: [{ emphasis: "Blind", text: "no eval loop" }, "failures hit prod"] },
        { heading: "Omega", bullets: ["evals first-class", { text: "every run receipted", bold: true }] }
      ]
    },
    { layout: "metrics", title: "Traction", metrics: [{ value: "3.2x", label: "faster debugging" }, { value: "$1.4M", label: "ARR" }] },
    { layout: "roadmap", title: "Roadmap", roadmap: [{ marker: "Now", title: "Eval kernel" }, { marker: "Q3", title: "Marketplace", detail: "third-party tools" }] },
    { layout: "closing", title: "Join us", subtitle: "raise@omega.dev" }
  ]
};

/** Minimal reader for our STORE-method archives: scan local file headers into a path→bytes map. */
function readStoredZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const buf = Buffer.from(bytes);
  const out = new Map<string, Uint8Array>();
  let i = 0;
  while (i + 4 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.toString("utf8", i + 30, i + 30 + nameLen);
    const dataStart = i + 30 + nameLen + extraLen;
    out.set(name, bytes.slice(dataStart, dataStart + size));
    i = dataStart + size;
  }
  return out;
}

function text(entries: Map<string, Uint8Array>, path: string): string {
  const bytes = entries.get(path);
  if (bytes === undefined) throw new Error(`missing part ${path}`);
  return Buffer.from(bytes).toString("utf8");
}

describe("deterministic zip", () => {
  it("writes a valid PK archive and round-trips stored entries", () => {
    const zip = createZip([{ path: "a.txt", data: new TextEncoder().encode("hello") }]);
    expect(zip[0]).toBe(0x50); // 'P'
    expect(zip[1]).toBe(0x4b); // 'K'
    const entries = readStoredZip(zip);
    expect(Buffer.from(entries.get("a.txt")!).toString("utf8")).toBe("hello");
  });

  it("is deterministic: identical entries -> byte-identical archive", () => {
    const a = createZip([{ path: "x", data: new Uint8Array([1, 2, 3]) }]);
    const b = createZip([{ path: "x", data: new Uint8Array([1, 2, 3]) }]);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it("crc32 matches a known vector", () => {
    // CRC-32 of "123456789" is 0xCBF43926
    expect(crc32(new TextEncoder().encode("123456789")) >>> 0).toBe(0xcbf43926);
  });
});

describe("deckToPptx", () => {
  const spec = normalizeDeckSpec(SAMPLE_DECK);
  const pptx = deckToPptx(spec);
  const parts = readStoredZip(pptx);

  it("produces a ZIP containing the required OOXML package parts", () => {
    expect(parts.has("[Content_Types].xml")).toBe(true);
    expect(parts.has("_rels/.rels")).toBe(true);
    expect(parts.has("ppt/presentation.xml")).toBe(true);
    expect(parts.has("ppt/_rels/presentation.xml.rels")).toBe(true);
    expect(parts.has("ppt/slideMasters/slideMaster1.xml")).toBe(true);
    expect(parts.has("ppt/slideLayouts/slideLayout1.xml")).toBe(true);
    expect(parts.has("ppt/theme/theme1.xml")).toBe(true);
  });

  it("emits one slide part (+ rels) per DeckSpec slide, declared in content-types", () => {
    for (let n = 1; n <= spec.slides.length; n += 1) {
      expect(parts.has(`ppt/slides/slide${n}.xml`)).toBe(true);
      expect(parts.has(`ppt/slides/_rels/slide${n}.xml.rels`)).toBe(true);
    }
    const ct = text(parts, "[Content_Types].xml");
    const overrides = (ct.match(/presentationml\.slide\+xml/g) ?? []).length;
    expect(overrides).toBe(spec.slides.length);
    const idlist = text(parts, "ppt/presentation.xml").match(/<p:sldId /g) ?? [];
    expect(idlist.length).toBe(spec.slides.length);
  });

  it("carries the real slide content (titles, bullets, metrics, roadmap) into the slide XML", () => {
    const all = spec.slides.map((_, i) => text(parts, `ppt/slides/slide${i + 1}.xml`)).join("\n");
    expect(all).toContain("<a:t>Omega</a:t>");
    expect(all).toContain("Agents run blind in production");
    expect(all).toContain("no eval loop"); // a bullet
    expect(all).toContain("Blind — "); // emphasis lead-in
    expect(all).toContain("3.2x"); // a metric value
    expect(all).toContain("Eval kernel"); // a roadmap phase
    // theme accent color from the midnight/dark palette is applied (srgbClr, 6-hex, no '#' prefix)
    expect(all).toMatch(/<a:srgbClr val="[0-9A-F]{6}"\/>/);
    expect(all).not.toMatch(/val="#/); // colors are normalized to bare 6-hex, never CSS "#rrggbb"
  });

  it("draws every phase of a roadmap, also the sixth", () => {
    const roadmap = Array.from({ length: 6 }, (_, i) => ({ marker: `Q${i}`, title: `Phase number ${i}` }));
    const deck = normalizeDeckSpec({ title: "Plan", slides: [{ layout: "roadmap", title: "Plan", roadmap }] });
    expect(new TextDecoder().decode(deckToPptx(deck))).toContain("Phase number 5");
  });

  it("writes a long list of notes on the cover in a smaller type, so that it stays on the slide", () => {
    const sizes = [1, 40].map((n) => {
      const missing = Array.from({ length: n }, (_, i) => `the figure number ${i} of the quarter`);
      const pptx = new TextDecoder().decode(deckToPptx(normalizeDeckSpec({ ...SAMPLE_DECK, missing })));
      return /sz="(\d+)"[^>]*>(?:(?!<a:t>).)*<a:t>Not given: /s.exec(pptx)?.[1];
    });
    expect(sizes).toEqual(["1200", "700"]);
  });

  it("sets a 16:9 slide size and a themed background", () => {
    expect(text(parts, "ppt/presentation.xml")).toContain('type="screen16x9"');
    expect(text(parts, "ppt/slides/slide1.xml")).toContain("<p:bg>");
  });

  it("is a PURE function of the spec: same spec -> byte-identical pptx", () => {
    expect(Buffer.from(deckToPptx(spec)).equals(Buffer.from(deckToPptx(spec)))).toBe(true);
  });
});

describe("deckGenerator.export('pptx')", () => {
  it("returns a native .pptx with the right mime + filename", async () => {
    const spec = normalizeDeckSpec(SAMPLE_DECK);
    const out = await deckGenerator.export!(spec, "pptx");
    expect(out.mime).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(out.filename).toMatch(/\.pptx$/);
    expect(out.bytes.length).toBeGreaterThan(2000);
    expect(out.bytes[0]).toBe(0x50); // PK zip magic
    expect(out.bytes[1]).toBe(0x4b);
  });
});

describe("color + font helpers", () => {
  it("normalizes css colors to 6-hex uppercase (hex, short-hex, rgb/rgba)", () => {
    expect(normalizeHex("#0a0f1e", "X")).toBe("0A0F1E");
    expect(normalizeHex("#abc", "X")).toBe("AABBCC");
    expect(normalizeHex("rgba(224,163,94,0.16)", "X")).toBe("E0A35E");
    expect(normalizeHex("not-a-color", "FALLBK")).toBe("FALLBK");
  });

  it("extracts a single font family from a css stack", () => {
    expect(fontName('"Inter", -apple-system, sans-serif', "Calibri")).toBe("Inter");
    expect(fontName(undefined, "Calibri")).toBe("Calibri");
  });
});
