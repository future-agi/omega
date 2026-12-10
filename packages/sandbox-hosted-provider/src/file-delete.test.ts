import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HostedBackend } from "./backend.js";
import { deleteConfined } from "./files.js";

// Execute exactly the generated shell against a disposable Linux filesystem, not a vendor API.
const backend: HostedBackend = {
  service: "local-fixture", networkBlocked: true,
  async create() { return "fixture"; },
  async remove() {},
  async writeFile(_id, path, bytes) { await writeFile(path, bytes); },
  async readFile(_id, path) { return readFile(path); },
  async run(_id, request) {
    return new Promise((resolve) => execFile("sh", ["-c", request.script], (error, stdout, stderr) => {
      resolve({ exitCode: error ? Number(error.code) || 1 : 0, output: stdout + stderr });
    }));
  }
};

describe("hosted delete confinement (SEC-TOOLS-614-03)", () => {
  it("refuses a symlinked parent escape but unlinks a final-component symlink", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-delete-"));
    const rootDir = join(dir, "workspace");
    const outside = join(dir, "outside");
    try {
      await mkdir(rootDir);
      await mkdir(outside);
      await writeFile(join(outside, "f"), "unchanged");
      await symlink(outside, join(rootDir, "out"));
      const ctx = { backend, sandboxId: "fixture", rootDir };
      await expect(deleteConfined(ctx, "out/f")).rejects.toMatchObject({ code: "path_escape" });
      expect(await readFile(join(outside, "f"), "utf8")).toBe("unchanged");
      await deleteConfined(ctx, "out");
      await expect(lstat(join(rootDir, "out"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(outside, "f"), "utf8")).toBe("unchanged");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("deletes an ordinary quoted filename and an internal-parent alias, but never the root", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "omega-delete-control-"));
    try {
      const ctx = { backend, sandboxId: "fixture", rootDir };
      await mkdir(join(rootDir, "sub"));
      await symlink(join(rootDir, "sub"), join(rootDir, "alias"));
      await writeFile(join(rootDir, "sub", "a ' file"), "ok");
      await deleteConfined(ctx, "alias/a ' file");
      await expect(lstat(join(rootDir, "sub", "a ' file"))).rejects.toMatchObject({ code: "ENOENT" });
      await deleteConfined(ctx, "missing");
      await expect(deleteConfined(ctx, ".")).rejects.toMatchObject({ code: "path_escape" });
    } finally { await rm(rootDir, { recursive: true, force: true }); }
  });
});
