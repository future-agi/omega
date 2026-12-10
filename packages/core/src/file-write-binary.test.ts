import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vitest";

import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import {
  decodeBase64FileContent,
  FILE_WRITE_BINARY_DEFAULT_MAX_BYTES,
  FILE_WRITE_BINARY_MAX_BYTES_CEILING,
  resolveBinaryWriteMaxBytes
} from "./file-write-binary.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type { AgentSpec, JsonObject, JsonValue, LearningItem, MemoryRecord, Sandbox, ToolExecutionContext } from "./types.js";

/**
 * `file_write` with `encoding: "base64"`: a model that holds a file's BYTES writes exactly those bytes,
 * through a real LocalSandbox (real files), under the same confinement as a text write.
 */

const roots: string[] = [];
function freshRoot(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-binary-write-")));
  roots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const agent: AgentSpec = { id: "binary-write", name: "Binary write", instructions: "x", model: "test", sandbox: { mode: "local" } };

function setup(sandbox: Sandbox, maxBinaryWriteBytes?: number) {
  const toolkit = createFullAccessAgentToolkit({ ...(maxBinaryWriteBytes !== undefined ? { maxBinaryWriteBytes } : {}) });
  const context: ToolExecutionContext = {
    runId: "run",
    traceId: "trace",
    agent,
    sessionId: "session",
    sandbox,
    remember: async (record) => ({ id: "m", createdAt: "t", updatedAt: "t", ...record }) as MemoryRecord,
    learn: async (): Promise<LearningItem | undefined> => undefined
  };
  return async (input: JsonObject) => toolkit.registry.execute("file_write", input, context);
}

const body = (result: { content?: JsonValue }): Record<string, JsonValue> => result.content as Record<string, JsonValue>;

/** A real PNG: signature, IHDR, IDAT (zlib) and IEND, with correct CRCs. */
function png(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (data: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of data) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(typed));
    return Buffer.concat([len, typed, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
  const pixels = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

describe("decodeBase64FileContent", () => {
  it("decodes standard base64 exactly, with whitespace, a data URL prefix and missing padding", () => {
    const bytes = Buffer.from([0, 1, 2, 0xfe, 0xff, 0x80, 0x7f]);
    const encoded = bytes.toString("base64");
    expect(decodeBase64FileContent(encoded, 1024)).toEqual({ ok: true, bytes });
    expect(decodeBase64FileContent(`${encoded.slice(0, 4)}\n ${encoded.slice(4)}\r\n`, 1024)).toEqual({ ok: true, bytes });
    expect(decodeBase64FileContent(`data:image/png;base64,${encoded}`, 1024)).toEqual({ ok: true, bytes });
    expect(decodeBase64FileContent(encoded.replace(/=+$/u, ""), 1024)).toEqual({ ok: true, bytes });
    expect(decodeBase64FileContent("", 1024)).toEqual({ ok: true, bytes: Buffer.alloc(0) });
  });

  it("refuses content that would decode to different bytes than the model meant", () => {
    expect(decodeBase64FileContent("abc$def=", 1024)).toMatchObject({ ok: false, error: expect.stringContaining("not valid base64") });
    expect(decodeBase64FileContent("a-b_", 1024)).toMatchObject({ ok: false, error: expect.stringContaining("base64url") });
    expect(decodeBase64FileContent("abcde", 1024)).toMatchObject({ ok: false, error: expect.stringContaining("truncated") });
    expect(decodeBase64FileContent("ab=", 1024)).toMatchObject({ ok: false, error: expect.stringContaining("padding") });
    // Non-canonical trailing bits: "QQ" would be 'A' only if the dropped bits are zero; "QR" is not.
    expect(decodeBase64FileContent("QR==", 1024)).toMatchObject({ ok: false, error: expect.stringContaining("whole bytes exactly") });
  });

  it("refuses an oversized payload from its encoded length, before decoding it", () => {
    const huge = "A".repeat(10 * 1024 * 1024);
    const started = process.hrtime.bigint();
    expect(decodeBase64FileContent(huge, 1024)).toMatchObject({ ok: false, error: expect.stringContaining("1024 bytes limit") });
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(500);
    expect(decodeBase64FileContent(Buffer.alloc(2000).toString("base64"), 1024)).toMatchObject({ ok: false });
  });

  it("validates its cap", () => {
    expect(resolveBinaryWriteMaxBytes(undefined)).toBe(FILE_WRITE_BINARY_DEFAULT_MAX_BYTES);
    expect(() => resolveBinaryWriteMaxBytes(0)).toThrow(TypeError);
    expect(() => resolveBinaryWriteMaxBytes(FILE_WRITE_BINARY_MAX_BYTES_CEILING + 1)).toThrow(TypeError);
    expect(() => createCorePersonalTools({ maxBinaryWriteBytes: -1 })).toThrow(TypeError);
  });
});

describe("file_write encoding:\"base64\" on a real sandbox", () => {
  it("writes a PNG byte-for-byte and reports its size", async () => {
    const root = freshRoot();
    const write = setup(new LocalSandbox(root));
    const bytes = png();
    const result = await write({ path: "charts/chart.png", content: bytes.toString("base64"), encoding: "base64" });
    expect(result.ok).toBe(true);
    expect(body(result)).toMatchObject({ path: "charts/chart.png", bytes: bytes.byteLength, encoding: "base64" });
    expect(readFileSync(path.join(root, "charts/chart.png")).equals(bytes)).toBe(true);
  });

  it("still writes text by default, and still refuses NUL in text with a pointer to base64", async () => {
    const root = freshRoot();
    const write = setup(new LocalSandbox(root));
    expect((await write({ path: "a.txt", content: "plain" })).ok).toBe(true);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("plain");
    const refused = await write({ path: "b.bin", content: "a\u0000b" });
    expect(JSON.stringify(refused)).toContain("NUL character");
    expect(JSON.stringify(refused)).toContain('encoding \\"base64\\"');
    expect(existsSync(path.join(root, "b.bin"))).toBe(false);
  });

  it("refuses invalid or oversized base64 and leaves the file untouched", async () => {
    const root = freshRoot();
    writeFileSync(path.join(root, "keep.png"), "original");
    const write = setup(new LocalSandbox(root), 16);
    const invalid = await write({ path: "keep.png", content: "not base64!", encoding: "base64" });
    expect(body(invalid)).toMatchObject({ ok: false, error: expect.stringContaining("not valid base64") });
    const oversized = await write({ path: "keep.png", content: Buffer.alloc(64).toString("base64"), encoding: "base64" });
    expect(body(oversized)).toMatchObject({ ok: false, error: expect.stringContaining("16 bytes limit") });
    expect(readFileSync(path.join(root, "keep.png"), "utf8")).toBe("original");
  });

  it("rejects an unknown encoding", async () => {
    const write = setup(new LocalSandbox(freshRoot()));
    const result = await write({ path: "x", content: "x", encoding: "hex" });
    expect(result.ok).toBe(false);
  });

  it("is confined to the sandbox root: traversal and a symlink out are refused, nothing escapes", async () => {
    const root = freshRoot();
    const outside = freshRoot();
    mkdirSync(path.join(root, "sub"));
    symlinkSync(outside, path.join(root, "sub", "out"));
    const write = setup(new LocalSandbox(root));
    const payload = png().toString("base64");
    const traversal = await write({ path: "../escape.png", content: payload, encoding: "base64" });
    expect(traversal.ok).toBe(false);
    expect(JSON.stringify(traversal)).toMatch(/escapes root/u);
    const viaLink = await write({ path: "sub/out/escape.png", content: payload, encoding: "base64" });
    expect(viaLink.ok).toBe(false);
    expect(JSON.stringify(viaLink)).toMatch(/escapes root through symlink/u);
    expect(existsSync(path.join(path.dirname(root), "escape.png"))).toBe(false);
    expect(existsSync(path.join(outside, "escape.png"))).toBe(false);
  });

  it("says so, instead of corrupting bytes, when the sandbox cannot write binary content", async () => {
    const root = freshRoot();
    const local = new LocalSandbox(root);
    const textOnly: Sandbox = {
      mode: "local",
      run: (command) => local.run(command),
      readFile: (file) => local.readFile(file),
      writeFile: (file, content) => local.writeFile(file, content),
      listFiles: (dir) => local.listFiles(dir)
    };
    const result = await setup(textOnly)({ path: "c.png", content: png().toString("base64"), encoding: "base64" });
    expect(body(result)).toMatchObject({ ok: false, error: expect.stringContaining("cannot write binary content") });
    expect(existsSync(path.join(root, "c.png"))).toBe(false);
  });
});
