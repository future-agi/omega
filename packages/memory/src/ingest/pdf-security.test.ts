import { deflateSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { legibleRatio, pdfConnector } from "./connector-pdf.js";
import {
  createPdfDecodeContext,
  decodePdfStream,
  expandObjectStreams,
  isEncryptedPdf,
  PDF_DOCUMENT_MAX_OBJECT_MARKERS,
  PDF_DOCUMENT_MAX_SOURCE_BYTES,
  PDF_OBJECT_STREAM_MAX_OBJECTS,
  PDF_STREAM_MAX_DECOMPRESSED_BYTES,
  pdfPageContents,
  scanPdfObjects,
  type PdfObject
} from "./pdf-objects.js";
import { MemoryIngestError } from "./types.js";

function flateObject(num: number, output: Uint8Array): PdfObject {
  return {
    num,
    dict: "<</Filter/FlateDecode>>",
    stream: new Uint8Array(deflateSync(output))
  };
}

function sharedContentPdf(references: number): Uint8Array {
  const shown = "repeated content stream";
  const stream = `BT /F1 12 Tf 72 720 Td (${shown}) Tj ET`;
  const refs = Array.from({ length: references }, () => "4 0 R").join(" ");
  const source = [
    "%PDF-1.4",
    "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
    "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 5 0 R>>>>>>\nendobj",
    `3 0 obj\n<</Type/Page/Parent 2 0 R/Contents[${refs}]>>\nendobj`,
    `4 0 obj\n<</Length ${stream.length}>>\nstream\n${stream}\nendstream\nendobj`,
    "5 0 obj\n<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>\nendobj",
    "trailer<</Root 1 0 R>>",
    "%%EOF"
  ].join("\n");
  return new TextEncoder().encode(source);
}

function flateContentPdf(decoded: Uint8Array, filterValue: string = "/FlateDecode"): Uint8Array {
  const compressed = deflateSync(decoded);
  const prefix = new TextEncoder().encode([
    "%PDF-1.4",
    "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
    "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 5 0 R>>>>>>\nendobj",
    "3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 4 0 R>>\nendobj",
    `4 0 obj\n<</Length ${compressed.length}/Filter${filterValue}>>\nstream\n`
  ].join("\n"));
  const suffix = new TextEncoder().encode(
    "\nendstream\nendobj\n5 0 obj\n<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>\nendobj\n" +
    "trailer<</Root 1 0 R>>\n%%EOF\n"
  );
  const bytes = new Uint8Array(prefix.length + compressed.length + suffix.length);
  bytes.set(prefix);
  bytes.set(compressed, prefix.length);
  bytes.set(suffix, prefix.length + compressed.length);
  return bytes;
}

type CidCMapFixtureMode = "valid" | "partial" | "missing";

function toUnicodeCMap(destinationStart: number, mode: Exclude<CidCMapFixtureMode, "missing">): string {
  const mappings = mode === "valid"
    ? [
        "1 beginbfrange",
        `<0001> <000d> <${destinationStart.toString(16).padStart(4, "0")}>`,
        "endbfrange",
        "1 beginbfchar",
        "<000e> <0020>",
        "endbfchar"
      ]
    : [
        "1 beginbfchar",
        `<0001> <${destinationStart.toString(16).padStart(4, "0")}>`,
        "endbfchar"
      ];
  return [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "1 begincodespacerange",
    "<0000> <ffff>",
    "endcodespacerange",
    ...mappings,
    "endcmap",
    "end",
    "end"
  ].join("\n");
}

/** Public synthetic Type0/Identity-H PDF: no benchmark content or fixture is embedded here. */
function cidFontPdf(mode: CidCMapFixtureMode): Uint8Array {
  const firstCodes = Array.from(
    { length: 14 },
    (_unused, index) => `\\000\\${(index + 1).toString(8).padStart(3, "0")}`
  ).join("");
  const secondCodes = Array.from(
    { length: 13 },
    (_unused, index) => (index + 1).toString(16).padStart(4, "0")
  ).join("");
  const content = `BT /F1 12 Tf (${firstCodes}) Tj /F2 12 Tf <${secondCodes}> Tj ET`;
  const firstMap = toUnicodeCMap(0x41, mode === "partial" ? "partial" : "valid");
  const secondMap = toUnicodeCMap(0x4e, mode === "partial" ? "partial" : "valid");
  const withMaps = mode !== "missing";
  const objects = [
    "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
    "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 5 0 R/F2 8 0 R>>>>>>\nendobj",
    "3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 4 0 R>>\nendobj",
    `4 0 obj\n<</Length ${content.length}>>\nstream\n${content}\nendstream\nendobj`,
    `5 0 obj\n<</Type/Font/Subtype/Type0/Encoding/Identity-H/DescendantFonts[6 0 R]${withMaps ? "/ToUnicode 7 0 R" : ""}>>\nendobj`,
    "6 0 obj\n<</Type/Font/Subtype/CIDFontType2/BaseFont/SyntheticOne>>\nendobj",
    `8 0 obj\n<</Type/Font/Subtype/Type0/Encoding/Identity-H/DescendantFonts[10 0 R]${withMaps ? "/ToUnicode 9 0 R" : ""}>>\nendobj`,
    "10 0 obj\n<</Type/Font/Subtype/CIDFontType2/BaseFont/SyntheticTwo>>\nendobj"
  ];
  if (withMaps) {
    objects.push(
      `7 0 obj\n<</Length ${firstMap.length}>>\nstream\n${firstMap}\nendstream\nendobj`,
      `9 0 obj\n<</Length ${secondMap.length}>>\nstream\n${secondMap}\nendstream\nendobj`
    );
  }
  return new TextEncoder().encode([
    "%PDF-1.4",
    ...objects,
    "trailer<</Root 1 0 R>>",
    "%%EOF"
  ].join("\n"));
}

function utf16BeHex(text: string): string {
  let hex = "";
  for (let index = 0; index < text.length; index += 1) {
    hex += text.charCodeAt(index).toString(16).padStart(4, "0");
  }
  return hex;
}

const printableCidPairs = [
  "4142", "4344", "4546", "4748", "494a", "4b4c",
  "4d4e", "4f50", "5152", "5354", "5556", "5758"
] as const;

function explicitToUnicodeCMap(
  destinations: string,
  codespace: readonly [string, string] = ["0000", "ffff"]
): string {
  const mappings = printableCidPairs.map(
    (source, index) => `<${source}> <${utf16BeHex(destinations[index] ?? "?")}>`
  );
  return [
    "begincmap",
    "1 begincodespacerange",
    `<${codespace[0]}> <${codespace[1]}>`,
    "endcodespacerange",
    `${mappings.length} beginbfchar`,
    ...mappings,
    "endbfchar",
    "endcmap"
  ].join("\n");
}

function customCidPdf(
  streams: readonly string[],
  cmap: string | undefined,
  options: { readonly simpleSecondFont?: boolean } = {}
): Uint8Array {
  const contentReferences = streams.map((_stream, index) => `${4 + index} 0 R`).join(" ");
  const objects = [
    "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
    "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj",
    `3 0 obj\n<</Type/Page/Parent 2 0 R/Contents[${contentReferences}]/Resources<</Font<</F1 100 0 R${options.simpleSecondFont === true ? "/F2 103 0 R" : ""}>>>>>>\nendobj`,
    ...streams.map(
      (stream, index) => `${4 + index} 0 obj\n<</Length ${stream.length}>>\nstream\n${stream}\nendstream\nendobj`
    ),
    `100 0 obj\n<</Type/Font/Subtype/Type0/Encoding/Identity-H/DescendantFonts[101 0 R]${cmap === undefined ? "" : "/ToUnicode 102 0 R"}>>\nendobj`,
    "101 0 obj\n<</Type/Font/Subtype/CIDFontType2/BaseFont/SyntheticCID>>\nendobj"
  ];
  if (cmap !== undefined) {
    objects.push(`102 0 obj\n<</Length ${cmap.length}>>\nstream\n${cmap}\nendstream\nendobj`);
  }
  if (options.simpleSecondFont === true) {
    objects.push("103 0 obj\n<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>\nendobj");
  }
  return new TextEncoder().encode([
    "%PDF-1.4",
    ...objects,
    "trailer<</Root 1 0 R>>",
    "%%EOF"
  ].join("\n"));
}

function cacheCollisionPdf(): Uint8Array {
  const shared = "(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET";
  const lowerMap = explicitToUnicodeCMap("abcdefghijkl");
  const upperMap = explicitToUnicodeCMap("MNOPQRSTUVWX");
  const streams = [
    [10, "BT /A#3A100#2CB 12 Tf"],
    [11, "BT /A 12 Tf"],
    [12, shared]
  ] as const;
  return new TextEncoder().encode([
    "%PDF-1.4",
    "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
    "2 0 obj\n<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>\nendobj",
    "3 0 obj\n<</Type/Page/Parent 2 0 R/Contents[10 0 R 12 0 R]/Resources<</Font<</A#3A100#2CB 300 0 R>>>>>>\nendobj",
    "4 0 obj\n<</Type/Page/Parent 2 0 R/Contents[11 0 R 12 0 R]/Resources<</Font<</A 100 0 R/B 300 0 R>>>>>>\nendobj",
    ...streams.map(([number, stream]) =>
      `${number} 0 obj\n<</Length ${stream.length}>>\nstream\n${stream}\nendstream\nendobj`
    ),
    "100 0 obj\n<</Type/Font/Subtype/Type0/Encoding/Identity-H/DescendantFonts[400 0 R]/ToUnicode 200 0 R>>\nendobj",
    "300 0 obj\n<</Type/Font/Subtype/Type0/Encoding/Identity-H/DescendantFonts[400 0 R]/ToUnicode 201 0 R>>\nendobj",
    "400 0 obj\n<</Type/Font/Subtype/CIDFontType2/BaseFont/SyntheticCID>>\nendobj",
    `200 0 obj\n<</Length ${upperMap.length}>>\nstream\n${upperMap}\nendstream\nendobj`,
    `201 0 obj\n<</Length ${lowerMap.length}>>\nstream\n${lowerMap}\nendstream\nendobj`,
    "trailer<</Root 1 0 R>>",
    "%%EOF"
  ].join("\n"));
}

describe("PDF parser resource bounds", () => {
  it("treats printable non-Latin scripts as legible without accepting decoder sentinels", () => {
    expect(legibleRatio("Кириллица 中文 العربية हिन्दी 😀")).toBe(1);
    expect(legibleRatio("\ufffd\u0000\ue000")).toBe(0);
  });

  it("applies inherited ToUnicode bfchar and bfrange maps for each selected CID font", () => {
    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/synthetic-cid.pdf",
      mediaType: "application/pdf",
      bytes: cidFontPdf("valid")
    });

    expect(parsed.segments.map((segment) => segment.text).join("\n"))
      .toBe("ABCDEFGHIJKLM NOPQRSTUVWXYZ");
    expect(parsed.warnings.join("\n")).toContain("legibility measured at 100.0%");
  });

  it.each(["partial", "missing"] as const)(
    "fails closed when a CID font has a %s ToUnicode map",
    (mode) => {
      expect(() => pdfConnector().parse({
        uri: `https://files.example.test/synthetic-cid-${mode}.pdf`,
        mediaType: "application/pdf",
        bytes: cidFontPdf(mode)
      })).toThrow(/ToUnicode|character code/i);
    }
  );

  it("refuses printable raw bytes from a Type0 font when ToUnicode is absent", () => {
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/printable-glyph-indices.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf(["BT /F1 12 Tf (ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"], undefined)
    })).toThrow(/requires a valid, supported ToUnicode map/i);
  });

  it.each([
    ["absent", "BT (ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET", /before selecting a resolvable font/i],
    ["unknown", "BT /Missing 12 Tf (ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET", /missing from the page's resource dictionary/i]
  ] as const)("refuses printable text with an %s active font resource", (_label, stream, error) => {
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/unresolved-font.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([stream], explicitToUnicodeCMap("abcdefghijkl"))
    })).toThrow(error);
  });

  it.each([
    ["LF", ["% /F1 12 Tf\n(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"]],
    ["CR", ["% /F1 12 Tf\r(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"]],
    ["CRLF", ["% /F1 12 Tf\r\n(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"]],
    ["stream EOF", ["% /F1 12 Tf", "(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"]]
  ] as const)("never executes a Tf operator inside a comment terminated by %s", (_ending, streams) => {
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/commented-font-operator.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf(streams, explicitToUnicodeCMap("abcdefghijkl"))
    })).toThrow(/before selecting a resolvable font/i);
  });

  it("treats a content-stream comment as whitespace without discarding prior operands", () => {
    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/comment-whitespace.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([
        "BT /F1 % comment between Tf operands\r\n12 Tf (ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"
      ], explicitToUnicodeCMap("abcdefghijkl"))
    });
    expect(parsed.segments.map((segment) => segment.text)).toEqual(["abcdefghijkl"]);
  });

  it("skips bounded inline-image bytes without executing forged text operators", () => {
    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/inline-image-operators.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([
        "BT /F1 12 Tf " +
          "BI /W 1 /H 1 /BPC 8 /CS /G ID\n" +
          "/F2 12 Tf (FORGED IMAGE TEXT) Tj xEIy EI/not-a-terminator\n" +
          "EI\n" +
          "(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"
      ], explicitToUnicodeCMap("abcdefghijkl"), { simpleSecondFont: true })
    });
    expect(parsed.segments.map((segment) => segment.text)).toEqual(["abcdefghijkl"]);
  });

  it.each([
    [
      "malformed ID delimiter",
      "BT /F1 12 Tf BI /W 1 /H 1 ID/F2 12 Tf (FORGED IMAGE TEXT) Tj EI",
      /ID operator is not followed by required whitespace/i
    ],
    [
      "unterminated data",
      "BT /F1 12 Tf BI /W 1 /H 1 ID\n/F2 12 Tf (FORGED IMAGE TEXT) Tj xEIy",
      /inline image is unterminated/i
    ]
  ] as const)("fails closed for inline-image %s", (_label, stream, error) => {
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/malformed-inline-image.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([stream], explicitToUnicodeCMap("abcdefghijkl"), {
        simpleSecondFont: true
      })
    })).toThrow(error);
  });

  it("carries the active CID font across multipart page content streams", () => {
    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/multipart-font-state.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([
        "BT /F1 12 Tf",
        "(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"
      ], explicitToUnicodeCMap("abcdefghijkl"))
    });
    expect(parsed.segments.map((segment) => segment.text)).toEqual(["abcdefghijkl"]);
  });

  it("streams bfrange destination arrays without eager match materialization", () => {
    const destinations = Array.from(
      { length: 12 },
      (_unused, index) => `<${utf16BeHex(String.fromCharCode(0x61 + index))}>`
    ).join(" ");
    const cmap = [
      "begincmap",
      "1 begincodespacerange",
      "<0000> <ffff>",
      "endcodespacerange",
      "1 beginbfrange",
      `<0001> <000c> [${destinations}]`,
      "endbfrange",
      "endcmap"
    ].join("\n");
    const sourceCodes = Array.from(
      { length: 12 },
      (_unused, index) => (index + 1).toString(16).padStart(4, "0")
    ).join("");
    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/cmap-array.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([`BT /F1 12 Tf <${sourceCodes}> Tj ET`], cmap)
    });
    expect(parsed.segments.map((segment) => segment.text)).toEqual(["abcdefghijkl"]);
  });

  it("restores the selected font across q/Q and bounds the graphics-state stack", () => {
    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/font-stack.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([
        "BT /F1 12 Tf q /F2 12 Tf Q",
        "(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"
      ], explicitToUnicodeCMap("abcdefghijkl"), { simpleSecondFont: true })
    });
    expect(parsed.segments.map((segment) => segment.text)).toEqual(["abcdefghijkl"]);

    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/deep-font-stack.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([
        `BT /F1 12 Tf ${"q ".repeat(257)}(ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET`
      ], explicitToUnicodeCMap("abcdefghijkl"))
    })).toThrow(/graphics state.*stack limit/i);
  });

  it("rejects ToUnicode mappings whose source codes are outside declared codespaces", () => {
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/outside-codespace.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([
        "BT /F1 12 Tf (ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"
      ], explicitToUnicodeCMap("abcdefghijkl", ["0000", "00ff"]))
    })).toThrow(/valid, supported ToUnicode map/i);
  });

  it("keeps font-state extraction cache keys collision-proof for escaped legal names", () => {
    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/cache-key-names.pdf",
      mediaType: "application/pdf",
      bytes: cacheCollisionPdf()
    });
    expect(parsed.segments.map((segment) => segment.text)).toEqual([
      "abcdefghijkl",
      "MNOPQRSTUVWX"
    ]);
  });

  it("bounds ToUnicode output expansion before concatenating an oversized mapped string", () => {
    const expansionMap = [
      "begincmap",
      "1 begincodespacerange",
      "<00> <ff>",
      "endcodespacerange",
      "1 beginbfchar",
      `<41> <${utf16BeHex("abcdefghijklmnop")}>`,
      "endbfchar",
      "endcmap"
    ].join("\n");
    expect(() => pdfConnector({ maxExtractedChars: 64 }).parse({
      uri: "https://files.example.test/cmap-expansion.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf(["BT /F1 12 Tf (AAAAA) Tj ET"], expansionMap)
    })).toThrow(/ToUnicode expansion exceeds the remaining document decoded-work budget/i);
  });

  it("charges whitespace-only ToUnicode work cumulatively across content streams", () => {
    const whitespaceMap = [
      "begincmap",
      "1 begincodespacerange",
      "<00> <ff>",
      "endcodespacerange",
      "1 beginbfchar",
      `<41> <${utf16BeHex("        ")}>`,
      "endbfchar",
      "endcmap"
    ].join("\n");
    expect(() => pdfConnector({ maxExtractedChars: 64 }).parse({
      uri: "https://files.example.test/cumulative-whitespace-work.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf([
        "BT /F1 12 Tf (AAAAA) Tj",
        "(AAAAA) Tj ET"
      ], whitespaceMap)
    })).toThrow(/document decoded-work budget/i);
  });

  it("rejects unmatched CMap block markers within a bounded runtime", () => {
    const unmatched = "1 begincodespacerange\n".repeat(30_000);
    const started = performance.now();
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/adversarial-cmap-markers.pdf",
      mediaType: "application/pdf",
      bytes: customCidPdf(["BT /F1 12 Tf (ABCDEFGHIJKLMNOPQRSTUVWX) Tj ET"], unmatched)
    })).toThrow(/valid, supported ToUnicode map/i);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("rejects source bytes before allocating a full-file text view and only permits lower limits", () => {
    const aboveHardLimit = new Uint8Array(PDF_DOCUMENT_MAX_SOURCE_BYTES + 1);
    aboveHardLimit.set(new TextEncoder().encode("%PDF-1.4"));
    expect(() => pdfConnector({ maxSourceBytes: PDF_DOCUMENT_MAX_SOURCE_BYTES * 2 }).parse({
      uri: "https://files.example.test/oversized.pdf",
      mediaType: "application/pdf",
      bytes: aboveHardLimit
    })).toThrow(new RegExp(`above the ${PDF_DOCUMENT_MAX_SOURCE_BYTES}-byte parser limit`));

    const ordinary = sharedContentPdf(1);
    expect(ordinary.byteLength).toBeGreaterThan(128);
    expect(() => pdfConnector({ maxSourceBytes: 128 }).parse({
      uri: "https://files.example.test/lower-limit.pdf",
      mediaType: "application/pdf",
      bytes: ordinary
    })).toThrow(/above the 128-byte parser limit/);
  });

  it("rejects an encryption declaration beyond the old fixed trailer lookahead", () => {
    const source = sharedContentPdf(1);
    const delayedDeclaration = new TextEncoder().encode(
      `\ntrailer<<${" ".repeat(2_050)}/Encrypt 99 0 R>>\n`
    );
    const bytes = new Uint8Array(source.byteLength + delayedDeclaration.byteLength);
    bytes.set(source);
    bytes.set(delayedDeclaration, source.byteLength);

    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/padded-encrypted.pdf",
      mediaType: "application/pdf",
      bytes
    })).toThrow(/encrypted/i);
  });

  it("does not treat visible /Encrypt text inside a page stream as document encryption", () => {
    const shown = "Use /Encrypt 99 0 R only as visible documentation text in this ordinary unencrypted page.";
    const stream = `BT /F1 12 Tf 72 720 Td (${shown}) Tj ET`;
    const source = new TextEncoder().encode([
      "%PDF-1.4",
      "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
      "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 5 0 R>>>>>>\nendobj",
      "3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 4 0 R>>\nendobj",
      `4 0 obj\n<</Length ${stream.length}>>\nstream\n${stream}\nendstream\nendobj`,
      "5 0 obj\n<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>\nendobj",
      "trailer<</Root 1 0 R>>",
      "%%EOF",
    ].join("\n"));

    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/visible-encrypt-token.pdf",
      mediaType: "application/pdf",
      bytes: source,
    });
    expect(parsed.segments.map((segment) => segment.text).join("\n")).toContain("/Encrypt 99 0 R");
  });

  it("ignores complete fake trailers in strings, comments, and arbitrary stream bytes", () => {
    const shown = "ordinary content may display trailer<</Encrypt 99 0 R>> without encrypting the PDF";
    const stream = `BT /F1 12 Tf 72 720 Td (${shown}) Tj ET`;
    const arbitraryStream =
      "BT (endstream endobj trailer<</Encrypt 77 0 R>> 7 0 obj 4 endobj) Tj ET";
    const source = new TextEncoder().encode([
      "%PDF-1.4",
      "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
      "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 8 0 R>>>>>>\nendobj",
      "3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 4 0 R>>\nendobj",
      `4 0 obj\n<</Length ${stream.length}>>\nstream\n${stream}\nendstream\nendobj`,
      "5 0 obj\n<</Type/Metadata/Note(Fake endobj trailer<</Encrypt 88 0 R>> documentation)>>\nendobj",
      "% 7 0 obj 4 endobj is a fake scalar object in a comment",
      `6 0 obj\n<</Length 7 0 R>>\nstream\n${arbitraryStream}\nendstream\nendobj`,
      `7 0 obj\n${arbitraryStream.length}\nendobj`,
      "8 0 obj\n<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>\nendobj",
      "% fake trailer<</Encrypt 66 0 R>> in a comment",
      "trailer<</Root 1 0 R/Info(Visible trailer<</Encrypt 55 0 R>> example only)>>",
      "%%EOF",
    ].join("\n"));

    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/encrypt-in-strings.pdf",
      mediaType: "application/pdf",
      bytes: source,
    });
    expect(parsed.segments.map((segment) => segment.text).join("\n")).toContain(shown);

    const firstPayload = "BT (endstream endobj trailer<</Encrypt 77 0 R>>) Tj ET";
    const object2Through3 = [
      "2 0 obj",
      "<</Length 10 0 R>>",
      "stream",
      "HELLO",
      "endstream",
      "endobj",
      `9 0 obj\n${firstPayload.length}\nendobj`,
      "3 0 obj",
      "<</Length 0>>",
      "stream",
      "",
      "endstream",
      "endobj",
    ].join("\n");
    const secondStreamStart = object2Through3.indexOf("stream\n") + "stream\n".length;
    const forgedSecondLength = object2Through3.lastIndexOf("endstream") - secondStreamStart;
    const laterFakeLength = `10 0 obj ${forgedSecondLength} endobj`;
    const dependentForwardLengths = [
      "%PDF-1.4",
      "10 0 obj\n5\nendobj",
      `1 0 obj\n<</Length 9 0 R>>\nstream\n${firstPayload}\nendstream\nendobj`,
      object2Through3,
      `4 0 obj\n<</Length ${laterFakeLength.length}>>\nstream\n${laterFakeLength}\nendstream\nendobj`,
      "trailer<</Root 99 0 R>>",
      "%%EOF",
    ].join("\n");
    expect(isEncryptedPdf(
      dependentForwardLengths,
      scanPdfObjects(new TextEncoder().encode(dependentForwardLengths)),
    )).toBe(false);
  });

  it("recognizes only top-level trailer or xref-stream Encrypt entries", () => {
    expect(isEncryptedPdf("", new Map([[7, {
      num: 7,
      dict: "<</Type/Metadata/Encrypt 99 0 R/Note(/Encrypt 10 0 R)>>",
    }]]))).toBe(false);
    expect(isEncryptedPdf(
      "trailer<</Root 1 0 R/Note(/Encrypt 99 0 R)/Hex<2F456E637279707420393920302052>/Nested<</Encrypt 8 0 R>>>>",
      new Map(),
    )).toBe(false);
    expect(isEncryptedPdf("", new Map([[9, {
      num: 9,
      dict: "<</Ty#70e/X#52ef/Length 0/Encr#79pt 99 0 R>>",
    }]]))).toBe(true);
    const escapedClassicTrailer = [
      "%PDF-1.4",
      "% 999 0 obj is not an indirect object",
      "trailer",
      "% comments are legal whitespace here",
      "<</Root 1 0 R/Encr#79pt 99 0 R>>",
    ].join("\n");
    expect(isEncryptedPdf(
      escapedClassicTrailer,
      scanPdfObjects(new TextEncoder().encode(escapedClassicTrailer)),
    )).toBe(true);
    const laterObjects = [
      "6 0 obj",
      "<</Length 7 0 R>>",
      "stream",
      "HELLO",
      "endstream",
      "endobj",
      "7 0 obj",
      "5",
      "endobj",
      "trailer<</Encrypt 9 0 R>>",
      "8 0 obj",
      "<</Length 0>>",
      "stream",
      "",
      "endstream",
      "endobj",
    ].join("\n");
    const laterStreamStart = laterObjects.indexOf("stream\n") + "stream\n".length;
    const fakeLength = laterObjects.lastIndexOf("endstream") - laterStreamStart;
    const earlierStream = `7 0 obj ${fakeLength} endobj`;
    const encryptedAfterIndirectStream = [
      "%PDF-1.4",
      `5 0 obj\n<</Length ${earlierStream.length}>>\nstream\n${earlierStream}\nendstream\nendobj`,
      laterObjects,
      "%%EOF",
    ].join("\n");
    expect(isEncryptedPdf(
      encryptedAfterIndirectStream,
      scanPdfObjects(new TextEncoder().encode(encryptedAfterIndirectStream)),
    )).toBe(true);
    const laterFakeScalar = `7 0 obj ${fakeLength} endobj`;
    const encryptedBeforeLaterFakeStream = [
      "%PDF-1.4",
      laterObjects,
      `9 0 obj\n<</Length ${laterFakeScalar.length}>>\nstream\n${laterFakeScalar}\nendstream\nendobj`,
      "%%EOF",
    ].join("\n");
    expect(isEncryptedPdf(
      encryptedBeforeLaterFakeStream,
      scanPdfObjects(new TextEncoder().encode(encryptedBeforeLaterFakeStream)),
    )).toBe(true);
    const encryptedAfterStaleLength = [
      "%PDF-1.4",
      `7 0 obj\n${fakeLength}\nendobj`,
      laterObjects,
      "%%EOF",
    ].join("\n");
    expect(isEncryptedPdf(
      encryptedAfterStaleLength,
      scanPdfObjects(new TextEncoder().encode(encryptedAfterStaleLength)),
    )).toBe(true);
    expect(isEncryptedPdf("trailer<</Root 1 0 R/Encrypt<</Filter/Standard>>>>", new Map())).toBe(true);
  });

  it("stops a high-ratio Flate stream inside zlib before output can exceed the per-stream cap", () => {
    const bomb = flateObject(7, new Uint8Array(PDF_STREAM_MAX_DECOMPRESSED_BYTES + 1));
    expect(() => decodePdfStream(bomb)).toThrow(MemoryIngestError);
    expect(() => decodePdfStream(bomb)).toThrow(/bounded decompression budget/i);

    const document = flateContentPdf(new Uint8Array(PDF_STREAM_MAX_DECOMPRESSED_BYTES + 1));
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/zip-bomb.pdf",
      mediaType: "application/pdf",
      bytes: document
    })).toThrow(/bounded decompression budget/i);
  });

  it("shares a decoded-stream cache and charges unique bytes to one document budget", () => {
    const context = createPdfDecodeContext(1_024);
    const first = flateObject(1, new Uint8Array(700).fill(65));
    const second = flateObject(2, new Uint8Array(700).fill(66));

    const decoded = decodePdfStream(first, context);
    expect(decoded).toBeDefined();
    expect(decodePdfStream(first, context)).toBe(decoded);
    expect(context.decompressedBytes).toBe(700);
    expect(() => decodePdfStream(second, context)).toThrow(/bounded decompression budget/i);
  });

  it.each([
    ["a chain with an unsupported filter before FlateDecode", "[/LZWDecode /FlateDecode]"],
    ["a chain with an unsupported filter after FlateDecode", "[/FlateDecode /LZWDecode]"],
    ["a chain whose bytes are not what its first filter says", "[/ASCIIHexDecode /FlateDecode]"],
    ["a chain whose bytes are not what its last filter says", "[/FlateDecode /ASCIIHexDecode]"],
    ["a chain of more filters than one stream has", "[/FlateDecode /FlateDecode /FlateDecode /FlateDecode /FlateDecode]"],
    ["a name containing the supported filter as a substring", "/NotFlateDecode"]
  ] as const)("rejects %s", (_label, filterValue) => {
    const content = new TextEncoder().encode(
      "BT /F1 12 Tf (MIXED FILTER BYPASS MUST NOT BE EXTRACTED) Tj ET"
    );
    const compressed = new Uint8Array(deflateSync(content));
    expect(decodePdfStream({
      num: 71,
      dict: `<</Filter${filterValue}>>`,
      stream: compressed
    })).toBeUndefined();
    expect(() => pdfConnector().parse({
      uri: "https://files.example.test/unsupported-filter-chain.pdf",
      mediaType: "application/pdf",
      bytes: flateContentPdf(content, filterValue)
    })).toThrow(/no extractable text/i);
  });

  const TEXT = "BT /F1 12 Tf 72 720 Td (Invoice 4711: the total is 1,284.50 euros) Tj ET";
  const SHOWN = "Invoice 4711: the total is 1,284.50 euros";
  /** As a producer writes it: groups of five, `z` for four zero bytes, lines of 75 characters, `~>` at the end. */
  const ascii85 = (bytes: Uint8Array): Uint8Array => {
    let out = "";
    for (let i = 0; i < bytes.length; i += 4) {
      const part = bytes.subarray(i, i + 4);
      let value = [0, 1, 2, 3].reduce((sum, k) => sum * 256 + (part[k] ?? 0), 0);
      if (value === 0 && part.length === 4) { out += "z"; continue; }
      const group = Array.from({ length: 5 }, () => { const digit = value % 85; value = Math.floor(value / 85); return String.fromCharCode(33 + digit); });
      out += group.reverse().join("").slice(0, part.length + 1);
    }
    return new TextEncoder().encode(`${out.replace(/.{75}/g, "$&\n")}~>`);
  };
  const asciiHex = (bytes: Uint8Array): Uint8Array => new TextEncoder().encode(`${Buffer.from(bytes).toString("hex").replace(/.{64}/g, "$&\n")}>`);
  const flate = (bytes: Uint8Array): Uint8Array => new Uint8Array(deflateSync(bytes));
  const encodedPdf = (filter: string, stream: Uint8Array): Uint8Array => new Uint8Array(Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n" +
      "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 5 0 R>>>>>>\nendobj\n" +
      "3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 4 0 R>>\nendobj\n" +
      `4 0 obj\n<</Filter ${filter}/Length ${stream.length}>>\nstream\n`),
    stream,
    Buffer.from("endstream\nendobj\n5 0 obj\n<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF\n")
  ]));

  it.each([
    ["ASCII85 over DEFLATE", "[ /ASCII85Decode /FlateDecode ]", (bytes: Uint8Array) => ascii85(flate(bytes))],
    ["ASCII85 alone", "/ASCII85Decode", ascii85],
    ["hexadecimal text over DEFLATE", "[/ASCIIHexDecode/FlateDecode]", (bytes: Uint8Array) => asciiHex(flate(bytes))],
    ["hexadecimal text alone", "[/ASCIIHexDecode]", asciiHex]
  ] as const)("reads a page whose content is %s", (_label, filter, encode) => {
    const parsed = pdfConnector().parse({ uri: "file:///invoice.pdf", mediaType: "application/pdf", bytes: encodedPdf(filter, encode(new TextEncoder().encode(TEXT))) });
    expect(parsed.segments.map((segment) => segment.text)).toEqual([SHOWN]);
    expect(parsed.dropped).toEqual([]);
  });

  it("decodes every length of ASCII85, zero bytes, and text without its end marks", () => {
    const decode = (stream: string | Uint8Array): Uint8Array | undefined => decodePdfStream({
      num: 1, dict: "<</Filter/ASCII85Decode>>", stream: typeof stream === "string" ? new TextEncoder().encode(stream) : stream
    });
    for (let length = 0; length <= 40; length += 1) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i % 9 < 5 ? 0 : (i * 73 + length) % 256));
      expect(decode(ascii85(bytes)), String(length)).toEqual(bytes);
    }
    const word = new TextEncoder().encode("sure.");
    for (const stream of ["F*2M7/c~>", "<~F*2M7/c~>", " \r\n<~F*2 M7\n/c", "F*2M7/c~>\r\n trailing", "F*2M7/c~\n>", "F*2M7/c~\r\n"]) expect(decode(stream), stream).toEqual(word);
    // Not ASCII85: a character outside it, a `z` inside a group, one character left over, a group above 32 bits, a `~` in the middle.
    for (const stream of ["F*2M7/c{~>", "F*z2M7~>", "F*2M7/~>", "uuuuu~>", "F*2M7~/c~>"]) expect(decode(stream), stream).toBeUndefined();
  });

  it("decodes hexadecimal text with one digit left over, in either case, and refuses other text", () => {
    const decode = (stream: string): Uint8Array | undefined => decodePdfStream({ num: 1, dict: "<</Filter/ASCIIHexDecode>>", stream: new TextEncoder().encode(stream) });
    for (const stream of ["4f6d65676190>", "4F6D 6567\n619>", "4f6d6567619"]) expect(decode(stream), stream).toEqual(Uint8Array.of(0x4f, 0x6d, 0x65, 0x67, 0x61, 0x90));
    expect(decode(">")).toEqual(new Uint8Array(0));
    for (const stream of ["4g>", "4f~>", "BT (text) Tj"]) expect(decode(stream), stream).toBeUndefined();
  });

  it("holds each filter of a chain to the budget of the stream and of the document", () => {
    const zeros = new TextEncoder().encode("z".repeat(PDF_STREAM_MAX_DECOMPRESSED_BYTES / 4 + 1));
    expect(() => decodePdfStream({ num: 1, dict: "<</Filter/ASCII85Decode>>", stream: zeros })).toThrow(/bounded decompression budget/i);
    const digits = new TextEncoder().encode("0".repeat(PDF_STREAM_MAX_DECOMPRESSED_BYTES * 2 + 1));
    expect(() => decodePdfStream({ num: 1, dict: "<</Filter/ASCIIHexDecode>>", stream: digits })).toThrow(/bounded decompression budget/i);
    // DEFLATE makes 700 blanks of a few bytes, ASCII85 makes nothing of them: they were made all the same.
    const blanks = (num: number): PdfObject => ({ num, dict: "<</Filter[/FlateDecode/ASCII85Decode]>>", stream: flate(new Uint8Array(700).fill(32)) });
    const context = createPdfDecodeContext(1_024);
    expect(decodePdfStream(blanks(1), context)).toEqual(new Uint8Array(0));
    expect(context.decompressedBytes).toBe(700);
    expect(() => decodePdfStream(blanks(2), context)).toThrow(/bounded decompression budget/i);
  });

  it("bounds object-stream declarations before expanding their header", () => {
    const object: PdfObject = {
      num: 9,
      dict: `<</Type/ObjStm/N ${PDF_OBJECT_STREAM_MAX_OBJECTS + 1}/First 4>>`,
      stream: new TextEncoder().encode("1 0 ")
    };
    expect(() => expandObjectStreams(new Map([[object.num, object]]))).toThrow(/object stream.*above/i);
  });

  it("does not expand fake object-stream metadata from literal strings", () => {
    const packedObject = "77 0 <</Type/Catalog/Pages 88 0 R>>";
    const metadata: PdfObject = {
      num: 9,
      dict: "<</Type/Metadata/Note(fake /Type /ObjStm /N 1 /First 5)>>",
      stream: new TextEncoder().encode(packedObject)
    };
    const objects = new Map([[metadata.num, metadata]]);

    expandObjectStreams(objects);

    expect(objects.has(77)).toBe(false);
  });

  it("bounds total object markers even when repeated numbers bypass the unique-object count", () => {
    const source = "%PDF-1.4\n" + "1 0 obj\n<<>>\nendobj\n".repeat(PDF_DOCUMENT_MAX_OBJECT_MARKERS + 1);
    expect(() => scanPdfObjects(new TextEncoder().encode(source))).toThrow(/object markers/i);
  });

  it("skips fake object markers inside a stream instead of rescanning the same tail", () => {
    const fakeMarkers = "999 0 obj\n".repeat(10_000);
    const source = [
      "%PDF-1.4",
      `1 0 obj\n<</Length ${fakeMarkers.length}>>\nstream\n${fakeMarkers}\nendstream\nendobj`,
      "2 0 obj\n<</Type/Catalog>>\nendobj",
      "%%EOF"
    ].join("\n");
    expect([...scanPdfObjects(new TextEncoder().encode(source)).keys()]).toEqual([1, 2]);
  });

  it("ignores page-structure tokens inside literal strings and comments", () => {
    expect(pdfPageContents(new Map<number, PdfObject>([
      [1, { num: 1, dict: "<</Type/Metadata/Note(fake /Type /Catalog /Pages 90 0 R)>>" }],
      [2, { num: 2, dict: "<</Type/Catalog/Pages 3 0 R>>" }],
      [3, { num: 3, dict: "<</Type/Pages/Kids[4 0 R]>>" }],
      [4, { num: 4, dict: "<</Type/Page/Contents 40 0 R>>" }]
    ]))).toEqual([[40]]);

    expect(pdfPageContents(new Map<number, PdfObject>([
      [1, { num: 1, dict: "<</Type/Catalog/Pages 2 0 R>>" }],
      [2, { num: 2, dict: "<</Type/Pages\n% /Kids[9 0 R]\n/Kids[3 0 R]>>" }],
      [3, { num: 3, dict: "<</Type/Page/Contents 40 0 R>>" }],
      [9, { num: 9, dict: "<</Type/Page/Contents 90 0 R>>" }]
    ]))).toEqual([[40]]);

    expect(pdfPageContents(new Map<number, PdfObject>([
      [1, { num: 1, dict: "<</Type/Catalog/Pages 2 0 R>>" }],
      [2, { num: 2, dict: "<</Type/Pages/Kids[3 0 R 4 0 R]>>" }],
      [3, { num: 3, dict: "<</Type/Metadata/Note(fake /Type /Page /Contents 90 0 R)>>" }],
      [4, { num: 4, dict: "<</Type/Page/Contents 40 0 R>>" }]
    ]))).toEqual([[40]]);

    expect(pdfPageContents(new Map<number, PdfObject>([
      [1, { num: 1, dict: "<</Type/Catalog/Pages 2 0 R>>" }],
      [2, { num: 2, dict: "<</Type/Pages/Kids[3 0 R]>>" }],
      [3, { num: 3, dict: "<</Type/Page/Note(fake /Contents 90 0 R)/Contents 40 0 R>>" }]
    ]))).toEqual([[40]]);
  });

  it("never extracts a non-rendered content reference hidden in a page literal string", () => {
    const hidden = "BT /F1 12 Tf (HIDDEN NON RENDERED TEXT MUST NOT BE INDEXED) Tj ET";
    const visible = "BT /F1 12 Tf (VISIBLE RENDERED PAGE TEXT IS INDEXED) Tj ET";
    const source = new TextEncoder().encode([
      "%PDF-1.4",
      "1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj",
      "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj",
      "3 0 obj\n<</Type/Page/Note(fake /Contents 4 0 R)/Contents 5 0 R/Resources<</Font<</F1 6 0 R>>>>>>\nendobj",
      `4 0 obj\n<</Length ${hidden.length}>>\nstream\n${hidden}\nendstream\nendobj`,
      `5 0 obj\n<</Length ${visible.length}>>\nstream\n${visible}\nendstream\nendobj`,
      "6 0 obj\n<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>\nendobj",
      "trailer<</Root 1 0 R>>",
      "%%EOF"
    ].join("\n"));

    const parsed = pdfConnector().parse({
      uri: "https://files.example.test/non-rendered-content-reference.pdf",
      mediaType: "application/pdf",
      bytes: source
    });
    expect(parsed.segments.map((segment) => segment.text)).toEqual([
      "VISIBLE RENDERED PAGE TEXT IS INDEXED"
    ]);
  });

  it("walks a deeply nested page tree iteratively without overflowing the JavaScript stack", () => {
    const depth = 20_000;
    const objects = new Map<number, PdfObject>();
    objects.set(1, { num: 1, dict: "<</Type/Catalog/Pages 2 0 R>>" });
    for (let num = 2; num < depth + 2; num += 1) {
      objects.set(num, { num, dict: `<</Type/Pages/Kids[${num + 1} 0 R]>>` });
    }
    objects.set(depth + 2, { num: depth + 2, dict: "<</Type/Page/Contents 42 0 R>>" });
    expect(pdfPageContents(objects)).toEqual([[42]]);
  });

  it("refuses repeated content references before page joining can amplify output", () => {
    expect(() => pdfConnector({ maxExtractedChars: 64 }).parse({
      uri: "https://files.example.test/repeated.pdf",
      mediaType: "application/pdf",
      bytes: sharedContentPdf(4)
    })).toThrow(/page output exceeds.*document budget/i);
  });
});
