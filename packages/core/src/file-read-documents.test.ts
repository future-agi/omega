import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FILE_READ_MAX_BYTES,
  LocalSandbox,
  registerCorePersonalTools,
  type AgentSpec,
  type JsonObject,
  type ToolExecutionContext
} from "./index.js";
import { docxPackage, paragraph, pptxPackage, textShape } from "./office-package.fixture.js";
import { OFFICE_DOCUMENT_MAX_SOURCE_BYTES } from "./document-text.js";

const agent: AgentSpec = { id: "agent_file_read_documents", name: "Documents", instructions: "Read.", model: "test", sandbox: { mode: "local" } };

class RecordingReadSandbox extends LocalSandbox {
  readonly maxBytesSeen: Array<number | undefined> = [];

  override async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    this.maxBytesSeen.push(maxBytes);
    return super.readFileBytes(filePath, maxBytes);
  }
}

let root: string;
let sandbox: RecordingReadSandbox;
const registry = registerCorePersonalTools();
const context = (): ToolExecutionContext => ({
  runId: "run_file_read_documents",
  traceId: "trace_file_read_documents",
  agent,
  sessionId: "session_file_read_documents",
  sandbox,
  remember: async () => { throw new Error("not used"); },
  learn: async () => undefined
});
const read = async (input: JsonObject): Promise<JsonObject> => {
  const result = await registry.execute("file_read", input, context());
  expect(result.ok).toBe(true);
  return result.content as JsonObject;
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-file-read-documents-"));
  sandbox = new RecordingReadSandbox(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A memo long enough that the default window cuts it. */
function memo(paragraphs: number): Uint8Array {
  return docxPackage({
    deflate: true,
    body: Array.from({ length: paragraphs }, (_, index) =>
      paragraph(`Clause ${index + 1}: the Borrower shall deliver the item numbered ${index + 1} on time.`)
    ).join("")
  });
}

describe("file_read on documents", () => {
  it("says in its description that documents come back as text", () => {
    const description = registry.schemas(["file_read"])[0]!.description;
    expect(description).toContain("a .docx, .pptx, .xlsx or .pdf file comes back as its extracted text");
    expect(description).toContain("Refuses other binary files");
  });

  it("returns a .docx file's text with the text-read shape: lines, totalLines, format", async () => {
    await writeFile(path.join(root, "memo.docx"), memo(3));
    const content = await read({ path: "memo.docx" });
    expect(content).toMatchObject({
      path: "memo.docx",
      format: "DOCX document",
      startLine: 1,
      endLine: 3,
      totalLines: 3,
      truncated: false
    });
    expect(content.content).toBe([1, 2, 3].map((n) => `Clause ${n}: the Borrower shall deliver the item numbered ${n} on time.`).join("\n") + "\n");
    expect(content).not.toHaveProperty("binary");
    expect(content).not.toHaveProperty("nextOffset");
  });

  it("pages a long document with offset and nextOffset, and the pages add up to the whole text", async () => {
    await writeFile(path.join(root, "long.docx"), memo(5_000));
    const whole = await read({ path: "long.docx", limit: 100_000, maxChars: 120_000 });
    expect(whole.truncated).toBe(true);
    const first = await read({ path: "long.docx" });
    expect(first).toMatchObject({ startLine: 1, totalLines: 5_000, truncated: true });
    expect(String(first.notice)).toMatch(/^Showing lines 1-\d+ of 5000 \(the 40000-character window filled\)\. Use offset=\d+ to continue\.$/u);
    const pages: string[] = [String(first.content)];
    let next = first.nextOffset as number | undefined;
    while (next !== undefined) {
      const page = await read({ path: "long.docx", offset: next });
      expect(page.startLine).toBe(next);
      pages.push(String(page.content));
      next = page.nextOffset as number | undefined;
    }
    const expected = Array.from({ length: 5_000 }, (_, index) =>
      `Clause ${index + 1}: the Borrower shall deliver the item numbered ${index + 1} on time.`
    ).join("\n") + "\n";
    expect(pages.join("\n")).toBe(expected);
    const numbered = await read({ path: "long.docx", offset: 4_999, lineNumbers: true });
    expect(numbered.content).toBe(
      "4999: Clause 4999: the Borrower shall deliver the item numbered 4999 on time.\n" +
      "5000: Clause 5000: the Borrower shall deliver the item numbered 5000 on time.\n"
    );
  });

  it("reads a .pptx file's slides as text", async () => {
    await writeFile(path.join(root, "deck.pptx"), pptxPackage([{ shapes: textShape("Pipeline review", "title") }]));
    const content = await read({ path: "deck.pptx" });
    expect(content).toMatchObject({ format: "PPTX presentation", content: "[slide 1 of 1]\n# Pipeline review\n", totalLines: 2 });
  });

  it("wraps a paragraph longer than 10,000 characters and never points the model at the shell", async () => {
    const words = Array.from({ length: 2_500 }, (_, index) => `w${index}`).join(" ");
    await writeFile(path.join(root, "wall.docx"), docxPackage({ body: paragraph(words) }));
    const whole = await read({ path: "wall.docx" });
    const lines = String(whole.content).trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(10_000);
    expect(lines.join(" ")).toBe(words);
    const narrow = await read({ path: "wall.docx", maxChars: 500 });
    expect(narrow.notice).toBe(
      `Line 1 is ${lines[0]!.length} characters — larger than the 500-character window, so it was cut. ` +
      "Pass a larger maxChars (up to 120000) to read all of it."
    );
    expect(String(narrow.notice)).not.toMatch(/shell|sed/u);
  });

  it("loads a Word file over the 960,000-byte text bound, up to the document bound", async () => {
    const withMedia = docxPackage({
      body: paragraph("See the attached scan."),
      extra: [{ name: "word/media/scan.png", data: new Uint8Array(1_500_000).map((_, index) => (index * 7919) % 251) }]
    });
    expect(withMedia.byteLength).toBeGreaterThan(FILE_READ_MAX_BYTES);
    await writeFile(path.join(root, "scanned.docx"), withMedia);
    expect((await read({ path: "scanned.docx" })).content).toBe("See the attached scan.\n");
    expect(sandbox.maxBytesSeen.at(-1)).toBe(OFFICE_DOCUMENT_MAX_SOURCE_BYTES + 1);

    const huge = path.join(root, "huge.docx");
    await writeFile(huge, "PK\u0003\u0004");
    await truncate(huge, OFFICE_DOCUMENT_MAX_SOURCE_BYTES + 1);
    expect(await read({ path: "huge.docx" })).toMatchObject({
      ok: false,
      tooLarge: true,
      maxBytes: OFFICE_DOCUMENT_MAX_SOURCE_BYTES
    });

    const text = path.join(root, "notes.txt");
    await writeFile(text, "x");
    await truncate(text, FILE_READ_MAX_BYTES + 1);
    expect(await read({ path: "notes.txt" })).toMatchObject({ ok: false, tooLarge: true, maxBytes: FILE_READ_MAX_BYTES });
    expect(sandbox.maxBytesSeen.at(-1)).toBe(FILE_READ_MAX_BYTES + 1);
  });

  it("refuses broken, legacy and non-Office files with a reason, never their bytes", async () => {
    const intact = memo(2);
    await writeFile(path.join(root, "cut.docx"), intact.subarray(0, intact.byteLength - 10));
    const cut = await read({ path: "cut.docx" });
    expect(cut).toMatchObject({ ok: false, binary: true, format: "DOCX document" });
    expect(String(cut.error)).toBe(
      `cut.docx is a DOCX document (${intact.byteLength - 10} bytes) whose text could not be extracted: ` +
      "DOCX ZIP end-of-central-directory record was not found."
    );
    expect(cut).not.toHaveProperty("content");

    await writeFile(path.join(root, "legacy.docx"), Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]));
    const legacy = await read({ path: "legacy.docx" });
    expect(legacy).toMatchObject({ ok: false, binary: true, format: "compound document (OLE2) file" });
    expect(String(legacy.error)).toContain("Legacy .doc, .xls and .ppt files, and password-protected Office files, cannot be read");
    // A password-protected workbook is the same container: the legacy reason, not "use extract_spreadsheet".
    await writeFile(path.join(root, "locked.xlsx"), Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]));
    expect(String((await read({ path: "locked.xlsx" })).error)).toContain("save the file as .docx, .xlsx or .pptx without a password");
    // The same container as an Outlook message is not an Office document to re-save.
    await writeFile(path.join(root, "mail.msg"), Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]));
    expect(String((await read({ path: "mail.msg" })).error)).toContain("Use a format-specific read-only tool");

    // An encrypted PDF: the reader's own reason, not page text.
    await writeFile(path.join(root, "sealed.pdf"), "%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[]/Count 0>>\nendobj\ntrailer<</Root 1 0 R/Size 3/Encrypt<</Filter/Standard/V 2/R 3/O(x)/U(y)/P -4>>>>\n%%EOF\n");
    const sealed = await read({ path: "sealed.pdf" });
    expect(sealed).toMatchObject({ ok: false, binary: true, format: "PDF document" });
    expect(String(sealed.error)).toMatch(/^sealed\.pdf is a PDF document \(\d+ bytes\) whose text could not be extracted: This PDF is encrypted\./u);

    await writeFile(path.join(root, "bundle.zip"), intact);
    const bundle = await read({ path: "bundle.zip" });
    expect(bundle).toMatchObject({ ok: false, binary: true, format: "ZIP archive (or jar/docx/xlsx)" });
  });
});
