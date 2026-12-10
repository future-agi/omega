// ArtifactFS S3 backend against a REAL MinIO. Gate: OMEGA_TEST_MINIO_URL (for example http://127.0.0.1:19100),
// OMEGA_TEST_MINIO_USER, OMEGA_TEST_MINIO_PASSWORD. Without them the suite is skipped, as the other Docker suites are.
//   docker run -d --tmpfs /data:size=256m -p 19100:9000 -e MINIO_ROOT_USER=u -e MINIO_ROOT_PASSWORD=p minio/minio server /data

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { ArtifactFsError, createS3ArtifactFs } from "./harness-os-artifact-fs.js";
import type { ArtifactFS } from "./harness-os-artifact-fs.js";

const URL_ = process.env.OMEGA_TEST_MINIO_URL;
const USER = process.env.OMEGA_TEST_MINIO_USER ?? "";
const PASS = process.env.OMEGA_TEST_MINIO_PASSWORD ?? "";
const enabled = URL_ !== undefined && USER.length > 0 && PASS.length > 0;
const BUCKET = `omega-el-l06-${Date.now().toString(36)}`;

/** A SigV4-signed request made by curl, independent of the code under test. */
function curl(method: string, path: string, body?: string): string {
  const args = ["-s", "-o", "-", "-w", "\n%{http_code}", "-X", method, "--aws-sigv4", "aws:amz:us-east-1:s3", "--user", `${USER}:${PASS}`];
  if (body !== undefined) args.push("--data-binary", body);
  return execFileSync("curl", [...args, `${URL_}${path}`], { encoding: "utf8" });
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function client(overrides: { prefix?: string; bucket?: string; secretAccessKey?: string } = {}): ArtifactFS {
  return createS3ArtifactFs({
    endpoint: URL_!,
    bucket: overrides.bucket ?? BUCKET,
    accessKeyId: USER,
    secretAccessKey: overrides.secretAccessKey ?? PASS,
    ...(overrides.prefix !== undefined ? { prefix: overrides.prefix } : {})
  });
}

async function code(p: Promise<unknown>): Promise<{ code: string; message: string } | undefined> {
  try {
    await p;
  } catch (error) {
    if (error instanceof ArtifactFsError) return { code: error.code, message: error.message };
    throw error;
  }
  return undefined;
}

describe.skipIf(!enabled)("S3 ArtifactFS against real MinIO", () => {
  beforeAll(() => {
    expect(curl("PUT", `/${BUCKET}`).trimEnd().endsWith("200")).toBe(true);
  });

  it("round-trips bytes, is idempotent, and lists + rebuilds what is stored", async () => {
    const fs = client({ prefix: "rt" });
    const a = await fs.put("alpha bytes", { kind: "text", mediaType: "text/plain", label: "a" });
    const again = await fs.put("alpha bytes", { kind: "text" }); // second put hits the 412 conditional-write path
    expect(again.sha256).toBe(a.sha256);
    expect(a.sha256).toBe(sha("alpha bytes"));
    expect(await fs.getText(a)).toBe("alpha bytes");
    expect(await fs.has(a)).toBe(true);
    expect(await fs.verify(a)).toMatchObject({ status: "verified", sizeBytes: 11 });
    const b = await fs.put(new Uint8Array([0, 255, 1, 254]), { kind: "binary" });
    expect([...(await fs.get(b))]).toEqual([0, 255, 1, 254]);
    const listed = (await fs.list()).map((e) => e.sha256).sort();
    expect(listed).toEqual([a.sha256!, b.sha256!].sort());
    expect(await fs.rebuildIndex()).toMatchObject({ scanned: 2, verified: 2, corrupt: [] });
  });

  it("maps a missing object to not_found / false / missing (404)", async () => {
    const fs = client({ prefix: "missing" });
    const ghost = await client({ prefix: "other" }).put("only in the other prefix", { kind: "text" });
    expect(await fs.has(ghost)).toBe(false);
    expect((await code(fs.get(ghost)))?.code).toBe("not_found");
    expect(await fs.verify(ghost)).toMatchObject({ status: "missing" });
  });

  it("detects an object whose bytes were swapped on the server: get, verify, put and rebuild all say so", async () => {
    const fs = client({ prefix: "tamper" });
    const ref = await fs.put("original", { kind: "text" });
    const key = `/${BUCKET}/tamper/${ref.sha256!.slice(0, 2)}/${ref.sha256}`;
    expect(curl("PUT", key, "swapped!").trimEnd().endsWith("200")).toBe(true);
    expect((await code(fs.get(ref)))?.code).toBe("integrity_failed");
    expect(await fs.verify(ref)).toMatchObject({ status: "corrupt", expectedHash: ref.sha256 });
    expect((await code(fs.put("original", { kind: "text" })))?.code).toBe("integrity_failed");
    expect(await fs.rebuildIndex()).toMatchObject({ scanned: 1, verified: 0, corrupt: [ref.sha256] });
  });

  it("surfaces the server's refusal as remote_error with status and body (bad credentials, missing bucket)", async () => {
    const badKey = await code(client({ secretAccessKey: "wrong-secret-wrong" }).put("x", { kind: "text" }));
    expect(badKey?.code).toBe("remote_error");
    expect(badKey?.message).toMatch(/PUT .* failed with 403/);
    expect(badKey?.message).toContain("SignatureDoesNotMatch");
    const noBucket = await code(client({ bucket: "omega-el-no-such-bucket" }).put("x", { kind: "text" }));
    expect(noBucket?.code).toBe("remote_error");
    expect(noBucket?.message).toMatch(/failed with 404/);
    expect(noBucket?.message).toContain("NoSuchBucket");
    expect((await code(client({ bucket: "omega-el-no-such-bucket" }).list()))?.code).toBe("remote_error");
  });

  it("decodes the XML listing for a prefix that needs escaping", async () => {
    const fs = client({ prefix: "a&b <c>/x" });
    const ref = await fs.put("xml-escaped prefix", { kind: "text" });
    const listed = await fs.list();
    expect(listed.map((e) => e.sha256)).toEqual([ref.sha256]);
    expect(listed[0]?.path).toBe(`s3://${BUCKET}/a&b <c>/x/${ref.sha256!.slice(0, 2)}/${ref.sha256}`);
    expect(listed[0]?.sizeBytes).toBe(18);
  });

  it("lists more than one page (1000 keys) by following the continuation token", async () => {
    const fs = client({ prefix: "paged" });
    const expected = new Set<string>();
    for (let start = 0; start < 1010; start += 101) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(101, 1010 - start) }, (_, i) => fs.put(`object-${start + i}`, { kind: "text" }))
      );
      for (const ref of batch) expected.add(ref.sha256!);
    }
    const listed = await fs.list();
    expect(listed.length).toBe(1010);
    expect(new Set(listed.map((e) => e.sha256))).toEqual(expected);
  }, 120_000);

  it("refuses a read beyond the bound without buffering the object", async () => {
    const fs = client({ prefix: "bound" });
    const ref = await fs.put("x".repeat(5000), { kind: "text" });
    expect((await code(fs.getBounded!(ref, 100)))?.code).toBe("content_too_large");
  });
});
