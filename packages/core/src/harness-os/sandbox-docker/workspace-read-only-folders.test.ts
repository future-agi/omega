/** A workspace that holds read-only folders, as the Go module cache makes them, can be removed. */
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createContainerSandboxProvider } from "./provider.js";
import { cleanFixture, fixture, type PreparationFixture } from "./removal-preparation.fixture.js";

const fixtures: PreparationFixture[] = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});

const linuxNonRoot = process.platform === "linux" && process.geteuid?.() !== 0;

describe.skipIf(!linuxNonRoot)("removing a workspace with read-only folders", () => {
  // "darwin" runs the removal of hosts without folder descriptors.
  it.each(["linux", "darwin"] as const)(
    "removes them and leaves a linked folder outside alone: %s",
    async (platform) => {
      const f = fixture();
      fixtures.push(f);
      const outside = path.join(f.scratch, "outside");
      await mkdir(outside);
      await writeFile(path.join(outside, "kept.txt"), "kept");
      await chmod(outside, 0o555);
      Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
      const provider = createContainerSandboxProvider({
        baseDir: f.baseDir,
        binaryPath: f.runtime,
      });
      const workspace = await provider.createWorkspace({
        files: { "mod/pkg/file.go": "package pkg" },
      });
      await symlink(outside, path.join(workspace.rootDir, "mod", "out"));
      await chmod(path.join(workspace.rootDir, "mod", "pkg"), 0o555);
      await chmod(path.join(workspace.rootDir, "mod"), 0o500);
      await provider.destroyWorkspace(workspace);
      expect(existsSync(workspace.rootDir)).toBe(false);
      expect(readFileSync(path.join(outside, "kept.txt"), "utf8")).toBe("kept");
      await expect(writeFile(path.join(outside, "new.txt"), "new")).rejects.toMatchObject({
        code: "EACCES",
      });
      await chmod(outside, 0o755);
    },
  );
});
