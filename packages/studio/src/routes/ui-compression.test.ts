import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { findStudioUiApp, STUDIO_UI_NONCE_PLACEHOLDER } from "@omega/studio-ui";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { setStudioUiLocatorForTests } from "./ui-assets.js";

const html = `<!doctype html><script nonce="${STUDIO_UI_NONCE_PLACEHOLDER}"></script><!--${"é".repeat(330)}-->`;
const script = Buffer.from("console.log('café');\n".repeat(160));
const font = Buffer.alloc(2048, 171);
const css = Buffer.from("body{margin:0}");
let dir: string;
let server: StudioServerHandle;
let restore: () => void;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "studio-compression-"));
  await mkdir(path.join(dir, "assets"));
  const files = [
    { name: "main-ABC.js", contentType: "text/javascript; charset=utf-8", body: script },
    { name: "font-DEF.woff2", contentType: "font/woff2", body: font },
    { name: "style-GHI.css", contentType: "text/css", body: css }
  ];
  for (const file of files) await writeFile(path.join(dir, "assets", file.name), file.body);
  await writeFile(path.join(dir, "index.html"), html);
  await writeFile(path.join(dir, "asset-manifest.json"), JSON.stringify({ protocol: "studio-ui-assets/1", files: files.map(({ name, contentType }) => ({ name, contentType })) }));
  restore = setStudioUiLocatorForTests(() => findStudioUiApp([dir]));
  server = await startStudioServer({ store: new InMemoryWorkflowRunStore(), fixture: { workflow: {
    id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "edge", source: "input", target: "final" }]
  } } });
});
afterAll(async () => { restore?.(); await server?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });

// node:http exposes the actual representation, without fetch's automatic decompression.
async function readWire(route: string, headers: Record<string, string> = {}) {
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    get(`${server.url}${route}`, { headers }, resolve).once("error", reject);
  });
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return { status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) };
}

describe("Studio static content negotiation", () => {
  it("encodes the rendered HTML with its response nonce and exact wire length", async () => {
    for (const [route, accept] of [["/", "gzip, br"], ["/index.html", "gzip"], ["/index.html", ""]] as const) {
      const response = await readWire(route, accept ? { "accept-encoding": accept } : {});
      expect(response.status).toBe(200);
      const coding = accept.includes("br") ? "br" : accept || undefined;
      expect(response.headers["content-encoding"]).toBe(coding);
      expect(response.headers.vary?.toLowerCase().split(/,\s*/)).toContain("accept-encoding");
      expect(response.headers["content-length"]).toBe(String(response.bytes.length));
      expect(response.headers["cache-control"]).toBe("no-cache");
      const nonce = /script-src 'nonce-([^']+)'/.exec(String(response.headers["content-security-policy"]))?.[1];
      expect(nonce).toBeTruthy();
      const body = coding === "br" ? brotliDecompressSync(response.bytes) : coding === "gzip" ? gunzipSync(response.bytes) : response.bytes;
      expect(body).toEqual(Buffer.from(html.replace(STUDIO_UI_NONCE_PLACEHOLDER, nonce!)));
    }
  });

  it("serves the exact JS bytes in the preferred acceptable encoding", async () => {
    for (const [accept, coding] of [["gzip, br", "br"], ["br;q=0.3, GZip;q=0.8", "gzip"], ["br;q=0, *;q=1", "gzip"],
      ["br;q=0, gzip;q=0", undefined], ["identity, gzip;q=0.5", undefined], ["", undefined]] as const) {
      const response = await readWire("/assets/main-ABC.js", accept ? { "accept-encoding": accept } : {});
      expect(response.status).toBe(200);
      expect(response.headers["content-encoding"], accept).toBe(coding);
      expect(response.headers.vary?.toLowerCase().split(/,\s*/)).toContain("accept-encoding");
      expect(response.headers["content-length"]).toBe(String(response.bytes.length));
      expect(response.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(coding === "br" ? brotliDecompressSync(response.bytes) : coding === "gzip" ? gunzipSync(response.bytes) : response.bytes).toEqual(script);
    }
  });

  it("skips font and tiny CSS bodies and respects identity exclusions", async () => {
    for (const [file, bytes] of [["font-DEF.woff2", font], ["style-GHI.css", css]] as const) {
      const response = await readWire(`/assets/${file}`, { "accept-encoding": "gzip, br" });
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(response.bytes).toEqual(bytes);
      expect(response.headers["content-length"]).toBe(String(bytes.length));
      expect((await readWire(`/assets/${file}`, { "accept-encoding": "*;q=0" })).status).toBe(406);
    }
  });

  it("revalidates hashed assets across encodings with a weak validator", async () => {
    const raw = await readWire("/assets/main-ABC.js");
    expect(raw.headers.etag).toMatch(/^W\/".+"$/);
    const validated = await readWire("/assets/main-ABC.js", { "accept-encoding": "br", "if-none-match": raw.headers.etag! });
    expect(validated.status).toBe(304);
    expect(validated.headers.etag).toBe(raw.headers.etag);
    expect(validated.headers.vary?.toLowerCase().split(/,\s*/)).toContain("accept-encoding");
    expect(validated.bytes).toHaveLength(0);
    expect(validated.headers.vary?.toLowerCase().split(/,\s*/)).toContain("origin");
    const fontTag = (await readWire("/assets/font-DEF.woff2")).headers.etag!;
    expect(fontTag).not.toBe(raw.headers.etag);
    const different = await readWire("/assets/main-ABC.js", { "accept-encoding": "gzip", "if-none-match": fontTag });
    expect(different.status).toBe(200);
    expect(different.headers.etag).toBe(raw.headers.etag);
    expect(gunzipSync(different.bytes)).toEqual(script);
    expect((await readWire("/assets/main-ABC.js", { "if-match": fontTag, "if-none-match": raw.headers.etag! })).status).toBe(412);
  });
});
