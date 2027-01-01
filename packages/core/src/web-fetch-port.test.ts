import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createHttpWebFetchPort,
  createWebFetchTool,
  htmlToText,
  WEB_FETCH_ARTIFACT_MAX_BYTES,
  WEB_FETCH_ARTIFACT_TOTAL_MAX_BYTES,
  WEB_FETCH_PDF_MAX_BYTES,
  WEB_FETCH_RESPONSE_MAX_BYTES,
  type WebFetchPort
} from "./web-research.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

/**
 * THE MISSING HALF OF FORAGING.
 *
 * `web_fetch` was declared in web-research.ts from the start, had NO adapter, and was registered by
 * NO surface. So the agent could search and could not read. Asked "what's the weather of Oakland"
 * it got five links whose snippets say "check current conditions" — the temperature is on the page,
 * never in the snippet — and had nothing left to try. The owner reported it as the product simply
 * not being "able to do simple thing".
 *
 * These run against a local server rather than the live web: the adapter must be provable offline,
 * and a test that depends on a weather site is a test that fails on someone else's deploy.
 */

let site: Server;
let base: string;

const WEATHER_PAGE = `<!doctype html>
<html><head><title>Oakland, CA Weather</title>
<style>.t { color: red }</style>
<script>var temp = "IGNORE ME";</script>
</head>
<body>
  <nav><a href="/">Home</a><a href="/radar">Radar</a></nav>
  <h1>Oakland &middot; California</h1>
  <div class="now">Currently <span class="temp">72&deg;F</span></div>
  <p>Feels like 70&deg;F. Winds 8 mph.</p>
  <ul><li>High 75&deg;F</li><li>Low 58&deg;F</li></ul>
  <p>${"Extended discussion of marine layer and onshore flow. ".repeat(12)}</p>
</body></html>`;

/** A small spec-valid PDF whose content stream is compressed, as real producers emit it. */
function buildTextPdf(text: string): Buffer {
  const stream = deflateSync(Buffer.from(
    `BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/g, "\\$1")}) Tj ET`,
    "latin1"
  ));
  const objects: Array<string | { readonly dict: string; readonly stream: Buffer }> = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 612 792]>>",
    "<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    { dict: `<</Length ${stream.length}/Filter/FlateDecode>>`, stream },
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"
  ];
  const parts = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [];
  let length = parts[0]?.length ?? 0;
  objects.forEach((body, index) => {
    offsets.push(length);
    const head = Buffer.from(`${index + 1} 0 obj\n${typeof body === "string" ? body : body.dict}\n`, "latin1");
    parts.push(head);
    length += head.length;
    if (typeof body !== "string") {
      const open = Buffer.from("stream\n", "latin1");
      const close = Buffer.from("\nendstream\n", "latin1");
      parts.push(open, body.stream, close);
      length += open.length + body.stream.length + close.length;
    }
    const tail = Buffer.from("endobj\n", "latin1");
    parts.push(tail);
    length += tail.length;
  });
  const xrefStart = length;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}` +
      `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`,
    "latin1"
  ));
  return Buffer.concat(parts);
}

const PAPER_TEXT = "Omega extracts this compressed PDF sentence without decoding binary as text.";
const PAPER_PDF = buildTextPdf(PAPER_TEXT);
const SCANNED_PDF = buildTextPdf("");
const ENCRYPTED_PDF = Buffer.concat([
  PAPER_PDF,
  Buffer.from("\ntrailer<</Encrypt 99 0 R>>\n", "latin1")
]);

/** The production default rejects loopback; this fixture is intentionally local and explicit. */
function createLocalHttpWebFetchPort() {
  return createHttpWebFetchPort({ allowPrivateNetworkForTesting: true });
}

beforeAll(async () => {
  site = createServer((req, res) => {
    if (req.url === "/forbidden") {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("no");
      return;
    }
    if (req.url === "/paper.pdf" || req.url === "/paper-octet") {
      res.writeHead(200, {
        "content-type": req.url === "/paper.pdf" ? "Application/PDF; version=1.7" : "application/octet-stream",
        "content-length": String(PAPER_PDF.length)
      });
      res.end(PAPER_PDF);
      return;
    }
    if (req.url === "/scan.pdf" || req.url === "/encrypted.pdf") {
      const body = req.url === "/scan.pdf" ? SCANNED_PDF : ENCRYPTED_PDF;
      res.writeHead(200, { "content-type": "application/pdf", "content-length": String(body.length) });
      res.end(body);
      return;
    }
    if (req.url === "/malformed.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end("this is not a PDF");
      return;
    }
    if (req.url === "/sheet.xlsx") {
      const body = Buffer.from("PK\x03\x04\xff\x00fixture-sheet", "latin1");
      res.writeHead(200, { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-length": String(body.length) });
      res.end(body);
      return;
    }
    if (req.url === "/text.csv.pdf") {
      const body = "name,value\nalpha,1\n";
      res.writeHead(200, { "content-type": "text/csv", "content-length": String(Buffer.byteLength(body)) });
      res.end(body);
      return;
    }
    if (req.url === "/text.html.pdf") {
      const body = "<html><body><h1>HTML remains text</h1></body></html>";
      res.writeHead(200, { "content-type": "text/html", "content-length": String(Buffer.byteLength(body)) });
      res.end(body);
      return;
    }
    if (req.url === "/text.docx") {
      const body = "plain text at a docx-looking URL";
      res.writeHead(200, { "content-type": "text/plain", "content-length": String(Buffer.byteLength(body)) });
      res.end(body);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(WEATHER_PAGE);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(async () => {
  site.closeAllConnections?.();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});

describe("htmlToText", () => {
  it("decodes &deg; — the entity the whole weather question turns on", () => {
    // The first end-to-end run failed HERE: "72&deg;F" survived undecoded, so the one number the
    // agent went to the page for was unreadable noise.
    expect(htmlToText("<p>72&deg;F and 8&nbsp;mph</p>")).toBe("72°F and 8 mph");
  });

  it("drops the CONTENT of script and style, not just their tags", () => {
    const text = htmlToText(WEATHER_PAGE);
    expect(text).not.toContain("IGNORE ME");
    expect(text).not.toContain("color: red");
  });

  it("keeps block boundaries so headings do not run into prose", () => {
    expect(htmlToText("<h1>Title</h1><p>Body</p>")).toBe("Title\nBody");
  });

  it("decodes numeric and hex entities", () => {
    expect(htmlToText("<p>&#72;&#105; &#x41;&#x42;</p>")).toBe("Hi AB");
  });
});

describe("the http web_fetch port", () => {
  it.each([
    ["text.csv.pdf", "name,value", "text/csv"],
    ["text.html.pdf", "HTML remains text", "text/html"],
    ["text.docx", "plain text at a docx-looking URL", "text/plain"],
  ])("keeps %s as full text even when the URL looks binary", async (path, expected, contentType) => {
    const result = await createWebFetchTool(createLocalHttpWebFetchPort()).execute({ url: `${base}/${path}` }) as JsonObject;
    expect(result.ok).toBe(true);
    expect(result.text).toContain(expected);
    expect(result.contentType).toBe(contentType);
    expect(result.artifact).toBeDefined();
  });

  it("saves genuine PDF bytes through the raw workspace writer", async () => {
    const writes = new Map<string, Uint8Array>();
    const context = { sandbox: {
      async writeFile() { throw new Error("text write is not allowed for a binary document"); },
      async writeFileBytes(filePath: string, content: Uint8Array) { writes.set(filePath, content); },
    } } as unknown as ToolExecutionContext;
    const result = await createWebFetchTool(createLocalHttpWebFetchPort()).execute({ url: `${base}/paper.pdf` }, context) as JsonObject;
    const artifact = result.artifact as JsonObject;
    expect(result.ok).toBe(true);
    expect(artifact.saved).toBe(true);
    expect(artifact.encoding).toBe("binary");
    expect([...writes.get(String(artifact.path)) ?? []]).toEqual([...PAPER_PDF]);
  });

  it("saves a bounded downloadable document as raw workspace bytes", async () => {
    const writes = new Map<string, Uint8Array>();
    const context = { sandbox: {
      async writeFile() { throw new Error("text write is not allowed for a binary document"); },
      async writeFileBytes(filePath: string, content: Uint8Array) { writes.set(filePath, content); },
    } } as unknown as ToolExecutionContext;
    const result = await createWebFetchTool(createLocalHttpWebFetchPort()).execute({ url: `${base}/sheet.xlsx` }, context) as JsonObject;
    expect(result.ok).toBe(true);
    const artifact = result.artifact as JsonObject;
    expect(artifact.saved).toBe(true);
    expect(artifact.contentType).toContain("spreadsheetml");
    expect(artifact.bytes).toBeGreaterThan(0);
    expect(String(artifact.path)).toMatch(/\.xlsx$/u);
    expect([...writes.get(String(artifact.path)) ?? []]).toEqual([...Buffer.from("PK\x03\x04\xff\x00fixture-sheet", "latin1")]);
  });
  it("returns the page text the agent actually needs", async () => {
    const tool = createWebFetchTool(createLocalHttpWebFetchPort());
    const result = (await tool.execute({ url: `${base}/today` })) as {
      ok: boolean; title?: string; text?: string; truncated?: boolean;
    };

    expect(result.ok).toBe(true);
    expect(result.title).toBe("Oakland, CA Weather");
    // The point of the whole change: the temperature is reachable.
    expect(result.text).toContain("72°F");
    expect(result.text).toContain("High 75°F");
    expect(result.text).toContain("Oakland · California");
  });

  it("truncates to maxChars and says so, instead of flooding the context", async () => {
    const tool = createWebFetchTool(createLocalHttpWebFetchPort());
    const result = (await tool.execute({ url: `${base}/today`, maxChars: 200 })) as {
      ok: boolean; text?: string; truncated?: boolean;
    };
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect((result.text ?? "").length).toBeLessThanOrEqual(200);
  });

  it("fails CLOSED on an HTTP error — a repairable result, never a throw", async () => {
    const tool = createWebFetchTool(createLocalHttpWebFetchPort());
    const result = (await tool.execute({ url: `${base}/forbidden` })) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/HTTP 403/);
  });

  it("cancels a non-success response body before rejecting its status", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      }
    });
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        headers: new Headers({ "content-type": "text/plain" }),
        body,
        async json() { throw new Error("response body must not be read"); },
        async text() { throw new Error("response body must not be read"); }
      })
    });

    await expect(port.fetchPage("https://files.example.test/unavailable")).rejects.toThrow(/HTTP 502/);
    expect(cancelled).toBe(true);
  });

  it("cancels and rejects a non-identity Content-Encoding before reading bytes", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      }
    });
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({
          "content-encoding": "gzip",
          "content-type": "text/html"
        }),
        body,
        async json() { throw new Error("response body must not be read"); },
        async text() { throw new Error("response body must not be read"); }
      })
    });

    await expect(port.fetchPage("https://files.example.test/compressed")).rejects.toThrow(
      /Unsupported HTTP Content-Encoding.*identity/i
    );
    expect(cancelled).toBe(true);
  });

  it("extracts compressed PDF bytes into page-marked text and preserves the binary exactly", async () => {
    const writes = new Map<string, string>();
    const context = {
      sandbox: {
        async writeFile(filePath: string, content: string) {
          writes.set(filePath, content);
        }
      }
    } as unknown as ToolExecutionContext;
    const tool = createWebFetchTool(createLocalHttpWebFetchPort());
    const result = (await tool.execute({ url: `${base}/paper.pdf` }, context)) as JsonObject;
    const artifact = result["artifact"] as JsonObject;
    const artifactPath = String(artifact["path"]);

    expect(result).toMatchObject({
      ok: true,
      contentType: "Application/PDF; version=1.7",
      pageCount: 1,
      droppedPageCount: 0
    });
    expect(String(result["text"])).toContain("[Page 1]");
    expect(String(result["text"])).toContain(PAPER_TEXT);
    expect(String(result["text"])).not.toContain("%PDF-");
    expect(artifact).toMatchObject({
      saved: true,
      complete: true,
      bytes: PAPER_PDF.length,
      storedBytes: Math.ceil(PAPER_PDF.length / 3) * 4,
      encoding: "base64",
      contentType: "Application/PDF; version=1.7"
    });
    expect(artifactPath).toMatch(/\.pdf\.base64$/);
    expect(Buffer.from(writes.get(artifactPath) ?? "", "base64")).toEqual(PAPER_PDF);
  });

  it("sniffs PDF magic when a server labels the bytes as application/octet-stream", async () => {
    const page = await createLocalHttpWebFetchPort().fetchPage(`${base}/paper-octet`);
    expect(page.text).toContain(PAPER_TEXT);
    expect(page.pageCount).toBe(1);
    expect(Buffer.from(page.rawBytes ?? [])).toEqual(PAPER_PDF);
  });

  it("fails closed on a declared PDF whose bytes are not a PDF", async () => {
    const result = (await createWebFetchTool(createLocalHttpWebFetchPort()).execute(
      { url: `${base}/malformed.pdf` }
    )) as JsonObject;
    expect(result["ok"]).toBe(false);
    expect(String(result["error"])).toMatch(/PDF|readable page tree|Not a PDF/i);
    expect(JSON.stringify(result)).not.toContain("this is not a PDF");
  });

  it.each([
    ["scan.pdf", /no extractable text|SCANNED/i],
    ["encrypted.pdf", /encrypted/i]
  ])("fails closed instead of inventing text for %s", async (path, errorPattern) => {
    const result = (await createWebFetchTool(createLocalHttpWebFetchPort()).execute(
      { url: `${base}/${path}` }
    )) as JsonObject;
    expect(result["ok"]).toBe(false);
    expect(String(result["error"])).toMatch(errorPattern);
    expect(result["text"]).toBeUndefined();
  });

  it("rejects an oversized declared PDF from Content-Length before reading its body", async () => {
    let bodyRead = false;
    let bodyCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        bodyCancelled = true;
      }
    });
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "application/pdf",
          "content-length": String(WEB_FETCH_PDF_MAX_BYTES + 1)
        }),
        body,
        async json() { return {}; },
        async text() { bodyRead = true; return ""; },
        async arrayBuffer() { bodyRead = true; return new ArrayBuffer(0); }
      })
    });
    await expect(port.fetchPage("https://files.example.test/large.pdf")).rejects.toThrow(/safe body limit/);
    expect(bodyRead).toBe(false);
    expect(bodyCancelled).toBe(true);
  });

  it.each([
    ["missing", undefined],
    ["lying", "1"]
  ])("cancels an oversized streamed PDF with %s Content-Length", async (_name, contentLength) => {
    let chunk = 0;
    let cancelled = false;
    let arrayBufferRead = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const bytes = new Uint8Array(1024 * 1024);
        if (chunk === 0) bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
        chunk += 1;
        controller.enqueue(bytes);
      },
      cancel() {
        cancelled = true;
      }
    });
    const headers = new Headers({ "content-type": "application/pdf" });
    if (contentLength !== undefined) headers.set("content-length", contentLength);
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers,
        body,
        async json() { return {}; },
        async text() { throw new Error("unbounded text fallback used"); },
        async arrayBuffer() { arrayBufferRead = true; return new ArrayBuffer(0); }
      })
    });

    await expect(port.fetchPage("https://files.example.test/streamed.pdf")).rejects.toThrow(
      new RegExp(`exceeded the safe ${WEB_FETCH_RESPONSE_MAX_BYTES}-byte body limit`)
    );
    expect(cancelled).toBe(true);
    expect(arrayBufferRead).toBe(false);
  });

  it("fails closed when an injected response offers only an unbounded arrayBuffer", async () => {
    let arrayBufferRead = false;
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "application/pdf",
          "content-length": String(PAPER_PDF.length)
        }),
        async json() { return {}; },
        async text() { throw new Error("unbounded text fallback used"); },
        async arrayBuffer() { arrayBufferRead = true; return PAPER_PDF.buffer as ArrayBuffer; }
      })
    });

    await expect(port.fetchPage("https://files.example.test/no-stream.pdf")).rejects.toThrow(/no bounded byte stream/);
    expect(arrayBufferRead).toBe(false);
  });

  it("charges the per-artifact cap against base64 storage rather than raw PDF bytes", async () => {
    const sourceBytes = Math.floor(WEB_FETCH_ARTIFACT_MAX_BYTES * 3 / 4) + 1;
    const rawBytes = new Uint8Array(sourceBytes);
    rawBytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
    let writes = 0;
    const port: WebFetchPort = {
      id: "binary-fixture",
      async fetchPage(url) {
        return {
          url,
          title: "Binary fixture",
          text: "bounded preview",
          truncated: false,
          contentType: "application/pdf",
          rawBytes
        };
      }
    };
    const context = {
      sandbox: { async writeFile() { writes += 1; } }
    } as unknown as ToolExecutionContext;
    const result = (await createWebFetchTool(port).execute(
      { url: "https://files.example.test/encoded-cap.pdf" },
      context
    )) as JsonObject;
    expect(result["ok"]).toBe(true);
    expect(result["artifact"]).toMatchObject({
      saved: false,
      reason: "response_too_large",
      bytes: sourceBytes,
      storedBytes: Math.ceil(sourceBytes / 3) * 4,
      maxBytes: WEB_FETCH_ARTIFACT_MAX_BYTES
    });
    expect(writes).toBe(0);
  });

  it("charges the aggregate artifact budget against base64 storage", async () => {
    const sourceBytes = Math.floor(WEB_FETCH_ARTIFACT_MAX_BYTES * 3 / 4);
    const rawBytes = new Uint8Array(sourceBytes);
    rawBytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
    let revision = 0;
    let writes = 0;
    const port: WebFetchPort = {
      id: "binary-fixture",
      async fetchPage(url) {
        rawBytes[rawBytes.length - 1] = revision;
        revision += 1;
        return {
          url,
          title: "Binary fixture",
          text: "bounded preview",
          truncated: false,
          contentType: "application/pdf",
          rawBytes
        };
      }
    };
    const context = {
      sandbox: { async writeFile() { writes += 1; } }
    } as unknown as ToolExecutionContext;
    const tool = createWebFetchTool(port);
    const allowed = WEB_FETCH_ARTIFACT_TOTAL_MAX_BYTES / WEB_FETCH_ARTIFACT_MAX_BYTES;
    for (let index = 0; index < allowed; index += 1) {
      const result = (await tool.execute(
        { url: `https://files.example.test/${index}.pdf` },
        context
      )) as JsonObject;
      expect(result["artifact"]).toMatchObject({ saved: true, storedBytes: WEB_FETCH_ARTIFACT_MAX_BYTES });
    }
    const denied = (await tool.execute(
      { url: "https://files.example.test/overflow.pdf" },
      context
    )) as JsonObject;
    expect(denied["artifact"]).toMatchObject({
      saved: false,
      reason: "artifact_budget_exhausted",
      totalBytes: WEB_FETCH_ARTIFACT_TOTAL_MAX_BYTES,
      storedBytes: WEB_FETCH_ARTIFACT_MAX_BYTES
    });
    expect(writes).toBe(allowed);
  });

  it("rejects a non-http scheme before opening anything", async () => {
    const tool = createWebFetchTool(createHttpWebFetchPort());
    const result = (await tool.execute({ url: "file:///etc/passwd" })) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/absolute http\(s\) URL/i);
  });
});
