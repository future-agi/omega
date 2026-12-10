import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox, type SandboxAntiLeakViolation } from "./sandbox.js";

describe("directory mutations preserve protected descendants (SEC-TOOLS-614-01)", () => {
  for (const protection of ["forbiddenPaths", "readOnlyPaths"] as const) {
    for (const operation of ["delete", "move"] as const) {
      for (const alias of [false, true]) {
        it(`${operation} refuses ${protection} below a ${alias ? "symlinked parent" : "directory"}`, async () => {
          const root = await mkdtemp(join(tmpdir(), "omega-dir-guard-"));
          try {
            await mkdir(join(root, "a", "b"), { recursive: true });
            await writeFile(join(root, "a", "b", "secret"), "unchanged");
            await symlink(join(root, "a"), join(root, "alias"));
            const violations: SandboxAntiLeakViolation[] = [];
            const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: {
              [protection]: ["a/b/secret"], onViolation: (v) => violations.push(v)
            } });
            // alias/b is a real directory reached through a symlinked ancestor.
            const target = alias ? "alias/b" : "a";
            const attempt = operation === "delete"
              ? sandbox.deleteDirectory(target, { recursive: true })
              : sandbox.moveFile(target, "z");
            await expect(attempt).rejects.toThrow(/anti-leak/);
            expect(await readFile(join(root, "a", "b", "secret"), "utf8")).toBe("unchanged");
            expect(violations).toMatchObject([{ operation: "write", rule: protection === "forbiddenPaths" ? "forbidden-path" : "read-only-write" }]);
            await expect(sandbox.readFile("z/secret")).rejects.toThrow();
            await expect(sandbox.readFile("z/b/secret")).rejects.toThrow();
          } finally { await rm(root, { recursive: true, force: true }); }
        });
      }
    }
  }

  for (const operation of ["move", "unlink"]) {
    it(`does not ${operation} a directory alias named by a protected descendant`, async () => {
      const root = await mkdtemp(join(tmpdir(), "omega-dir-policy-alias-"));
      try {
        await mkdir(join(root, "data"));
        await writeFile(join(root, "data", "secret"), "unchanged");
        await symlink(join(root, "data"), join(root, "alias"));
        const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { forbiddenPaths: ["alias/secret"] } });
        await expect(operation === "move" ? sandbox.moveFile("alias", "moved") : sandbox.deleteFile("alias")).rejects.toThrow(/anti-leak/);
        expect(await readFile(join(root, "data", "secret"), "utf8")).toBe("unchanged");
        await expect(sandbox.readFile("data/secret")).rejects.toThrow(/anti-leak/);
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  }

  it("does not replace a directory alias with a regular file", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-dir-replace-alias-"));
    try {
      await mkdir(join(root, "data"));
      await writeFile(join(root, "data", "secret"), "unchanged");
      await writeFile(join(root, "replacement"), "plain file");
      await symlink(join(root, "data"), join(root, "alias"));
      const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { readOnlyPaths: ["alias/secret"] } });
      await expect(sandbox.moveFile("replacement", "alias", { overwrite: true })).rejects.toThrow(/anti-leak/);
      expect(await readFile(join(root, "alias", "secret"), "utf8")).toBe("unchanged");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("checks a directory move's destination descendants, including not-yet-created protected paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-dir-destination-"));
    try {
      await mkdir(join(root, "source"));
      await writeFile(join(root, "source", "guarded"), "new bytes");
      const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { readOnlyPaths: ["destination/guarded"] } });
      await expect(sandbox.moveFile("source", "destination")).rejects.toThrow(/anti-leak/);
      expect(await readFile(join(root, "source", "guarded"), "utf8")).toBe("new bytes");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("checks nonrecursive removal and leaves unprotected sibling mutations available", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-dir-control-"));
    try {
      await mkdir(join(root, "protected"));
      await mkdir(join(root, "free"));
      const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { forbiddenPaths: ["protected/future"] } });
      await expect(sandbox.deleteDirectory("protected")).rejects.toThrow(/anti-leak/);
      await sandbox.moveFile("free", "moved");
      await sandbox.deleteDirectory("moved");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
