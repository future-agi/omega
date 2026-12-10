import { describe, expect, it } from "vitest";

import { extractXlsxSpreadsheet } from "../../../../spreadsheet-extractor.js";
import { pngBytes, xlsxBytes, zipBytes } from "./files.fixture.js";
import { OCTET_STREAM, sniffMediaType } from "./media-type.js";
import { DOCX, PPTX, XLSM, XLSX, ZIP, zipEntryNames, zipPackageMediaType } from "./zip-package.js";

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const text = (value: string): Uint8Array => Buffer.from(value, "utf8");

describe("sniffMediaType: magic bytes decide, never the name", () => {
  it.each([
    ["chart.png", pngBytes(), "image/png"],
    ["photo.jpg", bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10), "image/jpeg"],
    ["anim.gif", text("GIF89a\u0001\u0000"), "image/gif"],
    ["pic.webp", Buffer.concat([text("RIFF"), bytes(1, 2, 3, 4), text("WEBPVP8 ")]), "image/webp"],
    ["sound.wav", Buffer.concat([text("RIFF"), bytes(1, 2, 3, 4), text("WAVEfmt ")]), "audio/wav"],
    ["doc.pdf", text("%PDF-1.7\n%âã"), "application/pdf"],
    ["scan.tif", bytes(0x49, 0x49, 0x2a, 0x00, 8, 0), "image/tiff"],
    ["data.gz", bytes(0x1f, 0x8b, 8, 0), "application/gzip"],
    ["clip.mp4", Buffer.concat([bytes(0, 0, 0, 0x18), text("ftypmp42")]), "video/mp4"]
  ])("%s is %s", (name, content, expected) => {
    const sniffed = sniffMediaType(content, name);
    expect(sniffed).toEqual({ mediaType: expected, source: "magic", refinedByExtension: false });
  });

  it("reports a PNG named report.txt as a PNG", () => {
    expect(sniffMediaType(pngBytes(), "report.txt").mediaType).toBe("image/png");
  });

  it("refuses to let a .png name turn HTML into an image", () => {
    const sniffed = sniffMediaType(text("<!DOCTYPE html><script>alert(1)</script>"), "chart.png");
    expect(sniffed.mediaType).toBe("text/html");
    expect(sniffed.refinedByExtension).toBe(false);
  });

  it("reports plain text named .png as text/plain, not an image", () => {
    expect(sniffMediaType(text("hello"), "chart.png").mediaType).toBe("text/plain");
  });

  it("reports unrecognised binary as application/octet-stream whatever it is called", () => {
    expect(sniffMediaType(bytes(0, 1, 2, 3, 0xfe), "chart.png")).toEqual({
      mediaType: OCTET_STREAM,
      source: "unknown",
      refinedByExtension: false
    });
  });

  it("treats invalid UTF-8 as binary, not text", () => {
    expect(sniffMediaType(bytes(0xc3, 0x28, 0x41), "notes.txt").mediaType).toBe(OCTET_STREAM);
  });
});

describe("sniffMediaType: proven text, refined only inside the text family", () => {
  it.each([
    ["table.csv", "a,b\n1,2\n", "text/csv"],
    ["table.tsv", "a\tb\n", "text/tab-separated-values"],
    ["README.md", "# Title\n", "text/markdown"],
    ["script.py", "print('x')\n", "text/x-python"],
    ["notes.txt", "plain\n", "text/plain"],
    ["noext", "plain\n", "text/plain"]
  ])("%s is %s", (name, body, expected) => {
    expect(sniffMediaType(text(body), name).mediaType).toBe(expected);
  });

  it("proves JSON, SVG and XML by their content", () => {
    expect(sniffMediaType(text('{"a":[1,2]}'), "out.dat").mediaType).toBe("application/json");
    expect(sniffMediaType(text("[1, 2"), "broken.json").mediaType).toBe("text/plain");
    expect(sniffMediaType(text('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'), "a.txt").mediaType).toBe("image/svg+xml");
    expect(sniffMediaType(text("<svg/>"), "a").mediaType).toBe("image/svg+xml");
    expect(sniffMediaType(text('<?xml version="1.0"?><root/>'), "a").mediaType).toBe("application/xml");
  });

  it("marks an extension refinement as such", () => {
    expect(sniffMediaType(text("a,b\n"), "t.csv").refinedByExtension).toBe(true);
    expect(sniffMediaType(text("a,b\n"), "t.txt").refinedByExtension).toBe(false);
  });
});

describe("ZIP packages are identified by their own directory", () => {
  it("identifies a real workbook as XLSX, and the repository's reader opens the same bytes", () => {
    const workbook = xlsxBytes();
    expect(sniffMediaType(workbook, "report.xlsx")).toEqual({ mediaType: XLSX, source: "package", refinedByExtension: false });
    expect(sniffMediaType(workbook, "renamed.zip").mediaType).toBe(XLSX);
    const extracted = extractXlsxSpreadsheet(workbook);
    expect(JSON.stringify(extracted)).toContain("North");
  });

  it("reports a plain ZIP named report.xlsx as a ZIP", () => {
    const plain = zipBytes([{ name: "notes.txt", data: "hi" }]);
    expect(sniffMediaType(plain, "report.xlsx").mediaType).toBe(ZIP);
  });

  it("tells word, slides and macro-enabled workbooks apart", () => {
    const types = { name: "[Content_Types].xml", data: "<Types/>" };
    expect(zipPackageMediaType(zipBytes([types, { name: "word/document.xml", data: "<w/>" }]))).toBe(DOCX);
    expect(zipPackageMediaType(zipBytes([types, { name: "ppt/presentation.xml", data: "<p/>" }]))).toBe(PPTX);
    expect(zipPackageMediaType(zipBytes([types, { name: "xl/workbook.xml", data: "<x/>" }, { name: "xl/vbaProject.bin", data: "x" }]))).toBe(XLSM);
    expect(zipPackageMediaType(zipBytes([{ name: "xl/workbook.xml", data: "<x/>" }]))).toBe(ZIP);
  });

  it("reads an OpenDocument type from its stored mimetype entry", () => {
    const ods = zipBytes([
      { name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet" },
      { name: "content.xml", data: "<x/>" }
    ]);
    expect(zipPackageMediaType(ods)).toBe("application/vnd.oasis.opendocument.spreadsheet");
  });

  it("falls back to a ZIP for a truncated or corrupt central directory", () => {
    const workbook = xlsxBytes();
    expect(zipPackageMediaType(workbook.subarray(0, workbook.byteLength - 30))).toBe(ZIP);
    const corrupt = Buffer.from(workbook);
    corrupt.writeUInt32LE(0xdeadbeef, corrupt.byteLength - 22 + 16);
    expect(zipEntryNames(corrupt)).toBeUndefined();
    expect(zipPackageMediaType(corrupt)).toBe(ZIP);
  });
});
