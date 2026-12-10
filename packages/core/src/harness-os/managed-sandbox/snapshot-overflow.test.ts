import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import type { ArtifactRef } from "../../harness-os-contracts.js";
import { createLocalSandboxProvider, type SandboxProvider } from "../../harness-os-sandbox.js";
import { createManagedSandbox } from "./lifecycle.js";
import { captureSnapshot, SNAPSHOT_MAX_FILES } from "./snapshot.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Simulate the local collector's capped walk, not 100,001 physical files. */
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-snapshot-overflow-"));
  roots.push(root);
  const store = createArtifactFs({ root: path.join(root, "artifacts") });
  const empty = await store.put(new Uint8Array(), { kind: "file" });
  // Each synthetic entry references the same real, verified empty file. Avoid
  // doing 100,000 identical disk reads to exercise the file-count boundary.
  const artifacts = new Proxy(store, {
    get(target, key, receiver) {
      if (key === "get") return async (ref: ArtifactRef) =>
        ref.id === empty.id ? new Uint8Array() : target.get(ref);
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as ArtifactFS;
  let count = 1;
  const local = createLocalSandboxProvider({ baseDir: path.join(root, "workspaces") });
  const collect = vi.fn<SandboxProvider["collectArtifacts"]>(async (_workspace, _patterns, _artifacts, options) =>
    Array.from({ length: Math.min(count, options?.maxFiles ?? count) }, (_, index) => ({
      ...empty,
      metadata: { relativePath: `file-${index}.txt` }
    }))
  );
  const destroy = vi.fn<SandboxProvider["destroyWorkspace"]>((workspace) => local.destroyWorkspace(workspace));
  const provider = new Proxy(local, {
    get(target, key, receiver) {
      if (key === "collectArtifacts") return collect;
      if (key === "destroyWorkspace") return destroy;
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
  const managed = createManagedSandbox({ provider, artifacts, rootDir: path.join(root, "managed") });
  const record = await managed.allocate({ id: "overflow", spec: { files: { "keep.txt": "source survives" } } });
  return { artifacts, store, provider, managed, workspace: record.workspace!, collect, destroy, setCount: (next: number) => { count = next; } };
}

describe("W4-A05-1 snapshot file-count boundary", () => {
  it("refuses 100,001 files before replacing the snapshot or destroying the active source", async () => {
    const f = await fixture();
    const previous = await f.managed.snapshot("overflow");
    const before = f.managed.get("overflow");
    const put = vi.spyOn(f.store, "put");
    f.setCount(100_001);

    await expect(f.managed.hibernate("overflow")).rejects.toMatchObject({ code: "snapshot_too_large" });

    expect(f.managed.get("overflow")).toEqual(before);
    expect(f.managed.get("overflow")?.snapshotRef).toEqual(previous);
    expect(f.managed.get("overflow")?.state).toBe("active");
    expect(f.destroy).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(await readFile(path.join(f.workspace.rootDir, "keep.txt"), "utf8")).toBe("source survives");
    expect(f.collect.mock.calls.at(-1)?.[3]?.maxFiles).toBe(100_001);
  });

  it("still commits a complete snapshot at exactly 100,000 files", async () => {
    const f = await fixture();
    expect(SNAPSHOT_MAX_FILES).toBe(100_000);
    f.setCount(100_000);
    const ref = await captureSnapshot({
      provider: f.provider, artifacts: f.artifacts, workspace: f.workspace,
      tenantId: "local", sandboxId: "overflow", createdAt: "2026-01-01T00:00:00.000Z"
    });
    const manifest = JSON.parse(await f.artifacts.getText(ref)) as { entries: { path: string }[] };
    expect(manifest.entries).toHaveLength(100_000);
    expect(new Set(manifest.entries.map((entry) => entry.path)).size).toBe(100_000);
    expect(manifest.entries.some((entry) => entry.path === "file-99999.txt")).toBe(true);
  });

  it("keeps malformed collections distinct from a complete collection over the limit", async () => {
    const f = await fixture();
    f.collect.mockResolvedValueOnce(null as unknown as readonly ArtifactRef[]);
    await expect(f.managed.hibernate("overflow")).rejects.toMatchObject({ code: "provider_invalid" });
    expect(f.managed.get("overflow")?.state).toBe("active");
    expect(f.destroy).not.toHaveBeenCalled();
  });
});
