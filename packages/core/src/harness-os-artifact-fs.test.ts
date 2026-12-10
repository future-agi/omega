import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactRef } from "./harness-os-contracts.js";
import {
  ArtifactFsError,
  createArtifactFs,
  createS3ArtifactFs,
  type ArtifactFS,
  type ArtifactS3Fetch
} from "./harness-os-artifact-fs.js";

function sha256Hex(value: string): string {
  return createHash("sha256").update(Buffer.from(value, "utf8")).digest("hex");
}

const ABSENT_HASH = "a".repeat(64); // valid 64-hex format, but never stored.

describe("Omega harness OS ArtifactFS", () => {
  let root: string;
  let fs: ArtifactFS;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "omega-artifact-fs-test-"));
    fs = createArtifactFs({ root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("computes sha256, writes under <first2>/<hash>, and returns a hash-derived ref", async () => {
    const content = "hello omega artifact os";
    const hash = sha256Hex(content);
    const ref = await fs.put(content, { kind: "text", mediaType: "text/plain", label: "greeting" });

    expect(ref.sha256).toBe(hash);
    expect(ref.id).toBe(`sha256-${hash}`);
    expect(ref.kind).toBe("text");
    expect(ref.contentType).toBe("text/plain");
    expect(ref.sizeBytes).toBe(Buffer.byteLength(content, "utf8"));
    expect(ref.metadata).toMatchObject({ label: "greeting" });
    // createdAt/uri intentionally omitted to keep the ref idempotent and portable.
    expect(ref.createdAt).toBeUndefined();
    expect(ref.uri).toBeUndefined();

    const expectedPath = path.join(root, hash.slice(0, 2), hash);
    expect(fs.location(ref)).toBe(expectedPath);
    expect(readFileSync(expectedPath, "utf8")).toBe(content);
  });

  it("is idempotent: same content and options produce a deep-equal ref and one file", async () => {
    const first = await fs.put("idempotent-bytes", { kind: "json", metadata: { a: 1 } });
    const second = await fs.put("idempotent-bytes", { kind: "json", metadata: { a: 1 } });
    expect(second).toEqual(first);
    expect(fs.location(second)).toBe(fs.location(first));
  });

  it("survives concurrent same-content puts without corruption (atomic publish)", async () => {
    const content = "concurrent-write-payload".repeat(1000);
    const hash = sha256Hex(content);
    const refs = await Promise.all(
      Array.from({ length: 12 }, () => fs.put(content, { kind: "dataset" }))
    );
    for (const ref of refs) {
      expect(ref.sha256).toBe(hash);
      expect(ref).toEqual(refs[0]);
    }
    // Exactly one committed file, and it round-trips with clean integrity.
    const manifest = await fs.list();
    expect(manifest.filter((entry) => entry.sha256 === hash)).toHaveLength(1);
    expect(await fs.getText(refs[0]!)).toBe(content);
    expect((await fs.verify(refs[0]!)).status).toBe("verified");
  });

  it("round-trips bytes and text with integrity, and reports has()", async () => {
    const ref = await fs.put(Buffer.from([1, 2, 3, 4]), { kind: "file" });
    expect(await fs.has(ref)).toBe(true);
    const bytes = await fs.get(ref);
    expect([...bytes]).toEqual([1, 2, 3, 4]);

    const textRef = await fs.put("some text", { kind: "text" });
    expect(await fs.getText(textRef)).toBe("some text");
  });

  it("bounds reads before materializing artifact content", async () => {
    const ref = await fs.put("bounded-content", { kind: "text" });
    expect(fs.getBounded).toBeTypeOf("function");
    await expect(fs.getBounded!(ref, 4)).rejects.toMatchObject({ code: "content_too_large" });
    expect(Buffer.from(await fs.getBounded!(ref, Buffer.byteLength("bounded-content"))).toString("utf8"))
      .toBe("bounded-content");
  });

  it("verify() returns verified for an intact artifact", async () => {
    const ref = await fs.put("verify-me", { kind: "text" });
    const result = await fs.verify(ref);
    expect(result.status).toBe("verified");
    expect(result.actualHash).toBe(ref.sha256);
    expect(result.sizeBytes).toBe(Buffer.byteLength("verify-me", "utf8"));
  });

  it("detects tampering: get() throws integrity_failed and verify() reports corrupt", async () => {
    const ref = await fs.put("original honest bytes", { kind: "text" });
    // Corrupt the stored file directly (simulating on-disk tampering).
    writeFileSync(fs.location(ref), "tampered malicious bytes");

    await expect(fs.get(ref)).rejects.toMatchObject({ code: "integrity_failed" });
    const result = await fs.verify(ref);
    expect(result.status).toBe("corrupt");
    expect(result.actualHash).not.toBe(ref.sha256);
    expect(result.expectedHash).toBe(ref.sha256);
  });

  it("reports missing (not corrupt) for a valid-format hash whose bytes were never stored", async () => {
    const phantom = createArtifactRef({ id: `sha256-${ABSENT_HASH}`, kind: "text", sha256: ABSENT_HASH });
    expect(await fs.has(phantom)).toBe(false);
    expect((await fs.verify(phantom)).status).toBe("missing");
    await expect(fs.get(phantom)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects a ref whose sha256 is missing or malformed with invalid_hash (path-traversal defense)", async () => {
    const noHash = createArtifactRef({ id: "no-hash", kind: "text" });
    expect(() => fs.location(noHash)).toThrow(ArtifactFsError);
    await expect(fs.verify(noHash)).rejects.toMatchObject({ code: "invalid_hash" });

    // A non-hex / wrong-length / traversal-looking "hash" cannot address disk.
    for (const bad of ["deadbeef", "../../etc/passwd", "A".repeat(64), `${"a".repeat(63)}/`]) {
      const badRef = createArtifactRef({ id: `sha256-${bad}`, kind: "text", sha256: bad });
      await expect(fs.verify(badRef)).rejects.toMatchObject({ code: "invalid_hash" });
    }
  });

  it("enforces a size cap on put with content_too_large", async () => {
    const capped = createArtifactFs({ root, maxContentBytes: 16 });
    await expect(capped.put("this string is definitely longer than sixteen bytes", { kind: "text" }))
      .rejects.toMatchObject({ code: "content_too_large" });
    // Under the cap still works.
    const ref = await capped.put("tiny", { kind: "text" });
    expect(await capped.getText(ref)).toBe("tiny");
  });

  it("rejects an invalid maxContentBytes config", () => {
    expect(() => createArtifactFs({ root, maxContentBytes: 0 })).toThrow(ArtifactFsError);
    expect(() => createArtifactFs({ root, maxContentBytes: -5 })).toThrow(/positive finite/);
  });

  it("rebuildIndex() is a whole-store integrity scan rebuildable from disk", async () => {
    const a = await fs.put("alpha", { kind: "text" });
    const b = await fs.put("beta", { kind: "text" });
    let scan = await fs.rebuildIndex();
    expect(scan.scanned).toBe(2);
    expect(scan.verified).toBe(2);
    expect(scan.corrupt).toEqual([]);

    // Corrupt one stored file; the scan (built purely from disk) reports it.
    writeFileSync(fs.location(a), "not alpha anymore");
    scan = await fs.rebuildIndex();
    expect(scan.scanned).toBe(2);
    expect(scan.verified).toBe(1);
    expect(scan.corrupt).toEqual([a.sha256]);

    const listed = (await fs.list()).map((entry) => entry.sha256).sort();
    expect(listed).toEqual([a.sha256, b.sha256].sort());
  });

  it("exposes no delete or overwrite API (immutable by construction)", () => {
    expect((fs as unknown as Record<string, unknown>).delete).toBeUndefined();
    expect((fs as unknown as Record<string, unknown>).overwrite).toBeUndefined();
    expect((fs as unknown as Record<string, unknown>).remove).toBeUndefined();
  });
});

describe("Omega harness OS S3 ArtifactFS", () => {
  it("stores content-addressed artifacts in an S3-compatible bucket with signed conditional writes", async () => {
    const s3 = createMemoryS3();
    const fs = createS3ArtifactFs({
      endpoint: "http://minio.local:9000",
      bucket: "omega-artifacts",
      region: "us-east-1",
      prefix: "proofs",
      accessKeyId: "omega",
      secretAccessKey: "omega-secret",
      fetch: s3.fetch,
      now: () => new Date("2026-07-03T00:00:00.000Z")
    });

    const ref = await fs.put("remote-proof", { kind: "text", mediaType: "text/plain", label: "proof" });
    const key = `proofs/${ref.sha256!.slice(0, 2)}/${ref.sha256}`;
    expect(ref.uri).toBe(`s3://omega-artifacts/${key}`);
    expect(ref.metadata).toMatchObject({ label: "proof" });
    expect(await fs.has(ref)).toBe(true);
    expect(await fs.getText(ref)).toBe("remote-proof");
    expect(fs.getBounded).toBeTypeOf("function");
    await expect(fs.getBounded!(ref, 4)).rejects.toMatchObject({ code: "content_too_large" });
    expect(Buffer.from(await fs.getBounded!(ref, Buffer.byteLength("remote-proof"))).toString("utf8"))
      .toBe("remote-proof");
    expect((await fs.verify(ref)).status).toBe("verified");

    const put = s3.calls.find((call) => call.method === "PUT");
    expect(put?.headers.get("authorization")).toContain("AWS4-HMAC-SHA256");
    expect(put?.headers.get("if-none-match")).toBe("*");
    expect(put?.headers.get("x-amz-content-sha256")).toBe(ref.sha256);

    const again = await fs.put("remote-proof", { kind: "text", mediaType: "text/plain", label: "proof" });
    expect(again).toEqual(ref);
    expect(s3.putWrites).toBe(1);
  });

  it("lists and rebuilds integrity from S3 objects without a side index", async () => {
    const s3 = createMemoryS3();
    const fs = createS3ArtifactFs({
      endpoint: "http://minio.local:9000",
      bucket: "omega-artifacts",
      accessKeyId: "omega",
      secretAccessKey: "omega-secret",
      fetch: s3.fetch
    });
    const a = await fs.put("alpha", { kind: "text" });
    const b = await fs.put("beta", { kind: "text" });
    const listed = (await fs.list()).map((entry) => entry.sha256).sort();
    expect(listed).toEqual([a.sha256, b.sha256].sort());
    expect(await fs.rebuildIndex()).toMatchObject({ scanned: 2, verified: 2, corrupt: [] });

    s3.objects.set(`artifacts/${a.sha256!.slice(0, 2)}/${a.sha256}`, Buffer.from("tampered"));
    await expect(fs.get(a)).rejects.toMatchObject({ code: "integrity_failed" });
    expect(await fs.verify(a)).toMatchObject({ status: "corrupt", expectedHash: a.sha256 });
    expect(await fs.rebuildIndex()).toMatchObject({ scanned: 2, verified: 1, corrupt: [a.sha256] });
  });

  it("verifies an existing S3 object before treating a conditional write conflict as idempotent", async () => {
    const s3 = createMemoryS3();
    const fs = createS3ArtifactFs({
      endpoint: "http://minio.local:9000",
      bucket: "omega-artifacts",
      accessKeyId: "omega",
      secretAccessKey: "omega-secret",
      fetch: s3.fetch
    });
    const hash = sha256Hex("conflict-proof");
    s3.objects.set(`artifacts/${hash.slice(0, 2)}/${hash}`, Buffer.from("wrong-bytes"));

    await expect(fs.put("conflict-proof", { kind: "text" })).rejects.toMatchObject({
      code: "integrity_failed"
    });
  });

  it("reports missing S3 artifacts and rejects invalid S3 config", async () => {
    const s3 = createMemoryS3();
    const fs = createS3ArtifactFs({
      endpoint: "http://minio.local:9000",
      bucket: "omega-artifacts",
      accessKeyId: "omega",
      secretAccessKey: "omega-secret",
      fetch: s3.fetch
    });
    const phantom = createArtifactRef({ id: `sha256-${ABSENT_HASH}`, kind: "text", sha256: ABSENT_HASH });
    expect(await fs.has(phantom)).toBe(false);
    expect(await fs.verify(phantom)).toMatchObject({ status: "missing", expectedHash: ABSENT_HASH });
    await expect(fs.get(phantom)).rejects.toMatchObject({ code: "not_found" });

    expect(() =>
      createS3ArtifactFs({
        endpoint: "ftp://minio.local",
        bucket: "omega-artifacts",
        accessKeyId: "omega",
        secretAccessKey: "omega-secret",
        fetch: s3.fetch
      })
    ).toThrow(ArtifactFsError);
  });
});

interface MemoryS3Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
}

function createMemoryS3(): {
  readonly objects: Map<string, Uint8Array>;
  readonly calls: MemoryS3Call[];
  readonly fetch: ArtifactS3Fetch;
  readonly putWrites: number;
} {
  const objects = new Map<string, Uint8Array>();
  const calls: MemoryS3Call[] = [];
  let putWrites = 0;
  const fetchImpl: ArtifactS3Fetch = async (input, init) => {
    const url = new URL(input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({ method, path: url.pathname, headers });
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) {
      return new Response("unsigned", { status: 403 });
    }
    const { bucket, key } = bucketAndKey(url);
    if (bucket !== "omega-artifacts") {
      return new Response("missing bucket", { status: 404 });
    }
    if (method === "HEAD") {
      return new Response(null, { status: objects.has(key) ? 200 : 404 });
    }
    if (method === "PUT") {
      if (objects.has(key)) {
        return new Response("already exists", { status: 412 });
      }
      objects.set(key, await bodyBytes(init?.body));
      putWrites += 1;
      return new Response("", { status: 200 });
    }
    if (method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const contents = [...objects.entries()]
        .filter(([objectKey]) => objectKey.startsWith(prefix))
        .map(([objectKey, bytes]) => `<Contents><Key>${xmlEscape(objectKey)}</Key><Size>${bytes.length}</Size></Contents>`)
        .join("");
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`, {
        status: 200,
        headers: { "content-type": "application/xml" }
      });
    }
    if (method === "GET") {
      const bytes = objects.get(key);
      return bytes === undefined ? new Response("missing", { status: 404 }) : new Response(bytes, { status: 200 });
    }
    return new Response("unsupported", { status: 405 });
  };
  return {
    objects,
    calls,
    fetch: fetchImpl,
    get putWrites() {
      return putWrites;
    }
  };
}

function bucketAndKey(url: URL): { bucket: string; key: string } {
  const [bucket = "", ...keyParts] = url.pathname
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => decodeURIComponent(part));
  return { bucket, key: keyParts.join("/") };
}

async function bodyBytes(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (body instanceof Uint8Array) {
    return new Uint8Array(body);
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  return new Uint8Array();
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
