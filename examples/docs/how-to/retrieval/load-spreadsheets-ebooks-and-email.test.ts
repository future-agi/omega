// Builds an .xlsx workbook, an .epub book and an .eml message with an attachment in a temp directory and loads
// them: no network, no model, no binary files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { zipPackage } from "../../../../packages/core/src/office-package.fixture.ts";
import { label, loadBook, loadMessage, loadWorkbook, main } from "./load-spreadsheets-ebooks-and-email.ts";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

/** A two-sheet workbook; the second sheet is hidden. */
function xlsx(): Uint8Array {
  const cell = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const sheet = (rows: string) => `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`;
  const part = (name: string) => `<Override PartName="/xl/worksheets/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
  return zipPackage([
    { name: "[Content_Types].xml", data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${part("prices")}${part("drafts")}</Types>` },
    { name: "_rels/.rels", data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="r" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Prices" sheetId="1" r:id="s1"/><sheet name="Drafts" sheetId="2" state="hidden" r:id="s2"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="s1" Type="${REL}/worksheet" Target="worksheets/prices.xml"/><Relationship Id="s2" Type="${REL}/worksheet" Target="worksheets/drafts.xml"/></Relationships>` },
    { name: "xl/worksheets/prices.xml", data: sheet(`<row r="1">${cell("A1", "Item")}${cell("B1", "Price")}</row><row r="2">${cell("A2", "Widget")}<c r="B2"><v>10</v></c></row>`) },
    { name: "xl/worksheets/drafts.xml", data: sheet(`<row r="1">${cell("A1", "Unreleased price list")}</row>`) }
  ]);
}

/** A two-chapter book. */
function epub(): Uint8Array {
  const page = (title: string, text: string) => `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><h1>${title}</h1><p>${text}</p></body></html>`;
  return zipPackage([
    { name: "mimetype", data: "application/epub+zip" },
    { name: "META-INF/container.xml", data: `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>` },
    { name: "OEBPS/content.opf", data: `<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Shipping Basics</dc:title><dc:creator>Ada Example</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id="b" href="two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>` },
    { name: "OEBPS/one.xhtml", data: page("Packing", "Wrap every parcel twice.") },
    { name: "OEBPS/two.xhtml", data: page("Labels", "Print the label before sealing.") }
  ]);
}

/** A message with a text body and the workbook attached. */
function eml(): string {
  return [
    "From: Ada Example <ada@example.com>", "To: Bob Example <bob@example.com>", "Subject: Price list",
    "Date: Mon, 20 Nov 2023 10:30:00 +0000", "Message-ID: <prices-1@example.com>", "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="part"', "",
    "--part", "Content-Type: text/plain; charset=utf-8", "", "The price list is attached.",
    "--part", 'Content-Type: application/octet-stream; name="prices.xlsx"',
    'Content-Disposition: attachment; filename="prices.xlsx"', "Content-Transfer-Encoding: base64", "",
    Buffer.from(xlsx()).toString("base64"), "--part--", ""
  ].join("\r\n");
}

async function files(): Promise<{ dir: string; workbook: string; book: string; message: string }> {
  const base = resolve(".omega/docs-examples");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "load-spreadsheets-ebooks-and-email-"));
  const paths = { dir, workbook: join(dir, "prices.xlsx"), book: join(dir, "basics.epub"), message: join(dir, "prices.eml") };
  await writeFile(paths.workbook, xlsx());
  await writeFile(paths.book, epub());
  await writeFile(paths.message, eml());
  return paths;
}

async function example() {
  const { dir, workbook, book, message } = await files();
  try {
    return await main(workbook, book, message);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

if (process.argv.includes("--example")) {
  await example();
} else {
  test("a workbook loads one document per sheet and marks the hidden sheet", async () => {
    const { dir, workbook } = await files();
    try {
      const docs = await loadWorkbook(workbook);
      assert.deepEqual(docs.map((doc) => doc.metadata), [
        { source: workbook, sheet: "Prices", sheetIndex: 1, totalSheets: 2 },
        { source: workbook, sheet: "Drafts", sheetIndex: 2, totalSheets: 2, hidden: true }
      ]);
      assert.equal(docs[0]!.pageContent, "row\tA\tB\n1\tItem\tPrice\n2\tWidget\t10");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a book loads one document per chapter with the book's title and authors", async () => {
    const { dir, book } = await files();
    try {
      const docs = await loadBook(book);
      assert.deepEqual(docs.map((doc) => doc.metadata.chapter), [1, 2]);
      assert.deepEqual(docs[1]!.metadata, { source: book, title: "Shipping Basics", creators: ["Ada Example"], language: "en", chapter: 2, totalChapters: 2, href: "OEBPS/two.xhtml" });
      assert.match(docs[0]!.pageContent, /Wrap every parcel twice\./u);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a message loads its body and the attached workbook as separate documents", async () => {
    const { dir, message } = await files();
    try {
      const docs = await loadMessage(message);
      assert.deepEqual(docs.map(label), ["prices.eml", "prices.eml sheet Prices in prices.xlsx", "prices.eml sheet Drafts in prices.xlsx"]);
      assert.deepEqual(docs[0]!.metadata.attachments, ["prices.xlsx"]);
      assert.equal(docs[0]!.metadata.messageId, "prices-1@example.com");
      assert.equal(docs[1]!.metadata.messageId, "prices-1@example.com");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("check that it works: the command prints one line per document", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const output = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/load-spreadsheets-ebooks-and-email.test.ts", "--example"
    ], { encoding: "utf8", env });
    assert.equal(output, [
      "prices.xlsx sheet Prices: row\tA\tB",
      "prices.xlsx sheet Drafts: row\tA",
      "basics.epub chapter 1: Packing",
      "basics.epub chapter 2: Labels",
      "prices.eml: The price list is attached.",
      "prices.eml sheet Prices in prices.xlsx: row\tA\tB",
      "prices.eml sheet Drafts in prices.xlsx: row\tA",
      ""
    ].join("\n"));
  });
}
