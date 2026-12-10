import { expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { resolve } from "node:path";
const modulePath = "./document-loaders.js";
const api = await import(modulePath).catch(() => ({}));
it("CSV quotes selections and zero based rows", () => {
  expect(api.parseCsvDocuments('name,note\r\na,"x,\n""y"""\r\n', { source: "s", contentColumns: ["note"], metadataColumns: ["name"] })).toEqual([{ pageContent: 'note: x,\n"y"', metadata: { source: "s", row: 0, name: "a" } }]);
});
it("CSV accepts an unquoted empty header", () => {
  expect(api.parseCsvDocuments(',name\r\n0,Ada\r\n')).toEqual([{ pageContent: ': 0\nname: Ada', metadata: { row: 0 } }]);
});
it("CSV accepts a quoted empty header", () => {
  expect(api.parseCsvDocuments('"",name\r\n0,Ada\r\n')).toEqual([{ pageContent: ': 0\nname: Ada', metadata: { row: 0 } }]);
});
it("CSV still rejects duplicate empty headers", () => {
  for (const text of [',\r\n0,Ada\r\n', '"",""\r\n0,Ada\r\n']) expect(() => api.parseCsvDocuments(text)).toThrow(/unique/i);
});
it("CSV rejects malformed and ragged records", () => {
  expect(api.parseCsvDocuments("a\n")).toEqual([]);
  expect(api.parseCsvDocuments("")).toEqual([]);
  for (const text of ['a,a\n1,2', 'a\n"bad', 'a\nx"', 'a\n"x"z']) expect(() => api.parseCsvDocuments(text)).toThrow();
  expect(() => api.parseCsvDocuments("a,b\nx")).toThrow(/row/i);
  expect(() => api.parseCsvDocuments("a\nx", { delimiter: "xx" })).toThrow();
});
it("JSON pointers arrays lines and own content fields", () => {
  expect(api.parseJsonDocuments('{"a/b":{"~":[{"x":"ok"}]}}', { pointer: "/a~1b/~0", contentKey: "x" })).toEqual([{ pageContent: "ok", metadata: { seq: 0 } }]);
  expect(api.parseJsonDocuments('1\n\n2', { jsonLines: true }).map((d: { metadata: unknown }) => d.metadata)).toEqual([{ seq: 0 }, { seq: 1 }]);
  expect(api.parseJsonDocuments('{}', { contentKey: "toString" })[0].pageContent).toBe('{}');
  for (const pointer of ['bad', '/~2', '/01', '/-', '/2']) expect(() => api.parseJsonDocuments('[1]', { pointer })).toThrow();
});
it("Markdown hierarchy fences and repeated contexts", () => {
  const docs = api.splitMarkdownByHeaders('# A\none\n\n```\n## fake\n```\n## B\ntwo\n# C\nthree', { headers: [['#', 'h1'], ['##', 'h2']] });
  expect(docs.map((d: { metadata: unknown }) => d.metadata)).toEqual([{ h1: 'A' }, { h1: 'A', h2: 'B' }, { h1: 'C' }]);
  expect(docs[0].pageContent).toContain('```\n## fake\n```');
  expect(api.splitMarkdownByHeaders('# A\nx\n# A\ny', { headers: [['#', 'h1']] })).toHaveLength(1);
  expect(api.splitMarkdownByHeaders('~~~\n# code\n~~~', { headers: [['#', 'h1']] })[0].metadata).toEqual({});
});
it("inherited options ignored and invalid options rejected", () => {
  expect(api.parseJsonDocuments('[1]', Object.create({ pointer: '/missing', jsonLines: true }))).toHaveLength(1);
  expect(api.parseCsvDocuments('a\nx', Object.create({ delimiter: ';' }))[0].pageContent).toBe('a: x');
  expect(() => api.splitMarkdownByHeaders('x', { headers: [['bad', 'h']] })).toThrow();
  expect(() => api.parseJsonDocuments('1', { jsonLines: 'yes' })).toThrow();
});
for (const target of ['contentColumns', 'metadataColumns', 'headers', 'tuple'] as const) {
  for (const inherited of ['value', 'getter', 'sparse'] as const) {
    it(`rejects ${inherited} indexed ${target} without prototype reads`, () => {
      const array: unknown[] = target === 'tuple' ? [, 'h1'] : new Array(1);
      const original = Object.getPrototypeOf(array);
      const prototype = Object.create(original);
      let reads = 0;
      if (inherited !== 'sparse') Object.defineProperty(prototype, '0', inherited === 'getter'
        ? { get() { reads++; throw new Error('prototype getter invoked'); }, configurable: true }
        : { value: target === 'headers' ? ['#', 'h1'] : target === 'tuple' ? '#' : 'a', configurable: true });
      Object.setPrototypeOf(array, prototype);
      let error: unknown;
      try {
        if (target === 'headers' || target === 'tuple') api.splitMarkdownByHeaders('# title\nbody', { headers: target === 'tuple' ? [array] : array });
        else api.parseCsvDocuments('a\nx', { [target]: array });
      } catch (caught) { error = caught; }
      finally { Object.setPrototypeOf(array, original); }
      expect(reads).toBe(0);
      expect(error).toBeInstanceOf(Error);
    });
  }
}
it('Markdown empty closing heading preserves literal hashes elsewhere', () => {
  expect(api.splitMarkdownByHeaders('# ###\nbody', { headers: [['#', 'h1']] })).toEqual([{ pageContent: 'body', metadata: { h1: '' } }]);
  for (const title of ['title###', '### literal', 'C#']) {
    expect(api.splitMarkdownByHeaders(`# ${title}\nbody`, { headers: [['#', 'h1']] })[0].metadata).toEqual({ h1: title });
  }
});
it('dispatch preserves nonenumerable own parser options and source overrides', async () => {
  const base = resolve('../../.omega/document-loaders');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(`${base}/options-`);
  try {
    for (const [extension, text, parser, values] of [
      ['json', '{"items":[{"text":"selected"}]}', api.parseJsonDocuments, { pointer: '/items', contentKey: 'text' }],
      ['csv', 'a;b\nx;y', api.parseCsvDocuments, { delimiter: ';', contentColumns: ['b'], metadataColumns: ['a'] }],
    ] as const) {
      const path = `${dir}/x.${extension}`;
      await writeFile(path, text);
      for (const source of [path, 'override']) {
        const options = Object.create(null);
        for (const [key, value] of Object.entries({ ...values, source })) Object.defineProperty(options, key, { get: () => value });
        expect(await api.loadDocuments(path, options)).toEqual(parser(text, options));
        Object.defineProperty(options, 'unsupported', { enumerable: true, get() { throw new Error('unsupported option read'); } });
        expect(await api.loadDocuments(path, options)).toEqual(parser(text, options));
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
for (const extension of ['txt', 'md'] as const) {
  it(`.${extension} dispatch respects source override and preserves default source`, async () => {
    const base = resolve('../../.omega/document-loaders');
    await mkdir(base, { recursive: true });
    const dir = await mkdtemp(`${base}/source-`);
    try {
      const path = `${dir}/x.${extension}`;
      const text = extension === 'md' ? '# hello' : 'hello';
      await writeFile(path, text);
      expect(await api.loadDocuments(path)).toEqual([{ pageContent: text, metadata: { source: path } }]);
      expect(await api.loadDocuments(path, { source: 'logical-source' })).toEqual([{ pageContent: text, metadata: { source: 'logical-source' } }]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
it("bounded file loaders dispatch and reject nonregular paths", async () => {
  const base = resolve('../../.omega/document-loaders');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(`${base}/fixture-`);
  try {
    for (const [ext, text, count] of [['txt', 'hello', 1], ['md', '# hello', 1], ['csv', 'a\nx', 1], ['json', '[1,2]', 2], ['jsonl', '1\n2', 2]] as const) {
      const path = `${dir}/x.${ext}`;
      await writeFile(path, text);
      expect(await api.loadDocuments(path)).toHaveLength(count);
    }
    expect((await api.loadTextFile(`${dir}/x.txt`, { maxBytes: 5 }))[0].pageContent).toBe('hello');
    await expect(api.loadTextFile(`${dir}/x.txt`, { maxBytes: 4 })).rejects.toThrow(/maxBytes|limit/i);
    await expect(api.loadTextFile(dir)).rejects.toThrow();
    await symlink(`${dir}/x.txt`, `${dir}/link.txt`);
    await expect(api.loadTextFile(`${dir}/link.txt`)).rejects.toThrow();
    await expect(api.loadDocuments(`${dir}/x.exe`)).rejects.toThrow(/extension/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// PDF, HTML, web page, DOCX and PPTX loaders. Fixtures are built in the test (no network, no binary files).
import { docxPackage, paragraph, pptxPackage, textShape } from "./office-package.fixture.js";

/** A minimal text PDF, one uncompressed content stream per page; an empty string is an image-only page. */
function buildPdf(pages: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  const fontRef = 3 + pages.length * 2;
  objects.push("<</Type/Catalog/Pages 2 0 R>>");
  objects.push(`<</Type/Pages/Kids[${kids}]/Count ${pages.length}/Resources<</Font<</F1 ${fontRef} 0 R>>>>>>`);
  pages.forEach((text, index) => {
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${4 + index * 2} 0 R>>`);
    const stream = text === "" ? "q Q" : `BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/g, "\\$1")}) Tj ET`;
    objects.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => { pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
const ARTICLE_HTML = `<!doctype html><html><head><title>Kestrel returns policy</title></head><body>
<nav><a href="/">Home</a> <a href="/about">About us</a> <a href="/contact">Contact the team</a></nav>
<main><h1>Returns</h1><p>Refunds are issued within fourteen days of a return being received at the warehouse.</p>
<p>Opened items can be returned if they are unused and in the original packaging.</p></main>
<footer>Copyright Kestrel Logistics. All rights reserved. Privacy policy and cookie settings.</footer></body></html>`;
const SECRET = "PAYLOAD-SECRET-7731";
const page = (title: string, body: string, links: string[] = []) => `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>`
  + `<p>${body} This paragraph is long enough to count as content.</p>${links.map((href) => `<a href="${href}">${href}</a>`).join(" ")}</main></body></html>`;
/** A fake fetch over a fixed site map; unknown URLs are 404 and every request is recorded. */
function fakeFetch(site: Record<string, string | { status?: number; type?: string; body: string }>) {
  const requests: string[] = [];
  const fetch = async (input: string, init?: { signal?: AbortSignal }) => {
    requests.push(input);
    if (init?.signal?.aborted) throw new Error("aborted");
    const entry = Object.hasOwn(site, input) ? site[input]! : { status: 404, body: "missing" };
    const { status = 200, type = "text/html; charset=utf-8", body } = typeof entry === "string" ? { body: entry } : entry;
    return new Response(body, { status, headers: { "content-type": type } });
  };
  return { fetch, requests };
}
async function fixtureDir() {
  const base = resolve('../../.omega/document-loaders');
  await mkdir(base, { recursive: true });
  return mkdtemp(`${base}/binary-`);
}
async function rejection(promise: Promise<unknown>): Promise<{ name?: string; code?: string; message: string }> {
  try { await promise; } catch (error) { return error as { name?: string; code?: string; message: string }; }
  throw new Error("expected a rejection");
}

it("loadPdf returns one document per page with page, totalPages and source", async () => {
  const docs = await api.loadPdf(buildPdf(["Kestrel Logistics quarterly report", "", "Revenue grew by twelve percent"]), { source: "report.pdf" });
  expect(docs).toEqual([
    { pageContent: "Kestrel Logistics quarterly report", metadata: { source: "report.pdf", page: 1, totalPages: 3 } },
    { pageContent: "Revenue grew by twelve percent", metadata: { source: "report.pdf", page: 3, totalPages: 3 } }
  ]);
});
it("loadPdf reads a path and bounds input bytes and output characters", async () => {
  const dir = await fixtureDir();
  try {
    const path = `${dir}/report.pdf`, bytes = buildPdf(["Kestrel Logistics quarterly report"]);
    await writeFile(path, bytes);
    expect(await api.loadPdf(path)).toEqual([{ pageContent: "Kestrel Logistics quarterly report", metadata: { source: path, page: 1, totalPages: 1 } }]);
    expect(await rejection(api.loadPdf(path, { maxBytes: bytes.length - 1 }))).toMatchObject({ name: "DocumentLoaderError", code: "too_large" });
    expect(await rejection(api.loadPdf(bytes, { maxBytes: bytes.length - 1 }))).toMatchObject({ name: "DocumentLoaderError", code: "too_large" });
    expect(await rejection(api.loadPdf(bytes, { maxChars: 10 }))).toMatchObject({ name: "DocumentLoaderError", code: "too_large" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
it("loadHtml keeps the main text, drops navigation and footer, and records title and source", () => {
  const [doc, ...rest] = api.loadHtml(ARTICLE_HTML, { url: "https://example.com/returns" });
  expect(rest).toEqual([]);
  expect(doc.metadata).toEqual({ source: "https://example.com/returns", title: "Kestrel returns policy" });
  expect(doc.pageContent).toContain("Refunds are issued within fourteen days");
  expect(doc.pageContent).toContain("Opened items can be returned");
  expect(doc.pageContent).not.toMatch(/About us|Copyright|cookie/u);
  expect(() => api.loadHtml(ARTICLE_HTML, { maxChars: 20 })).toThrow(expect.objectContaining({ name: "DocumentLoaderError", code: "too_large" }));
});
it("loadWebPage loads through an injected fetch, with http(s) only, a byte cap and a timeout", async () => {
  const { fetch, requests } = fakeFetch({ "https://example.com/returns": ARTICLE_HTML, "https://example.com/big": "x".repeat(5000),
    "https://example.com/gone": { status: 404, body: SECRET }, "https://example.com/file.pdf": { type: "application/pdf", body: SECRET } });
  const [doc] = await api.loadWebPage("https://example.com/returns", { fetch });
  expect(doc.metadata).toEqual({ source: "https://example.com/returns", title: "Kestrel returns policy" });
  expect(doc.pageContent).toContain("Refunds are issued");
  expect(requests).toEqual(["https://example.com/returns"]);
  for (const url of ["file:///etc/passwd", "ftp://example.com/x", "not a url"]) {
    expect(await rejection(api.loadWebPage(url, { fetch }))).toMatchObject({ name: "DocumentLoaderError", code: "unsupported_url" });
  }
  expect(requests).toHaveLength(1);
  expect(await rejection(api.loadWebPage("https://example.com/big", { fetch, maxBytes: 1000 }))).toMatchObject({ code: "too_large" });
  const gone = await rejection(api.loadWebPage("https://example.com/gone", { fetch }));
  expect(gone).toMatchObject({ code: "fetch_failed" });
  expect(gone.message).not.toContain(SECRET);
  expect(await rejection(api.loadWebPage("https://example.com/file.pdf", { fetch }))).toMatchObject({ code: "unsupported_content" });
  const hanging = (_url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });
  expect(await rejection(api.loadWebPage("https://example.com/slow", { fetch: hanging, timeoutMs: 20 }))).toMatchObject({ code: "timeout" });
});
it("loadWebPages loads several URLs in order", async () => {
  const { fetch } = fakeFetch({ "https://example.com/a": page("Alpha", "First page."), "https://example.com/b": page("Beta", "Second page.") });
  const docs = await api.loadWebPages(["https://example.com/a", "https://example.com/b"], { fetch });
  expect(docs.map((doc: { metadata: { title: string } }) => doc.metadata.title)).toEqual(["Alpha", "Beta"]);
});
it("crawlWebSite follows same-origin links up to maxPages and maxDepth", async () => {
  const { fetch, requests } = fakeFetch({
    "https://example.com/": page("Home", "Start here.", ["/a", "/b", "https://other.example.org/x"]),
    "https://example.com/a": page("Alpha", "First page.", ["/c"]),
    "https://example.com/b": page("Beta", "Second page."),
    "https://example.com/c": page("Gamma", "Third page."),
    "https://other.example.org/x": page("Elsewhere", "Another site.")
  });
  const docs = await api.crawlWebSite("https://example.com/", { fetch, maxPages: 3, delayMs: 0 });
  expect(docs.map((doc: { metadata: unknown }) => doc.metadata)).toEqual([
    { source: "https://example.com/", title: "Home", depth: 0 },
    { source: "https://example.com/a", title: "Alpha", depth: 1 },
    { source: "https://example.com/b", title: "Beta", depth: 1 }
  ]);
  expect(requests).not.toContain("https://other.example.org/x");
  const shallow = await api.crawlWebSite("https://example.com/", { fetch, maxPages: 10, maxDepth: 0, delayMs: 0 });
  expect(shallow).toHaveLength(1);
  expect(await rejection(api.crawlWebSite("file:///tmp/x", { fetch }))).toMatchObject({ code: "unsupported_url" });
});
it("loadDocx returns the document text", async () => {
  const bytes = docxPackage({ body: paragraph("Kestrel Logistics contract") + paragraph("Payment is due within thirty days.") });
  const [doc, ...rest] = await api.loadDocx(bytes, { source: "contract.docx" });
  expect(rest).toEqual([]);
  expect(doc.metadata).toEqual({ source: "contract.docx" });
  expect(doc.pageContent).toBe("Kestrel Logistics contract\nPayment is due within thirty days.");
});
it("loadPptx returns one document per slide, in presentation order, with its notes", async () => {
  const bytes = pptxPackage([
    { shapes: textShape("Quarterly review", "title") + textShape(["Revenue up", "Costs down"]), notes: textShape("Mention the new depot", "body") },
    { shapes: textShape("Next steps", "title"), hidden: true }
  ]);
  const docs = await api.loadPptx(bytes, { source: "deck.pptx" });
  expect(docs.map((doc: { metadata: unknown }) => doc.metadata)).toEqual([
    { source: "deck.pptx", slide: 1, totalSlides: 2 },
    { source: "deck.pptx", slide: 2, totalSlides: 2, hidden: true }
  ]);
  expect(docs[0].pageContent).toContain("Quarterly review");
  expect(docs[0].pageContent).toContain("Costs down");
  expect(docs[0].pageContent).toContain("Mention the new depot");
  expect(docs[1].pageContent).toContain("Next steps");
  expect(docs[1].pageContent).not.toContain("Revenue up");
});
it("loadDocuments dispatches .pdf, .html, .htm, .docx and .pptx by extension", async () => {
  const dir = await fixtureDir();
  try {
    await writeFile(`${dir}/r.pdf`, buildPdf(["Kestrel Logistics quarterly report"]));
    await writeFile(`${dir}/p.html`, ARTICLE_HTML);
    await writeFile(`${dir}/p.htm`, ARTICLE_HTML);
    await writeFile(`${dir}/c.docx`, docxPackage({ body: paragraph("Kestrel Logistics contract") }));
    await writeFile(`${dir}/d.pptx`, pptxPackage([{ shapes: textShape("One") }, { shapes: textShape("Two") }]));
    expect((await api.loadDocuments(`${dir}/r.pdf`))[0].metadata).toEqual({ source: `${dir}/r.pdf`, page: 1, totalPages: 1 });
    for (const name of ["p.html", "p.htm"]) {
      const [doc] = await api.loadDocuments(`${dir}/${name}`);
      expect(doc.metadata).toEqual({ source: `${dir}/${name}`, title: "Kestrel returns policy" });
    }
    expect((await api.loadDocuments(`${dir}/c.docx`, { source: "logical" }))[0]).toEqual({ pageContent: "Kestrel Logistics contract", metadata: { source: "logical" } });
    expect(await api.loadDocuments(`${dir}/d.pptx`)).toHaveLength(2);
    await expect(api.loadDocuments(`${dir}/r.pdf`, { maxBytes: 10 })).rejects.toMatchObject({ code: "too_large" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
it("corrupt PDF, DOCX and PPTX input throws a typed error that carries no payload", async () => {
  const garbage = new TextEncoder().encode(`%PDF-1.4\n${SECRET} not a page tree\n%%EOF\n`);
  const zipGarbage = new TextEncoder().encode(`PK\u0003\u0004${SECRET}`);
  for (const [load, bytes] of [[api.loadPdf, garbage], [api.loadDocx, zipGarbage], [api.loadPptx, zipGarbage],
    [api.loadDocx, pptxPackage([{ shapes: textShape(SECRET) }])], [api.loadPptx, docxPackage({ body: paragraph(SECRET) })]] as const) {
    const error = await rejection(load(bytes, { source: "upload" }));
    expect(error).toMatchObject({ name: "DocumentLoaderError", code: "unreadable" });
    expect(error.message).not.toContain(SECRET);
  }
  expect(api.DocumentLoaderError).toBeTypeOf("function");
});
it("loadWebPage times out a transport or a body stream that ignores the abort signal", async () => {
  const never = () => new Promise<Response>(() => {});
  expect(await rejection(api.loadWebPage("https://example.com/a", { fetch: never, timeoutMs: 30 }))).toMatchObject({ code: "timeout" });
  const stalled = async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("<html>")); } }),
    { headers: { "content-type": "text/html" } });
  expect(await rejection(api.loadWebPage("https://example.com/a", { fetch: stalled, timeoutMs: 30 }))).toMatchObject({ code: "timeout" });
});
it("crawlWebSite skips a page that redirects off its scope, and a page over maxChars, and caps Crawl-delay", async () => {
  const site: Record<string, { url: string; body: string; type?: string }> = {
    "https://example.com/": { url: "https://example.com/", body: page("Home", "Start here.", ["/go", "/big", "/b"]) },
    "https://example.com/go": { url: "http://169.254.169.254/latest/meta-data", body: page("Metadata", "Internal address.") },
    "https://example.com/big": { url: "https://example.com/big", body: page("Big", "x".repeat(5000)) },
    "https://example.com/b": { url: "https://example.com/b", body: page("Beta", "Second page.") },
    "https://example.com/robots.txt": { url: "https://example.com/robots.txt", body: "User-agent: *\nCrawl-delay: 1000000\n", type: "text/plain" }
  };
  const fetch = async (input: string) => {
    const entry = Object.hasOwn(site, input) ? site[input]! : undefined;
    if (entry === undefined) return new Response("missing", { status: 404 });
    const response = new Response(entry.body, { headers: { "content-type": entry.type ?? "text/html" } });
    Object.defineProperty(response, "url", { value: entry.url });
    return response;
  };
  const docs = await api.crawlWebSite("https://example.com/", { fetch, maxChars: 1000, maxDelayMs: 1 });
  expect(docs.map((doc: { metadata: { source: string } }) => doc.metadata.source)).toEqual(["https://example.com/", "https://example.com/b"]);
});
it("loadPptx keeps slide text that looks like a slide heading on its own slide, and refuses a deck with no slides", async () => {
  const bytes = pptxPackage([{ shapes: textShape(["Intro", "[slide 2 of 2]", "Still slide one"]) }, { shapes: textShape("Real second slide") }]);
  const docs = await api.loadPptx(bytes);
  expect(docs.map((doc: { pageContent: string; metadata: { slide: number } }) => [doc.metadata.slide, doc.pageContent])).toEqual([
    [1, "Intro\n[slide 2 of 2]\nStill slide one"], [2, "Real second slide"]
  ]);
  expect(await rejection(api.loadPptx(pptxPackage([])))).toMatchObject({ name: "DocumentLoaderError", code: "empty" });
});
it("loadDocuments refuses an .html file over maxBytes with a typed error", async () => {
  const dir = await fixtureDir();
  try {
    await writeFile(`${dir}/p.html`, ARTICLE_HTML);
    await expect(api.loadDocuments(`${dir}/p.html`, { maxBytes: 10 })).rejects.toMatchObject({ name: "DocumentLoaderError", code: "too_large", format: "html" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Repair round: imports, the crawler's name, URLs as given, redirected seeds, short sections, charsets, the PDF
// extraction budget, inherited crawl options and late responses.

/** A text PDF whose pages all draw the same content stream, so the extracted text is pages × text. */
function sharedStreamPdf(text: string, pages: number): Uint8Array {
  const kids = Array.from({ length: pages }, (_, index) => `${4 + index} 0 R`).join(" ");
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = ["<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${kids}]/Count ${pages}/Resources<</Font<</F1 ${4 + pages} 0 R>>>>>>`,
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`];
  for (let index = 0; index < pages; index++) objects.push("<</Type/Page/Parent 2 0 R/Contents 3 0 R>>");
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => { pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
it("document-loaders.ts imports everything before its first statement", async () => {
  const lines = (await readFile(new URL("./document-loaders.ts", import.meta.url), "utf8")).split("\n");
  const firstStatement = lines.findIndex((line) => /^(export|function|const|let|class|async)\b/u.test(line));
  const lastImport = lines.reduce((last, line, index) => (/^import\b/u.test(line) ? index : last), -1);
  expect(lastImport).toBeLessThan(firstStatement);
});
it("the web crawler is crawlWebSite, so the module does not shadow memory's crawlSite", () => {
  expect(api.crawlWebSite).toBeTypeOf("function");
  expect(Object.hasOwn(api, "crawlSite")).toBe(false);
});
it("loadWebPage fetches the URL as given and reports it as the source", async () => {
  const url = "https://example.com/view?ref=v2&b=2&a=1&id=2&id=1&flag";
  const { fetch, requests } = fakeFetch({ [url]: ARTICLE_HTML });
  const [doc] = await api.loadWebPage(url, { fetch });
  expect(requests).toEqual([url]);
  expect(doc.metadata.source).toBe(url);
  const crawl = fakeFetch({ [url]: ARTICLE_HTML });
  const docs = await api.crawlWebSite(url, { fetch: crawl.fetch, respectRobots: false, delayMs: 0, maxDepth: 0 });
  expect(crawl.requests).toEqual([url]);
  expect(docs).toHaveLength(1);
});
it("crawlWebSite takes its scope from where the start URL redirects", async () => {
  const site: Record<string, { url: string; body: string }> = {
    "http://example.com/": { url: "https://example.com/", body: page("Home", "Start here.", ["/a"]) },
    "https://example.com/": { url: "https://example.com/", body: page("Home", "Start here.", ["/a"]) },
    "https://example.com/a": { url: "https://example.com/a", body: page("Alpha", "First page.") }
  };
  const fetch = async (input: string) => {
    const entry = Object.hasOwn(site, input) ? site[input]! : undefined;
    if (entry === undefined) return new Response("missing", { status: 404 });
    const response = new Response(entry.body, { headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: entry.url });
    return response;
  };
  const docs = await api.crawlWebSite("http://example.com/", { fetch, respectRobots: false, delayMs: 0 });
  expect(docs.map((doc: { metadata: { source: string } }) => doc.metadata.source)).toEqual(["https://example.com/", "https://example.com/a"]);
  const loop = async (input: string) => {
    const response = new Response(page("Hop", "Somewhere else."), { headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: `https://hop${input.length}.example/` });
    return response;
  };
  expect(await rejection(api.crawlWebSite("https://example.com/", { fetch: loop, respectRobots: false, delayMs: 0 })))
    .toMatchObject({ name: "DocumentLoaderError", code: "fetch_failed", format: "web" });
});
it("loadHtml keeps short sections and their headings, and loads a short page", () => {
  const [doc] = api.loadHtml("<main><h2>Price</h2><p>$10 per unit</p><h2>Shipping</h2><p>This section describes how shipping works for all orders in detail.</p></main>");
  expect(doc.pageContent).toContain("Price");
  expect(doc.pageContent).toContain("$10 per unit");
  expect(doc.pageContent).toContain("Shipping");
  expect(doc.pageContent).toContain("This section describes how shipping works");
  expect(doc.pageContent.indexOf("Price")).toBeLessThan(doc.pageContent.indexOf("Shipping"));
  expect(api.loadHtml("<html><body><p>Closed today.</p></body></html>")[0].pageContent).toBe("Closed today.");
});
it("loadWebPage decodes the body with the charset the response names", async () => {
  const latin1 = Uint8Array.from(Buffer.from("<html><head><title>Café</title></head><body><main><p>Café crème served all day.</p></main></body></html>", "latin1"));
  const fetch = async () => new Response(latin1, { headers: { "content-type": "text/html; charset=iso-8859-1" } });
  const [doc] = await api.loadWebPage("https://example.com/menu", { fetch });
  expect(doc.metadata.title).toBe("Café");
  expect(doc.pageContent).toContain("Café crème");
  const unknown = async () => new Response("<html><body><p>Plain text here.</p></body></html>", { headers: { "content-type": "text/html; charset=x-no-such" } });
  expect((await api.loadWebPage("https://example.com/plain", { fetch: unknown }))[0].pageContent).toBe("Plain text here.");
});
it("loadPdf reports text past the extractor's budget as too_large", async () => {
  const pdf = sharedStreamPdf("A".repeat(100_000), 90);
  expect(await rejection(api.loadPdf(pdf))).toMatchObject({ name: "DocumentLoaderError", code: "too_large", format: "pdf" });
});
it("crawlWebSite ignores crawl scope options inherited from Object.prototype", async () => {
  const { fetch, requests } = fakeFetch({
    "https://example.com/": page("Home", "Start here.", ["https://other.example/x"]),
    "https://other.example/x": page("Other", "Another site.")
  });
  const proto = Object.prototype as Record<string, unknown>;
  proto.allowHosts = ["example.com", "other.example"];
  try {
    await api.crawlWebSite("https://example.com/", { fetch, sameOrigin: false, respectRobots: false, delayMs: 0 });
  } finally { delete proto.allowHosts; }
  expect(requests).not.toContain("https://other.example/x");
});
it("a response that arrives after the timeout has its body cancelled", async () => {
  let cancelled = false;
  const late = () => new Promise<Response>((resolve) => {
    setTimeout(() => resolve(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), { headers: { "content-type": "text/html" } })), 40);
  });
  expect(await rejection(api.loadWebPage("https://example.com/late", { fetch: late, timeoutMs: 10 }))).toMatchObject({ code: "timeout" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(cancelled).toBe(true);
});
it("crawlWebSite refuses a start URL that redirects to another site, port or a plain-http downgrade", async () => {
  const redirecting = (target: string) => {
    const requests: string[] = [];
    const fetch = async (input: string) => {
      requests.push(input);
      const landed = input === "https://example.com/" ? target : input;
      const response = new Response(page("Somewhere", "A page with links.", ["/next"]), { headers: { "content-type": "text/html" } });
      Object.defineProperty(response, "url", { value: landed });
      return response;
    };
    return { fetch, requests };
  };
  for (const target of ["https://other.example/", "https://example.com:8443/", "http://example.com/"]) {
    const { fetch, requests } = redirecting(target);
    expect(await rejection(api.crawlWebSite("https://example.com/", { fetch, respectRobots: false, delayMs: 0 })))
      .toMatchObject({ name: "DocumentLoaderError", code: "fetch_failed" });
    expect(requests).toEqual(["https://example.com/"]);
  }
  const www = redirecting("https://www.example.com/");
  expect(await rejection(api.crawlWebSite("https://example.com/", { fetch: www.fetch, sameOrigin: false, allowHosts: ["example.com"], respectRobots: false, delayMs: 0 })))
    .toMatchObject({ code: "fetch_failed" });
  const allowed = redirecting("https://www.example.com/");
  const docs = await api.crawlWebSite("https://example.com/", { fetch: allowed.fetch, respectRobots: false, delayMs: 0, maxDepth: 0 });
  expect(docs.map((doc: { metadata: { source: string } }) => doc.metadata.source)).toEqual(["https://www.example.com/"]);
});
it("loadHtml keeps the <title> in metadata only, also for a page without <main>", () => {
  const [doc] = api.loadHtml("<html><head><title>My Site</title></head><body><h1>Welcome</h1><p>Opening hours are nine to five.</p></body></html>");
  expect(doc.metadata.title).toBe("My Site");
  expect(doc.pageContent).toBe("Welcome\nOpening hours are nine to five.");
});
it("loadWebPage lets a byte-order mark decide the encoding", async () => {
  const bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...Buffer.from("<html><body><main><p>Crème brûlée is served all day.</p></main></body></html>", "utf8")]);
  const fetch = async () => new Response(bom, { headers: { "content-type": "text/html; charset=iso-8859-1" } });
  expect((await api.loadWebPage("https://example.com/bom", { fetch }))[0].pageContent).toBe("Crème brûlée is served all day.");
});
it("loadHtml keeps every row of a table that has no header row", () => {
  expect(api.loadHtml("<table><tr><td>Opening hours</td><td>9 to 5 daily</td></tr></table>")[0].pageContent).toBe("Opening hours | 9 to 5 daily");
  expect(api.loadHtml("<p>Intro paragraph.</p><table><tr><td>Only row a</td><td>b</td></tr></table>")[0].pageContent)
    .toBe("Intro paragraph.\nOnly row a | b");
  expect(api.loadHtml("<table><tr><td>Price</td><td>$10</td></tr><tr><td>Shipping</td><td>Free</td></tr></table>")[0].pageContent)
    .toBe("Price | $10\nShipping | Free");
});
it("loadHtml reads a <th> row or a <thead> row as the table's header, once", () => {
  const th = api.loadHtml("<table><tr><th>Name</th><th>Age</th></tr><tr><td>Ada</td><td>36</td></tr></table>")[0].pageContent;
  expect(th).toBe("Name: Ada\nAge: 36");
  const thead = api.loadHtml("<table><thead><tr><td>Name</td><td>Age</td></tr></thead><tbody><tr><td>Ada</td><td>36</td></tr><tr><td>Alan</td><td>41</td></tr></tbody></table>")[0].pageContent;
  expect(thead).toBe("Name: Ada\nAge: 36\nName: Alan\nAge: 41");
  expect(thead).not.toContain("Name | Age");
});
it("loadHtml keeps the rows after a <thead> whose end tag is omitted", () => {
  const html = "<table><thead><tr><td>Name</td><td>Age</td></tr><tbody><tr><td>Ada</td><td>36</td></tr></tbody></table>";
  expect(api.loadHtml(html)[0].pageContent).toBe("Name: Ada\nAge: 36");
  expect(api.loadHtml(html + "<p>After</p>")[0].pageContent).toBe("Name: Ada\nAge: 36\nAfter");
  // The region also ends at <tfoot>: its rows are data under the header.
  expect(api.loadHtml("<table><thead><tr><td>Name</td><td>Age</td></tr><tfoot><tr><td>Total</td><td>2</td></tr></tfoot></table>")[0].pageContent)
    .toBe("Name: Total\nAge: 2");
});
it("loadHtml never opens a <thead> region from text inside a quoted attribute value", () => {
  expect(api.loadHtml('<table><tr><td title="<thead">x</td><td>y</td></tr><tr><td>1</td><td>2</td></tr></table>')[0].pageContent).toBe("x | y\n1 | 2");
});
it("loadHtml reads a row with both <th> and <td> cells as data, not as a header", () => {
  expect(api.loadHtml("<table><tr><th>Price</th><td>$10</td></tr><tr><th>Shipping</th><td>Free</td></tr></table>")[0].pageContent)
    .toBe("Price | $10\nShipping | Free");
  expect(api.loadHtml("<p>Intro</p><table><tr><th>Price</th><td>$10</td></tr></table>")[0].pageContent).toBe("Intro\nPrice | $10");
});
it("loadHtml reads <th> row headers in the body of a <thead> table as data under that header", () => {
  const html = "<table><thead><tr><th>City</th><th>Pop</th></tr></thead><tbody><tr><th>Oslo</th><td>700k</td></tr><tr><th>Bergen</th><td>285k</td></tr></tbody></table>";
  expect(api.loadHtml(html)[0].pageContent).toBe("City: Oslo\nPop: 700k\nCity: Bergen\nPop: 285k");
});
it("loadHtml removes a <title> after characters that change length when lowercased", () => {
  const html = "<html><head><title>" + "İ".repeat(10) + "</title></head><body><p>Bugün hava güzel.</p></body></html>";
  const [doc] = api.loadHtml(html);
  expect(doc.pageContent).toBe("Bugün hava güzel.");
  expect(doc.metadata.title).toBe("İ".repeat(10));
  const later = api.loadHtml("<body><p>" + "İ".repeat(8) + " first.</p><title>Hidden</title><p>Second paragraph.</p></body>")[0].pageContent;
  expect(later).toBe("İ".repeat(8) + " first.\nSecond paragraph.");
});
it("loadHtml still names the columns once from a first row of only <th> cells", () => {
  const text = api.loadHtml("<table><tr><th>Name</th><th>Age</th></tr><tr><td>Ada</td><td>36</td></tr><tr><td>Alan</td><td>41</td></tr></table>")[0].pageContent;
  expect(text).toBe("Name: Ada\nAge: 36\nName: Alan\nAge: 41");
  expect(text).not.toContain("Name | Age");
});
it("loadHtml reads a key/value row with an empty value as data, not as the header of the rows after it", () => {
  expect(api.loadHtml("<table><tr><th>Name</th><td>Alice</td></tr><tr><th>Email</th><td></td></tr><tr><th>Phone</th><td>555</td></tr></table>")[0].pageContent)
    .toBe("Name | Alice\nEmail\nPhone | 555");
  // An empty corner cell before the column names still makes a header row.
  expect(api.loadHtml("<table><tr><td></td><th>A</th><th>B</th></tr><tr><td>x</td><td>1</td><td>2</td></tr></table>")[0].pageContent)
    .toContain("A: 1\nB: 2");
});
it("loadHtml ends a <thead> region at </table>, and a nested table's </table> leaves the outer head region open", () => {
  expect(api.loadHtml("<table><thead><tr><td>A</td></tr></table><table><tr><th>X</th><th>Y</th></tr><tr><td>1</td><td>2</td></tr></table>")[0].pageContent)
    .toBe("X: 1\nY: 2");
  const nested = "<table><thead><tr><td>H1</td><td>H2</td></tr><tr><td><table><tr><td>n</td></tr></table></td></tr><tr><td>H3</td><td>H4</td></tr></thead>"
    + "<tbody><tr><td>a</td><td>b</td></tr></tbody></table>";
  // The row after the nested table is still a head row, so it names the body's columns.
  expect(api.loadHtml(nested)[0].pageContent.endsWith("\nH3: a\nH4: b")).toBe(true);
});
import { A_NS, P_NS, R_NS, zipPackage } from "./office-package.fixture.js";
it("loadHtml keeps the text of custom elements whose names start with 'title'", () => {
  expect(api.loadHtml("<main><titlebar>Quarterly report</titlebar><p>Revenue grew.</p></main>")[0].pageContent)
    .toBe("Quarterly report\nRevenue grew.");
  expect(api.loadHtml("<main><title-card>Chapter one introduces the reactor design</title-card><p>Body text paragraph.</p></main>")[0].pageContent)
    .toBe("Chapter one introduces the reactor design\nBody text paragraph.");
  // A real <title>, in any letter case and with attributes, is still removed.
  expect(api.loadHtml("<body><p>A.</p><TITLE>Hidden</TITLE><p>B.</p></body>")[0].pageContent).toBe("A.\nB.");
  expect(api.loadHtml('<body><p>A.</p><Title lang="en">Hidden</title ><p>B.</p></body>')[0].pageContent).toBe("A.\nB.");
});
it("loadHtml applies a table's header row only to the rows of that table", () => {
  expect(api.loadHtml("<table><tr><th>Name</th><th>Age</th></tr><tr><td>Ann</td><td>31</td></tr></table><p>Zones</p>"
    + "<table><tr><td>Zone A</td><td>2 days</td></tr></table>")[0].pageContent)
    .toBe("Name: Ann\nAge: 31\nZones\nZone A | 2 days");
  // A nested table has no header of its own; the outer table's header still applies after it.
  expect(api.loadHtml("<table><tr><th>Name</th><th>Details</th></tr><tr><td>Ann</td><td><table><tr><td>height</td><td>170</td></tr></table>"
    + "</td></tr><tr><td>Bob</td><td>tall</td></tr></table>")[0].pageContent)
    .toBe("Name: Ann\nheight | 170\nName: Bob\nDetails: tall");
  // A row outside any table after a closed table is not read under that table's header.
  expect(api.loadHtml("<table><thead><tr><td>A</td><td>B</td></tr></table><tr><td>x</td><td>y</td></tr>")[0].pageContent)
    .toBe("x | y");
});
it("loadHtml keeps the header when a <thead> row has no text", () => {
  expect(api.loadHtml("<table><thead><tr><th>Name</th><th>Price</th></tr><tr><td><input></td><td><input></td></tr></thead>"
    + "<tbody><tr><td>Pen</td><td>$2</td></tr></tbody></table>")[0].pageContent)
    .toBe("Name: Pen\nPrice: $2");
});
it("loadHtml keeps a head row that the next head row replaces before any row is read under it", () => {
  // An unclosed <thead> with no <tbody>: both rows are head rows; the first is not lost.
  expect(api.loadHtml("<table><thead><tr><td>Name</td><td>Age</td></tr><tr><td>Ada</td><td>36</td></tr></table><p>After</p>")[0].pageContent)
    .toBe("Name | Age\nAfter");
  // A two-row head: the first row is kept as text, the last names the columns.
  expect(api.loadHtml("<table><thead><tr><th>People</th></tr><tr><th>Name</th><th>Age</th></tr></thead>"
    + "<tbody><tr><td>Ada</td><td>36</td></tr></tbody></table>")[0].pageContent)
    .toBe("People\nName: Ada\nAge: 36");
  // The last header row of a table that has no rows under it still names nothing, as before.
  expect(api.loadHtml("<p>Intro</p><table><tr><th>A</th><th>B</th></tr></table>")[0].pageContent).toBe("Intro");
});

const PPTX_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const PPTX_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
/** A one-slide deck ("Hello") whose presentation part is `presentation`, stored uncompressed. */
function oneSlideDeck(presentation: string): Uint8Array {
  return zipPackage([
    {
      name: "[Content_Types].xml",
      data: "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
        + "<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>"
        + "<Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/></Types>"
    },
    { name: "_rels/.rels", data: `<Relationships xmlns="${PPTX_PKG_REL}"><Relationship Id="rId1" Type="${PPTX_REL}/officeDocument" Target="ppt/presentation.xml"/></Relationships>` },
    { name: "ppt/presentation.xml", data: presentation },
    { name: "ppt/_rels/presentation.xml.rels", data: `<Relationships xmlns="${PPTX_PKG_REL}"><Relationship Id="rId10" Type="${PPTX_REL}/slide" Target="slides/slide1.xml"/></Relationships>` },
    { name: "ppt/slides/slide1.xml", data: `<p:sld xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:cSld><p:spTree>${textShape("Hello")}</p:spTree></p:cSld></p:sld>` }
  ]);
}
const presentationXml = (list: string): string =>
  `<p:presentation xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:sldIdLst>${list}</p:sldIdLst></p:presentation>`;

it("loadPptx reads the slide list in linear time when a comment holds many unclosed slide id tags", async () => {
  const deck = (n: number): Uint8Array => oneSlideDeck(presentationXml(`<p:sldId id="256" r:id="rId10"/><!--${"<a:sldId>".repeat(n)}-->`));
  const time = async (n: number): Promise<number> => {
    const bytes = deck(n);
    const start = performance.now();
    expect((await api.loadPptx(bytes)).map((doc: { pageContent: string }) => doc.pageContent)).toEqual(["Hello"]);
    return performance.now() - start;
  };
  await time(0);
  // A quadratic scan already takes seconds at 40,000 tags.
  expect(await time(40_000)).toBeLessThan(1_000);
}, 60_000);
it("loadPptx ignores a slide id inside an XML comment", async () => {
  const docs = await api.loadPptx(oneSlideDeck(presentationXml('<p:sldId id="256" r:id="rId10"/><!-- <p:sldId id="257" r:id="rId11"/> -->')));
  expect(docs.map((doc: { pageContent: string; metadata: unknown }) => [doc.pageContent, doc.metadata])).toEqual([["Hello", { slide: 1, totalSlides: 1 }]]);
});
it("loadHtml ends a <title> at its end tag even when the title text holds a '<' and a letter", () => {
  expect(api.loadHtml("<html><head><title>Q&A: x<y?</title></head><body><p>First paragraph of real content.</p><p>Second paragraph.</p>"
    + "<title>stray</title><p>tail</p></body></html>")[0].pageContent).toBe("First paragraph of real content.\nSecond paragraph.\ntail");
  expect(api.loadHtml("<html><head><title>if a<b then c</title></head><body><p>body text</p></body></html>")[0].pageContent).toBe("body text");
});
it("loadHtml reads rows under each header row of a table in turn, and a heading ends every table's header", () => {
  expect(api.loadHtml("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr><tr><th>C</th><th>D</th></tr><tr><td>3</td><td>4</td></tr></table>")[0].pageContent)
    .toBe("A: 1\nB: 2\nC: 3\nD: 4");
  expect(api.loadHtml("<table><tr><th>A</th><th>B</th></tr><tr><td>0</td><td>9</td></tr><h2>Part</h2><tr><td>1</td><td>2</td></tr></table>")[0].pageContent)
    .toBe("A: 0\nB: 9\n\nPart\n1 | 2");
});
