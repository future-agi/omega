import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createHttpWebFetchPort, createWebFetchTool, htmlToText, WEB_FETCH_RESPONSE_MAX_BYTES } from "./web-research.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

/**
 * Deep tests for `web_fetch` and its page reader against a real local server: hostile markup, the
 * `maxChars` clamp, content types, empty bodies, slow servers, and the tool's invalid-input results.
 */

let server: Server;
let base: string;
let hits = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits += 1;
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/empty") { res.writeHead(200, { "content-type": "text/html" }); res.end(); return; }
    if (url.pathname === "/image") { res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 255, 254, 253])); return; }
    if (url.pathname === "/plain") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end("plain ünï 世界 text"); return; }
    if (url.pathname === "/long") { res.writeHead(200, { "content-type": "text/html" }); res.end(`<html><title>Long</title><body><p>${"word ".repeat(40_000)}</p></body></html>`); return; }
    if (url.pathname === "/hostile") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><title>H</title><body>ok &#99999999999; &#xFFFFFFFF; &#0; &#55357; end <script>alert(1)</script></body></html>");
      return;
    }
    if (url.pathname === "/slow") { setTimeout(() => { res.writeHead(200); res.end("late"); }, 3_000); return; }
    if (url.pathname === "/echo") { res.writeHead(200, { "content-type": "text/plain" }); res.end(req.url ?? ""); return; }
    if (url.pathname === "/huge") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(WEB_FETCH_RESPONSE_MAX_BYTES + 1024));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("nope");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

const port = () => createHttpWebFetchPort({ allowPrivateNetworkForTesting: true, timeoutMs: 1_000 });
const CTX = { runId: "r", traceId: "t", sessionId: "s", agent: { id: "a", name: "a", instructions: "", model: "m" } } as unknown as ToolExecutionContext;

describe("htmlToText on hostile markup", () => {
  it("never throws on a code point outside Unicode, a lone surrogate or NUL, and keeps the surrounding text", () => {
    const text = htmlToText("a &#99999999999; b &#xFFFFFFFF; c &#0; d &#55357; e");
    expect(text).toBe("a \uFFFD b \uFFFD c \uFFFD d \uFFFD e");
    expect(htmlToText("&#128512; &#x1F600; &#65;")).toBe("\u{1F600} \u{1F600} A");
  });

  it("is linear enough on a large unclosed tag soup (no catastrophic backtracking)", () => {
    const started = Date.now();
    htmlToText(`<div ${'a="b" '.repeat(20_000)}`);
    htmlToText("<script>".repeat(5_000));
    htmlToText("<!--".repeat(5_000));
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("handles the empty string", () => {
    expect(htmlToText("")).toBe("");
  });
});

describe("the page reader against a real server", () => {
  it("survives hostile entities and still drops script content", async () => {
    const page = await port().fetchPage(`${base}/hostile`);
    expect(page.title).toBe("H");
    expect(page.text).toContain("ok");
    expect(page.text).toContain("end");
    expect(page.text).not.toContain("alert");
  });

  it("clamps maxChars into 200..200000 and reports truncated", async () => {
    const tiny = await port().fetchPage(`${base}/long`, { maxChars: 1 });
    expect(tiny.text.length).toBe(200);
    expect(tiny.truncated).toBe(true);
    const huge = await port().fetchPage(`${base}/long`, { maxChars: 10_000_000 });
    expect(huge.text.length).toBe(200_000);
    expect(huge.truncated).toBe(true);
    const whole = await port().fetchPage(`${base}/plain`, { maxChars: 10_000 });
    expect(whole.truncated).toBe(false);
    expect(whole.text).toBe("plain ünï 世界 text");
  });

  it("reads an empty body as an empty page, not a crash", async () => {
    const page = await port().fetchPage(`${base}/empty`);
    expect(page.text).toBe("");
    expect(page.truncated).toBe(false);
  });

  it("fails closed on a 404 and on a body over the safe limit, naming the cause", async () => {
    await expect(port().fetchPage(`${base}/missing`)).rejects.toThrow(/404/);
    await expect(port().fetchPage(`${base}/huge`)).rejects.toThrow(/limit|bytes/i);
  });

  it("aborts a server that answers after the request deadline", async () => {
    const started = Date.now();
    await expect(port().fetchPage(`${base}/slow`)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("refuses non-http schemes and a private address when the test override is off", async () => {
    for (const url of ["file:///etc/passwd", "ftp://example.com/x", "javascript:alert(1)", "data:text/html,hi"]) {
      await expect(createHttpWebFetchPort().fetchPage(url)).rejects.toThrow();
    }
    const before = hits;
    await expect(createHttpWebFetchPort().fetchPage(`${base}/plain`)).rejects.toThrow();
    expect(hits).toBe(before);
  });
});

describe("the web_fetch tool", () => {
  const tool = () => createWebFetchTool(port());
  it("turns bad input into a repairable result and makes no request", async () => {
    const before = hits;
    for (const input of [{}, { url: "" }, { url: 5 }, { url: "not a url" }, { url: "file:///etc/passwd" }]) {
      const out = (await tool().execute(input as JsonObject, CTX)) as JsonObject;
      expect(out.ok).toBe(false);
      expect(typeof out.error).toBe("string");
    }
    expect(hits).toBe(before);
  });

  it("returns ok:false with the HTTP status for a missing page", async () => {
    const out = (await tool().execute({ url: `${base}/missing` }, CTX)) as JsonObject;
    expect(out).toMatchObject({ ok: false });
    expect(String(out.error)).toMatch(/404/);
  });

  it("encodes the structured query once and returns the effective URL", async () => {
    const out = (await tool().execute({ url: `${base}/echo`, query: { q: "a b&c", tag: ["x", "y"], n: 2, on: true } }, CTX)) as JsonObject;
    expect(out.ok).toBe(true);
    expect(String(out.text)).toBe("/echo?q=a+b%26c&tag=x&tag=y&n=2&on=true".replace("a+b", String(out.text).includes("a%20b") ? "a%20b" : "a+b"));
  });

  it("an image is refused with an error naming its content type, never returned as text", async () => {
    const out = (await tool().execute({ url: `${base}/image` }, CTX)) as JsonObject;
    expect(out.ok).toBe(false);
    expect(String(out.error)).toMatch(/image\/png/);
    expect(out.text).toBeUndefined();
  });
});
