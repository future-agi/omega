/** A workspace that holds read-only folders, as the Go module cache makes them, can be removed. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContainerSandboxProvider } from "./provider.js";
import { cleanFixture, fixture, type PreparationFixture } from "./removal-preparation.fixture.js";

/** Called before a folder is opened, so a test can put another one in its place at that moment. */
const beforeOpen = vi.hoisted(() => ({ run: (_target: unknown): void => undefined }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const open: typeof real.open = (target, ...rest) => {
    beforeOpen.run(target);
    return real.open(target, ...rest);
  };
  return { ...real, open };
});

const fixtures: PreparationFixture[] = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  beforeOpen.run = () => undefined;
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

  it.each(["linux", "darwin"] as const)(
    "removes one that is read-only itself: %s",
    async (platform) => {
      const f = fixture();
      fixtures.push(f);
      Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
      const provider = createContainerSandboxProvider({
        baseDir: f.baseDir,
        binaryPath: f.runtime,
      });
      const workspace = await provider.createWorkspace({ files: { "a.txt": "a" } });
      await chmod(workspace.rootDir, 0o555);
      await provider.destroyWorkspace(workspace);
      expect(existsSync(workspace.rootDir)).toBe(false);
    },
  );

  it("removes an empty one that its owner cannot read, on a host without folder descriptors", async () => {
    const f = fixture();
    fixtures.push(f);
    Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
    const provider = createContainerSandboxProvider({ baseDir: f.baseDir, binaryPath: f.runtime });
    const workspace = await provider.createWorkspace({});
    await chmod(workspace.rootDir, 0o300);
    await provider.destroyWorkspace(workspace);
    expect(existsSync(workspace.rootDir)).toBe(false);
  });

  it("changes no folder that was put in the place of the workspace", async () => {
    const f = fixture();
    fixtures.push(f);
    const provider = createContainerSandboxProvider({ baseDir: f.baseDir, binaryPath: f.runtime });
    const workspace = await provider.createWorkspace({ files: { "a.txt": "a" } });
    const moved = `${workspace.rootDir}-moved`;
    await rename(workspace.rootDir, moved);
    for (const put of [
      () => mkdir(workspace.rootDir, { mode: 0o555 }),
      () => symlink(moved, workspace.rootDir),
    ]) {
      await put();
      await chmod(moved, 0o555);
      await expect(provider.destroyWorkspace(workspace)).rejects.toThrow();
      expect([statSync(workspace.rootDir).mode & 0o777, readdirSync(moved)]).toEqual([
        0o555,
        ["a.txt"],
      ]);
      await rm(workspace.rootDir, { recursive: true });
    }
    await chmod(moved, 0o755);
  });

  it("changes no folder that takes the place of the workspace while it is removed", async () => {
    const f = fixture();
    fixtures.push(f);
    const provider = createContainerSandboxProvider({ baseDir: f.baseDir, binaryPath: f.runtime });
    let swaps = 0;
    for (let swapped = true; swapped; ) {
      const workspace = await provider.createWorkspace({ files: { "a.txt": "a" } });
      const other = `${workspace.rootDir}-other`;
      mkdirSync(other);
      writeFileSync(path.join(other, "kept.txt"), "kept");
      chmodSync(other, 0o555);
      chmodSync(workspace.rootDir, 0o555);
      let opens = 0;
      swapped = false;
      beforeOpen.run = (target) => {
        if (target !== workspace.rootDir || opens++ !== swaps) return;
        renameSync(workspace.rootDir, `${workspace.rootDir}-moved`);
        renameSync(other, workspace.rootDir);
        swapped = true;
      };
      const removal = provider.destroyWorkspace(workspace);
      const refused = await removal.then(
        () => false,
        () => true,
      );
      expect(refused).toBe(swapped);
      if (swapped) {
        expect(statSync(workspace.rootDir).mode & 0o777).toBe(0o555);
        expect(readdirSync(workspace.rootDir)).toEqual(["kept.txt"]);
        swaps += 1;
      }
      beforeOpen.run = () => undefined;
      for (const left of [workspace.rootDir, `${workspace.rootDir}-moved`, other]) {
        if (existsSync(left)) chmodSync(left, 0o755);
      }
    }
    // The proofs before the move open it, and so does the call that gives the right to write.
    expect(swaps).toBeGreaterThan(2);
  });
});
