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

describe("captureTerminalFilesystemEvidence", () => {
  it("captures a complete sorted manifest with exact hashes, embedded bytes, and internal state excluded", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "notes.txt"), "hello omega");
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested", "config.json"), '{"enabled":true,"port":8080}');
    await mkdir(path.join(root, ".omega"));
    await writeFile(path.join(root, ".omega", "agent-loop.transcript.v1.json"), "private transcript");

    const evidence = await captureTerminalFilesystemEvidence({
      taskId: "task-1",
      workspace: { id: "ws-1", rootDir: root, providerId: "local", createdAt: "2026-07-09T00:00:00.000Z" },
      capturedAt: "2026-07-09T00:01:00.000Z"
    });

    expect(evidence.complete).toBe(true);
    expect(evidence.refusals).toEqual([]);
    expect(evidence.files.map((file) => file.path)).toEqual(["nested/config.json", "notes.txt"]);
    expect(evidence.files[1]).toMatchObject({
      sha256: sha256("hello omega"),
      bytes: 11,
      content: { encoding: "base64", value: Buffer.from("hello omega").toString("base64") }
    });
    expect(evidence.scope.excluded).toEqual([".omega/**"]);
    const { integrity, ...body } = evidence;
    expect(integrity.hash).toBe(hashCanonical(body));
  });

  it("fails closed on unsupported symlinks and never treats an incomplete scan as absence proof", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "final.txt"), "ready");
    await symlink(path.join(root, "final.txt"), path.join(root, "alias.txt"));

    const evidence = await captureTerminalFilesystemEvidence({
      taskId: "task-2",
      workspace: { id: "ws-2", rootDir: root, providerId: "local", createdAt: "2026-07-09T00:00:00.000Z" },
      capturedAt: "2026-07-09T00:01:00.000Z"
    });

    expect(evidence.complete).toBe(false);
    expect(evidence.refusals).toContain("symlink_unsupported:alias.txt");
    expect(evidence.files.map((file) => file.path)).toEqual(["final.txt"]);
  });

  it("marks a bounded scan incomplete instead of silently dropping extra files", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "a.txt"), "a");
    await writeFile(path.join(root, "b.txt"), "b");

    const evidence = await captureTerminalFilesystemEvidence({
      taskId: "task-3",
      workspace: { id: "ws-3", rootDir: root, providerId: "local", createdAt: "2026-07-09T00:00:00.000Z" },
      capturedAt: "2026-07-09T00:01:00.000Z",
      limits: { maxFiles: 1 }
    });

    expect(evidence.complete).toBe(false);
    expect(evidence.refusals).toContain("max_files_exceeded");
    expect(evidence.files).toHaveLength(1);
  });

  it("bounds visited entries, refusal growth, and the complete serialized manifest", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "target.txt"), "target");
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        symlink(path.join(root, "target.txt"), path.join(root, `alias-${String(index).padStart(3, "0")}.txt`))
      )
    );

    const evidence = await captureTerminalFilesystemEvidence({
      taskId: "task-bounded-refusals",
      workspace: { id: "ws-bounded-refusals", rootDir: root, providerId: "local", createdAt: "2026-07-09T00:00:00.000Z" },
      capturedAt: "2026-07-09T00:01:00.000Z",
      limits: { maxEntries: 50, maxRefusals: 5, maxRefusalBytes: 128, maxManifestBytes: 4 * 1024 }
    });

    expect(evidence.complete).toBe(false);
    expect(evidence.refusals.length).toBeLessThanOrEqual(5);
    expect(evidence.refusals).toContain("refusals_truncated");
    expect(Buffer.byteLength(JSON.stringify(evidence))).toBeLessThanOrEqual(4 * 1024);
  });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-terminal-evidence-"));
  roots.push(root);
  return root;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashCanonical(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonicalize(source[key])]));
  }
  return value;
}
