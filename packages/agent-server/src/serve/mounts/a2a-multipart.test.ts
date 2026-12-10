import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioEntryRunRequest } from "@omega/studio-protocol";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

const TOKEN = Buffer.alloc(32, 41).toString("base64url");
const PRIVATE = Buffer.alloc(32, 42).toString("base64url");
const SECRET_TEXT = "content-that-must-not-echo";
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture() {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const run = { id: "r1", entryId: "greet", threadId: "t1", status: "succeeded", output: "Hello, Ada",
    updatedAt: "2026-11-18T00:00:01Z" };
  const entry = { id: "greet", label: "Greet", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "workflow" }, loadError: null };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null });
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
      };
      if (path === "/studio/v1/entries/greet") return reply(200, entry);
      if (path === "/studio/v1/threads" && method === "POST") return reply(201, { id: "t1", entryId: "greet" });
      if (path === "/studio/v1/threads/t1/runs" && method === "POST") {
        // The upstream applies Studio's own run-request contract, as a direct run would.
        try { parseStudioEntryRunRequest(JSON.parse(text)); }
        catch { return reply(400, { error: { code: "invalid_run", message: PRIVATE } }); }
        return reply(202, run);
      }
      if (path === "/studio/v1/runs/r1" || path === "/studio/v1/runs/r1/join") return reply(200, run);
      return reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth: {}, draining: () => false,
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}/a2a/greet`;
  const runInputs = () => seen.filter((item) => item.method === "POST" && item.path.endsWith("/runs"))
    .map((item) => (item.body as { input: unknown }).input);
  return { url, seen, runInputs };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Binding = { label: string; v1: boolean; raw: (f: Fixture, params: string, stream?: boolean) => Promise<Response>;
  send: (f: Fixture, params: unknown, stream?: boolean) => Promise<Response> };
// `raw` takes the params already serialized, so a test can send a value JSON.stringify cannot build (deep nesting).
const binding = (label: string, v1: boolean, raw: Binding["raw"]): Binding =>
  ({ label, v1, raw, send: (f, params, stream) => raw(f, JSON.stringify(params), stream) });
const rpc = (method: string, params: string) => `{"jsonrpc":"2.0","id":0,"method":${JSON.stringify(method)},"params":${params}}`;
const bindings: Binding[] = [
  binding("JSON-RPC 1.0", true, (f, params, stream) => fetch(f.url, { method: "POST",
    headers: { ...headers, "a2a-version": "1.0", ...(stream ? { accept: "text/event-stream" } : {}) },
    body: rpc(stream ? "SendStreamingMessage" : "SendMessage", params) })),
  binding("JSON-RPC 0.3", false, (f, params, stream) => fetch(f.url, { method: "POST",
    headers: { ...headers, "a2a-version": "0.3", ...(stream ? { accept: "text/event-stream" } : {}) },
    body: rpc(stream ? "message/stream" : "message/send", params) })),
  binding("HTTP+JSON 1.0", true, (f, params, stream) => fetch(`${f.url}/v1/message:${stream ? "stream" : "send"}`, {
    method: "POST", headers: { ...headers, ...(stream ? { accept: "text/event-stream" } : {}) }, body: params }))
];

// Build a binding's own wire shape: 0.3 parts carry `kind` and nest files; 1.0 parts are untagged with url/raw.
const text = (v1: boolean, value: string, extra: Record<string, unknown> = {}) => ({ ...(v1 ? {} : { kind: "text" }), text: value, ...extra });
const data = (v1: boolean, value: unknown) => ({ ...(v1 ? {} : { kind: "data" }), data: value });
const fileUri = (v1: boolean, uri: string, mediaType: string, name: string) => v1
  ? { url: uri, mediaType, filename: name } : { kind: "file", file: { uri, mimeType: mediaType, name } };
const fileBytes = (v1: boolean, bytes: string, mediaType: string, name: string) => v1
  ? { raw: bytes, mediaType, filename: name } : { kind: "file", file: { bytes, mimeType: mediaType, name } };
const send = (v1: boolean, parts: unknown[], extra: Record<string, unknown> = {}) => ({
  message: { ...(v1 ? { role: "ROLE_USER" } : { kind: "message", role: "user" }), messageId: "m1", parts, ...extra },
  configuration: { blocking: true }
});

async function ok(response: Response) {
  const body = await response.text();
  expect(response.status, body).toBe(200);
  expect(body).not.toContain(PRIVATE);
  expect(body).not.toContain('"error"');
}
// `absent` names refused values that must not come back in the error body, raw or JSON-escaped (lens #6490 P2-3).
async function refused(response: Response, binding: Binding, index?: number, absent: readonly string[] = []) {
  expect(response.status).toBe(binding.label.startsWith("HTTP") ? 400 : 200);
  const text = await response.text();
  const body = JSON.parse(text);
  const error = binding.label.startsWith("HTTP") ? body.error : (expect(body).toMatchObject({ jsonrpc: "2.0", id: 0 }), body.error);
  if (binding.label.startsWith("HTTP")) expect(error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT" });
  else expect(error.code).toBe(-32602);
  if (index !== undefined) expect(error.message).toContain(`parts[${index}]`);
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain(PRIVATE);
  expect(serialized).not.toContain(SECRET_TEXT);
  for (const value of absent) { expect(text).not.toContain(value); expect(serialized).not.toContain(JSON.stringify(value).slice(1, -1)); }
}
// Valid but unsupported content (A2A v1.0.1 §3.3.2): JSON-RPC -32005 at HTTP 200, HTTP+JSON 400 with its ErrorInfo reason.
async function unsupported(response: Response, binding: Binding, index: number) {
  const body = await response.json();
  if (binding.label.startsWith("HTTP")) {
    expect(response.status).toBe(400);
    expect(body.error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT",
      details: [expect.objectContaining({ reason: "CONTENT_TYPE_NOT_SUPPORTED" })] });
  } else {
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ jsonrpc: "2.0", id: 0, error: { code: -32005 } });
  }
  expect(body.error.message).toContain(`message.parts[${index}]`);
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain(PRIVATE);
  expect(serialized).not.toContain(SECRET_TEXT);
}
const noRun = (f: Fixture) => expect(f.seen.filter((item) => item.method === "POST")).toEqual([]);

describe.each(bindings)("A2A multi-part messages over $label", (binding) => {
  const { v1 } = binding;

  it("passes two text parts as ordered text content parts, not a joined string", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [text(v1, "Ada"), text(v1, "Lovelace")])));
    expect(f.runInputs()).toEqual([[{ type: "text", text: "Ada" }, { type: "text", text: "Lovelace" }]]);
  });

  it("keeps the order of three text parts", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [text(v1, "third"), text(v1, "first"), text(v1, "second")])));
    expect(f.runInputs()).toEqual([[{ type: "text", text: "third" }, { type: "text", text: "first" },
      { type: "text", text: "second" }]]);
  });

  it("maps a data part to JSON text content after a text part", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [text(v1, "Greet this person"), data(v1, { name: "Ada", tags: [1, null] })])));
    expect(f.runInputs()).toEqual([[{ type: "text", text: "Greet this person" },
      { type: "text", text: JSON.stringify({ name: "Ada", tags: [1, null] }), mimeType: "application/json" }]]);
  });

  it("maps inline file bytes to inline content and an image media type to image content", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "aGVsbG8=", "image/png", "dot.png"), text(v1, "Describe it")])));
    expect(f.runInputs()).toEqual([[{ type: "image", data: "aGVsbG8=", mimeType: "image/png", filename: "dot.png" },
      { type: "text", text: "Describe it" }]]);
  });

  it("refuses an unsupported part kind by its index without echoing content or starting work", async () => {
    const f = await fixture();
    const unknownKind = v1 ? { hologram: SECRET_TEXT } : { kind: "hologram", text: SECRET_TEXT };
    await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), unknownKind, text(v1, "c")])), binding, 1);
    noRun(f);
  });

  it("refuses more than 32 parts before any work and accepts exactly 32", async () => {
    const f = await fixture();
    const parts = (count: number) => Array.from({ length: count }, (_, index) => text(v1, `p${index}`));
    await refused(await binding.send(f, send(v1, parts(33))), binding);
    noRun(f);
    await ok(await binding.send(f, send(v1, parts(32))));
    expect(f.runInputs()).toEqual([parts(32).map((_, index) => ({ type: "text", text: `p${index}` }))]);
  });

  it("refuses a known part field with the wrong type, naming the part index", async () => {
    const f = await fixture();
    await refused(await binding.send(f, send(v1, [text(v1, "a"), text(v1, SECRET_TEXT, { metadata: [] })])), binding, 1);
    await refused(await binding.send(f, send(v1, [text(v1, "a"), data(v1, 1), text(v1, "c", { mediaType: 7 })])), binding, 2);
    noRun(f);
  });

  it("ignores unknown part fields while keeping the part content", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [text(v1, "a", { futureField: { nested: true } }), data(v1, null)])));
    expect(f.runInputs()).toEqual([[{ type: "text", text: "a" }, { type: "text", text: "null", mimeType: "application/json" }]]);
  });

  it("keeps the single text part as the plain string input", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [text(v1, "Ada")])));
    expect(f.runInputs()).toEqual(["Ada"]);
  });

  it("streams a two-part send and runs it with ordered content parts", async () => {
    const f = await fixture();
    const response = await binding.send(f, send(v1, [text(v1, "Ada"), data(v1, { n: 1 })]), true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const body = await response.text();
    expect(body).toMatch(/^data: /);
    expect(body).not.toContain('"error"');
    expect(f.runInputs()).toEqual([[{ type: "text", text: "Ada" }, { type: "text", text: '{"n":1}', mimeType: "application/json" }]]);
  });

  // A provider may fetch a URL with the deployment's credentials or network (Bedrock s3://, Vertex gs://, a
  // self-hosted OpenAI-compatible server), so a file part by reference is refused before any work.
  const URLS = ["https://files.example.test/report.pdf", "s3://bucket/key", "gs://bucket/key", "file:///etc/passwd",
    "http://169.254.169.254/latest/meta-data/", "data:text/plain;base64,aGk="];
  it.each(URLS.flatMap((url) => [false, true].map((stream) => ({ url, stream }))))(
    "refuses a file part by URL ($url, streaming $stream) with -32005 at its index and starts no run", async ({ url, stream }) => {
      const f = await fixture();
      await unsupported(await binding.send(f, send(v1, [fileUri(v1, url, "application/pdf", `${SECRET_TEXT}.pdf`)]), stream), binding, 0);
      await unsupported(await binding.send(f, send(v1, [text(v1, SECRET_TEXT),
        fileUri(v1, url, "application/pdf", "report.pdf")]), stream), binding, 1);
      noRun(f);
    });

  it("still refuses a malformed part before an unsupported URL part", async () => {
    const f = await fixture();
    await refused(await binding.send(f, send(v1, [fileUri(v1, "s3://bucket/key", "application/pdf", "a.pdf"),
      text(v1, SECRET_TEXT, { metadata: [] })])), binding, 1);
    noRun(f);
  });

  it("refuses non-base64 and empty inline file content by its index", async () => {
    const f = await fixture();
    for (const bytes of ["%%%", "YWJjZ", ""]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, bytes, "image/png", "a.png")])), binding, 1);
    }
    noRun(f);
  });

  it("refuses a file part carrying both a URL and inline content by its index", async () => {
    const f = await fixture();
    const both = v1 ? { url: "https://files.example.test/a", raw: "YQ==" }
      : { kind: "file", file: { uri: "https://files.example.test/a", bytes: "YQ==" } };
    await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), both])), binding, 1);
    noRun(f);
  });

  it("refuses a text part with a media type other than text/plain or application/json among others", async () => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [text(v1, SECRET_TEXT),
      text(v1, "# Title", v1 ? { mediaType: "text/markdown" } : { mediaType: "text/markdown" })])), binding, 1);
    noRun(f);
  });

  it("stores the declared media type lowercased and still maps it to its kind", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "aGVsbG8=", "IMAGE/PNG", "dot.png"), text(v1, "Describe it")])));
    expect(f.runInputs()).toEqual([[{ type: "image", data: "aGVsbG8=", mimeType: "image/png", filename: "dot.png" },
      { type: "text", text: "Describe it" }]]);
  });

  it("maps audio and video media types to their kinds and an unknown type to file", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "audio/mpeg", "a.mp3"), fileBytes(v1, "YQ==", "video/mp4", "v.mp4"),
      fileBytes(v1, "YQ==", "application/x-unknown", "u.bin")])));
    expect(f.runInputs()).toEqual([[{ type: "audio", data: "YQ==", mimeType: "audio/mpeg", filename: "a.mp3" },
      { type: "video", data: "YQ==", mimeType: "video/mp4", filename: "v.mp4" },
      { type: "file", data: "YQ==", mimeType: "application/x-unknown", filename: "u.bin" }]]);
  });

  it("refuses a data part too deeply nested to encode with -32602 at its index, not a server error", async () => {
    const f = await fixture();
    const depth = 10_000, deep = "[".repeat(depth) + "]".repeat(depth);
    const params = JSON.stringify(send(v1, [text(v1, SECRET_TEXT), data(v1, "DEEP")])).replace('"DEEP"', deep);
    await refused(await binding.raw(f, params), binding, 1);
    noRun(f);
  });

  it("refuses an over-long or control-character file name by its index", async () => {
    const f = await fixture();
    for (const name of ["a".repeat(256), "a\u0000.png", "a\n.png", "a\u001f.png", "a\u007f.png"]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", "image/png", name)])), binding, 1);
    }
    noRun(f);
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "image/png", "a".repeat(255))])));
  });

  it("compares a text or data part's media type case-insensitively and ignoring parameters", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [text(v1, "a", { mediaType: "Text/Plain" }),
      { ...data(v1, { n: 1 }), mediaType: " APPLICATION/JSON " }, text(v1, "b", { mediaType: "text/plain; charset=utf-8" })])));
    expect(f.runInputs()).toEqual([[{ type: "text", text: "a", mimeType: "text/plain" },
      { type: "text", text: '{"n":1}', mimeType: "application/json" },
      { type: "text", text: "b", mimeType: "text/plain; charset=utf-8" }]]);
    await unsupported(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), text(v1, "# T", { mediaType: "Text/Markdown" })])), binding, 1);
  });

  it("refuses a file name with a C1 control, a bidi or format character, or over 255 code points", async () => {
    const f = await fixture();
    for (const name of ["a\u0085.png", "a\u202e.png", "a\u200b.png", "a\u2028.png", "😀".repeat(256)]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", "image/png", name)])), binding, 1);
    }
    noRun(f);
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "image/png", "😀".repeat(255))])));
    expect(f.runInputs()).toEqual([[{ type: "image", data: "YQ==", mimeType: "image/png", filename: "😀".repeat(255) }]]);
  });

  it("refuses a media type that is not type/subtype by its index and keeps valid parameters", async () => {
    const f = await fixture();
    for (const type of ["image", "image/", "/png", "image/png/x", "im age/png", "image/p ng", "image/png; =x"]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", type, "a.png")])), binding, 1);
    }
    noRun(f);
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "Text/Plain; Charset=UTF-8", "a.txt")])));
    expect(f.runInputs()).toEqual([[{ type: "file", data: "YQ==", mimeType: "text/plain; charset=utf-8", filename: "a.txt" }]]);
  });

  it("stores only the media type it validated: no line break, tab or other space inside it (lens #6489 P2)", async () => {
    const f = await fixture();
    for (const type of ["text/plain;\r\n\r\nfoo=bar", "text/plain ;charset=utf-8", "text/plain;\tcharset=utf-8", "text/plain;  charset=utf-8",
      "text/plain; charset=utf-8", "text/plain;　charset=utf-8", "text/plain ;charset=utf-8",
      "text/plain; charset =utf-8"]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", type, "a.txt")])), binding, 1);
    }
    noRun(f);
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", " text/plain;charset=utf-8;format=flowed ", "a.txt")])));
    expect(f.runInputs()).toEqual([[{ type: "file", data: "YQ==", mimeType: "text/plain;charset=utf-8;format=flowed", filename: "a.txt" }]]);
  });

  it("refuses a control, format or line character in a quoted parameter, a repeated parameter, and an over-long media type (lens #6489 P3s)", async () => {
    const f = await fixture();
    const quoted = ["\u0001", "\u000b", "\u007f", "\u0085", "‮", "​", " "].map((c) => `text/plain; title="a${c}b"`);
    for (const type of [...quoted, "text/plain; charset=utf-8; charset=utf-16", `text/plain; x="${"a".repeat(250)}"`,
      `text/plain${Array.from({ length: 9 }, (_, i) => `; p${i}=v`).join("")}`]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", type, "a.txt")])), binding, 1);
    }
    noRun(f);
    const eight = `text/plain${Array.from({ length: 8 }, (_, i) => `; p${i}=v`).join("")}`;
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", 'text/plain; title="a b"', "a.txt"), fileBytes(v1, "YQ==", eight, "b.txt")])));
    expect(f.runInputs()).toEqual([[{ type: "file", data: "YQ==", mimeType: 'text/plain; title="a b"', filename: "a.txt" },
      { type: "file", data: "YQ==", mimeType: eight, filename: "b.txt" }]]);
  });

  it("refuses a file name with a lone surrogate and keeps a paired one (lens #6489 P3-5)", async () => {
    const f = await fixture();
    for (const name of ["a\ud800.png", "a\udc00.png", "\ud83d"]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", "image/png", name)])), binding, 1);
    }
    noRun(f);
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "image/png", "a😀.png")])));
  });

  it("pins the media type parameter grammar and refuses large hostile values without echoing them (lens #6490 P2-1, P2-2)", async () => {
    const f = await fixture();
    const hostile = ["image/png;", "image/png;;", "image/png; zqa", "image/png; zqb=", "image/png; zqc=b c", "image/png; zqd=b/c",
      'image/png; zqe="b', 'image/png; zqf="b\\"c"', "image/png\r\nX-Zqg: 1", "image/png; zqh=\u0000", "imàge/png", "image／png",
      `image/${"z".repeat(128)}`, `image/png${"; a=b".repeat(20_000)}`, `image/png; zqi="${"\\".repeat(60_000)}"`];
    for (const type of hostile) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", type, "a.png")])), binding, 1, [type]);
    }
    noRun(f);
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", `image/${"z".repeat(127)}`, "a.bin"),
      fileBytes(v1, "YQ==", 'text/plain; title="b c;d"', "b.txt"), fileBytes(v1, "YQ==", 'text/plain; name="A.PNG"', "c.txt")])));
    // The whole stored value is lowercased, quoted parameter values included (pinned, lens #6490 P3-3).
    expect(f.runInputs()).toEqual([[{ type: "image", data: "YQ==", mimeType: `image/${"z".repeat(127)}`, filename: "a.bin" },
      { type: "file", data: "YQ==", mimeType: 'text/plain; title="b c;d"', filename: "b.txt" },
      { type: "file", data: "YQ==", mimeType: 'text/plain; name="a.png"', filename: "c.txt" }]]);
  });

  it("decides the kind from type/subtype alone, with or without parameters (lens #6490 P3-2)", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [{ ...data(v1, { n: 1 }), mediaType: "application/json; charset=utf-8" },
      fileBytes(v1, "YQ==", " image/svg+xml ", "a.svg"), fileBytes(v1, "YQ==", "image/svg+XML", "b.svg"),
      fileBytes(v1, "YQ==", "image/svg+xml;charset=utf-8", "c.svg"), fileBytes(v1, "YQ==", "image/svg", "d.svg"),
      fileBytes(v1, "YQ==", "image/png; x=y", "e.png")])));
    expect(f.runInputs()).toEqual([[{ type: "text", text: '{"n":1}', mimeType: "application/json" },
      { type: "file", data: "YQ==", mimeType: "image/svg+xml", filename: "a.svg" },
      { type: "file", data: "YQ==", mimeType: "image/svg+xml", filename: "b.svg" },
      { type: "file", data: "YQ==", mimeType: "image/svg+xml;charset=utf-8", filename: "c.svg" },
      { type: "image", data: "YQ==", mimeType: "image/svg", filename: "d.svg" },
      { type: "image", data: "YQ==", mimeType: "image/png; x=y", filename: "e.png" }]]);
    await unsupported(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), text(v1, "# T", { mediaType: "text/markdown; charset=utf-8" })])), binding, 1);
  });

  it("refuses every control, format, bidi, separator and tag character class edge in a file name and keeps ordinary non-ASCII (lens #6490 P3-1)", async () => {
    const f = await fixture();
    for (const c of ["\u0080", "\u009f", "­", "؜", "‎", "‏", "‪", "⁦", "⁩", "⁠", " ", "﻿", "\u{e0001}", "\u{e007f}"]) {
      await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileBytes(v1, "YQ==", "image/png", `zq${c}.png`)])), binding, 1, [`zq${c}.png`]);
    }
    noRun(f);
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "image/png", "a b.png"), fileBytes(v1, "YQ==", "image/png", "été.png"),
      fileBytes(v1, "YQ==", "image/png", "文件.png")])));
  });

  it("answers a URL part at a later index with -32005 whatever its scheme, and a bad media type on it with -32602 (lens #6490 P3-4)", async () => {
    const f = await fixture();
    for (const uri of ["file:///etc/passwd", "http://169.254.169.254/latest/meta-data/", "data:image/png;base64,YQ=="]) {
      await unsupported(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileUri(v1, uri, "image/png", "a.png")])), binding, 1);
    }
    await refused(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), fileUri(v1, "https://files.example.test/a.png", "image", "a.png")])), binding, 1,
      ["files.example.test"]);
    expect(JSON.stringify(f.seen)).not.toContain("169.254.169.254");
    expect(JSON.stringify(f.seen)).not.toContain("/etc/passwd");
    noRun(f);
  });

  it("treats an SVG as a generic file, not an image", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "image/svg+xml", "a.svg"), fileBytes(v1, "YQ==", "IMAGE/SVG+XML; x=y", "b.svg")])));
    expect(f.runInputs()).toEqual([[{ type: "file", data: "YQ==", mimeType: "image/svg+xml", filename: "a.svg" },
      { type: "file", data: "YQ==", mimeType: "image/svg+xml; x=y", filename: "b.svg" }]]);
  });

  it("never forwards a URL: no run request carries one", async () => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [fileUri(v1, "https://files.example.test/a.png", "image/png", "a.png")])), binding, 0);
    expect(JSON.stringify(f.seen)).not.toContain("files.example.test");
    noRun(f);
  });

  it("keeps a lone data part as the plain data input", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [data(v1, { name: "Ada" })])));
    expect(f.runInputs()).toEqual([{ name: "Ada" }]);
  });

  it("passes a lone file part as a one-element content array", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [fileBytes(v1, "YQ==", "application/pdf", "a.pdf")])));
    expect(f.runInputs()).toEqual([[{ type: "file", data: "YQ==", mimeType: "application/pdf", filename: "a.pdf" }]]);
  });

  it("streams a send with an inline file part", async () => {
    const f = await fixture();
    const response = await binding.send(f, send(v1, [text(v1, "Describe it"), fileBytes(v1, "aGVsbG8=", "image/png", "dot.png")]), true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(await response.text()).not.toContain('"error"');
    expect(f.runInputs()).toEqual([[{ type: "text", text: "Describe it" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png", filename: "dot.png" }]]);
  });
});

describe.each(bindings.filter((binding) => binding.v1))("A2A v1 message forward compatibility over $label", (binding) => {
  it("ignores unknown v1 Message fields", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(true, [{ text: "Ada" }, { text: "B" }], { futureField: 1, futureObject: { a: [] } })));
    expect(f.runInputs()).toEqual([[{ type: "text", text: "Ada" }, { type: "text", text: "B" }]]);
  });

  it("still type-checks known v1 Message fields", async () => {
    const f = await fixture();
    for (const extra of [{ contextId: 5 }, { metadata: [] }, { extensions: "x" }, { referenceTaskIds: [1] }, { taskId: "" }]) {
      await refused(await binding.send(f, send(true, [{ text: "Ada" }, { text: "B" }], { futureField: true, ...extra })), binding);
    }
    noRun(f);
  });
});

describe.each(bindings.filter((binding) => !binding.v1))("A2A 0.3 message strictness over $label", (binding) => {
  it("refuses an unknown 0.3 Message field and starts no run", async () => {
    const f = await fixture();
    await refused(await binding.send(f, send(false, [text(false, SECRET_TEXT), text(false, "B")], { futureField: 1 })), binding);
    noRun(f);
  });

  it("refuses a 0.3 file part carrying the 1.0 part-level mediaType or filename by its index", async () => {
    const f = await fixture();
    for (const extra of [{ mediaType: "image/png" }, { filename: "a.png" }]) {
      await refused(await binding.send(f, send(false, [text(false, SECRET_TEXT),
        { ...fileBytes(false, "YQ==", "image/png", "a.png"), ...extra }])), binding, 1);
    }
    noRun(f);
  });
});

// A lone data part whose value is an array of Omega content parts is read as multimodal content, and a remote location in
// it would let a provider fetch with the deployment's credentials or network. Every such location is refused like a file by
// URL: only a well-formed data: URL is inline content.
describe.each(bindings)("A2A content parts that name a remote location over $label", (binding) => {
  const { v1 } = binding;
  const REMOTE = ["https://169.254.169.254/x", "http://host.example.test/x", "s3://bucket/key", "gs://bucket/key", "file:///etc/passwd",
    "//host.example.test/x", "ftp://host.example.test/x", "acme-store://bucket/x", "HtTpS://host.example.test/x", "S3://bucket/key",
    "images/x.png", "  https://host.example.test/x", "data:text/html,<script>1</script>", "data:image/png;base64,", "data:image/png;base64,%%%"];

  it.each(REMOTE)("refuses a lone data part of content parts with the url %j at index 0 and starts no run", async (url) => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image", url }])])), binding, 0);
    await unsupported(await binding.send(f, send(v1, [text(v1, SECRET_TEXT), data(v1, [{ type: "image", url }])])), binding, 1);
    noRun(f);
  });

  it("refuses the same url when the part is streamed", async () => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "file", url: "s3://bucket/key" }])]), true), binding, 0);
    noRun(f);
  });

  it.each(["image_url", "imageUrl", "file_url", "fileUrl", "fileUri", "file_uri", "uri", "href", "src", "source_url"])(
    "refuses a remote location in the alias field %s", async (field) => {
      const f = await fixture();
      await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image", [field]: "https://host.example.test/x" }])])), binding, 0);
      await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image", [field]: { url: "s3://bucket/key" } }])])), binding, 0);
      noRun(f);
    });

  it("refuses a remote location in a source object and in content parts nested at depth 2", async () => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image", source: { url: "gs://bucket/key" } }])])), binding, 0);
    await unsupported(await binding.send(f, send(v1, [data(v1,
      [{ type: "text", text: "x", parts: [{ type: "file", parts: [{ type: "image", url: "https://host.example.test/x" }] }] }])])), binding, 0);
    await unsupported(await binding.send(f, send(v1, [data(v1, { type: "file", parts: [{ type: "image", url: "s3://bucket/key" }] })])), binding, 0);
    noRun(f);
  });

  it("echoes nothing of the refused request", async () => {
    const f = await fixture();
    const response = await binding.send(f, send(v1, [data(v1, [{ type: "image", url: "https://host.example.test/secret-path" }])]));
    expect(await response.text()).not.toContain("secret-path");
    noRun(f);
  });

  it("runs a well-formed data: url, mixed case, as before", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [data(v1, [{ type: "image", url: "DATA:image/png;base64,aGVsbG8=" }])])));
    expect(f.runInputs()).toEqual([[{ type: "image", url: "DATA:image/png;base64,aGVsbG8=" }]]);
  });

  it("runs inline content parts and ordinary JSON with a url key as before", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [data(v1, [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }])])));
    await ok(await binding.send(f, send(v1, [data(v1, { url: "https://host.example.test/x", note: "kept" })])));
    await ok(await binding.send(f, send(v1, [data(v1, [{ url: "https://host.example.test/x" }, { type: "link", url: "https://host.example.test/y" }])])));
    expect(f.runInputs()).toEqual([[{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      { url: "https://host.example.test/x", note: "kept" },
      [{ url: "https://host.example.test/x" }, { type: "link", url: "https://host.example.test/y" }]]);
  });
});

// Provider-shaped content names a remote location under keys and types other than Omega's own six: an entry that forwards raw
// provider messages would let the provider fetch it. Every shape is refused with a remote location and accepted with a data: URL.
const DATA_URL = "data:image/png;base64,aGVsbG8=";
const SHAPES: Array<[string, (location: string) => unknown]> = [
  ["OpenAI chat image_url object", (u) => ({ type: "image_url", image_url: { url: u } })],
  ["OpenAI responses input_image", (u) => ({ type: "input_image", image_url: u })],
  ["OpenAI responses input_file", (u) => ({ type: "input_file", file_url: u })],
  ["OpenAI input_audio", (u) => ({ type: "input_audio", url: u })],
  ["Anthropic document url source", (u) => ({ type: "document", source: { type: "url", url: u } })],
  ["Gemini fileData", (u) => ({ fileData: { fileUri: u } })],
  ["Gemini file_data", (u) => ({ file_data: { file_uri: u } })],
  ["Gemini inlineData with a url", (u) => ({ inlineData: { mimeType: "image/png", url: u } })],
  ["Bedrock image source", (u) => ({ image: { source: { url: u } } })],
  ["video_url", (u) => ({ type: "video_url", video_url: { url: u } })],
  ["untyped image_url", (u) => ({ image_url: u })],
  // Alias keys: any image/audio/video/file/document/media/pdf url or uri key, in any case or separator, and gcsUri.
  ["camel-case imageUrl", (u) => ({ imageUrl: u })],
  ["imageURL", (u) => ({ imageURL: u })],
  ["image_uri", (u) => ({ image_uri: u })],
  ["Vertex gcsUri", (u) => ({ gcsUri: u })],
  ["fileUri with a mimeType", (u) => ({ fileUri: u, mimeType: "image/png" })],
  ["file_uri directly on a part", (u) => ({ file_uri: u })],
  ["mediaUrl", (u) => ({ mediaUrl: u })],
  ["audioUrl", (u) => ({ audioUrl: u })],
  ["video_uri", (u) => ({ video_uri: u })],
  ["documentUrl", (u) => ({ documentUrl: u })],
  ["pdf-url", (u) => ({ "pdf-url": u })],
  ["a uri key beside a mimeType", (u) => ({ contentUri: u, mimeType: "application/pdf" })],
  ["a lowercase uri key beside a mimeType", (u) => ({ contenturi: u, mimeType: "application/pdf" })],
  ["IMAGEURL in capitals", (u) => ({ IMAGEURL: u })],
  // Further provider type names, and a type with surrounding spaces or control characters.
  ["LangChain media", (u) => ({ type: "media", url: u })],
  ["image_file", (u) => ({ type: "image_file", url: u })],
  ["audio_file", (u) => ({ type: "audio_file", url: u })],
  ["input_video", (u) => ({ type: "input_video", url: u })],
  ["pdf", (u) => ({ type: "pdf", url: u })],
  ["document_url", (u) => ({ type: "document_url", url: u })],
  ["file_data as a type", (u) => ({ type: "file_data", url: u })],
  ["a type with surrounding spaces", (u) => ({ type: " Image ", url: u })],
  ["a type with a NUL", (u) => ({ type: "image\u0000", url: u })],
  // An array under a media node is transparent: its untyped elements are content too.
  ["an untyped element in an array under a file part", (u) => ({ type: "file", files: [{ url: u }] })],
  ["an untyped source in an array under a document", (u) => ({ type: "document", sources: [{ url: u }] })]
];
describe.each(bindings)("provider-shaped content parts over $label", (binding) => {
  const { v1 } = binding;
  it.each(SHAPES)("refuses %s with an https url, alone and inside an array of parts, and starts no run", async (_name, shape) => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, shape("https://host.example.test/x"))])), binding, 0);
    await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "text", text: "hi" }, shape("gs://bucket/x")])])), binding, 0);
    noRun(f);
  });
  it.each(SHAPES)("accepts %s with a well-formed data: url", async (_name, shape) => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [data(v1, shape(DATA_URL))])));
  });
  it("refuses a provider file reference (file_id, fileId) under a binary content part, alone and inside an array of parts", async () => {
    const f = await fixture();
    for (const shape of [{ type: "file", file: { file_id: "file-abc" } }, { type: "image_file", image_file: { file_id: "file-abc" } },
      { type: "document", source: { type: "file", fileId: "file-abc" } }]) {
      await unsupported(await binding.send(f, send(v1, [data(v1, shape)])), binding, 0);
      await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "text", text: "hi" }, shape])])), binding, 0);
    }
    noRun(f);
  });
  // Business JSON that carries a media key or type is held to the same rule (documented): it is refused unless its location is
  // a data: URL, even though it is not a model content part.
  it("refuses business JSON that carries a media key or type with a remote location, as documented", async () => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, { name: "Widget", image_url: "https://cdn.example.test/p.png" })])), binding, 0);
    await unsupported(await binding.send(f, send(v1, [data(v1,
      [{ type: "document", title: "Policy", url: "https://intranet.example.test/doc/12" }])])), binding, 0);
    await unsupported(await binding.send(f, send(v1, [data(v1, { type: "file", link: "https://crm.example.test/a/1" })])), binding, 0);
    noRun(f);
  });
  it("holds a data: URL to a well-formed media type and base64 payload", async () => {
    const f = await fixture();
    for (const url of ["data:image/png,raw", "data:image/png;base64,aGVs\nbG8", "data://host.example.test/x", "data:;base64,aGVsbG8=",
      "data:image/png;base64", "data:image/png;base64,aGVsbG8"]) {
      await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image", url }])])), binding, 0);
    }
    noRun(f);
    for (const url of ["DATA:IMAGE/PNG;BASE64,aGVsbG8=", "data:text/plain;charset=utf-8;base64,aGVsbG8="]) {
      await ok(await binding.send(f, send(v1, [data(v1, [{ type: "file", url }])])));
    }
    expect(f.runInputs()).toEqual([[{ type: "file", url: "DATA:IMAGE/PNG;BASE64,aGVsbG8=" }],
      [{ type: "file", url: "data:text/plain;charset=utf-8;base64,aGVsbG8=" }]]);
  });
  // A media key is a FULL match on the folded key (case, `_` and `-` removed), never a substring: `thumbnailImageUrl` and
  // `profileUrl` alone do not make an object media. Under a media node every location-like field, these included, is held to
  // the data: rule.
  it("decides thumbnailImageUrl and profileUrl by full key match: alone they run, under a media node they are refused", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [data(v1, { name: "Widget", thumbnailImageUrl: "https://cdn.example.test/t.png", profileUrl: "https://host.example.test/u/1" })])));
    expect(f.runInputs()).toHaveLength(1);
    await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image", thumbnailImageUrl: "https://cdn.example.test/t.png" }])])), binding, 0);
    await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image", profileUrl: "https://host.example.test/u/1" }])])), binding, 0);
    expect(f.runInputs()).toHaveLength(1);
  });
  // Under a media node a field names a location when one of its words (split at case changes, digits and any character other
  // than a letter or digit) is url, urls, uri, uris, href, hrefs, src, srcs, srcset, srcsets, link, links, location or locations, or when the whole
  // folded key is one of them or a media url/uri key: each is held to the data: rule.
  it.each(["thumbnailImageUrl", "profile_url", "fileUri", "s3Location", "srcSet", "srcset", "imageLinks", "imageURLs", "URL",
    "download-link", "LOCATIONS", "url2", "imageurl", "IMAGEURL"])("holds the location field %s under a media node to the data: rule", async (field) => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: "https://host.example.test/x" })])), binding, 0);
    noRun(f);
    await ok(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: DATA_URL })])));
  });
  // Under a media node a field also names a location when one of its words, or its whole folded key, ends in one of those
  // words: an all-lowercase compound such as downloadurl, sourceurl, contenturl, imagesrc or permalink. An ordinary word with
  // such an ending (curl, blink, allocation, ...) is matched whole, never as an ending, so docurl, weblink, physicallocation,
  // storelocation, protocollocation, maxallocation and imagecurl stay held; colocation and unlink can name a place or an action
  // link and stay held. The plurals hrefs, srcs and srcsets count like urls (hrefs, imageSrcs, imageHREFs, srcsets).
  it.each(["downloadurl", "sourceurl", "contenturl", "imagesrc", "permalink", "hyperlink", "deeplink", "backlink", "DOWNLOADURL",
    "downloadURl", "downloadurl2", "thumbnailsrcset", "previewhref", "storagelocation", "attachmenturis", "docurl", "weblink",
    "physicallocation", "storelocation", "protocollocation", "colocation", "unlink", "hrefs", "imageSrcs", "imageHREFs", "srcsets",
    "maxallocation", "imagecurl"])("holds the compound location field %s under a media node to the data: rule", async (field) => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: "https://host.example.test/x" })])), binding, 0);
    noRun(f);
    await ok(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: DATA_URL })])));
  });
  // Under a media node a field names a location when its folded key (case-folded, `_`, `-`, `.` and spaces removed) contains
  // url, uri, href, src, link or location anywhere, unless each such place lies inside one of the ordinary words written as a
  // whole word of the key. A location word followed by more letters (URLpath, urllist, hrefvalue, linktarget, imageurlv2), a
  // link-ish word (linked, linkedAccount, hreflang, srcdoc, urlencoded), a split location word (u.r.l, U R L) and an ordinary
  // word that is only part of a word (securitylevel, insecurity) are all held.
  it.each(["URLpath", "URLlist", "HREFlist", "imageURLlist", "urllist", "URLLIST", "srcpath", "hrefvalue", "linktarget", "locationlist",
    "sourceurlstring", "imageurlv2", "urlhd", "linkedAccount", "linked", "srcdoc", "urlencoded", "hreflang", "u.r.l", "U R L",
    "securitylevel", "insecurity"])("holds the field %s, whose folded key contains a location word, under a media node to the data: rule", async (field) => {
    const f = await fixture();
    await unsupported(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: "https://host.example.test/x" })])), binding, 0);
    noRun(f);
    await ok(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: DATA_URL })])));
  });
  // An ordinary word counts only as a whole word of the key: where its first letters may end the word before (picUrl, webLink,
  // physicalLocation, storeLocation, protocolLocation, colLocation), the key is split there (cUrl, c_url, bLink) or a location
  // word follows it (imageCurlUrl, CurlInk, secUriType), the key is held.
  it.each(["DOCurl", "PICurl", "RPCurl", "DOCurls", "WEBlink", "DBlink"])(
    "holds the field %s, where a run of capitals ends inside the ordinary word, under a media node to the data: rule", async (field) => {
      const f = await fixture();
      await unsupported(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: "https://host.example.test/x" })])), binding, 0);
      noRun(f);
      await ok(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: DATA_URL })])));
    });
  it.each(["cUrl", "c_url", "cURL", "picUrl", "docUrl", "bLink", "webLink", "globalLocation", "physicalLocation", "storeLocation",
    "protocolLocation", "colLocation", "transLocation", "alLocation", "secUriType", "imageCurlUrl", "CurlInk", "securityUrl"])(
    "holds the field %s, which is not an ordinary word, under a media node to the data: rule", async (field) => {
      const f = await fixture();
      await unsupported(await binding.send(f, send(v1, [data(v1, { type: "image", [field]: "https://host.example.test/x" })])), binding, 0);
      noRun(f);
    });
  // Under a media node a key that is, or has as a whole word, one of the ordinary words security, securities, maturity,
  // maturities, curl, blink, allocation, relocation, dislocation, collocation or translocation (or their plurals) is not held.
  it("runs media nodes whose keys are ordinary words (security, maturity, allocation, curl)", async () => {
    const f = await fixture();
    const values = [[{ type: "document", title: "Policy", reviewers: [{ name: "A", security: "internal" }] }], { type: "media", maturity: "PG" },
      { type: "file", allocation: "eu-west" }, { type: "image", curl: "curl https://host.example.test/x" }];
    for (const value of values) await ok(await binding.send(f, send(v1, [data(v1, value)])));
    expect(f.runInputs()).toEqual(values);
  });
  // Each ordinary word runs alone, in any case, as a word of a longer key (maxAllocation, max_allocation, imageCurl,
  // contentSecurity, security_level, curlCommand) and in its plural.
  it("runs media nodes whose keys are ordinary words or carry one as a whole word (curl, blink, allocation, ..., security, maturity)", async () => {
    const f = await fixture();
    const fields = ["curl", "curls", "CURL", "blink", "blinks", "allocation", "allocations", "relocation", "relocations", "dislocation",
      "dislocations", "collocation", "collocations", "translocation", "translocations", "security", "maturity", "maxAllocation",
      "max_allocation", "imageCurl", "securities", "SECURITIES", "maturities", "contentSecurity", "security_level", "maturity_date",
      "curlCommand", "imageBlink", "budgetAllocation"];
    const values = fields.map((field) => ({ type: "image", [field]: "https://host.example.test/x" }));
    for (const value of values) await ok(await binding.send(f, send(v1, [data(v1, value)])));
    expect(f.runInputs()).toEqual(values);
  });
  it("refuses a provider file reference under a media node whatever its value, a data: URL, an empty object or null included", async () => {
    const f = await fixture();
    for (const fileId of [DATA_URL, {}, null]) {
      await unsupported(await binding.send(f, send(v1, [data(v1, { type: "file", file: { file_id: fileId } })])), binding, 0);
      await unsupported(await binding.send(f, send(v1, [data(v1, [{ type: "image_file", image_file: { fileId } }])])), binding, 0);
    }
    noRun(f);
  });
  it("runs a plain business object with a url key outside these shapes unchanged", async () => {
    const f = await fixture();
    await ok(await binding.send(f, send(v1, [data(v1, { callback: { url: "https://host.example.test/hook" }, image: "logo", source: { url: "https://host.example.test/s" } })])));
    expect(f.runInputs()).toHaveLength(1);
  });
});
