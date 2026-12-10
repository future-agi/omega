import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveWorkspaceArtifactHarvestOptions } from "./options.js";
import { hashWorkspaceCandidate, readWorkspaceCandidate } from "./safe-read.js";
import { changedEntries, entryKeys, resolveScanScope, scanWorkspace, type ScanScope } from "./scan.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

async function put(root: string, relative: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await writeFile(path.join(root, relative), content);
}

const options = resolveWorkspaceArtifactHarvestOptions();

async function scopeFor(root: string, hostStateDir = root): Promise<ScanScope> {
  const scope = await resolveScanScope(root, hostStateDir);
  if (scope === undefined) throw new Error("scope");
  return scope;
}

describe("workspace scan", () => {
  it("leaves out hidden entries, executor state and dependency trees, and never enters a linked directory", async () => {
    const root = await scratchDir("omega-scan-");
    const outside = await scratchDir("omega-scan-outside-");
    await put(root, "out/chart.png", "png");
    await put(root, ".env", "SECRET=1");
    await put(root, ".omega/agent-loop.transcript.v1.json", "{}");
    await put(root, "node_modules/pkg/index.js", "x");
    await put(root, "src/__pycache__/m.pyc", "x");
    await put(outside, "tenant-b.txt", "other tenant");
    await symlink(outside, path.join(root, "linked-dir"));
    await symlink(path.join(outside, "tenant-b.txt"), path.join(root, "link.txt"));

    const scan = await scanWorkspace(await scopeFor(root), options);
    expect(scan.complete).toBe(true);
    if (!scan.complete) return;
    expect([...scan.entries.keys()].sort()).toEqual(["link.txt", "linked-dir", "out/chart.png"]);
    expect(scan.entries.get("linked-dir")?.kind).toBe("symlink");
    expect(scan.entries.get("link.txt")?.kind).toBe("symlink");
  });

  it("keeps the executor's private state out even when hidden entries are kept", async () => {
    const root = await scratchDir("omega-scan-hidden-");
    await put(root, ".omega/agent-loop.tools.v1.json", "{}");
    await put(root, ".report/summary.md", "# ok");
    const scan = await scanWorkspace(await scopeFor(root), resolveWorkspaceArtifactHarvestOptions({ skipHidden: false }));
    expect(scan.complete && [...scan.entries.keys()]).toEqual([".report/summary.md"]);
  });

  it("keeps a nested host state dir out of the scan", async () => {
    const root = await scratchDir("omega-scan-state-");
    await put(root, "state/.omega/agent-loop.workspace-artifacts.v1.json", "{}");
    await put(root, "state/keep.txt", "k");
    const scope = await scopeFor(root, path.join(root, "state"));
    expect(scope.privatePrefixes).toEqual(["state/.omega"]);
    const scan = await scanWorkspace(scope, resolveWorkspaceArtifactHarvestOptions({ skipHidden: false }));
    expect(scan.complete && [...scan.entries.keys()]).toEqual(["state/keep.txt"]);
  });

  it("reports an incomplete scan instead of a partial picture", async () => {
    const root = await scratchDir("omega-scan-bound-");
    for (let index = 0; index < 5; index += 1) await put(root, `f${index}.txt`, "x");
    const small = resolveWorkspaceArtifactHarvestOptions({ maxScanEntries: 3 });
    expect(await scanWorkspace(await scopeFor(root), small)).toEqual({ complete: false, bound: "entry_limit" });
    let tick = 0;
    const clock = (): number => (tick += 10_000);
    expect(await scanWorkspace(await scopeFor(root), options, clock)).toEqual({ complete: false, bound: "deadline" });
  });

  it("names created and changed files in code-unit order, and not deleted or untouched ones", async () => {
    const root = await scratchDir("omega-scan-diff-");
    await put(root, "keep.txt", "same");
    await put(root, "edit.txt", "v1");
    await put(root, "gone.txt", "bye");
    const scope = await scopeFor(root);
    const before = await scanWorkspace(scope, options);
    if (!before.complete) throw new Error("scan");
    await put(root, "edit.txt", "version two");
    await rm(path.join(root, "gone.txt"));
    await put(root, "b/new.png", "n");
    await put(root, "a.csv", "a");
    const after = await scanWorkspace(scope, options);
    if (!after.complete) throw new Error("scan");
    expect(changedEntries(entryKeys(before.entries), after.entries)).toEqual(["a.csv", "b/new.png", "edit.txt"]);
  });
});

describe("safe read of a changed file", () => {
  async function scanned(root: string) {
    const scan = await scanWorkspace(await scopeFor(root), resolveWorkspaceArtifactHarvestOptions({ skipHidden: false }));
    if (!scan.complete) throw new Error("scan");
    return scan.entries;
  }

  it("reads a regular file's exact bytes", async () => {
    const root = await scratchDir("omega-read-");
    const bytes = Uint8Array.from([0x89, 0x50, 0, 1, 2, 255]);
    await put(root, "chart.png", bytes);
    const entries = await scanned(root);
    const read = await readWorkspaceCandidate(root, "chart.png", entries.get("chart.png")!, 1024);
    expect(read.ok && [...read.bytes]).toEqual([...bytes]);
  });

  it("refuses a link to another tenant's file without reading it", async () => {
    const root = await scratchDir("omega-read-link-");
    const other = await scratchDir("omega-read-other-");
    await put(other, "secret.txt", "TENANT-B-SECRET");
    await symlink(path.join(other, "secret.txt"), path.join(root, "x.txt"));
    const entries = await scanned(root);
    expect(await readWorkspaceCandidate(root, "x.txt", entries.get("x.txt")!, 1024)).toEqual({ ok: false, reason: "symlink" });
  });

  it("refuses a hard link, an empty file, an oversized file and a FIFO-like non-file", async () => {
    const root = await scratchDir("omega-read-kinds-");
    await put(root, "orig.txt", "data");
    await link(path.join(root, "orig.txt"), path.join(root, "hard.txt"));
    await put(root, "empty.txt", "");
    await put(root, "big.bin", Buffer.alloc(2048, 7));
    const entries = await scanned(root);
    expect(await readWorkspaceCandidate(root, "hard.txt", entries.get("hard.txt")!, 1024)).toEqual({ ok: false, reason: "hard_link" });
    expect(await readWorkspaceCandidate(root, "empty.txt", entries.get("empty.txt")!, 1024)).toEqual({ ok: false, reason: "empty" });
    expect(await readWorkspaceCandidate(root, "big.bin", entries.get("big.bin")!, 1024)).toEqual({ ok: false, reason: "too_large" });
    const other = { ...entries.get("big.bin")!, kind: "other" as const };
    expect(await readWorkspaceCandidate(root, "big.bin", other, 4096)).toEqual({ ok: false, reason: "not_regular_file" });
  });

  it("refuses a file whose directory was swapped for a link to outside the workspace after the scan", async () => {
    const root = await scratchDir("omega-read-swap-");
    const other = await scratchDir("omega-read-swap-other-");
    await put(root, "out/report.txt", "mine");
    await put(other, "report.txt", "TENANT-B");
    const entries = await scanned(root);
    await rename(path.join(root, "out"), path.join(root, "out-moved"));
    await symlink(other, path.join(root, "out"));
    expect(await readWorkspaceCandidate(root, "out/report.txt", entries.get("out/report.txt")!, 1024))
      .toEqual({ ok: false, reason: "escapes_workspace" });
  });

  it("streams the hash of a confined file, and refuses a link or an oversize one", async () => {
    const root = await scratchDir("omega-hash-");
    const other = await scratchDir("omega-hash-other-");
    const big = Buffer.alloc(3 * 1024 * 1024 + 7, 9);
    await put(root, "big.bin", big);
    await put(other, "x.bin", "outside");
    await symlink(path.join(other, "x.bin"), path.join(root, "link.bin"));
    const entries = await scanned(root);
    const { createHash } = await import("node:crypto");
    expect(await hashWorkspaceCandidate(root, "big.bin", entries.get("big.bin")!, big.byteLength))
      .toEqual({ ok: true, sha256: createHash("sha256").update(big).digest("hex") });
    expect(await hashWorkspaceCandidate(root, "big.bin", entries.get("big.bin")!, 1024)).toEqual({ ok: false, reason: "too_large" });
    expect(await hashWorkspaceCandidate(root, "link.bin", entries.get("link.bin")!, 1024)).toEqual({ ok: false, reason: "symlink" });
  });

  it("refuses a file replaced by a different one after the scan", async () => {
    const root = await scratchDir("omega-read-replaced-");
    await put(root, "a.txt", "first");
    const entries = await scanned(root);
    await rm(path.join(root, "a.txt"));
    await put(root, "a.txt", "second and longer");
    const read = await readWorkspaceCandidate(root, "a.txt", entries.get("a.txt")!, 1024);
    expect(read).toEqual({ ok: false, reason: "changed_during_read" });
  });
});
