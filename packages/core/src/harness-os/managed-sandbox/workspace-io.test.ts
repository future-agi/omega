/**
 * The workspace I/O seam (sandbox plan W0-CORE). A REAL local provider, a REAL artifact store and REAL
 * JSONL state; the I/O implementation under test reads and writes the real workspace directory (a
 * stand-in for an agent inside the sandbox), and the hostile variants yield what a compromised agent
 * could. The provider here REFUSES host-side collection and seeding while I/O is configured, so a test
 * fails if Core ever falls back to a host path.
 */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspace } from "../../harness-os-sandbox.js";
import {
  createManagedSandbox,
  restoreSnapshotFiles,
  type ManagedSandbox,
  type ManagedWorkspaceFile,
  type ManagedWorkspaceIo,
  type ManagedWorkspaceIoContext,
  type ManagedWorkspaceIoLimits
} from "./index.js";

const NODE = process.execPath;
const BINARY = Uint8Array.from([0, 255, 1, 128, 10, 13]);

/** Walk a workspace directory: regular files only, as an in-sandbox agent would report them. */
function* walk(root: string, rel = ""): Generator<string> {
  for (const name of readdirSync(path.join(root, rel)).sort()) {
    const child = rel === "" ? name : `${rel}/${name}`;
    const stat = lstatSync(path.join(root, child));
    if (stat.isDirectory()) yield* walk(root, child);
    else if (stat.isFile()) yield child;
  }
}

interface RecordingIo extends ManagedWorkspaceIo {
  readonly contexts: ManagedWorkspaceIoContext[];
}

/** A well-behaved workspace I/O over the real directory, recording every context it is given. */
function directoryIo(overrides: Partial<ManagedWorkspaceIo> = {}): RecordingIo {
  const contexts: ManagedWorkspaceIoContext[] = [];
  return {
    kind: "test-agent",
    contexts,
    async *readFiles(workspace, context) {
      contexts.push(context);
      for (const rel of walk(workspace.rootDir)) {
        yield { path: rel, bytes: new Uint8Array(readFileSync(path.join(workspace.rootDir, rel))) };
      }
    },
    async writeFiles(workspace, files, context) {
      contexts.push(context);
      for await (const file of files) {
        mkdirSync(path.dirname(path.join(workspace.rootDir, file.path)), { recursive: true });
        writeFileSync(path.join(workspace.rootDir, file.path), file.bytes);
      }
    },
    ...overrides
  };
}

/** The local provider, refusing every host-side file path Core must not use while I/O is configured. */
function noHostFiles(base: SandboxProvider, destroyed: string[]): SandboxProvider {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "collectArtifacts") {
        return async () => {
          throw new Error("host-side collection used while workspace I/O is configured");
        };
      }
      if (prop === "createWorkspace") {
        return async (spec: { files?: unknown }) => {
          if (spec?.files !== undefined) throw new Error("host-side seeding used while workspace I/O is configured");
          return target.createWorkspace(spec as never);
        };
      }
      if (prop === "destroyWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          destroyed.push(workspace.rootDir);
          return target.destroyWorkspace(workspace);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

describe("managed sandbox: workspace I/O", () => {
  let baseDir: string;
  let artifactRoot: string;
  let managedRoot: string;
  let artifacts: ArtifactFS;
  let destroyed: string[];

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-io-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-io-art-"));
    managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-msbx-io-root-"));
    artifacts = createArtifactFs({ root: artifactRoot });
    destroyed = [];
  });

  afterEach(async () => {
    for (const dir of [baseDir, artifactRoot, managedRoot]) await rm(dir, { recursive: true, force: true });
  });

  const runtime = (io: ManagedWorkspaceIo, tenantId = "tenant-a", workspaceIoLimits?: ManagedWorkspaceIoLimits): ManagedSandbox =>
    createManagedSandbox({
      provider: noHostFiles(createLocalSandboxProvider({ baseDir }), destroyed),
      artifacts,
      rootDir: managedRoot,
      tenantId,
      workspaceIo: io,
      ...(workspaceIoLimits !== undefined ? { workspaceIoLimits } : {})
    });

  it("seeds, snapshots, hibernates and resumes exact bytes through the I/O, never a host path", async () => {
    const io = directoryIo();
    const m = runtime(io);
    await m.allocate({ id: "s1", spec: { files: { "a.txt": "alpha", "deep/nested/b.bin": BINARY } } });
    await m.exec("s1", { command: NODE, args: ["-e", "require('fs').writeFileSync('later.txt','written by exec')"] });

    const ref = await m.snapshot("s1");
    const files = await restoreSnapshotFiles(artifacts, ref, { tenantId: "tenant-a", sandboxId: "s1" });
    expect(Object.keys(files).sort()).toEqual(["a.txt", "deep/nested/b.bin", "later.txt"]);
    expect(Buffer.from(files["deep/nested/b.bin"]!)).toEqual(Buffer.from(BINARY));

    await m.hibernate("s1");
    const resumed = await m.resume("s1");
    const root = resumed.workspace!.rootDir;
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("alpha");
    expect(readFileSync(path.join(root, "later.txt"), "utf8")).toBe("written by exec");
    expect(Buffer.from(readFileSync(path.join(root, "deep/nested/b.bin")))).toEqual(Buffer.from(BINARY));

    expect(io.contexts.map((c) => [c.purpose, c.workspaceState, c.tenantId, c.sandboxId])).toEqual([
      ["seed", "fresh", "tenant-a", "s1"],
      ["snapshot", "running", "tenant-a", "s1"],
      ["hibernate", "running", "tenant-a", "s1"],
      ["restore", "fresh", "tenant-a", "s1"]
    ]);
    expect(io.contexts[0]!.limits).toEqual({ maxFiles: 100_000, maxTotalBytes: 32 * 1024 ** 3 });
  });

  it("tells the I/O when a workspace is frozen, so it reads another way", async () => {
    const io = directoryIo();
    const local = createLocalSandboxProvider({ baseDir });
    const frozenIds = new Set<string>();
    const provider = new Proxy(local, {
      get(target, prop, receiver) {
        if (prop === "supportsWorkspaceFreeze") return true;
        if (prop === "freezeWorkspace") return async (w: SandboxWorkspace) => void frozenIds.add(w.id);
        if (prop === "unfreezeWorkspace") return async (w: SandboxWorkspace) => void frozenIds.delete(w.id);
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const m = createManagedSandbox({ provider, artifacts, rootDir: managedRoot, workspaceIo: io });
    await m.allocate({ id: "cold" });
    await m.freeze("cold");
    await m.snapshot("cold");
    await m.hibernate("cold");
    expect(io.contexts.map((c) => `${c.purpose}:${c.workspaceState}`)).toEqual(["snapshot:frozen", "hibernate:frozen"]);
  });

  it("fails closed on hostile entries and leaves the sandbox active with its old snapshot", async () => {
    const hostile: Array<[string, unknown]> = [
      ["traversal", { path: "../escape.txt", bytes: new Uint8Array([1]) }],
      ["absolute", { path: "/etc/passwd", bytes: new Uint8Array([1]) }],
      ["backslash", { path: "a\\b", bytes: new Uint8Array([1]) }],
      ["control", { path: "a\u0007b", bytes: new Uint8Array([1]) }],
      ["dot", { path: "a/./b", bytes: new Uint8Array([1]) }],
      ["string bytes", { path: "a.txt", bytes: "not bytes" }],
      ["not an object", "a.txt"],
      ["null", null]
    ];
    for (const [label, entry] of hostile) {
      const m = runtime(directoryIo({ async *readFiles() { yield entry as ManagedWorkspaceFile; } }), `tenant-${label.replace(/\W/g, "")}`);
      await m.allocate({ id: "victim" });
      await expect(m.hibernate("victim"), label).rejects.toMatchObject({ code: "snapshot_corrupt" });
      expect(m.get("victim"), label).toMatchObject({ state: "active" });
      expect(m.get("victim")?.snapshotRef, label).toBeUndefined();
    }

    const duplicate = runtime(
      directoryIo({
        async *readFiles() {
          yield { path: "same.txt", bytes: new Uint8Array([1]) };
          yield { path: "same.txt", bytes: new Uint8Array([2]) };
        }
      }),
      "tenant-dup"
    );
    await duplicate.allocate({ id: "victim" });
    await expect(duplicate.snapshot("victim")).rejects.toMatchObject({ code: "snapshot_corrupt" });

    const notIterable = runtime(directoryIo({ readFiles: (() => ({ files: [] })) as never }), "tenant-shape");
    await notIterable.allocate({ id: "victim" });
    await expect(notIterable.snapshot("victim")).rejects.toMatchObject({ code: "provider_invalid" });
  });

  it("bounds the stream while it runs and stops the I/O early", async () => {
    let pulled = 0;
    let stopped = false;
    const endless = directoryIo({
      async *readFiles() {
        try {
          for (;;) {
            pulled += 1;
            yield { path: `f-${pulled}.txt`, bytes: new Uint8Array(10) };
          }
        } finally {
          stopped = true;
        }
      }
    });
    const m = runtime(endless, "tenant-a", { maxFiles: 3, maxTotalBytes: 1_000 });
    await m.allocate({ id: "flood" });
    await expect(m.snapshot("flood")).rejects.toMatchObject({ code: "snapshot_too_large" });
    expect(pulled).toBe(4);
    expect(stopped).toBe(true);

    const bytes = runtime(directoryIo(), "tenant-b", { maxTotalBytes: 8 });
    await bytes.allocate({ id: "big", spec: { files: { "nine.txt": "123456789" } } });
    await expect(bytes.hibernate("big")).rejects.toMatchObject({ code: "snapshot_too_large" });
    expect(bytes.get("big")?.state).toBe("active");

    expect(() => runtime(directoryIo(), "tenant-c", { maxFiles: 0 })).toThrow(/maxFiles/);
    expect(() => runtime(directoryIo(), "tenant-c", { maxFiles: 100_001 })).toThrow(/maxFiles/);
    expect(() => runtime(directoryIo(), "tenant-c", { maxTotalBytes: -1 })).toThrow(/maxTotalBytes/);
    expect(() => runtime({ kind: "half" } as never, "tenant-c")).toThrow(/workspaceIo/);
  });

  it("stores a copy of each buffer, so the I/O cannot change bytes after yielding them", async () => {
    const m = runtime(
      directoryIo({
        async *readFiles() {
          const bytes = new Uint8Array([1, 2, 3]);
          yield { path: "x.bin", bytes };
          bytes.fill(9);
        }
      })
    );
    await m.allocate({ id: "copy" });
    const ref = await m.snapshot("copy");
    const files = await restoreSnapshotFiles(artifacts, ref, { tenantId: "tenant-a", sandboxId: "copy" });
    expect([...files["x.bin"]!]).toEqual([1, 2, 3]);
  });

  it("maps I/O failures to workspace_io_failed and never binds a half-written workspace", async () => {
    const midway = runtime(
      directoryIo({
        async *readFiles() {
          yield { path: "ok.txt", bytes: new Uint8Array([1]) };
          throw new Error("agent channel closed");
        }
      })
    );
    await midway.allocate({ id: "r" });
    await expect(midway.hibernate("r")).rejects.toMatchObject({ code: "workspace_io_failed", detail: "agent channel closed" });
    expect(midway.get("r")?.state).toBe("active");

    const io = directoryIo();
    const m = runtime(io, "tenant-w");
    await m.allocate({ id: "w", spec: { files: { "keep.txt": "keep" } } });
    const parked = await m.hibernate("w");
    let failWrites = true;
    const flaky = runtime(
      directoryIo({
        async writeFiles(workspace, files, context) {
          if (failWrites) {
            for await (const file of files) writeFileSync(path.join(workspace.rootDir, file.path.replace(/\//g, "_")), file.bytes);
            throw new Error("disk quota exceeded");
          }
          return io.writeFiles(workspace, files, context);
        }
      }),
      "tenant-w"
    );
    destroyed.length = 0;
    await expect(flaky.resume("w")).rejects.toMatchObject({ code: "workspace_io_failed" });
    expect(flaky.get("w")).toMatchObject({ state: "hibernated", snapshotRef: { id: parked.snapshotRef!.id } });
    expect(destroyed).toHaveLength(1); // the half-written fresh workspace was destroyed again
    failWrites = false;
    const resumed = await flaky.resume("w");
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "keep.txt"), "utf8")).toBe("keep");

    await expect(runtime(io, "tenant-x").allocate({ id: "bad", spec: { files: { "../out.txt": "x" } } })).rejects.toMatchObject({
      code: "invalid_options"
    });
  });

  it("refuses a writer that resolves before taking every file: nothing is bound, and a resume keeps its snapshot", async () => {
    const files = { "a.txt": "A", "nested/b.txt": "B" };
    // Takes nothing and resolves, then takes one of two files and resolves.
    const lazy = runtime(directoryIo({ async writeFiles() {} }), "tenant-s");
    await expect(lazy.allocate({ id: "seeded", spec: { files } })).rejects.toMatchObject({ code: "workspace_io_failed" });
    const oneOnly = directoryIo({
      async writeFiles(workspace, stream) {
        for await (const file of stream) {
          writeFileSync(path.join(workspace.rootDir, file.path.replace(/\//g, "_")), file.bytes);
          break;
        }
      }
    });
    await expect(runtime(oneOnly, "tenant-s").allocate({ id: "seeded", spec: { files } })).rejects.toMatchObject({
      code: "workspace_io_failed",
      message: expect.stringContaining("1 of 2 files")
    });
    expect(lazy.get("seeded")).toBeUndefined();
    expect(destroyed).toHaveLength(2); // both fresh workspaces were destroyed again, never bound

    // The resume path: the short write is refused, the record stays hibernated on its old snapshot.
    const io = directoryIo();
    const m = runtime(io, "tenant-r");
    await m.allocate({ id: "r", spec: { files } });
    const parked = await m.hibernate("r");
    destroyed.length = 0;
    const short = runtime(oneOnly, "tenant-r");
    await expect(short.resume("r")).rejects.toMatchObject({ code: "workspace_io_failed" });
    expect(short.get("r")).toMatchObject({ state: "hibernated", snapshotRef: { id: parked.snapshotRef!.id } });
    expect(destroyed).toHaveLength(1);
    const resumed = await runtime(io, "tenant-r").resume("r");
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "a.txt"), "utf8")).toBe("A");
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "nested/b.txt"), "utf8")).toBe("B");
  });

  it("keeps the default host path unchanged when no workspace I/O is configured", async () => {
    let collected = 0;
    const local = createLocalSandboxProvider({ baseDir });
    const counting = new Proxy(local, {
      get(target, prop, receiver) {
        if (prop === "collectArtifacts") {
          return (...args: Parameters<SandboxProvider["collectArtifacts"]>) => {
            collected += 1;
            return target.collectArtifacts(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as SandboxProvider;
    const m = createManagedSandbox({ provider: counting, artifacts, rootDir: managedRoot });
    await m.allocate({ id: "plain", spec: { files: { "p.txt": "plain" } } });
    await m.hibernate("plain");
    const resumed = await m.resume("plain");
    expect(collected).toBe(1);
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "p.txt"), "utf8")).toBe("plain");
  });
});
