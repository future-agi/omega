/**
 * @module harness-os/deliverables/sheet/xlsx
 *
 * A dependency-free XLSX (OOXML) writer — enough of the SpreadsheetML package for Excel / Numbers / Sheets to open a
 * real, editable workbook: typed cells, real dates, header styling, the unit and decimals of each column, and LIVE
 * `<f>` formulas (with a cached value) so a total is a real, recalculating formula in the opened file, not a frozen
 * number. A formula this engine cannot compute has no cached value; the program that opens the file computes it.
 * Bytes are produced by a tiny store-method ZIP writer (local headers + central directory + EOCD, with a real CRC-32
 * per entry). Pure function of the {@link SheetSpec} → reproducible, verifiable bytes.
 */

import { cellExportValue, cleanFloat, excelNumberFormat, formatCellDisplay } from "./format.js";
import { CIRCLE, columnLetter, evaluateSheet, evaluateTabs, formulaForFile, MAX_CELL_TEXT, workbookNotes, type EvaluatedCell, type EvaluatedSheet } from "./formula.js";
import type { SheetSpec, SheetTab } from "./types.js";

/** Build the `.xlsx` bytes for a workbook. */
export function sheetToXlsx(spec: SheetSpec): Uint8Array {
  const tabs = spec.sheets.length > 0 ? [...spec.sheets] : [emptyTab()];
  const evaluated = evaluateTabs(spec, tabs);
  const notes = [...workbookNotes(spec, evaluated, true), ...evaluated.flatMap((sheet, i) => cutTexts(sheet, tabs[i]!.name))];
  if (notes.length > 0) {
    const notesTab: SheetTab = { name: "Notes", columns: [{ header: "Notes", type: "text" }], rows: notes.map((note) => [note.startsWith("=") ? `'${note}` : note]) };
    tabs.push(notesTab);
    evaluated.push(evaluateSheet(notesTab));
  }
  const names = tabNames(tabs);
  const styles = new CellStyles();
  const worksheets = evaluated.map((sheet) => worksheetXml(sheet, styles, (name) => fileTabName(tabs, names, name)));
  const files: ZipEntry[] = [
    { name: "[Content_Types].xml", data: encode(contentTypesXml(tabs.length)) },
    { name: "_rels/.rels", data: encode(rootRelsXml()) },
    { name: "xl/workbook.xml", data: encode(workbookXml(names, evaluated.some(hasUncomputed))) },
    { name: "xl/_rels/workbook.xml.rels", data: encode(workbookRelsXml(tabs.length)) },
    { name: "xl/styles.xml", data: encode(stylesXml(styles)) },
    ...worksheets.map((xml, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: encode(xml) }))
  ];
  return zipStore(files);
}

// ── SpreadsheetML parts ─────────────────────────────────────────────────────────────────────────────────

function contentTypesXml(sheetCount: number): string {
  const overrides = Array.from({ length: sheetCount }, (_, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  ).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${overrides}
</Types>`;
}

function rootRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
}

function workbookXml(names: readonly string[], calculateOnOpen: boolean): string {
  const entries = names.map((name, i) => `<sheet name="${xmlAttr(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${entries}</sheets>${calculateOnOpen ? '\n<calcPr calcId="0" fullCalcOnLoad="1"/>' : ""}
</workbook>`;
}

function workbookRelsXml(sheetCount: number): string {
  const rels = Array.from({ length: sheetCount }, (_, i) =>
    `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
  ).join("");
  const styles = `<Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}${styles}</Relationships>`;
}

/** The cell styles of one workbook: default, header, text that looks like a formula, then one per number format. */
class CellStyles {
  readonly header = 1;
  /** Keeps "=1+1" or "+49 …" a text also when a person edits the cell. */
  readonly quotedText = 2;
  readonly formats: string[] = [];

  /** The style index of a number format, added when it is new. */
  of(format: string | undefined): number {
    if (format === undefined) return 0;
    const known = this.formats.indexOf(format);
    return 3 + (known >= 0 ? known : this.formats.push(format) - 1);
  }
}

function stylesXml(styles: CellStyles): string {
  const numFmts = styles.formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xmlAttr(code)}"/>`).join("");
  const formatted = styles.formats
    .map((_, i) => `<xf numFmtId="${164 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\n`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${numFmts.length > 0 ? `<numFmts count="${styles.formats.length}">${numFmts}</numFmts>\n` : ""}<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${3 + styles.formats.length}">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1"/>
${formatted}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
}

function worksheetXml(sheet: EvaluatedSheet, styles: CellStyles, fileName: (tab: string) => string | undefined): string {
  const width = sheet.columns.length;
  const formats = sheet.columns.map((column) => styles.of(excelNumberFormat(column)));
  const headerCells = sheet.columns.map((col, c) => textCell(`${columnLetter(c)}1`, col.header, styles.header)).join("");
  const headerRow = `<row r="1">${headerCells}</row>`;
  const bodyRows = sheet.rows
    .map((row, r) => `<row r="${r + 2}">${row.map((cell, c) => cellXml(cell, `${columnLetter(c)}${r + 2}`, formats[c]!, styles, fileName)).join("")}</row>`)
    .join("");
  const lastRef = `${columnLetter(Math.max(0, width - 1))}${sheet.rows.length + 1}`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<dimension ref="A1:${lastRef}"/>
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
${colWidthsXml(sheet)}
<sheetData>${headerRow}${bodyRows}</sheetData>
</worksheet>`;
}

/** One data cell → SpreadsheetML `<c>`: live `<f>` for a formula, typed value otherwise. */
function cellXml(cell: EvaluatedCell, ref: string, format: number, styles: CellStyles, fileName: (tab: string) => string | undefined): string {
  const { value } = cell;
  const shown = cell.date !== undefined ? styles.of(cell.date.format) : format;
  const sAttr = shown > 0 ? ` s="${shown}"` : "";
  // Excel knows every error of the engine but a circle, which it would stop at when it opens the file.
  const formula = cell.formula !== undefined && cell.error !== CIRCLE ? formulaForFile(cell.fileFormula ?? cell.formula, fileName) : undefined;
  if (formula !== undefined) {
    if (cell.date !== undefined) return `<c r="${ref}"${sAttr}><f>${xmlText(formula)}</f><v>${cell.date.serial}</v></c>`;
    const type = cell.error !== undefined ? ' t="e"' : typeof value === "string" ? ' t="str"' : typeof value === "boolean" ? ' t="b"' : "";
    const saved = typeof value === "number" ? cleanFloat(value) : typeof value === "boolean" ? Number(value) : value;
    return `<c r="${ref}"${sAttr}${type}><f>${xmlText(formula)}</f>${saved === null ? "" : `<v>${xmlText(String(saved))}</v>`}</c>`;
  }
  if (cell.date !== undefined) return `<c r="${ref}"${sAttr}><v>${cell.date.serial}</v></c>`;
  if (typeof value === "number") return `<c r="${ref}"${sAttr}><v>${cleanFloat(value)}</v></c>`;
  if (typeof value === "boolean") return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  const text = cellExportValue(cell);
  if (text === "") return `<c r="${ref}"${sAttr}/>`;
  return textCell(ref, text, /^[=+\-@]/.test(text) ? styles.quotedText : 0);
}

function textCell(ref: string, text: string, style: number): string {
  const sAttr = style > 0 ? ` s="${style}"` : "";
  return `<c r="${ref}" t="inlineStr"${sAttr}><is><t xml:space="preserve">${xmlText(text.slice(0, MAX_CELL_TEXT))}</t></is></c>`;
}

/** Names the texts of a tab that lose their end in {@link textCell}. */
function cutTexts(sheet: EvaluatedSheet, tab: string): string[] {
  const cut = sheet.rows.flatMap((row, r) =>
    row.flatMap(({ value }, c) => (typeof value === "string" && value.length > MAX_CELL_TEXT ? [`${columnLetter(c)}${r + 2}`] : []))
  );
  if (cut.length === 0) return [];
  const more = cut.length > 1 ? ` The same holds for ${cut.length - 1} more in this tab.` : "";
  return [`${tab}: the text in ${cut[0]} is longer than the ${MAX_CELL_TEXT} characters a cell of this file holds, so its end is missing here. Export the sheet as CSV to keep all of it.${more}`];
}

function colWidthsXml(sheet: EvaluatedSheet): string {
  const cols = sheet.columns
    .map((col, c) => {
      let max = col.header.length;
      for (const row of sheet.rows) max = Math.max(max, formatCellDisplay(row[c]!, col).length);
      return `<col min="${c + 1}" max="${c + 1}" width="${Math.max(8, Math.min(40, max + 2))}" customWidth="1"/>`;
    })
    .join("");
  return cols.length > 0 ? `<cols>${cols}</cols>` : "";
}

function hasUncomputed(sheet: EvaluatedSheet): boolean {
  return sheet.rows.some((row) => row.some((cell) => cell.uncomputed === true));
}

// ── Store-method ZIP writer (no compression, real CRC-32) ───────────────────────────────────────────────

interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

function zipStore(entries: readonly ZipEntry[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x21, 12); // mod date (1980-01-01)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    nameBytes.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const localBuf = Buffer.concat(locals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([localBuf, centralBuf, eocd]));
}

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * The tab names of the file, by the rules of Excel: 1 to 31 characters, none of : \ / ? * [ ] and no control
 * characters, no apostrophe at either end, not "History", and no name twice (capitals do not count).
 */
function tabNames(tabs: readonly SheetTab[]): string[] {
  const taken = new Set(["history"]);
  return tabs.map((tab, index) => {
    const cleaned = withoutHalfCharacter(xmlSafe(tab.name).replace(/[:\\/?*[\]\s]/g, " ").trim().slice(0, 31)).replace(/^'+|'+$/g, "").trim();
    const base = cleaned.length > 0 ? cleaned : `Sheet${index + 1}`;
    let name = base;
    for (let copy = 2; taken.has(name.toLowerCase()); copy += 1) {
      const suffix = ` (${copy})`;
      name = `${withoutHalfCharacter(base.slice(0, 31 - suffix.length)).trimEnd()}${suffix}`;
    }
    taken.add(name.toLowerCase());
    return name;
  });
}

/** The name in the file of the tab that a formula calls `name`. */
function fileTabName(tabs: readonly SheetTab[], names: readonly string[], name: string): string | undefined {
  return names[tabs.findIndex((tab) => tab.name.toLowerCase() === name.toLowerCase())];
}

/** Drop the first half of an emoji that a cut by length left at the end. */
function withoutHalfCharacter(text: string): string {
  return text.replace(/[\uD800-\uDBFF]$/, "");
}

/** Drop the characters that XML does not allow; one of them makes the whole file unreadable. */
function xmlSafe(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to drop
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|\p{Cs}/gu, "");
}

function xmlText(text: string): string {
  // "_x0041_" is how the format writes a character by its number; the text itself needs its first "_" written so.
  return xmlSafe(text)
    .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, "_x005F_")
    .replace(/[&<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
}

function xmlAttr(text: string): string {
  return xmlText(text).replace(/"/g, "&quot;");
}

function emptyTab(): SheetTab {
  return { name: "Sheet1", columns: [{ header: "", type: "text" }], rows: [[null]] };
}
