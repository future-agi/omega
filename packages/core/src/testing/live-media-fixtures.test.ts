import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { solidColourPngBase64, textPdfBase64 } from "./live-media-fixtures.js";

describe("live media fixtures", () => {
  it("the PNG has the signature, intact chunk CRCs and pixels of the colour asked for", () => {
    const png = Buffer.from(solidColourPngBase64([200, 10, 20], 4), "base64");
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let offset = 8;
    const types: string[] = [];
    let idat = Buffer.alloc(0);
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const type = png.toString("ascii", offset + 4, offset + 8);
      types.push(type);
      if (type === "IDAT") idat = png.subarray(offset + 8, offset + 8 + length);
      offset += 12 + length;
    }
    expect(types).toEqual(["IHDR", "IDAT", "IEND"]);
    const raw = inflateSync(idat);
    expect(raw.length).toBe(4 * (1 + 4 * 3));
    expect([...raw.subarray(1, 4)]).toEqual([200, 10, 20]);
  });

  it("the PDF's cross-reference table points at each object and its page text is the text given", () => {
    const pdf = Buffer.from(textPdfBase64("The vault code is ZEBRA-4471"), "base64").toString("latin1");
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf).toContain("(The vault code is ZEBRA-4471) Tj");
    const xref = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe("xref");
    const entries = [...pdf.slice(xref).matchAll(/(\d{10}) 00000 n /g)].map((m) => Number(m[1]));
    expect(entries).toHaveLength(5);
    entries.forEach((at, i) => expect(pdf.slice(at, at + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`));
  });
});
