import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import {
  MultimodalMediaError,
  detectMediaMagic,
  verifyMediaBytes
} from "./magic-bytes.js";
import {
  FileSystemMediaVault,
  InMemoryMediaVault,
  verifiablyEraseMultimodalMemory,
  type MediaVaultTenant
} from "./vault.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const len = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function makeMiniZip(entryName: string, body: string): Uint8Array {
  const nameBytes = enc(entryName);
  const data = enc(body);
  const compressed = new Uint8Array(deflateRawSync(data));
  const lfh = new Uint8Array(30 + nameBytes.length);
  const lfv = new DataView(lfh.buffer);
  lfv.setUint32(0, 0x04034b50, true);
  lfv.setUint16(4, 20, true);
  lfv.setUint16(8, 8, true);
  lfv.setUint32(18, compressed.length, true);
  lfv.setUint32(22, data.length, true);
  lfv.setUint16(26, nameBytes.length, true);
  lfh.set(nameBytes, 30);

  const cdOffset = lfh.length + compressed.length;
  const cdh = new Uint8Array(46 + nameBytes.length);
  const cdv = new DataView(cdh.buffer);
  cdv.setUint32(0, 0x02014b50, true);
  cdv.setUint16(4, 20, true);
  cdv.setUint16(6, 20, true);
  cdv.setUint16(10, 8, true);
  cdv.setUint32(20, compressed.length, true);
  cdv.setUint32(24, data.length, true);
  cdv.setUint16(28, nameBytes.length, true);
  cdv.setUint32(42, 0, true);
  cdh.set(nameBytes, 46);

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, cdh.length, true);
  ev.setUint32(16, cdOffset, true);
  return concatBytes(lfh, compressed, cdh, eocd);
}

const FIXTURES = {
  png: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]),
  jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]),
  webp: concatBytes(enc("RIFF"), Uint8Array.from([0x24, 0, 0, 0]), enc("WEBP"), enc("VP8 ")),
  gif: enc("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
  pdf: enc("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF"),
  docx: makeMiniZip("word/document.xml", "<w:document/>"),
  pptx: makeMiniZip("ppt/presentation.xml", "<p:presentation/>"),
  xlsx: makeMiniZip("xl/workbook.xml", "<workbook/>"),
  mp3: concatBytes(enc("ID3"), Uint8Array.from([0x03, 0x00, 0x00, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00])),
  wav: concatBytes(enc("RIFF"), Uint8Array.from([0x24, 0, 0, 0]), enc("WAVE"), enc("fmt ")),
  m4a: concatBytes(Uint8Array.from([0, 0, 0, 0x14]), enc("ftypM4A "), Uint8Array.from([0, 0, 0, 0]), enc("M4A ")),
  ogg: concatBytes(enc("OggS"), Uint8Array.from([0x00, 0x02, 0, 0, 0, 0])),
  mp4: concatBytes(Uint8Array.from([0, 0, 0, 0x18]), enc("ftypisom"), Uint8Array.from([0, 0, 2, 0]), enc("isommp41")),
  webm: concatBytes(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), enc("webm")),
  mov: concatBytes(Uint8Array.from([0, 0, 0, 0x14]), enc("ftypqt  "), Uint8Array.from([0x20, 0x05, 0x03, 0x00]), enc("qt  "))
} as const;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-mm-vault-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("magic-bytes: real binary signature verification across all 15 formats", () => {
  it.each(Object.entries(FIXTURES))("accurately detects %s strictly from binary headers", (format, bytes) => {
    const detected = detectMediaMagic(bytes, { filename: `sample.${format}` });
    expect(detected).toBeDefined();
    expect(detected?.format).toBe(format);
    expect(detected?.magicVerified).toBe(true);
    const verified = verifyMediaBytes(bytes, { filename: `sample.${format}`, claimedMediaType: detected?.mediaType });
    expect(verified.format).toBe(format);
  });

  it("rejects spoofed extensions, mismatched MIME types, unknown binaries, plain ZIPs, and oversized payloads", () => {
    // JPEG bytes masquerading as .png
    expect(() => verifyMediaBytes(FIXTURES.jpeg, { filename: "evil.png", claimedMediaType: "image/png" })).toThrowError(
      MultimodalMediaError
    );
    try {
      verifyMediaBytes(FIXTURES.jpeg, { filename: "evil.png" });
    } catch (error) {
      expect((error as MultimodalMediaError).code).toBe("MM_MAGIC_MISMATCH");
      expect((error as MultimodalMediaError).httpStatus).toBe(415);
    }

    // Plain non-OOXML ZIP pretending to be .docx
    const plainZip = makeMiniZip("readme.txt", "hello");
    expect(() => verifyMediaBytes(plainZip, { filename: "fake.docx" })).toThrowError(MultimodalMediaError);

    // Empty payload
    expect(() => verifyMediaBytes(new Uint8Array(0), { filename: "empty.png" })).toThrowError(MultimodalMediaError);

    // Oversized payload
    try {
      verifyMediaBytes(FIXTURES.png, { filename: "ok.png", maxBytes: 8 });
      expect.unreachable();
    } catch (error) {
      expect((error as MultimodalMediaError).code).toBe("MM_PAYLOAD_TOO_LARGE");
      expect((error as MultimodalMediaError).httpStatus).toBe(413);
    }
  });
});

describe("MediaVault: tenant isolation (403), 0600 atomic durability, and cascading cryptographic erasure", () => {
  const tenantA: MediaVaultTenant = { scope: "workspace", orgId: "org-alpha", workspaceId: "ws-1" };
  const tenantB: MediaVaultTenant = { scope: "workspace", orgId: "org-beta", workspaceId: "ws-1" };
  const tenantAOtherWs: MediaVaultTenant = { scope: "workspace", orgId: "org-alpha", workspaceId: "ws-2" };

  it("enforces fail-closed 403 cross-tenant isolation on InMemoryMediaVault and FileSystemMediaVault", async () => {
    const dir = makeTempDir();
    const vaults = [new InMemoryMediaVault(), new FileSystemMediaVault(dir)];

    for (const vault of vaults) {
      const meta = await vault.put({
        tenant: tenantA,
        bytes: FIXTURES.png,
        filename: "diagram.png",
        recordIds: ["rec-1"]
      });
      expect(meta.artifactRef).toMatch(/^mmv1:[a-f0-9]{24}:[a-f0-9]{64}$/);
      expect(meta.refCount).toBe(1);

      // Authorized owner can read exact bytes
      const ownRead = await vault.get(meta.artifactRef, tenantA);
      expect(Buffer.from(ownRead.bytes).equals(Buffer.from(FIXTURES.png))).toBe(true);

      // Different org OR different workspace using exact artifactRef MUST fail closed with 403!
      for (const intruder of [tenantB, tenantAOtherWs]) {
        await expect(vault.get(meta.artifactRef, intruder)).rejects.toMatchObject({
          code: "MM_TENANT_FORBIDDEN",
          httpStatus: 403
        });
        await expect(vault.head(meta.artifactRef, intruder)).rejects.toMatchObject({
          code: "MM_TENANT_FORBIDDEN",
          httpStatus: 403
        });
        await expect(vault.eraseArtifact(meta.artifactRef, intruder)).rejects.toMatchObject({
          code: "MM_TENANT_FORBIDDEN",
          httpStatus: 403
        });
        expect(await vault.list(intruder)).toEqual([]);
      }
    }
  });

  it("persists FileSystemMediaVault blobs with 0600 permissions and leaves zero orphan blobs after cascading erasure", async () => {
    const dir = makeTempDir();
    const vault = new FileSystemMediaVault(dir);
    const store = new InMemoryMemoryStore();

    const r1 = await store.put({
      scope: "workspace",
      orgId: "org-alpha",
      workspaceId: "ws-1",
      content: "Architecture diagram chunk 1",
      tags: ["image"],
      importance: 0.7
    });
    const r2 = await store.put({
      scope: "workspace",
      orgId: "org-alpha",
      workspaceId: "ws-1",
      content: "Architecture diagram chunk 2",
      tags: ["image"],
      importance: 0.7
    });

    const meta = await vault.put({
      tenant: tenantA,
      bytes: FIXTURES.png,
      filename: "arch.png",
      recordIds: [r1.id, r2.id]
    });
    expect(meta.refCount).toBe(2);

    // Verify 0600 file permissions on disk
    const partitionDir = path.join(dir, "org-alpha", "ws-1");
    const hashDirs = readdirSync(partitionDir);
    expect(hashDirs).toHaveLength(1);
    const leafDir = path.join(partitionDir, hashDirs[0]!);
    const blobFile = path.join(leafDir, `${meta.sha256}.blob`);
    const metaFile = path.join(leafDir, `${meta.sha256}.meta.json`);
    expect(statSync(blobFile).mode & 0o777).toBe(0o600);
    expect(statSync(metaFile).mode & 0o777).toBe(0o600);

    // Erasing only r1 keeps the blob alive (refCount 2 -> 1)
    const firstErase = await verifiablyEraseMultimodalMemory(store, vault, tenantA, [r1.id], {
      verifyAttempts: 1,
      verifyRetryDelayMs: 0
    });
    expect(firstErase.allVerified).toBe(true);
    expect(firstErase.vaultErasure.erasedArtifactRefs).toEqual([]);
    expect(firstErase.vaultErasure.retainedArtifactRefs).toEqual([meta.artifactRef]);
    expect((await vault.head(meta.artifactRef, tenantA))?.refCount).toBe(1);

    // Erasing r2 drops refCount to 0 -> cryptographic overwrite + unlink -> zero orphan files!
    const secondErase = await verifiablyEraseMultimodalMemory(store, vault, tenantA, [r2.id], {
      verifyAttempts: 1,
      verifyRetryDelayMs: 0
    });
    expect(secondErase.allVerified).toBe(true);
    expect(secondErase.vaultErasure.erasedArtifactRefs).toEqual([meta.artifactRef]);
    expect(await vault.list(tenantA)).toEqual([]);
    expect(readdirSync(leafDir)).toEqual([]);
  });
});
