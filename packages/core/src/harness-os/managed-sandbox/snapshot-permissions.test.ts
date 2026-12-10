import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspaceSpec } from "../../harness-os-sandbox.js";
import { createManagedSandbox } from "./lifecycle.js";
import { restoreSnapshotFiles } from "./snapshot.js";
import { OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL } from "./types.js";
import type { ManagedWorkspaceFile, ManagedWorkspaceIo } from "./workspace-io.js";

const roots: string[] = [];
const SCRIPT = "#!/bin/sh\nprintf 'ready\\n'\n";
const timestamp = "2026-01-01T00:00:00.000Z";
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-snapshot-permissions-"));
  roots.push(root);
  const artifacts = createArtifactFs({ root: path.join(root, "artifacts") });
  const provider = createLocalSandboxProvider({ baseDir: path.join(root, "workspaces") });
  return { root, artifacts, provider };
}

// The intersection keeps the regression compilable at BASE, before the additive field exists.
type FileWithMode = ManagedWorkspaceFile & { readonly mode?: number };
function directoryIo(): ManagedWorkspaceIo {
  return {
    kind: "permission-fixture",
    async *readFiles(workspace) {
      for (const name of ["run.sh", "copy.txt"]) {
        const file = path.join(workspace.rootDir, name);
        yield { path: name, bytes: new Uint8Array(await readFile(file)), mode: (await lstat(file)).mode & 0o777 };
      }
    },
    async writeFiles(workspace, files) {
      for await (const file of files) {
        const target = path.join(workspace.rootDir, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.bytes);
        const mode = (file as FileWithMode).mode;
        if (mode !== undefined) await chmod(target, mode);
      }
    }
  };
}

function withoutHostTransfer(local: SandboxProvider): SandboxProvider {
  return new Proxy(local, {
    get(target, key, receiver) {
      if (key === "collectArtifacts") return async () => { throw new Error("unexpected host collection"); };
      if (key === "createWorkspace") return async (spec: SandboxWorkspaceSpec & { fileModes?: unknown } = {}) => {
        if (spec.files !== undefined || spec.fileModes !== undefined) throw new Error("unexpected host seeding");
        return target.createWorkspace(spec);
      };
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

describe("W4-A05-2 snapshot permissions", () => {
  it.skipIf(process.platform === "win32").each([
    ["provider to provider", false, false],
    ["I/O to I/O", true, true],
    ["provider to I/O", false, true],
    ["I/O to provider", true, false]
  ] as const)("keeps workspace programs directly executable after hibernate/resume: %s", async (_label, captureIo, restoreIo) => {
    const f = await fixture();
    const runtime = (useIo: boolean) => createManagedSandbox({
      provider: useIo ? withoutHostTransfer(f.provider) : f.provider,
      artifacts: f.artifacts,
      rootDir: path.join(f.root, "managed"),
      ...(useIo ? { workspaceIo: directoryIo() } : {})
    });
    const before = runtime(captureIo);
    const allocated = await before.allocate({ id: "program", spec: { files: { "run.sh": SCRIPT, "copy.txt": SCRIPT } } });
    await chmod(path.join(allocated.workspace!.rootDir, "run.sh"), 0o751);
    await chmod(path.join(allocated.workspace!.rootDir, "copy.txt"), 0o640);
    expect(await before.exec("program", { command: "/bin/sh", args: ["-c", "./run.sh"] })).toMatchObject({ exitCode: 0, stdout: "ready\n" });
    await before.hibernate("program");

    // Rehydrate from disk, not any live object carrying the old file modes.
    const after = runtime(restoreIo);
    const resumed = await after.resume("program");
    expect(await after.exec("program", { command: "/bin/sh", args: ["-c", "./run.sh"] })).toMatchObject({ exitCode: 0, stdout: "ready\n" });
    expect((await lstat(path.join(resumed.workspace!.rootDir, "run.sh"))).mode & 0o777).toBe(0o751);
    expect((await lstat(path.join(resumed.workspace!.rootDir, "copy.txt"))).mode & 0o777).toBe(0o640);
    expect(await readFile(path.join(resumed.workspace!.rootDir, "copy.txt"), "utf8")).toBe(SCRIPT);
    await after.destroy("program");
  });

  it("accepts legacy manifests without permission metadata", async () => {
    const f = await fixture();
    const file = await f.artifacts.put("legacy bytes", { kind: "file" });
    const ref = await f.artifacts.put(JSON.stringify({
      protocol: OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL,
      tenantId: "local", sandboxId: "legacy", sourceWorkspaceId: "old-workspace", createdAt: timestamp,
      entries: [{ path: "old.txt", ref: file }]
    }), { kind: "snapshot" });
    const files = await restoreSnapshotFiles(f.artifacts, ref, { tenantId: "local", sandboxId: "legacy" });
    expect(Object.keys(files)).toEqual(["old.txt"]);
    expect(Buffer.from(files["old.txt"]!).toString()).toBe("legacy bytes");
    const workspace = await f.provider.createWorkspace({ files });
    expect(await readFile(path.join(workspace.rootDir, "old.txt"), "utf8")).toBe("legacy bytes");
    await f.provider.destroyWorkspace(workspace);
  });

  it.each([-1, 0o1000, 0o4755, 1.5, "493", null])("rejects invalid snapshot permission mode %s", async (mode) => {
    const f = await fixture();
    const file = await f.artifacts.put("content", { kind: "file" });
    const ref = await f.artifacts.put(JSON.stringify({
      protocol: OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL,
      tenantId: "local", sandboxId: "invalid", sourceWorkspaceId: "old-workspace", createdAt: timestamp,
      entries: [{ path: "run.sh", ref: file, mode }]
    }), { kind: "snapshot" });
    await expect(restoreSnapshotFiles(f.artifacts, ref)).rejects.toMatchObject({ code: "snapshot_corrupt" });
  });

  it("refuses invalid I/O permission metadata without hibernating the source", async () => {
    const f = await fixture();
    const io: ManagedWorkspaceIo = {
      kind: "invalid-mode-fixture",
      async *readFiles() { yield { path: "file.txt", bytes: new Uint8Array([1]), mode: -1 }; },
      async writeFiles() { throw new Error("unexpected restore"); }
    };
    const managed = createManagedSandbox({ provider: f.provider, artifacts: f.artifacts, workspaceIo: io });
    await managed.allocate({ id: "invalid-io" });
    await expect(managed.hibernate("invalid-io")).rejects.toMatchObject({ code: "snapshot_corrupt" });
    expect(managed.get("invalid-io")?.state).toBe("active");
    await managed.destroy("invalid-io");
  });

  it.skipIf(process.platform === "win32")("applies a declared zero mode instead of treating it as absent", async () => {
    const f = await fixture();
    const spec: SandboxWorkspaceSpec & { fileModes: Record<string, number> } = {
      files: { "closed.txt": "data" }, fileModes: { "closed.txt": 0 }
    };
    const workspace = await f.provider.createWorkspace(spec);
    expect((await lstat(path.join(workspace.rootDir, "closed.txt"))).mode & 0o777).toBe(0);
    await chmod(path.join(workspace.rootDir, "closed.txt"), 0o600);
    await f.provider.destroyWorkspace(workspace);
  });
});
