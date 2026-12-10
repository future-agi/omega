import { describe, expect, it } from "vitest";
import { INBOUND_FILE_MESSAGE_MAX_BYTES, readInboundFiles, resolveInboundFileLimits, type InboundFileLimits } from "./inbound-files.js";

const URLS = "https://files.example.test/";
const MAGIC = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
  gif: Buffer.from("GIF89a-fixture"), webp: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]),
  wav: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]), pdf: Buffer.from("%PDF-1.7 fixture"),
  mp3: Buffer.from("ID3fixture"), ogg: Buffer.from("OggS-fixture")
};
type Handler = () => Response | Promise<Response>;
function source(served: Record<string, Handler>, limits?: InboundFileLimits) {
  const requested: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    requested.push(String(input));
    const reply = served[String(input)];
    return reply ? reply() : new Response("missing", { status: 404 });
  }) as typeof fetch;
  return { requested, source: { fetch: fetcher, allowed: (url: URL) => url.origin === "https://files.example.test", authorization: async () => "Bearer fixture",
    signal: new AbortController().signal, limits: resolveInboundFileLimits(limits) } };
}
const body = (bytes: Buffer, type = "application/octet-stream", extra: Record<string, string> = {}): Handler => () =>
  new Response(new Uint8Array(bytes), { headers: { "content-type": type, ...extra } });
const attach = (name: string, mimeType: string, size?: number) => ({ url: `${URLS}${name}`, name, mimeType, auth: "none" as const, ...(size === undefined ? {} : { size }) });

describe("inbound file content sniffing", () => {
  it("passes each allowlisted binary kind, typed by its bytes", async () => {
    const cases: Array<[keyof typeof MAGIC, string, string, string]> = [
      ["png", "image/png", "image", "image/png"], ["jpeg", "image/jpeg", "image", "image/jpeg"], ["gif", "image/gif", "image", "image/gif"],
      ["webp", "image/webp", "image", "image/webp"], ["pdf", "application/pdf", "file", "application/pdf"], ["mp3", "audio/mpeg", "audio", "audio/mpeg"],
      ["wav", "audio/wav", "audio", "audio/wav"], ["ogg", "audio/ogg", "audio", "audio/ogg"]];
    for (const [name, declared, type, mimeType] of cases) {
      const s = source({ [`${URLS}f`]: body(MAGIC[name], declared) });
      const parts = await readInboundFiles([attach("f", declared)], s.source);
      expect(parts, name).toMatchObject([{ type, mimeType }]);
    }
  });

  const refusals: Array<[string, Buffer, string, string]> = [
    ["svg bytes declared as png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/x"/></svg>'), "image/png", "application/octet-stream"],
    ["svg bytes with a leading xml prolog declared as png", Buffer.from('<?xml version="1.0"?><svg/>'), "image/png", "image/png"],
    ["html bytes declared as png", Buffer.from("<!doctype html><script>alert(1)</script>"), "image/png", "application/octet-stream"],
    ["html bytes declared as text/plain", Buffer.from("  <html><body>x</body></html>"), "text/plain", "text/plain"],
    ["svg bytes declared as csv", Buffer.from("<svg/>"), "text/csv", "text/csv"],
    ["png bytes under a pdf response type (a lying Content-Type)", MAGIC.png, "image/png", "application/pdf"],
    ["png bytes declared as pdf", MAGIC.png, "application/pdf", "application/pdf"],
    ["jpeg bytes declared as png", MAGIC.jpeg, "image/png", "image/png"],
    ["pdf bytes declared as audio", MAGIC.pdf, "audio/mpeg", "audio/mpeg"],
    ["unknown binary bytes declared as png", Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), "image/png", "image/png"],
    ["invalid json declared as json", Buffer.from("{not json"), "application/json", "application/json"],
    ["a NUL byte declared as text", Buffer.from("a\0b"), "text/plain", "text/plain"],
    ["invalid utf-8 declared as text", Buffer.from([0xc3, 0x28]), "text/plain", "text/plain"]
  ];
  for (const [name, bytes, declared, responseType] of refusals) {
    it(`refuses ${name}`, async () => {
      const s = source({ [`${URLS}f`]: body(bytes, responseType) });
      expect(await readInboundFiles([attach("f", declared)], s.source)).toBeUndefined();
    });
  }

  it("takes a generic binary response type as no evidence, and a missing one too", async () => {
    const generic = source({ [`${URLS}f`]: body(MAGIC.png, "binary/octet-stream") });
    expect(await readInboundFiles([attach("f", "image/png")], generic.source)).toMatchObject([{ type: "image", mimeType: "image/png" }]);
    const none = source({ [`${URLS}f`]: () => new Response(new Uint8Array(MAGIC.pdf)) });
    expect(await readInboundFiles([attach("f", "application/pdf")], none.source)).toMatchObject([{ type: "file", mimeType: "application/pdf" }]);
  });

  it("reads plain text, csv and valid json as files typed by their declared type", async () => {
    const s = source({ [`${URLS}a`]: body(Buffer.from("hello"), "text/plain"), [`${URLS}b`]: body(Buffer.from("a,b\n1,2"), "text/csv"), [`${URLS}c`]: body(Buffer.from('{"a":[1]}'), "application/json") });
    const parts = await readInboundFiles([attach("a", "text/plain"), attach("b", "text/csv"), attach("c", "application/json")], s.source);
    expect(parts?.map(part => part.mimeType)).toEqual(["text/plain", "text/csv", "application/json"]);
  });

  it("types a Teams wildcard image by its bytes and refuses a wildcard that is not an image", async () => {
    const ok = source({ [`${URLS}f`]: body(MAGIC.jpeg, "image/jpeg") });
    expect(await readInboundFiles([attach("f", "image/*")], ok.source)).toMatchObject([{ type: "image", mimeType: "image/jpeg" }]);
    const bad = source({ [`${URLS}f`]: body(MAGIC.pdf, "application/pdf") });
    expect(await readInboundFiles([attach("f", "image/*")], bad.source)).toBeUndefined();
  });
});

describe("inbound file size enforcement", () => {
  /** A body of `chunks` chunks of `size` bytes with no Content-Length; counts the chunks the reader pulled. */
  function streaming(chunks: number, size: number, first = MAGIC.png) {
    const state = { pulled: 0, cancelled: false };
    const handler: Handler = () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulled >= chunks) { controller.close(); return; }
        const chunk = new Uint8Array(size); if (state.pulled === 0) chunk.set(first.subarray(0, Math.min(first.length, size)));
        state.pulled += 1; controller.enqueue(chunk);
      },
      cancel() { state.cancelled = true; }
    }), { headers: { "content-type": "image/png" } });
    return { state, handler };
  }

  it("cuts a stream that passes the per-file cap, whatever Content-Length says, and stops pulling", async () => {
    const stream = streaming(1000, 64);
    const s = source({ [`${URLS}f`]: stream.handler }, { maxFileBytes: 256 });
    expect(await readInboundFiles([attach("f", "image/png")], s.source)).toBeUndefined();
    expect(stream.state.cancelled).toBe(true);
    expect(stream.state.pulled).toBeLessThan(10);
  });

  it("does not trust a Content-Length that undercounts the body", async () => {
    const lying: Handler = () => new Response(new Uint8Array(Buffer.concat([MAGIC.png, Buffer.alloc(1000)])), { headers: { "content-type": "image/png", "content-length": "5" } });
    const s = source({ [`${URLS}f`]: lying }, { maxFileBytes: 100 });
    expect(await readInboundFiles([attach("f", "image/png")], s.source)).toBeUndefined();
  });

  it("checks the message budget before each download and caps each stream by what is left", async () => {
    const big = Buffer.concat([MAGIC.png, Buffer.alloc(90)]);
    const s = source({ [`${URLS}a`]: body(big, "image/png"), [`${URLS}b`]: body(big, "image/png"), [`${URLS}c`]: body(big, "image/png") }, { maxMessageBytes: 250 });
    expect(await readInboundFiles([attach("a", "image/png"), attach("b", "image/png"), attach("c", "image/png")], s.source)).toBeUndefined();
    // a and b fit (about 100 each); c is cut by the 50 bytes left, or never requested.
    expect(s.requested.length).toBeLessThanOrEqual(3);
    const exhausted = source({ [`${URLS}a`]: body(Buffer.concat([MAGIC.png, Buffer.alloc(92)]), "image/png"), [`${URLS}b`]: body(MAGIC.png, "image/png") }, { maxMessageBytes: 100 });
    expect(await readInboundFiles([attach("a", "image/png"), attach("b", "image/png")], exhausted.source)).toBeUndefined();
    expect(exhausted.requested).toEqual([`${URLS}a`]);
  });

  it("a message budget of its own can only be lowered", () => {
    expect(resolveInboundFileLimits(undefined).maxMessageBytes).toBe(INBOUND_FILE_MESSAGE_MAX_BYTES);
    expect(() => resolveInboundFileLimits({ maxMessageBytes: INBOUND_FILE_MESSAGE_MAX_BYTES + 1 })).toThrow();
    expect(() => resolveInboundFileLimits({ maxMessageBytes: 0 })).toThrow();
  });

  it("reads a file of exactly the per-file cap and refuses one byte more", async () => {
    const exact = Buffer.concat([MAGIC.png, Buffer.alloc(100 - MAGIC.png.length)]);
    const ok = source({ [`${URLS}f`]: body(exact, "image/png") }, { maxFileBytes: 100 });
    expect(await readInboundFiles([attach("f", "image/png")], ok.source)).toHaveLength(1);
    const over = source({ [`${URLS}f`]: body(Buffer.concat([exact, Buffer.alloc(1)]), "image/png") }, { maxFileBytes: 100 });
    expect(await readInboundFiles([attach("f", "image/png")], over.source)).toBeUndefined();
  });
});

describe("inbound file redirects and credentials", () => {
  const ORIGIN = "https://files.example.test/";
  /** Records each request's URL and Authorization header; `served` answers by URL. */
  function recording(served: Record<string, Handler>, authorization: () => Promise<string> = async () => "Bearer fixture-token", limits?: InboundFileLimits) {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      const reply = served[String(input)];
      return reply ? reply() : new Response("missing", { status: 404 });
    }) as typeof fetch;
    return { calls, source: { fetch: fetcher, allowed: (url: URL) => url.origin === "https://files.example.test", authorization,
      signal: new AbortController().signal, limits: resolveInboundFileLimits(limits) } };
  }
  const redirect = (to: string): Handler => () => new Response(null, { status: 302, headers: { location: to } });
  const bot = (name: string) => ({ url: `${ORIGIN}${name}`, name, mimeType: "image/png", auth: "bot" as const });

  it("refuses a redirect to another origin with no second request and no credential sent there", async () => {
    const s = recording({ [`${ORIGIN}f`]: redirect("https://evil.example.test/x") });
    expect(await readInboundFiles([bot("f")], s.source)).toBeUndefined();
    expect(s.calls.map(call => call.url)).toEqual([`${ORIGIN}f`]);
    expect(s.calls.some(call => call.url.includes("evil"))).toBe(false);
  });

  it("follows a same-origin redirect and keeps the credential on every request to the allowed origin", async () => {
    const s = recording({ [`${ORIGIN}f`]: redirect(`${ORIGIN}g`), [`${ORIGIN}g`]: body(MAGIC.png, "image/png") });
    expect(await readInboundFiles([bot("f")], s.source)).toHaveLength(1);
    expect(s.calls).toEqual([{ url: `${ORIGIN}f`, authorization: "Bearer fixture-token" }, { url: `${ORIGIN}g`, authorization: "Bearer fixture-token" }]);
  });

  it("sends the Authorization header only for a bot-auth attachment", async () => {
    const s = recording({ [`${ORIGIN}f`]: body(MAGIC.png, "image/png") });
    expect(await readInboundFiles([{ ...bot("f"), auth: "none" }], s.source)).toHaveLength(1);
    expect(s.calls).toEqual([{ url: `${ORIGIN}f`, authorization: null }]);
  });

  it("follows three same-origin hops and refuses the fourth", async () => {
    const chain = (hops: number) => Object.fromEntries(Array.from({ length: hops + 1 }, (_unused, index) =>
      [`${ORIGIN}h${index}`, index === hops ? body(MAGIC.png, "image/png") : redirect(`${ORIGIN}h${index + 1}`)]));
    const three = recording(chain(3));
    expect(await readInboundFiles([bot("h0")], three.source)).toHaveLength(1);
    const four = recording(chain(4));
    expect(await readInboundFiles([bot("h0")], four.source)).toBeUndefined();
    expect(four.calls).toHaveLength(4);
  });

  it("refuses a redirect with no Location header", async () => {
    const s = recording({ [`${ORIGIN}f`]: () => new Response(null, { status: 302 }) });
    expect(await readInboundFiles([bot("f")], s.source)).toBeUndefined();
    expect(s.calls).toHaveLength(1);
  });

  it("refuses the message, with no request at all, when the authorization callback throws", async () => {
    const s = recording({ [`${ORIGIN}f`]: body(MAGIC.png, "image/png") }, async () => { throw new Error("no token"); });
    expect(await readInboundFiles([bot("f")], s.source)).toBeUndefined();
    expect(s.calls).toEqual([]);
  });
});
