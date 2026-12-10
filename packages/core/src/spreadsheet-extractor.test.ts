import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { extractXlsxSpreadsheet } from "./spreadsheet-extractor.js";

describe("bounded XLSX extraction", () => {
  it("resolves workbook parts and preserves typed, sparse, cached-formula, and styled-empty cells", () => {
    const result = extractXlsxSpreadsheet(buildWorkbook(), { maxRows: 10 });

    expect(result.sheets).toEqual([{ index: 1, name: "Data & Facts", state: "visible", supported: true }]);
    expect(result.dateSystem).toBe("1904");
    expect(result.rows.map((row) => row.row)).toEqual([1, 2, 3]);
    expect(result.rows[0]?.text).toContain("values\tAlice & Bob\t\tinline\\ttext");
    expect(result.rows[1]?.text).toContain("values\t42\tTRUE\t#N/A\tcached");
    expect(result.rows[1]?.text).toContain('E2{style=1,fill=rgb:00FF00,numberFormatId=164,numberFormat="0.00%"}');
    expect(result.rows[1]?.text).toContain('F2{style=0,numberFormatId=14,numberFormat="mm-dd-yy"}');
    expect(result.rows[1]?.text).toContain('A2{style=0,numberFormatId=14,numberFormat="mm-dd-yy"}');
    expect(result.rows[1]?.text).toContain("D2{");
    expect(result.rows[1]?.text).toContain("formula=cached}");
    expect(result.rows[2]?.text).toContain("values\t3");
    expect(result.hasMoreRows).toBe(false);
  });

  it("supports deflated entries with data descriptors and exact row lookahead", () => {
    const result = extractXlsxSpreadsheet(buildWorkbook({ deflate: true, descriptors: true }), { maxRows: 1 });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.row).toBe(1);
    expect(result.hasMoreRows).toBe(true);
    expect(result.nextRow).toBe(2);
  });

  it("accepts matching name/index selectors and rejects selectors that resolve to different sheets", () => {
    const workbook = buildZip(twoSheetWorkbookParts());
    const matching = extractXlsxSpreadsheet(workbook, { sheetIndex: 1, sheetName: "data & facts" });

    expect(matching.selectedSheet).toMatchObject({ index: 1, name: "Data & Facts" });
    expect(() => extractXlsxSpreadsheet(workbook, { sheetIndex: 1, sheetName: "Other" })).toThrow(
      /conflicting sheet selectors/iu
    );
    expect(() => extractXlsxSpreadsheet(workbook, { sheetIndex: 1, sheetName: "" })).toThrow(
      /sheetName must be a non-empty string/iu
    );
  });

  it("fails closed on unsafe ZIP names, encryption, CRC corruption, and compression bombs", () => {
    expect(() => buildAndExtract([{ name: "../evil", data: "x" }])).toThrow(/unsafe XLSX package path/iu);
    expect(() => buildAndExtract(workbookParts(), { flags: 1 })).toThrow(/encrypted/iu);

    const zip64Sentinel = Buffer.from(buildWorkbook());
    zip64Sentinel.writeUInt16LE(0xffff, zip64Sentinel.length - 14);
    zip64Sentinel.writeUInt16LE(0xffff, zip64Sentinel.length - 12);
    expect(() => extractXlsxSpreadsheet(zip64Sentinel)).toThrow(/ZIP64/iu);

    const ambiguousEocd = Buffer.from(buildWorkbook());
    const realEocdOffset = ambiguousEocd.length - 22;
    const fakeEocd = Buffer.from(ambiguousEocd.subarray(realEocdOffset));
    ambiguousEocd.writeUInt16LE(fakeEocd.length, realEocdOffset + 20);
    fakeEocd.writeUInt16LE(0, 20);
    expect(() => extractXlsxSpreadsheet(Buffer.concat([ambiguousEocd, fakeEocd]))).toThrow(
      /ambiguous end-of-central-directory/iu
    );

    const corrupt = Buffer.from(buildWorkbook());
    const firstPayload = 30 + Buffer.from("[Content_Types].xml").length;
    corrupt[firstPayload + 10] = (corrupt[firstPayload + 10] ?? 0) ^ 0xff;
    expect(() => extractXlsxSpreadsheet(corrupt)).toThrow(/CRC-32/iu);

    const bombSheet = worksheetXml(`<row r="1"><c r="A1" t="inlineStr"><is><t>${" ".repeat(400_000)}</t></is></c></row>`);
    expect(() => buildAndExtract(workbookParts({ worksheet: bombSheet }), { deflate: true })).toThrow(/compression-ratio/iu);
  });

  it("rejects declarations/entities, missing shared strings, and impossible style references", () => {
    const doctype = `<!DOCTYPE worksheet [<!ENTITY x "boom">]>${worksheetXml('<row r="1"/>')}`;
    expect(() => buildAndExtract(workbookParts({ worksheet: doctype }))).toThrow(/DTD and entity declarations/iu);
    const unknownEntity = worksheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>&unknown;</t></is></c></row>');
    expect(() => buildAndExtract(workbookParts({ worksheet: unknownEntity }))).toThrow(/unsupported XML entity/iu);
    const secondRoot = `${worksheetXml('<row r="1"/>')}<worksheet><sheetData><row r="2"/></sheetData></worksheet>`;
    expect(() => buildAndExtract(workbookParts({ worksheet: secondRoot }))).toThrow(/more than one document root/iu);
    expect(() => buildAndExtract(workbookParts({ worksheet: `outside${worksheetXml('<row r="1"/>')}` }))).toThrow(
      /text is not allowed outside/iu
    );

    const badShared = worksheetXml('<row r="1"><c r="A1" t="s"><v>99</v></c></row>');
    expect(() => buildAndExtract(workbookParts({ worksheet: badShared }))).toThrow(/missing shared string 99/iu);

    const badStyle = worksheetXml('<row r="1"><c r="A1" s="99"/></row>');
    expect(() => buildAndExtract(workbookParts({ worksheet: badStyle }))).toThrow(/missing style 99/iu);
  });

  it("handles a maximum sparse coordinate without allocating a rectangular grid", () => {
    const worksheet = worksheetXml(
      '<row r="1048576"><c r="XFD1048576" t="inlineStr"><is><t>end</t></is></c></row>'
    );
    const result = extractXlsxSpreadsheet(buildZip(workbookParts({ worksheet })), {
      startRow: 1_048_576,
      maxRows: 1
    });

    expect(result.rows[0]?.row).toBe(1_048_576);
    expect(result.rows[0]?.text.split("\n")[0]?.endsWith("\tend")).toBe(true);
    expect(result.rows[0]?.text.length).toBeLessThan(20_000);
  });
});

interface BuildOptions {
  readonly deflate?: boolean;
  readonly descriptors?: boolean;
  readonly flags?: number;
}

interface TestEntry {
  readonly name: string;
  readonly data: string;
}

function buildWorkbook(options: BuildOptions = {}): Uint8Array {
  return buildZip(workbookParts(), options);
}

function buildAndExtract(entries: readonly TestEntry[], options: BuildOptions = {}): ReturnType<typeof extractXlsxSpreadsheet> {
  return extractXlsxSpreadsheet(buildZip(entries, options));
}

function workbookParts(overrides: { readonly worksheet?: string } = {}): TestEntry[] {
  return [
    {
      name: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
          <Override PartName="/xl/worksheets/data.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
        </Types>`
    },
    {
      name: "_rels/.rels",
      data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
      </Relationships>`
    },
    {
      name: "xl/workbook.xml",
      data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <workbookPr date1904="1"/>
        <sheets><sheet name="Data &amp; Facts" sheetId="1" r:id="sheet-rel"/></sheets>
      </workbook>`
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="sheet-rel" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/data.xml"/>
        <Relationship Id="strings-rel" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
        <Relationship Id="styles-rel" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
      </Relationships>`
    },
    {
      name: "xl/sharedStrings.xml",
      data: `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Alice &amp; </t><r><t>Bob</t></r></si></sst>`
    },
    {
      name: "xl/styles.xml",
      data: `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <numFmts count="1"><numFmt numFmtId="164" formatCode="0.00%"/></numFmts>
        <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF00FF00"/></patternFill></fill></fills>
        <cellXfs count="2"><xf fillId="0" numFmtId="14"/><xf fillId="1" numFmtId="164"/></cellXfs>
      </styleSheet>`
    },
    {
      name: "xl/worksheets/data.xml",
      data: overrides.worksheet ?? worksheetXml(
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>inline&#9;text</t></is></c></row>' +
        '<row r="2"><c r="A2"><v>42</v></c><c r="B2" t="b"><v>1</v></c><c r="C2" t="e"><v>#N/A</v></c><c r="D2" t="str"><f>TEXT(A2,"0")</f><v>cached</v></c><c r="E2" s="1"/><c r="F2" s="0"><v>45292</v></c></row>' +
        '<row r="3"><c r="A3"><f>1+2</f><v>3</v></c></row>'
      )
    }
  ];
}

function twoSheetWorkbookParts(): TestEntry[] {
  const parts = workbookParts().map((entry) => {
    if (entry.name === "[Content_Types].xml") {
      return {
        ...entry,
        data: entry.data.replace(
          "</Types>",
          '<Override PartName="/xl/worksheets/other.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
        )
      };
    }
    if (entry.name === "xl/workbook.xml") {
      return {
        ...entry,
        data: entry.data.replace(
          "</sheets>",
          '<sheet name="Other" sheetId="2" r:id="sheet2-rel"/></sheets>'
        )
      };
    }
    if (entry.name === "xl/_rels/workbook.xml.rels") {
      return {
        ...entry,
        data: entry.data.replace(
          "</Relationships>",
          '<Relationship Id="sheet2-rel" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/other.xml"/></Relationships>'
        )
      };
    }
    return entry;
  });
  return [...parts, { name: "xl/worksheets/other.xml", data: worksheetXml('<row r="1"><c r="A1"><v>2</v></c></row>') }];
}

function worksheetXml(rows: string): string {
  return `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
}

function buildZip(entries: readonly TestEntry[], options: BuildOptions = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data, "utf8");
    const compressed = options.deflate ? deflateRawSync(data) : data;
    const method = options.deflate ? 8 : 0;
    const flags = (options.flags ?? 0) | (options.descriptors ? 0x0008 : 0);
    const checksum = crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    if (!options.descriptors) {
      local.writeUInt32LE(checksum, 14);
      local.writeUInt32LE(compressed.length, 18);
      local.writeUInt32LE(data.length, 22);
    }
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const descriptor = options.descriptors ? Buffer.alloc(16) : Buffer.alloc(0);
    if (options.descriptors) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(compressed.length, 8);
      descriptor.writeUInt32LE(data.length, 12);
    }
    locals.push(local, compressed, descriptor);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length + descriptor.length;
  }
  const localBytes = Buffer.concat(locals);
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(localBytes.length, 16);
  return Buffer.concat([localBytes, centralBytes, eocd]);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
