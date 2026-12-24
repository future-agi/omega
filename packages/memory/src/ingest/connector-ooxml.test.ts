import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import {
  extractOoxmlEmbeddedMedia,
  ooxmlConnector,
  readZipEntries
} from "./connector-ooxml.js";
import {
  defaultMemoryConnectors,
  ingestMemorySource,
  resolveMemoryConnector,
  richMemoryConnectors
} from "./connector-registry.js";
import { MemoryIngestError } from "./types.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * How much longer `run` takes for a text four times as long: about 4 when its time grows with the length and about 16
 * when it grows with the square. Each size counts with its best of three runs, and never as less than 5 ms, so that a
 * short pause of the machine is not read as growth.
 */
function growthForFourTimesTheLength(run: (length: number) => unknown, length: number): number {
  const best = (size: number): number => {
    let shortest = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      run(size);
      shortest = Math.min(shortest, performance.now() - started);
    }
    return Math.max(shortest, 5);
  };
  return best(4 * length) / best(length);
}

/** Build a real, spec-compliant ZIP archive using Node's built-in DEFLATE. */
function buildZip(
  files: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array; readonly method?: 0 | 8; readonly flags?: number }>
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = enc(file.name);
    const method = file.method ?? 8;
    const flags = file.flags ?? 0;
    const compressed = method === 8 ? new Uint8Array(deflateRawSync(file.data)) : file.data;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lfv = new DataView(lfh.buffer);
    lfv.setUint32(0, 0x04034b50, true);
    lfv.setUint16(4, 20, true);
    lfv.setUint16(6, flags, true);
    lfv.setUint16(8, method, true);
    lfv.setUint32(18, compressed.length, true);
    lfv.setUint32(22, file.data.length, true);
    lfv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cdh.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, flags, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(20, compressed.length, true);
    cdv.setUint32(24, file.data.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, compressed);
    cdParts.push(cdh);
    offset += lfh.length + compressed.length;
  }

  const cdSize = cdParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

const VALID_TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde
]);

function buildSampleDocx(): Uint8Array {
  return buildZip([
    {
      name: "[Content_Types].xml",
      data: enc('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
    },
    {
      name: "docProps/core.xml",
      data: enc('<cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Q4 Architecture Spec</dc:title></cp:coreProperties>')
    },
    {
      name: "word/document.xml",
      data: enc(
        `<?xml version="1.0"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Database Tier</w:t></w:r></w:p>
            <w:p><w:r><w:t>Primary cluster runs PostgreSQL 16 across three availability zones.</w:t></w:r></w:p>
            <w:tbl>
              <w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Latency</w:t></w:r></w:p></w:tc></w:tr>
              <w:tr><w:tc><w:p><w:r><w:t>us-east-1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>11ms</w:t></w:r></w:p></w:tc></w:tr>
            </w:tbl>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Security Controls</w:t></w:r></w:p>
            <w:p><w:r><w:t>All customer media blobs are encrypted &amp; isolated per tenant.</w:t></w:r></w:p>
          </w:body>
        </w:document>`
      )
    },
    { name: "word/media/diagram1.png", data: VALID_TINY_PNG, method: 0 }
  ]);
}

function buildSamplePptx(): Uint8Array {
  return buildZip([
    {
      name: "ppt/presentation.xml",
      data: enc(
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>'
      )
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: enc(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>'
      )
    },
    {
      name: "ppt/slides/slide1.xml",
      data: enc(
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld><p:spTree>
            <p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Enterprise Pricing</a:t></a:r></a:p></p:txBody></p:sp>
            <p:sp><p:txBody><a:p><a:r><a:t>Annual seat price is 490 USD with 99.95% SLA.</a:t></a:r></a:p></p:txBody></p:sp>
          </p:spTree></p:cSld>
        </p:sld>`
      )
    },
    {
      name: "ppt/notesSlides/notesSlide1.xml",
      data: enc('<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Volume discounts start at 500 seats.</a:t></a:r></a:p></p:notes>')
    },
    {
      name: "ppt/slides/slide2.xml",
      data: enc(
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld><p:spTree>
            <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Q4 Roadmap</a:t></a:r></a:p></p:txBody></p:sp>
            <p:sp><p:txBody><a:p><a:r><a:t>Launch multimodal memory and SOC2 Type II report.</a:t></a:r></a:p></p:txBody></p:sp>
          </p:spTree></p:cSld>
        </p:sld>`
      )
    },
    { name: "ppt/media/chart.png", data: VALID_TINY_PNG, method: 0 }
  ]);
}

function buildSampleXlsx(): Uint8Array {
  return buildZip([
    {
      name: "xl/workbook.xml",
      data: enc(
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Vendors" sheetId="1" r:id="rId1"/></sheets></workbook>'
      )
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: enc(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
      )
    },
    {
      name: "xl/sharedStrings.xml",
      data: enc(
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Vendor</t></si><si><t>AnnualUSD</t></si><si><t>Active</t></si><si><t>Kestrel Cloud</t></si><si><t>Northwind AI</t></si></sst>'
      )
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: enc(
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
          <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>84000</v></c><c r="C2" t="b"><v>1</v></c></row>
          <row r="3"><c r="A3" t="s"><v>4</v></c><c r="B3"><v>129500</v></c><c r="C3" t="b"><v>0</v></c></row>
        </sheetData></worksheet>`
      )
    }
  ]);
}

describe("connector-ooxml: pure deterministic Office Open XML connector", () => {
  it("parses real .docx headings, paragraphs, Markdown tables, and embedded media", () => {
    const docx = buildSampleDocx();
    const parse = ooxmlConnector().parse({ uri: "file:///arch.docx", filename: "arch.docx", bytes: docx });

    expect(parse.connectorId).toBe("ooxml");
    expect(parse.sourceFormat).toBe("docx");
    expect(parse.title).toBe("Q4 Architecture Spec");
    expect(parse.segments).toHaveLength(2);
    expect(parse.segments[0]?.unit.type).toBe("section");
    expect(parse.segments[0]?.unit.label).toBe("Database Tier");
    expect(parse.segments[0]?.text).toContain("PostgreSQL 16");
    expect(parse.segments[0]?.text).toContain("| Region | Latency |");
    expect(parse.segments[0]?.text).toContain("| us-east-1 | 11ms |");
    expect(parse.segments[1]?.unit.label).toBe("Security Controls");
    expect(parse.segments[1]?.text).toContain("encrypted & isolated per tenant");

    const media = extractOoxmlEmbeddedMedia(docx);
    expect(media).toHaveLength(1);
    expect(media[0]?.entryPath).toBe("word/media/diagram1.png");
    expect(media[0]?.detected.format).toBe("png");
  });

  it("parses real .pptx slide-by-slide with unit.type=slide, speaker notes, and embedded media", () => {
    const pptx = buildSamplePptx();
    const parse = ooxmlConnector().parse({ uri: "file:///deck.pptx", filename: "deck.pptx", bytes: pptx });

    expect(parse.sourceFormat).toBe("pptx");
    expect(parse.segments).toHaveLength(2);
    expect(parse.segments[0]?.unit).toMatchObject({
      type: "slide",
      ordinal: 1,
      label: "Slide 1: Enterprise Pricing",
      key: "slide-1"
    });
    expect(parse.segments[0]?.text).toContain("490 USD");
    expect(parse.segments[0]?.text).toContain("Volume discounts start at 500 seats.");
    expect(parse.segments[1]?.unit).toMatchObject({
      type: "slide",
      ordinal: 2,
      label: "Slide 2: Q4 Roadmap"
    });

    const media = extractOoxmlEmbeddedMedia(pptx);
    expect(media).toHaveLength(1);
    expect(media[0]?.filename).toBe("chart.png");
  });

  it("parses real .xlsx sheets and rows with shared strings, numbers, booleans, and sheet provenance", () => {
    const xlsx = buildSampleXlsx();
    const parse = ooxmlConnector().parse({ uri: "file:///vendors.xlsx", filename: "vendors.xlsx", bytes: xlsx });

    expect(parse.sourceFormat).toBe("xlsx");
    expect(parse.segments).toHaveLength(2);
    expect(parse.segments[0]?.unit).toMatchObject({
      type: "row",
      ordinal: 1,
      label: "Vendors",
      key: "Vendors!R2"
    });
    expect(parse.segments[0]?.text).toContain("Vendor: Kestrel Cloud");
    expect(parse.segments[0]?.text).toContain("AnnualUSD: 84000");
    expect(parse.segments[0]?.text).toContain("Active: true");
    expect(parse.segments[1]?.text).toContain("Vendor: Northwind AI");
    expect(parse.segments[1]?.text).toContain("Active: false");
  });

  it("ingests Office docs end-to-end through ingestMemorySource + richMemoryConnectors()", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, graph: true });
    const receipt = await ingestMemorySource(
      { uri: "file:///deck.pptx", filename: "deck.pptx", bytes: buildSamplePptx() },
      { id: "pricing-deck", binding: { scope: "workspace", workspaceId: "ws-office" }, actor: "user:priya" },
      { store, connectors: richMemoryConnectors() }
    );
    expect(receipt.connectorId).toBe("ooxml");
    expect(receipt.sourceFormat).toBe("pptx");
    expect(receipt.segmentCount).toBe(2);

    const hits = await store.search({ text: "500 seats volume discounts", scopes: ["workspace"], workspaceId: "ws-office" });
    expect(hits.length).toBeGreaterThan(0);
    const ingestMeta = hits[0]!.record.metadata?.ingest as Record<string, unknown>;
    expect((ingestMeta.sourceUnit as Record<string, unknown>).type).toBe("slide");
  });

  it("preserves legacy defaultMemoryConnectors() contract while opting in cleanly via includeOoxml", () => {
    expect(defaultMemoryConnectors().map((c) => c.id)).toEqual(["tabular", "pdf", "html", "text"]);
    expect(defaultMemoryConnectors({ includeOoxml: true }).map((c) => c.id)).toEqual(["tabular", "pdf", "ooxml", "html", "text"]);
    expect(richMemoryConnectors().map((c) => c.id)).toEqual(["tabular", "pdf", "ooxml", "html", "text"]);

    // Even with ooxml enabled, fake "PK  " bytes and generic ZIPs fail closed!
    expect(() =>
      resolveMemoryConnector(
        { uri: "file:///report.docx", filename: "report.docx", bytes: enc("PK  ") },
        richMemoryConnectors()
      )
    ).toThrow(MemoryIngestError);

    const genericZip = buildZip([{ name: "notes.txt", data: enc("plain zip not office") }]);
    expect(() =>
      resolveMemoryConnector(
        { uri: "file:///archive.zip", filename: "archive.zip", bytes: genericZip },
        richMemoryConnectors()
      )
    ).toThrow(MemoryIngestError);
  });

  it("rejects zip bombs (ratio bomb, oversized entry, path traversal, encrypted archive)", () => {
    // 2 MiB of zeros compresses to ~2 KiB -> ratio ~1000:1 > 100:1 ceiling!
    const hugeZeros = new Uint8Array(2 * 1024 * 1024);
    const ratioBomb = buildZip([
      { name: "word/document.xml", data: hugeZeros, method: 8 }
    ]);
    expect(() => readZipEntries(ratioBomb)).toThrow(/ZIP bomb/i);

    // Budget cap exceeded
    const medium = buildZip([{ name: "word/document.xml", data: enc("<w:document>" + "a".repeat(20_000) + "</w:document>"), method: 0 }]);
    expect(() => readZipEntries(medium, { maxEntryUncompressedBytes: 4096 })).toThrow(/ZIP bomb/i);

    // Path traversal entry
    const traversal = buildZip([{ name: "../../etc/passwd", data: enc("root:x:0:0"), method: 0 }]);
    expect(() => readZipEntries(traversal)).toThrow(/path-traversal/i);

    // Encrypted ZIP flag bit 0
    const encrypted = buildZip([{ name: "word/document.xml", data: enc("secret"), method: 0, flags: 0x0001 }]);
    expect(() => readZipEntries(encrypted)).toThrow(/Encrypted/i);
  });

  const parse = (extension: string, files: Readonly<Record<string, string>>) => {
    const name = `a.${extension}`;
    const bytes = buildZip(Object.entries(files).map(([path, xml]) => ({ name: path, data: enc(xml), method: 0 as const })));
    return ooxmlConnector().parse({ uri: name, filename: name, bytes });
  };
  const word = (xml: string, core = "") => parse("docx", { "word/document.xml": xml, "docProps/core.xml": core });
  const slide = (xml: string, presentation = "") =>
    parse("pptx", { "ppt/presentation.xml": presentation, "ppt/_rels/presentation.xml.rels": "", "ppt/slides/slide1.xml": xml });
  const sheet = (xml: string, sharedStrings = "", workbook = "") =>
    parse("xlsx", {
      "xl/workbook.xml": workbook,
      "xl/_rels/workbook.xml.rels": "",
      "xl/sharedStrings.xml": sharedStrings,
      "xl/worksheets/sheet1.xml": xml
    });
  const p = "<w:p><w:t>a</w:t></w:p>";
  const slideText = "<a:p><a:t>a</a:t></a:p>";
  const row = "<row><c><v>1</v></c></row>";

  it.each<[string, (repeat: (unit: string) => string) => unknown]>([
    ["Word tables and paragraphs", (r) => word(`${p}${r("<w:tbl><w:p>")}`)],
    ["Word bodies", (r) => word(`${p}${r("<w:body>")}`)],
    ["Word runs and breaks", (r) => word(`<w:p>${r("<w:t><w:br/>")}</w:p>${p}`)],
    ["Word tabs", (r) => word(`<w:p>${r("<w:tab ")}</w:p>${p}`)],
    ["Word blanks", (r) => word(`<w:p><w:t>a${r(" ")}b</w:t></w:p>`)],
    ["Word paragraph styles", (r) => word(`<w:p><w:t>a</w:t>${r("<w:pStyle ")}</w:p>`)],
    ["Word table rows", (r) => word(`${p}<w:tbl>${r("<w:tr>")}</w:tbl>`)],
    ["Word table cells", (r) => word(`${p}<w:tbl><w:tr>${r("<w:tc>")}</w:tr></w:tbl>`)],
    ["Word table paragraphs", (r) => word(`${p}<w:tbl><w:tr><w:tc>${r("<w:p>")}</w:tc></w:tr></w:tbl>`)],
    ["the title", (r) => word(p, r("<dc:title>"))],
    ["slide paragraphs", (r) => slide(`${slideText}${r("<a:p>")}`)],
    ["slide runs", (r) => slide(`${slideText}<a:p>${r("<a:t>")}</a:p>`)],
    ["slide shapes", (r) => slide(`${slideText}${r("<p:sp>")}`)],
    ["slide tables", (r) => slide(`${slideText}${r("<a:tbl>")}`)],
    ["slide table rows", (r) => slide(`${slideText}<a:tbl>${r("<a:tr>")}</a:tbl>`)],
    ["slide table cells", (r) => slide(`${slideText}<a:tbl><a:tr>${r("<a:tc>")}</a:tr></a:tbl>`)],
    ["slide order", (r) => slide(slideText, r("<p:sldId "))],
    ["sheet rows", (r) => sheet(`${row}${r("<row>")}`)],
    ["sheet cells", (r) => sheet(`${row}<row>${r("<c>")}</row>`)],
    ["sheet values", (r) => sheet(`${row}<row><c>${r("<v>")}</c></row>`)],
    ["sheet inline text", (r) => sheet(`${row}<row><c t="inlineStr">${r("<t>")}</c></row>`)],
    ["shared strings", (r) => sheet(row, r("<si>"))],
    ["shared string runs", (r) => sheet(row, `<si>${r("<t>")}</si>`)],
    ["sheet order", (r) => sheet(row, "", r("<sheet "))]
  ])("the time grows with the length of the file: %s", (_name, run) => {
    const growth = growthForFourTimesTheLength((length) => run((unit) => unit.repeat(Math.ceil(length / unit.length))), 16_384);
    expect(growth).toBeLessThan(9);
  });

  it.each<[string, () => ReturnType<typeof parse>, string]>([
    ["a Word paragraph before a table", () => word("<w:p <w:tbl><w:tr><w:tc><w:p><w:t>a</w:t></w:p></w:tc></w:tr></w:tbl><w:tbl>"), "a"],
    ["a Word table before a paragraph", () => word("<w:tbl><w:p><w:t>a</w:t><w:tab>b<w:tab/><w:br/><w:t>c</w:t></w:p>"), "a\nc"],
    ["a slide table before text", () => slide("<a:tbl><a:p><a:t>a</a:t></a:p>"), "a"],
    ["cells before empty cells", () => sheet('<row r="3"><c r="A3"><v>1</v></c><c><v>2</v></c><c r="D3"/><c/></row><row><c>'), "column_1: 1\ncolumn_2: 2"]
  ])("reads the text around a missing closing tag: %s", (_name, read, text) => {
    expect(read().segments[0]?.text.endsWith(text)).toBe(true);
  });

  it("reads a value and a slide title by the whole name of their tags", () => {
    expect(sheet("<row><c><vx>1</vx><v>2</v></c></row>").segments[0]?.text).toContain("column_1: 2");
    expect(slide('<p:sp type="TITLE"><p:ph type="Title"/><a:p><a:t>Plan</a:t></a:p></p:sp>').segments[0]?.headingPath).toContain("Slide 1: Plan");
  });
});
