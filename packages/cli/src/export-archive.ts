import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { regExpTest } from "./own-fields.js";

const MiB = 1024 * 1024;
function fail(message: string): never { throw new Error(`omega export: ${message}`); }
export function boundedFile(file: string, limit: number): Buffer {
  const fd = openSync(file, "r"), bytes = Buffer.alloc(limit + 1); let size = 0;
  try {
    if (!fstatSync(fd).isFile()) fail("Input must be a regular file.");
    while (size < bytes.length) { const n = readSync(fd, bytes, size, bytes.length - size, null); if (!n) break; size += n; }
  } finally { closeSync(fd); }
  if (size > limit) fail("Input exceeds its size limit.");
  return bytes.subarray(0, size);
}
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
export function archiveManifest(zip: Buffer): Buffer {
  const bad = (): never => fail("Invalid or unsupported agent ZIP archive.");
  if (zip.length < 22 || zip.length > 8 * MiB) bad();
  const u16 = (at: number) => zip.readUInt16LE(at), u32 = (at: number) => zip.readUInt32LE(at);
  let end = zip.length - 22;
  while (end >= Math.max(0, zip.length - 65557) && !(u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === zip.length)) end--;
  if (end < Math.max(0, zip.length - 65557)) bad();
  const count = u16(end + 10), start = u32(end + 16);
  if (u16(end + 4) || u16(end + 6) || count !== u16(end + 8) || count > 64 || start + u32(end + 12) !== end) bad();
  const extras = (at: number, length: number) => {
    const stop = at + length;
    while (at < stop) { if (at + 4 > stop || u16(at) === 1) bad(); const n = u16(at + 2); at += 4 + n; if (at > stop) bad(); }
  };
  const names = new Set<string>(), spans: [number, number][] = []; let cursor = start, total = 0, manifest: Buffer | undefined;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || u32(cursor) !== 0x02014b50) bad();
    const flags = u16(cursor + 8), method = u16(cursor + 10), crc = u32(cursor + 16), packed = u32(cursor + 20), size = u32(cursor + 24);
    const n = u16(cursor + 28), x = u16(cursor + 30), c = u16(cursor + 32), local = u32(cursor + 42), nameAt = cursor + 46;
    if (u16(cursor + 6) > 20 || u16(cursor + 34) || (flags & ~0x080e) || ![0, 8].includes(method) || !n || n > 255 || nameAt + n + x + c > end || size > MiB || (total += size) > 4 * MiB) bad();
    const nameBytes = zip.subarray(nameAt, nameAt + n), name = nameBytes.toString("utf8");
    if (!Buffer.from(name).equals(nameBytes) || regExpTest(/(^\/|^[A-Za-z]:|\.\.|\\|\u0000)/u, name) || names.has(name) || !["omega-agent.json", "README.md"].includes(name)) bad();
    names.add(name); extras(nameAt + n, x);
    if (local + 30 > start || u32(local) !== 0x04034b50 || u16(local + 4) !== u16(cursor + 6) || u16(local + 6) !== flags || u16(local + 8) !== method || u32(local + 10) !== u32(cursor + 12) || u16(local + 26) !== n) bad();
    const lx = u16(local + 28), dataAt = local + 30 + n + lx; let stop = dataAt + packed;
    if (stop > start || !zip.subarray(local + 30, local + 30 + n).equals(nameBytes)) bad();
    extras(local + 30 + n, lx);
    for (const [at, expected] of [[14, crc], [18, packed], [22, size]] as const) if (u32(local + at) !== expected && (!(flags & 8) || u32(local + at) !== 0)) bad();
    if (flags & 8) {
      if (stop + 12 > start) bad();
      if (!(u32(stop) === crc && u32(stop + 4) === packed && u32(stop + 8) === size)) { if (u32(stop) !== 0x08074b50) bad(); stop += 4; }
      if (stop + 12 > start || u32(stop) !== crc || u32(stop + 4) !== packed || u32(stop + 8) !== size) bad(); stop += 12;
    }
    const compressed = zip.subarray(dataAt, dataAt + packed); let bytes: Buffer;
    try { bytes = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, size) }); } catch { return bad(); }
    if (bytes.length !== size || crc32(bytes) !== crc) bad();
    if (name === "omega-agent.json") manifest = bytes;
    spans.push([local, stop]); cursor = nameAt + n + x + c;
  }
  let covered = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) { if (from !== covered) bad(); covered = to; }
  if (cursor !== end || covered !== start || manifest === undefined) return bad();
  return manifest;
}
export async function fetchAgentArchive(server: string, id: string, tokenFile: string): Promise<Buffer> {
  let url: URL;
  try { url = new URL(server); } catch { return fail("Invalid server URL."); }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || regExpTest(/^127\.[0-9]+\.[0-9]+\.[0-9]+$/u, url.hostname);
  if (url.username || url.password || server.includes("?") || server.includes("#") || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) fail("Invalid server URL; use HTTPS or loopback HTTP without credentials, query or fragment.");
  if (!regExpTest(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u, id)) fail("Invalid agent id.");
  const token = boundedFile(tokenFile, 16 * 1024).toString("utf8").trim();
  if (!regExpTest(/^[A-Za-z0-9._~+\/-]+=*$/u, token)) fail("Invalid bearer token file (token masked).");
  const response = await fetch(new URL(`/workspace/workforce/agents/${encodeURIComponent(id)}/export`, url), { headers: { authorization: `Bearer ${token}` }, redirect: "manual", signal: AbortSignal.timeout(30_000) }).catch(() => fail("Archive request failed (token masked)."));
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const reason = response.status === 401 ? "authentication required" : response.status === 403 ? "access denied" : response.status === 404 ? "agent not found" : "archive request refused";
    fail(`HTTP ${response.status}: ${reason} (token masked).`);
  }
  const reader = response.body?.getReader(); if (!reader) fail("Empty archive response.");
  const chunks: Buffer[] = []; let size = 0;
  try {
    for (;;) { const chunk = await reader.read().catch(() => fail("Archive response interrupted (token masked).")); if (chunk.done) break; size += chunk.value.length; if (size > 12 * MiB) fail("Archive response exceeds 12 MiB."); chunks.push(Buffer.from(chunk.value)); }
  } finally { await reader.cancel().catch(() => {}); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return fail("Invalid archive JSON response."); }
  const encoded: unknown = body !== null && typeof body === "object" && Object.hasOwn(body, "archiveBase64") ? (body as Record<string, unknown>).archiveBase64 : undefined;
  if (typeof encoded !== "string" || !encoded.length || encoded.length % 4 || encoded.length > Math.ceil(8 * MiB / 3) * 4 || !regExpTest(/^[A-Za-z0-9+/]*={0,2}$/u, encoded)) fail("Invalid archiveBase64 response.");
  const zip = Buffer.from(encoded, "base64"); if (zip.toString("base64") !== encoded) fail("Invalid archiveBase64 response.");
  return archiveManifest(zip);
}
