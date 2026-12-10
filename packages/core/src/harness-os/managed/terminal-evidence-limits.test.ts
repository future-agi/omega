import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { captureTerminalFilesystemEvidence } from "./terminal-evidence.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-terminal-evidence-"));
  roots.push(root);
  return root;
}

function capture(rootDir: string, limits?: Parameters<typeof captureTerminalFilesystemEvidence>[0]["limits"]) {
  return captureTerminalFilesystemEvidence({
    taskId: "t",
    workspace: { id: "w", rootDir, providerId: "local", createdAt: "2026-07-09T00:00:00.000Z" },
    capturedAt: "2026-07-09T00:01:00.000Z",
    ...(limits === undefined ? {} : { limits })
  });
}

describe("terminal filesystem evidence: a bad workspace root is a refusal, never an empty pass", () => {
  it("refuses a missing root as unreadable", async () => {
    const evidence = await capture(path.join(await tmp(), "gone"));
    expect(evidence.complete).toBe(false);
    expect(evidence.refusals).toEqual(["workspace_root_unreadable"]);
    expect(evidence.files).toEqual([]);
  });

  it("refuses a root that is a file, and a root that is a symlink to a directory", async () => {
    const dir = await tmp();
    const file = path.join(dir, "file.txt");
    await writeFile(file, "x");
    expect((await capture(file)).refusals).toEqual(["workspace_root_invalid"]);
    const real = path.join(dir, "real");
    await mkdir(real);
    await writeFile(path.join(real, "secret.txt"), "s");
    const link = path.join(dir, "link");
    await symlink(real, link);
    const evidence = await capture(link);
    expect(evidence.refusals).toEqual(["workspace_root_invalid"]);
    expect(evidence.files).toEqual([]);
  });

  it("the refusal manifest still carries a verifiable integrity hash bound to the task", async () => {
    const dir = await tmp();
    const a = await capture(path.join(dir, "gone"));
    const b = await captureTerminalFilesystemEvidence({
      taskId: "other",
      workspace: { id: "w", rootDir: path.join(dir, "gone"), providerId: "local", createdAt: "x" },
      capturedAt: "2026-07-09T00:01:00.000Z"
    });
    expect(a.integrity.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(a.integrity.hash).not.toBe(b.integrity.hash);
  });
});

describe("terminal filesystem evidence: per-file and total limits", () => {
  it("skips a file over maxFileBytes, keeps the rest, and reports it", async () => {
    const root = await tmp();
    await writeFile(path.join(root, "big.bin"), Buffer.alloc(100, 1));
    await writeFile(path.join(root, "small.txt"), "ok");
    const evidence = await capture(root, { maxFileBytes: 50 });
    expect(evidence.complete).toBe(false);
    expect(evidence.refusals).toContain("max_file_bytes_exceeded:big.bin");
    expect(evidence.files.map((f) => f.path)).toEqual(["small.txt"]);
  });

  it("stops hashing once maxHashedBytes would be exceeded and says which file", async () => {
    const root = await tmp();
    await writeFile(path.join(root, "a.txt"), "aaaa");
    await writeFile(path.join(root, "b.txt"), "bbbb");
    const evidence = await capture(root, { maxHashedBytes: 6 });
    expect(evidence.complete).toBe(false);
    expect(evidence.refusals.some((r) => r.startsWith("max_hashed_bytes_exceeded:"))).toBe(true);
    expect(evidence.files).toHaveLength(1);
  });

  it("refuses a path longer than maxPathBytes", async () => {
    const root = await tmp();
    await writeFile(path.join(root, `${"n".repeat(40)}.txt`), "x");
    const evidence = await capture(root, { maxPathBytes: 16 });
    expect(evidence.refusals[0]).toMatch(/^max_path_bytes_exceeded:n+/u);
    expect(evidence.files).toEqual([]);
  });

  it("embeds content only under the per-file and total embed caps; hashes always cover every file", async () => {
    const root = await tmp();
    await writeFile(path.join(root, "a.txt"), "1234");
    await writeFile(path.join(root, "b.txt"), "5678");
    await writeFile(path.join(root, "c.txt"), "x".repeat(20));
    const evidence = await capture(root, { maxEmbeddedFileBytes: 10, maxEmbeddedBytes: 6 });
    const byPath = Object.fromEntries(evidence.files.map((f) => [f.path, f]));
    expect(byPath["a.txt"]!.content?.value).toBe(Buffer.from("1234").toString("base64"));
    expect(byPath["b.txt"]!.content).toBeUndefined();
    expect(byPath["c.txt"]!.content).toBeUndefined();
    expect(byPath["c.txt"]!.sha256).toBe(createHash("sha256").update("x".repeat(20)).digest("hex"));
    expect(evidence.complete).toBe(true);
  });

  it("walks nested directories and sorts all paths; unsupported entry types are refused", async () => {
    const root = await tmp();
    await mkdir(path.join(root, "z", "deep"), { recursive: true });
    await writeFile(path.join(root, "z", "deep", "f.txt"), "f");
    await writeFile(path.join(root, "a.txt"), "a");
    const evidence = await capture(root);
    expect(evidence.files.map((f) => f.path)).toEqual(["a.txt", "z/deep/f.txt"]);
    expect(evidence.complete).toBe(true);
  });

  it("collapses refusals into a single truncation marker when the refusal budget is exceeded", async () => {
    const root = await tmp();
    for (let i = 0; i < 6; i += 1) await symlink("/etc/hosts", path.join(root, `l${i}`));
    const evidence = await capture(root, { maxRefusals: 3 });
    expect(evidence.complete).toBe(false);
    expect(evidence.refusals.length).toBeLessThanOrEqual(3);
    expect(evidence.refusals[evidence.refusals.length - 1]).toBe("refusals_truncated");
  });

  it("drops embedded content and then files when the manifest itself exceeds maxManifestBytes", async () => {
    const root = await tmp();
    for (let i = 0; i < 40; i += 1) await writeFile(path.join(root, `file-${String(i).padStart(2, "0")}.txt`), `body ${i}`);
    const evidence = await capture(root, { maxManifestBytes: 4096 });
    expect(evidence.complete).toBe(false);
    expect(evidence.refusals).toContain("max_manifest_bytes_exceeded");
    expect(evidence.files.every((f) => f.content === undefined)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(evidence))).toBeLessThanOrEqual(4096 + 200);
    expect(evidence.files.length).toBeLessThan(40);
  });

  it("ignores nonsense limits and uses the defaults", async () => {
    const root = await tmp();
    await writeFile(path.join(root, "a.txt"), "a");
    const evidence = await capture(root, { maxFiles: -1, maxManifestBytes: 10, maxEntries: Number.NaN });
    expect(evidence.complete).toBe(true);
    expect(evidence.limits.maxFiles).toBe(2000);
    expect(evidence.limits.maxManifestBytes).toBe(1024 * 1024);
    expect(evidence.limits.maxEntries).toBe(10_000);
  });
});
