/**
 * fisbx-corepause: the container provider pauses WITHOUT releasing the workspace. The workspace is the
 * host directory every exec and service container bind-mounts, so a paused workspace keeps the same
 * id, rootDir and bytes, and `resumePaused` hands back the exact live handle. Real workspace and
 * admission paths; only the runtime CLI boundary is simulated (no container is started).
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { supportsWorkspacePause } from "../sandbox/index.js";
import { createManagedSandbox } from "../managed-sandbox/index.js";
import { createContainerSandboxProvider, type ContainerSandboxProvider } from "./provider.js";
import { ContainerServiceManager } from "./service.js";

vi.mock("./container-exec.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./container-exec.js")>(),
  runContainer: vi.fn(),
  removeWorkspaceContainers: vi.fn(async () => undefined)
}));

describe.skipIf(process.platform === "win32")("container provider: pause keeps the workspace", () => {
  let baseDir: string;
  let artifactRoot: string;
  let provider: ContainerSandboxProvider;

  beforeEach(async () => {
    baseDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-container-pause-")));
    artifactRoot = await mkdtemp(path.join(os.tmpdir(), "omega-container-pause-art-"));
    provider = createContainerSandboxProvider({ baseDir, image: "fixture:not-started" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(baseDir, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  it("declares the pause capability", () => {
    expect(supportsWorkspacePause(provider)).toBe(true);
  });

  it("pause stops the services and keeps the directory; resumePaused returns the exact live handle", async () => {
    const pauseAll = vi.spyOn(ContainerServiceManager.prototype, "pauseAll");
    const resumeAll = vi.spyOn(ContainerServiceManager.prototype, "resumeAll");
    const workspace = await provider.createWorkspace({ files: { "memory.txt": "counter=1" } });
    await provider.pause(workspace);
    expect(pauseAll).toHaveBeenCalledWith(workspace);
    expect(await readFile(path.join(workspace.rootDir, "memory.txt"), "utf8")).toBe("counter=1");
    const resumed = await provider.resumePaused(workspace);
    expect(resumed).toBe(workspace);
    expect(resumeAll).toHaveBeenCalledWith(workspace);
    await provider.destroyWorkspace(workspace);
    expect(existsSync(workspace.rootDir)).toBe(false);
  });

  it("refuses to pause or resume a handle it did not issue", async () => {
    const workspace = await provider.createWorkspace();
    const forged = { ...workspace };
    await expect(provider.pause(forged)).rejects.toMatchObject({ code: "invalid_workspace" });
    await expect(provider.resumePaused(forged)).rejects.toMatchObject({ code: "invalid_workspace" });
    await provider.destroyWorkspace(workspace);
  });

  it("a managed sandbox on the container provider pauses and resumes over the SAME directory", async () => {
    const managed = createManagedSandbox({ provider, artifacts: createArtifactFs({ root: artifactRoot }), tenantId: "tenant-a" });
    const allocated = await managed.allocate({ id: "box" });
    const rootDir = allocated.workspace!.rootDir;
    await writeFile(path.join(rootDir, "memory.txt"), "counter=41");

    const paused = await managed.pause!("box");
    expect(paused).toMatchObject({ state: "paused", workspace: { id: allocated.workspace!.id, rootDir } });
    const resumed = await managed.resume("box");
    expect(resumed).toMatchObject({ state: "active", generation: 1, workspace: { id: allocated.workspace!.id, rootDir } });
    expect(await readFile(path.join(rootDir, "memory.txt"), "utf8")).toBe("counter=41");

    await managed.pause!("box");
    const destroyed = await managed.destroy("box");
    expect(destroyed.pendingCleanup).toBeUndefined();
    expect(existsSync(rootDir)).toBe(false);
  });
});
