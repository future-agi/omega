import { lstat, mkdtemp, readFile, readlink, rm, symlink, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { createContainerSandboxProvider } from "../../harness-os-sandbox-docker.js";
import { createLocalSandboxProvider, type SandboxProvider } from "../../harness-os-sandbox.js";
import { cleanFixture, fixture as containerFixture, type PreparationFixture } from "../sandbox-docker/removal-preparation.fixture.js";
import { createManagedSandbox } from "./index.js";

const roots: string[] = [];
const runtimes: PreparationFixture[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  for (const runtime of runtimes.splice(0)) cleanFixture(runtime);
});

/** The container provider with a stand-in for the Docker command: a container only mounts the folder on this host. */
function containerProviderWithoutDaemon() {
  const runtime = containerFixture();
  runtimes.push(runtime);
  return createContainerSandboxProvider({ baseDir: runtime.baseDir, binaryPath: runtime.runtime });
}

/** A provider that can only refuse links: it does not tell what the workspace holds besides its files. */
function withoutWorkspaceTree(provider: SandboxProvider): SandboxProvider {
  const collect = provider.collectArtifacts.bind(provider);
  provider.collectArtifacts = (workspace, patterns, store, { onWorkspaceTree: _untold, ...options } = {}) => collect(workspace, patterns, store, options);
  return provider;
}

async function fixture(kind: "local" | "container" | "files only" = "files only") {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-snapshot-symlinks-"));
  roots.push(root);
  const artifacts = createArtifactFs({ root: path.join(root, "artifacts") });
  const local = () => createLocalSandboxProvider({ baseDir: path.join(root, "workspaces") });
  const provider = kind === "container" ? containerProviderWithoutDaemon() : kind === "local" ? local() : withoutWorkspaceTree(local());
  // Deliberately omit workspaceIo: exercise the default public provider capture path.
  const managed = createManagedSandbox({ provider, artifacts, rootDir: path.join(root, "managed") });
  const allocated = await managed.allocate({
    id: "links",
    spec: { files: { "real.txt": "hello", "nested/keep.txt": "nested content" } }
  });
  return { artifacts, provider, managed, workspace: allocated.workspace! };
}

describe("W4-A05-3 file-only snapshots must not silently discard symlinks", () => {
  it.skipIf(process.platform === "win32")("refuses hibernation and preserves an exec-created internal alias and the previous snapshot", async () => {
    const f = await fixture();
    try {
      const previous = await f.managed.snapshot("links");
      expect(await f.managed.exec("links", {
        command: "/bin/ln", args: ["-s", "real.txt", "alias.txt"]
      })).toMatchObject({ exitCode: 0 });
      expect(await f.managed.exec("links", {
        command: "/bin/cat", args: ["alias.txt"]
      })).toMatchObject({ exitCode: 0, stdout: "hello" });
      const before = f.managed.get("links");
      const destroy = vi.spyOn(f.provider, "destroyWorkspace");
      const put = vi.spyOn(f.artifacts, "put");

      // At BASE this resolves, deletes the source tree, and loses alias.txt.
      await expect(f.managed.hibernate("links")).rejects.toMatchObject({
        code: "invalid_workspace", message: expect.stringContaining("alias.txt")
      });

      expect(f.managed.get("links")).toEqual(before);
      expect(f.managed.get("links")?.state).toBe("active");
      expect(f.managed.get("links")?.snapshotRef).toEqual(previous);
      expect(destroy).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect((await lstat(path.join(f.workspace.rootDir, "alias.txt"))).isSymbolicLink()).toBe(true);
      expect(await readlink(path.join(f.workspace.rootDir, "alias.txt"))).toBe("real.txt");
      expect(await f.managed.exec("links", {
        command: "/bin/cat", args: ["alias.txt"]
      })).toMatchObject({ exitCode: 0, stdout: "hello" });

      // Refusal is recoverable: removing the unsupported entry permits a normal round trip.
      await unlink(path.join(f.workspace.rootDir, "alias.txt"));
      await f.managed.hibernate("links");
      const resumed = await f.managed.resume("links");
      expect(await readFile(path.join(resumed.workspace!.rootDir, "real.txt"), "utf8")).toBe("hello");
      expect(await readFile(path.join(resumed.workspace!.rootDir, "nested/keep.txt"), "utf8")).toBe("nested content");
    } finally {
      await f.managed.destroy("links");
    }
  });

  it.skipIf(process.platform === "win32").each([
    ["a nested file alias", "nested/alias.txt", "../real.txt"],
    ["a directory alias", "directory-link", "nested"],
    ["a dangling link", "dangling-link", "missing.txt"],
    ["a self-referential link", "loop", "loop"]
  ] as const)("refuses hibernation without dereferencing or deleting %s", async (_label, name, target) => {
    const f = await fixture();
    try {
      await symlink(target, path.join(f.workspace.rootDir, name));
      const before = f.managed.get("links");
      const destroy = vi.spyOn(f.provider, "destroyWorkspace");
      const put = vi.spyOn(f.artifacts, "put");

      await expect(f.managed.hibernate("links")).rejects.toMatchObject({
        code: "invalid_workspace", message: expect.stringContaining(name)
      });

      expect(f.managed.get("links")).toEqual(before);
      expect(f.managed.get("links")?.state).toBe("active");
      expect(destroy).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect((await lstat(path.join(f.workspace.rootDir, name))).isSymbolicLink()).toBe(true);
      expect(await readlink(path.join(f.workspace.rootDir, name))).toBe(target);
      expect(await readFile(path.join(f.workspace.rootDir, "real.txt"), "utf8")).toBe("hello");
    } finally {
      await f.managed.destroy("links");
    }
  });

  it.skipIf(process.platform === "win32").each(["local", "container"] as const)("keeps ordinary wildcard and literal artifact harvesting unchanged: %s", async (kind) => {
    const f = await fixture(kind);
    try {
      await symlink("real.txt", path.join(f.workspace.rootDir, "alias.txt"));
      const refs = await f.provider.collectArtifacts(f.workspace, ["*", "**/*"], f.artifacts, {
        label: "ordinary-harvest"
      });
      expect(refs.map((ref) => ref.metadata?.["relativePath"]).sort()).toEqual(["nested/keep.txt", "real.txt"]);
      for (const ref of refs) expect(ref.metadata?.["sourceLabel"]).toBe("ordinary-harvest");
      expect(await f.provider.collectArtifacts(f.workspace, ["**/*"], f.artifacts, { maxFiles: 1 })).toHaveLength(1);
      // Existing literal collection resolves internal aliases to their regular-file target.
      const literal = await f.provider.collectArtifacts(f.workspace, ["alias.txt", "real.txt"], f.artifacts);
      expect(literal).toHaveLength(1);
      expect(literal[0]?.metadata?.["relativePath"]).toBe("real.txt");
      expect(await f.artifacts.getText(literal[0]!)).toBe("hello");
    } finally {
      await f.managed.destroy("links");
    }
  });
});
