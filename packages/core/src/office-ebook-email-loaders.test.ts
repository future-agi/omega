import { expect, it, vi } from "vitest";
import { zipPackage } from "./office-package.fixture.js";

const modulePath = "./office-ebook-email-loaders.js";
const api = await import(modulePath).catch(() => ({}));

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** A workbook with a visible sheet (a date cell and a hidden row) and a hidden sheet. */
function workbook(): Uint8Array {
  const sheet = (rows: string) => `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`;
  const cell = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  return zipPackage([
    {
      name: "[Content_Types].xml",
      data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
        <Override PartName="/xl/worksheets/terms.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
        <Override PartName="/xl/worksheets/workings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
        <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
      </Types>`
    },
    { name: "_rels/.rels", data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="r" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    {
      name: "xl/workbook.xml",
      data: `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Terms" sheetId="1" r:id="s1"/><sheet name="Workings" sheetId="2" state="hidden" r:id="s2"/></sheets></workbook>`
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="s1" Type="${REL}/worksheet" Target="worksheets/terms.xml"/><Relationship Id="s2" Type="${REL}/worksheet" Target="worksheets/workings.xml"/><Relationship Id="st" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
    },
    { name: "xl/styles.xml", data: `<styleSheet xmlns="${MAIN}"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>` },
    {
      name: "xl/worksheets/terms.xml",
      data: sheet([
        `<row r="1">${cell("A1", "Term")}${cell("B1", "Value")}</row>`,
        `<row r="2">${cell("A2", "Closing date")}<c r="B2" s="1"><v>45292</v></c></row>`,
        `<row r="4" hidden="1">${cell("A4", "Funded at")}</row>`
      ].join(""))
    },
    { name: "xl/worksheets/workings.xml", data: sheet('<row r="1"><c r="A1"><v>7</v></c></row>') }
  ]);
}

interface EpubOptions { readonly mimetype?: string | null; readonly container?: boolean; readonly third?: string }

/** A three-item EPUB: OEBPS/content.opf with chapters in OEBPS, OEBPS/text and a sibling folder of OEBPS. */
function epub(options: EpubOptions = {}): Uint8Array {
  const page = (heading: string, body: string) => `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${heading}</title></head><body><h1>${heading}</h1><p>${body}</p></body></html>`;
  const entries = [
    ...(options.mimetype === null ? [] : [{ name: "mimetype", data: options.mimetype ?? "application/epub+zip" }]),
    ...(options.container === false ? [] : [{
      name: "META-INF/container.xml",
      data: `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    }]),
    {
      name: "OEBPS/content.opf",
      data: `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>Whale Tales</dc:title><dc:creator>Herman Example</dc:creator><dc:creator>Ada Example</dc:creator><dc:language>en</dc:language></metadata>
        <manifest>
          <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="c2" href="text/ch%202.xhtml#start" media-type="application/xhtml+xml"/>
          <item id="c3" href="${options.third ?? "../shared/ch3.xhtml"}" media-type="application/xhtml+xml"/>
          <item id="css" href="style.css" media-type="text/css"/>
        </manifest>
        <spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3" linear="no"/><itemref idref="css"/></spine></package>`
    },
    { name: "OEBPS/ch1.xhtml", data: page("Chapter One", "Call me Ishmael.") },
    { name: "OEBPS/text/ch 2.xhtml", data: page("Chapter Two", "Some years ago.") },
    { name: "shared/ch3.xhtml", data: page("Chapter Three", "Never mind how long.") }
  ];
  return zipPackage(entries);
}

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64").replace(/(.{60})/gu, "$1\r\n");

const HEADERS = [
  "From: Ada Example <ada@example.com>",
  "To: Bob Example <bob@example.com>, carol@example.com",
  "Cc: Dan Example <dan@example.com>",
  "Subject: Quarterly plan",
  "Date: Mon, 20 Nov 2023 10:30:00 +0000",
  "Message-ID: <plan-1@example.com>",
  "MIME-Version: 1.0"
];

/** A multipart/mixed message: a text body and three attachments (a note, a workbook and an unsupported blob). */
function withAttachments(): Uint8Array {
  return text([
    ...HEADERS,
    'Content-Type: multipart/mixed; boundary="outer"',
    "",
    "preamble",
    "--outer",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "See the attached files.",
    "--outer",
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    base64(text("Remember the budget.")),
    "--outer",
    'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="book.xlsx"',
    'Content-Disposition: attachment; filename="book.xlsx"',
    "Content-Transfer-Encoding: base64",
    "",
    base64(workbook()),
    "--outer",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="blob.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    base64(text("not a document")),
    "--outer--",
    ""
  ].join("\r\n"));
}

const rejection = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (error: unknown) => error);

it("loadXlsx returns one document per sheet with sheet name, index and totalSheets", async () => {
  const docs = await api.loadXlsx(workbook(), { source: "book.xlsx" });
  expect(docs).toEqual([
    { pageContent: "row\tA\tB\n1\tTerm\tValue\n2\tClosing date\t2024-01-01\n4 (hidden)\tFunded at", metadata: { source: "book.xlsx", sheet: "Terms", sheetIndex: 1, totalSheets: 2 } },
    { pageContent: "row\tA\n1\t7", metadata: { source: "book.xlsx", sheet: "Workings", sheetIndex: 2, totalSheets: 2, hidden: true } }
  ]);
});

it("loadXlsx row mode returns one document per stored row with metadata.row", async () => {
  const docs = await api.loadXlsx(workbook(), { mode: "row", source: "book.xlsx" });
  expect(docs.map((doc: { pageContent: string }) => doc.pageContent)).toEqual(["A: Term\nB: Value", "A: Closing date\nB: 2024-01-01", "A: Funded at", "A: 7"]);
  expect(docs[0].metadata).toEqual({ source: "book.xlsx", sheet: "Terms", sheetIndex: 1, totalSheets: 2, row: 1 });
  expect(docs[2].metadata).toMatchObject({ sheet: "Terms", row: 4, hidden: true });
});

it("loadXlsx writes a date-formatted serial as a date and keeps a hidden sheet marked hidden", async () => {
  const docs = await api.loadXlsx(workbook());
  expect(docs[0].pageContent).toContain("2024-01-01");
  expect(docs[0].pageContent).not.toContain("45292");
  expect(docs[0].metadata).not.toHaveProperty("hidden");
  expect(docs[0].metadata).not.toHaveProperty("source");
  expect(docs[1].metadata).toMatchObject({ sheet: "Workings", hidden: true });
});

it("loadEpub returns one document per spine chapter in reading order with book metadata", async () => {
  const docs = await api.loadEpub(epub(), { source: "whale.epub" });
  expect(docs).toHaveLength(3);
  expect(docs.map((doc: { metadata: { chapter: number } }) => doc.metadata.chapter)).toEqual([1, 2, 3]);
  expect(docs[0].pageContent).toContain("Chapter One");
  expect(docs[0].pageContent).toContain("Call me Ishmael.");
  expect(docs[0].metadata).toEqual({ source: "whale.epub", title: "Whale Tales", creators: ["Herman Example", "Ada Example"], language: "en", chapter: 1, totalChapters: 3, href: "OEBPS/ch1.xhtml" });
  expect(docs[2].metadata).toMatchObject({ chapter: 3, nonLinear: true });
});

it("loadEpub chapter text leaves out the XML declaration an XHTML chapter starts with", async () => {
  const docs = await api.loadEpub(epub());
  for (const doc of docs) expect(doc.pageContent).not.toContain("<?xml");
  expect(docs[0].pageContent.startsWith("Chapter One")).toBe(true);
});

it("loadEpub single mode joins the chapters into one document", async () => {
  const docs = await api.loadEpub(epub(), { mode: "single" });
  expect(docs).toHaveLength(1);
  expect(docs[0].pageContent).toMatch(/Ishmael\.\n\n[\s\S]*Chapter Two[\s\S]*Some years ago\.\n\n[\s\S]*Never mind/u);
  expect(docs[0].metadata).toMatchObject({ title: "Whale Tales", totalChapters: 3 });
});

it("loadEpub resolves percent-encoded and parent-relative hrefs against the package document", async () => {
  const docs = await api.loadEpub(epub());
  expect(docs[1].metadata.href).toBe("OEBPS/text/ch 2.xhtml");
  expect(docs[1].pageContent).toContain("Some years ago.");
  expect(docs[2].metadata.href).toBe("shared/ch3.xhtml");
  expect(docs[2].pageContent).toContain("Never mind how long.");
});

it("loadEpub refuses a missing mimetype or container and an href above the package root as unreadable", async () => {
  for (const bytes of [epub({ mimetype: null }), epub({ mimetype: "text/plain" }), epub({ container: false }), epub({ third: "../../../outside.xhtml" })]) {
    expect(await rejection(api.loadEpub(bytes))).toMatchObject({ code: "unreadable", format: "epub" });
  }
});

it("loadEmail reads subject, from, to, cc, date and message id into metadata", async () => {
  const docs = await api.loadEmail(text([...HEADERS, "Content-Type: text/plain; charset=utf-8", "", "Hello team.", ""].join("\r\n")), { source: "plan.eml" });
  expect(docs).toEqual([{
    pageContent: "Hello team.",
    metadata: {
      source: "plan.eml", subject: "Quarterly plan", from: "Ada Example <ada@example.com>",
      to: ["Bob Example <bob@example.com>", "carol@example.com"], cc: ["Dan Example <dan@example.com>"],
      date: "2023-11-20T10:30:00.000Z", messageId: "plan-1@example.com", attachments: []
    }
  }]);
});

it("loadEmail decodes encoded-word headers, quoted-printable and base64 bodies", async () => {
  const quoted = await api.loadEmail(text([
    "From: =?ISO-8859-1?Q?Andr=E9?= <andre@example.com>", "Subject: =?UTF-8?B?Q2Fmw6k=?= =?UTF-8?Q?_menu?=",
    "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", "Caf=C3=A9 au lait, soft=\r\nbreak.", ""
  ].join("\r\n")));
  expect(quoted[0].metadata).toMatchObject({ from: "André <andre@example.com>", subject: "Café menu" });
  expect(quoted[0].pageContent).toBe("Café au lait, softbreak.");
  const encoded = await api.loadEmail(text([
    "Subject: Latin", "Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: base64", "", Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString("base64"), ""
  ].join("\n")));
  expect(encoded[0].pageContent).toBe("café");
});

it("loadEmail prefers text/plain in multipart/alternative and falls back to the html part's text", async () => {
  const alternative = (parts: string[]) => text([
    "Subject: Alt", 'Content-Type: multipart/alternative; boundary="b1"', "", ...parts.flatMap((part) => ["--b1", part]), "--b1--", ""
  ].join("\r\n"));
  const plain = "Content-Type: text/plain\r\n\r\nPlain version.";
  const html = "Content-Type: text/html\r\n\r\n<html><body><h1>Heading</h1><p>Html version.</p></body></html>";
  expect((await api.loadEmail(alternative([plain, html])))[0].pageContent).toBe("Plain version.");
  const fallback = await api.loadEmail(alternative([html]));
  expect(fallback[0].pageContent).toContain("Html version.");
  expect(fallback[0].pageContent).not.toContain("<p>");
});

it("loadEmail loads attachments as their own documents by default and attachments false lists them only", async () => {
  const docs = await api.loadEmail(withAttachments(), { source: "plan.eml" });
  expect(docs.map((doc: { pageContent: string }) => doc.pageContent.split("\n")[0])).toEqual(["See the attached files.", "Remember the budget.", "row\tA\tB", "row\tA"]);
  expect(docs[0].metadata).toMatchObject({ attachments: ["notes.txt", "book.xlsx", "blob.bin"], attachmentsSkipped: 1 });
  expect(docs[1].metadata).toMatchObject({ attachment: "notes.txt", contentType: "text/plain", messageId: "plan-1@example.com" });
  expect(docs[2].metadata).toMatchObject({ attachment: "book.xlsx", sheet: "Terms", sheetIndex: 1, totalSheets: 2, messageId: "plan-1@example.com" });
  const listed = await api.loadEmail(withAttachments(), { attachments: false });
  expect(listed).toHaveLength(1);
  expect(listed[0].metadata.attachments).toEqual(["notes.txt", "book.xlsx", "blob.bin"]);
  expect(listed[0].metadata).not.toHaveProperty("attachmentsSkipped");
});

it("loadEmail stops at maxAttachments and counts the rest in attachmentsSkipped", async () => {
  const docs = await api.loadEmail(withAttachments(), { maxAttachments: 1 });
  expect(docs).toHaveLength(2);
  expect(docs[1].metadata.attachment).toBe("notes.txt");
  expect(docs[0].metadata).toMatchObject({ attachments: ["notes.txt", "book.xlsx", "blob.bin"], attachmentsSkipped: 2 });
});

it("a non-boolean attachments, an unknown mode or an out-of-range limit throws TypeError", async () => {
  const email = text("Subject: x\r\n\r\nbody");
  const cases: Array<[Promise<unknown>, RegExp]> = [
    [api.loadEmail(email, { attachments: "yes" }), /attachments/u],
    [api.loadEmail(email, { maxAttachments: 0 }), /maxAttachments/u],
    [api.loadEmail(email, { maxAttachments: 101 }), /maxAttachments/u],
    [api.loadEmail(email, { maxBytes: -1 }), /maxBytes/u],
    [api.loadXlsx(workbook(), { mode: "tabs" }), /mode/u],
    [api.loadEpub(epub(), { mode: "all" }), /mode/u],
    [api.loadEpub(epub(), { maxChars: 1.5 }), /maxChars/u]
  ];
  for (const [promise, message] of cases) {
    const error = await rejection(promise);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toMatch(message);
  }
});

it("inputs over maxBytes or maxChars fail with too_large", async () => {
  expect(await rejection(api.loadXlsx(workbook(), { maxBytes: 100 }))).toMatchObject({ code: "too_large", format: "xlsx" });
  expect(await rejection(api.loadEpub(epub(), { maxBytes: 100 }))).toMatchObject({ code: "too_large", format: "epub" });
  expect(await rejection(api.loadEmail(withAttachments(), { maxBytes: 100 }))).toMatchObject({ code: "too_large", format: "eml" });
  expect(await rejection(api.loadXlsx(workbook(), { maxChars: 10 }))).toMatchObject({ code: "too_large", format: "xlsx" });
  expect(await rejection(api.loadEpub(epub(), { maxChars: 10 }))).toMatchObject({ code: "too_large", format: "epub" });
  expect(await rejection(api.loadEmail(text("Subject: x\r\n\r\n" + "word ".repeat(100)), { maxChars: 10 }))).toMatchObject({ code: "too_large", format: "eml" });
  expect(await rejection(api.loadEmail(text("Subject: x\r\n" + `X-Long: ${"a".repeat(70_000)}\r\n\r\nbody`)))).toMatchObject({ code: "too_large", format: "eml" });
});

it("errors carry only code and format, never document text, names or headers", async () => {
  const secret = "ZEBRA-SECRET-TEXT";
  const failures = [
    await rejection(api.loadXlsx(text(secret))),
    await rejection(api.loadEpub(text(secret))),
    await rejection(api.loadEmail(text(secret))),
    await rejection(api.loadEpub(epub({ mimetype: secret })))
  ];
  expect(failures.map((error) => (error as { code: string }).code)).toEqual(["unreadable", "unreadable", "unreadable", "unreadable"]);
  expect(failures.map((error) => (error as { format: string }).format)).toEqual(["xlsx", "epub", "eml", "epub"]);
  for (const error of failures) {
    expect(error).toBeInstanceOf(api.FileFormatLoaderError);
    expect((error as Error).message).not.toContain(secret);
    expect(Object.keys(error as object).sort()).toEqual(["code", "format"]);
  }
});

it("ignores options inherited from an Object.create base", async () => {
  const inherited = Object.create({ mode: "row", attachments: false, maxAttachments: 1, maxBytes: 1, maxChars: 1, source: "inherited" });
  const sheets = await api.loadXlsx(workbook(), inherited);
  expect(sheets).toHaveLength(2);
  expect(sheets[0].metadata).not.toHaveProperty("source");
  expect(await api.loadEpub(epub(), inherited)).toHaveLength(3);
  const docs = await api.loadEmail(withAttachments(), inherited);
  expect(docs.length).toBeGreaterThan(2);
  expect(docs[0].metadata).not.toHaveProperty("source");
});

it("loadEpub numbers chapters by spine position when an empty cover is skipped", async () => {
  const page = (heading: string, body: string) => `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${heading}</title></head><body><h1>${heading}</h1><p>${body}</p></body></html>`;
  const bytes = zipPackage([
    { name: "mimetype", data: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      data: `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    },
    {
      name: "content.opf",
      data: `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Covered</dc:title></metadata>
        <manifest><item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest>
        <spine><itemref idref="cover"/><itemref idref="a"/><itemref idref="b"/></spine></package>`
    },
    { name: "cover.xhtml", data: `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cover</title></head><body></body></html>` },
    { name: "a.xhtml", data: page("Chapter One", "First words.") },
    { name: "b.xhtml", data: page("Chapter Two", "Last words.") }
  ]);
  const docs = await api.loadEpub(bytes);
  expect(docs.map((doc: { metadata: { chapter: number } }) => doc.metadata.chapter)).toEqual([2, 3]);
  expect(docs.map((doc: { metadata: { totalChapters: number } }) => doc.metadata.totalChapters)).toEqual([3, 3]);
});

it("loadEmail turns an html body the html loader refuses into an eml FileFormatLoaderError", async () => {
  vi.resetModules();
  vi.doMock("./document-loaders.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("./document-loaders.js")>();
    return { ...original, loadHtml: () => { throw new original.DocumentLoaderError("unreadable", "html"); } };
  });
  try {
    const fresh = await import(modulePath);
    const message = text(["Subject: Alt", 'Content-Type: multipart/alternative; boundary="b1"', "", "--b1", "Content-Type: text/html", "", "<p>Html only.</p>", "--b1--", ""].join("\r\n"));
    const error = await rejection(fresh.loadEmail(message));
    expect(error).toBeInstanceOf(fresh.FileFormatLoaderError);
    expect(error).toMatchObject({ code: "unreadable", format: "eml" });
  } finally {
    vi.doUnmock("./document-loaders.js");
    vi.resetModules();
  }
});

it("loadEmail gives an html attachment the message source", async () => {
  const message = text([
    "Subject: Page", 'Content-Type: multipart/mixed; boundary="m"', "", "--m", "Content-Type: text/plain", "", "Body.",
    "--m", 'Content-Type: text/html; name="page.html"', 'Content-Disposition: attachment; filename="page.html"', "",
    "<html><body><p>Attached page.</p></body></html>", "--m--", ""
  ].join("\r\n"));
  const docs = await api.loadEmail(message, { source: "page.eml" });
  expect(docs[1].metadata).toMatchObject({ source: "page.eml", attachment: "page.html", contentType: "text/html" });
});

it("loadEmail numbers unnamed attachments across multipart/alternative parts", async () => {
  const message = text([
    "Subject: Pictures", 'Content-Type: multipart/alternative; boundary="a"', "",
    "--a", "Content-Type: text/plain", "", "Plain.",
    "--a", "Content-Type: image/png", "", "png-one",
    "--a", "Content-Type: image/png", "", "png-two", "--a--", ""
  ].join("\r\n"));
  const docs = await api.loadEmail(message, { attachments: false });
  expect(docs[0].metadata.attachments).toEqual(["attachment-1", "attachment-2"]);
});

it("loadEmail rejects a non-boolean attachments with a fixed TypeError message", async () => {
  for (const value of ["yes", 1, null]) {
    const error = await rejection(api.loadEmail(text("Subject: x\r\n\r\nbody"), { attachments: value }));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("loadEmail: attachments must be true or false.");
  }
});
