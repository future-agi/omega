import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { archiveManifest } from "./export-archive.js";
import { exportCommand } from "./export-command.js";

const manifest = () => Buffer.from(JSON.stringify({
  schemaVersion: "omega-workforce-agent/v1",
  agent: { name: "Archive Writer", role: "Writer", purpose: "Help with prose", responsibilities: ["Be clear"], workMode: "on_demand", examples: [] }
}));
function checksum(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
type Entry = { name: string; data: Buffer; method?: number; flags?: number; size?: number; crc?: number; extra?: Buffer; descriptor?: boolean };
function zip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name), extra = entry.extra ?? Buffer.alloc(0), method = entry.method ?? 0;
    const data = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const flags = (entry.flags ?? 0) | (entry.descriptor ? 8 : 0), size = entry.size ?? entry.data.length, crc = entry.crc ?? checksum(entry.data);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entry.descriptor ? 0 : crc, 14); local.writeUInt32LE(entry.descriptor ? 0 : data.length, 18); local.writeUInt32LE(entry.descriptor ? 0 : size, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(extra.length, 28);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(name.length, 28); central.writeUInt16LE(extra.length, 30); central.writeUInt32LE(offset, 42);
    const descriptor = Buffer.alloc(entry.descriptor ? 16 : 0);
    if (entry.descriptor) { descriptor.writeUInt32LE(0x08074b50); descriptor.writeUInt32LE(crc, 4); descriptor.writeUInt32LE(data.length, 8); descriptor.writeUInt32LE(size, 12); }
    locals.push(local, name, extra, data, descriptor); directory.push(central, name, extra);
    offset += local.length + name.length + extra.length + data.length + descriptor.length;
  }
  const cd = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const roots: string[] = [];
function setup(bytes = zip([{ name: "omega-agent.json", data: manifest() }])) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "archive-export-"))); roots.push(root);
  const archive = path.join(root, "agent.zip"), definition = path.join(root, "definition.json"), out = path.join(root, "project"), tokenFile = path.join(root, "access");
  const token = randomBytes(16).toString("hex");
  writeFileSync(archive, bytes); writeFileSync(definition, manifest()); writeFileSync(tokenFile, `${token}\n`);
  const printed: string[] = [];
  return { root, archive, definition, out, tokenFile, token, printed, run: (args: string[]) => exportCommand([...args, "--out", out], { print: (line) => printed.push(line) }) };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function server(handler: (req: IncomingMessage, res: ServerResponse) => void, run: (url: string) => Promise<void>) {
  const instance = createServer(handler);
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${(instance.address() as AddressInfo).port}`); }
  finally { instance.closeAllConnections(); await new Promise<void>((resolve, reject) => instance.close((error) => error ? reject(error) : resolve())); }
}

describe("agent archive ZIP", () => {
  it.each([0, 8])("exports method %i identically to the definition path", async (method) => {
    const t = setup(zip([{ name: "omega-agent.json", data: manifest(), method }, { name: "README.md", data: Buffer.from("A note"), method }]));
    expect(await t.run(["--archive", t.archive])).toBe(0);
    const other = path.join(t.root, "from-definition");
    expect(exportCommand(["--definition", t.definition, "--out", other], { print: () => {} })).toBe(0);
    expect(readdirSync(t.out)).toEqual(readdirSync(other));
    for (const file of readdirSync(other)) expect(readFileSync(path.join(t.out, file))).toEqual(readFileSync(path.join(other, file)));
  });
  it.each(["../omega-agent.json", "/omega-agent.json", "C:/omega-agent.json", "folder\\omega-agent.json", "omega-agent.json\0", "x".repeat(256)])("refuses unsafe name %s", (name) => {
    expect(() => archiveManifest(zip([{ name, data: manifest() }]))).toThrow();
  });
  it.each([
    ["duplicate", [{ name: "omega-agent.json", data: manifest() }, { name: "omega-agent.json", data: manifest() }]],
    ["oversized entry", [{ name: "omega-agent.json", data: manifest(), size: 1024 * 1024 + 1 }]],
    ["bad CRC", [{ name: "omega-agent.json", data: manifest(), crc: 0 }]],
    ["unknown entry", [{ name: "omega-agent.json", data: manifest() }, { name: "other.txt", data: Buffer.from("no") }]],
    ["encrypted", [{ name: "omega-agent.json", data: manifest(), flags: 1 }]],
    ["strong encryption", [{ name: "omega-agent.json", data: manifest(), flags: 64 }]],
    ["ZIP64 extra", [{ name: "omega-agent.json", data: manifest(), extra: Buffer.from([1, 0, 0, 0]) }]],
    ["unsupported compression", [{ name: "omega-agent.json", data: manifest(), method: 12 }]],
    ["missing manifest", [{ name: "README.md", data: Buffer.from("note") }]],
    ["inflated size disagreement", [{ name: "omega-agent.json", data: manifest(), method: 8, size: 1 }]]
  ] satisfies [string, Entry[]][]) ("refuses %s without creating output", async (_label, entries) => {
    const t = setup(zip(entries));
    await expect(Promise.resolve().then(() => t.run(["--archive", t.archive]))).rejects.toThrow();
    expect(readdirSync(t.root)).not.toContain("project"); expect(t.printed).toEqual([]);
  });
  it("rejects oversized input, excessive count, ZIP64 sentinel and truncation", () => {
    expect(() => archiveManifest(Buffer.alloc(8 * 1024 * 1024 + 1))).toThrow();
    const bytes = zip([{ name: "omega-agent.json", data: manifest() }]);
    for (const count of [65, 65535]) {
      const edited = Buffer.from(bytes); edited.writeUInt16LE(count, edited.length - 14); edited.writeUInt16LE(count, edited.length - 12);
      expect(() => archiveManifest(edited)).toThrow();
    }
    const sentinel = Buffer.from(bytes); sentinel.writeUInt32LE(0xffffffff, sentinel.length - 6);
    expect(() => archiveManifest(sentinel)).toThrow();
    expect(() => archiveManifest(bytes.subarray(0, bytes.length - 1))).toThrow();
  });
  it.each([0, 8])("checks descriptor sizes for method %i", (method) => {
    const bytes = zip([{ name: "omega-agent.json", data: manifest(), method, descriptor: true }]);
    expect(archiveManifest(bytes)).toEqual(manifest());
    const cd = bytes.readUInt32LE(bytes.length - 6);
    bytes.writeUInt32LE(1, cd - 4);
    expect(() => archiveManifest(bytes)).toThrow();
  });
  it("rejects local/central disagreement and ZIP64 local extras", () => {
    const source = zip([{ name: "omega-agent.json", data: manifest() }]);
    for (const offset of [6, 8, 14, 18, 22, 30]) {
      const bytes = Buffer.from(source); bytes[offset] = bytes[offset]! ^ 1;
      expect(() => archiveManifest(bytes)).toThrow();
    }
    const extra = zip([{ name: "omega-agent.json", data: manifest(), extra: Buffer.from([2, 0, 0, 0]) }]);
    extra.writeUInt16LE(1, 30 + Buffer.byteLength("omega-agent.json"));
    expect(() => archiveManifest(extra)).toThrow();
  });
  it("keeps definition validation and credential-key refusals on the archive path", async () => {
    for (const raw of ["{", JSON.stringify({ schemaVersion: "wrong" }), JSON.stringify({ ...JSON.parse(manifest().toString()), password: "not a credential" }), " ".repeat(256 * 1024 + 1)]) {
      const t = setup(zip([{ name: "omega-agent.json", data: Buffer.from(raw) }]));
      await expect(Promise.resolve().then(() => t.run(["--archive", t.archive]))).rejects.toThrow();
      expect(readdirSync(t.root)).not.toContain("project");
    }
  });
});

describe("server archive source", () => {
  it("uses the agent export route and bearer then exports the returned archive", async () => {
    const t = setup(); let requests = 0;
    await server((req, res) => {
      requests++; expect(req.method).toBe("GET"); expect(req.url).toBe("/workspace/workforce/agents/agent-1/export");
      expect(req.headers.authorization).toBe(`Bearer ${t.token}`);
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ archiveBase64: readFileSync(t.archive).toString("base64") }));
    }, async (url) => {
      expect(await t.run(["--server", url, "--agent", "agent-1", "--token-file", t.tokenFile])).toBe(0);
      expect(readFileSync(path.join(t.out, "agent.ts"), "utf8")).toContain("Archive Writer");
    });
    expect(requests).toBe(1); expect(t.printed.join("\n")).not.toContain(t.token);
  });
  it.each([301, 302, 307, 308, 401, 403, 404])("refuses HTTP %i without following redirects or exposing the token", async (status) => {
    const t = setup(); let requests = 0;
    await server((_req, res) => { requests++; res.writeHead(status, { location: "/redirected" }); res.end(t.token); }, async (url) => {
      let message = "";
      try { await t.run(["--server", url, "--agent", "agent-1", "--token-file", t.tokenFile]); } catch (error) { message = String(error); }
      expect(message).toContain(String(status)); expect(message).not.toContain(t.token);
      if ([401, 403, 404].includes(status)) expect(message).toContain("masked");
      expect(readdirSync(t.root)).not.toContain("project");
    });
    expect(requests).toBe(1);
  });
  it.each(["!", "AA=", "AB==", "", "AAAA\n", "A===", 7, null])("refuses invalid archiveBase64 %s", async (value) => {
    const t = setup();
    await server((_req, res) => res.end(JSON.stringify({ archiveBase64: value })), async (url) => {
      await expect(t.run(["--server", url, "--agent", "agent-1", "--token-file", t.tokenFile])).rejects.toThrow();
      expect(readdirSync(t.root)).not.toContain("project");
    });
  });
  it("caps the streamed response body at 12 MiB", async () => {
    const t = setup();
    await server((_req, res) => res.end(Buffer.alloc(12 * 1024 * 1024 + 1, 32)), async (url) => {
      await expect(t.run(["--server", url, "--agent", "agent-1", "--token-file", t.tokenFile])).rejects.toThrow("12 MiB");
    });
  });
  it.each(["http://example.invalid", "https://user:pass@example.invalid", "https://example.invalid?query=1", "https://example.invalid#fragment", "file:///archive", "https://example.invalid?", "https://example.invalid#"]) ("rejects invalid server %s before reading the token", async (url) => {
    const t = setup();
    await expect(Promise.resolve().then(() => t.run(["--server", url, "--agent", "agent-1", "--token-file", path.join(t.root, "missing")]))).rejects.toThrow("server URL");
  });
  it.each(["../agent", "a/b", "a?b", "a".repeat(201), ".", "a\\b"]) ("rejects invalid agent id %s before reading the token", async (id) => {
    const t = setup();
    await expect(Promise.resolve().then(() => t.run(["--server", "http://127.0.0.1", "--agent", id, "--token-file", path.join(t.root, "missing")]))).rejects.toThrow("agent id");
  });
  it("requires exactly one complete source before any file read", () => {
    const t = setup(), absent = path.join(t.root, "missing");
    for (const args of [
      [], ["--archive", absent, "--definition", absent], ["--server", "http://127.0.0.1"], ["--agent", "a"],
      ["--server", "http://127.0.0.1", "--agent", "a"], ["--archive", absent, "--token-file", absent],
      ["--definition", absent, "--agent", "a"], ["--archive", absent, "--server", "http://127.0.0.1", "--agent", "a", "--token-file", absent],
      ["--definition", absent, "--server", "http://127.0.0.1", "--agent", "a", "--token-file", absent]
    ]) expect(() => t.run(args)).toThrow("omega export --definition");
    expect(t.printed).toEqual([]);
  });
});
