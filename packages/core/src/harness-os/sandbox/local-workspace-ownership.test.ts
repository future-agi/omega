/**
 * Ownership proofs for local workspaces on the REAL filesystem: every refusal is produced by actually
 * tampering with the marker, the base, or the root (replacement, symlink swap, bad mode, forged token).
 */
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createLocalWorkspaceOwnership,
  removeLocalWorkspaceOwnership,
  resolveLocalWorkspaceBase,
  verifyLocalWorkspaceCleanupOwnership,
  verifyLocalWorkspaceOwnership,
  type LocalWorkspaceOwnership
} from "./local-workspace-ownership.js";
import type { SandboxWorkspace } from "./types.js";

const SCOPE = "tenant-a";
const CREATED = "2026-01-01T00:00:00.000Z";
let base: string;
let seq = 0;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-ownership-")));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function makeWorkspace(id = `ws-${(seq += 1)}`): Promise<{ workspace: SandboxWorkspace; ownership: LocalWorkspaceOwnership; markerPath: string }> {
  const rootDir = path.join(base, id);
  await mkdir(rootDir);
  const ownership = await createLocalWorkspaceOwnership({ baseDir: base, workspaceId: id, rootDir, createdAt: CREATED, ownershipScope: SCOPE });
  const markerPath = path.join(base, ".omega-sandbox-ownership", `${createHash("sha256").update(id).digest("hex")}.json`);
  return {
    ownership,
    markerPath,
    workspace: { id, rootDir, providerId: "local", createdAt: CREATED, recoveryToken: ownership.recoveryToken }
  };
}

describe("resolveLocalWorkspaceBase", () => {
  it("returns the real path of a directory and refuses empty, missing, file and symlink bases", async () => {
    expect(await resolveLocalWorkspaceBase(base, "invalid_workspace")).toBe(base);
    await expect(resolveLocalWorkspaceBase("  ", "invalid_workspace")).rejects.toMatchObject({ code: "invalid_workspace" });
    await expect(resolveLocalWorkspaceBase(`${base}/a\0b`, "unsafe_destroy")).rejects.toMatchObject({ code: "unsafe_destroy" });
    await expect(resolveLocalWorkspaceBase(path.join(base, "missing"), "invalid_workspace")).rejects.toThrow(/does not exist/);
    await writeFile(path.join(base, "file"), "x");
    await expect(resolveLocalWorkspaceBase(path.join(base, "file"), "invalid_workspace")).rejects.toThrow(/real non-symlink directory/);
    await symlink(base, path.join(base, "link"));
    await expect(resolveLocalWorkspaceBase(path.join(base, "link"), "invalid_workspace")).rejects.toThrow(/real non-symlink directory/);
  });
});

describe("createLocalWorkspaceOwnership", () => {
  it("writes a 0600 marker in a 0700 private directory outside the workspace, with the root's device and inode", async () => {
    const { ownership, markerPath } = await makeWorkspace("alpha");
    const marker = await lstat(markerPath);
    expect(marker.mode & 0o777).toBe(0o600);
    expect((await lstat(path.dirname(markerPath))).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(markerPath, "utf8"))).toEqual(ownership);
    const root = await lstat(ownership.rootDir, { bigint: true });
    expect(ownership).toMatchObject({ device: root.dev.toString(), inode: root.ino.toString(), ownershipScope: SCOPE });
    expect(ownership.recoveryToken).toMatch(/^[0-9a-f]{64}$/);
    expect((await readdir(path.dirname(markerPath))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses a second marker for the same workspace id and leaves no temp file behind", async () => {
    const { ownership } = await makeWorkspace("dup");
    await expect(
      createLocalWorkspaceOwnership({ baseDir: base, workspaceId: "dup", rootDir: ownership.rootDir, createdAt: CREATED, ownershipScope: SCOPE })
    ).rejects.toMatchObject({ code: "invalid_workspace" });
    expect((await readdir(path.join(base, ".omega-sandbox-ownership"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses bad identities, a bad timestamp, a missing root, a symlinked root and a root that is not a direct child of the base", async () => {
    const rootDir = path.join(base, "r");
    await mkdir(rootDir);
    const ok = { baseDir: base, workspaceId: "r", rootDir, createdAt: CREATED, ownershipScope: SCOPE };
    await expect(createLocalWorkspaceOwnership({ ...ok, workspaceId: " padded " })).rejects.toThrow(/workspace id is invalid/);
    await expect(createLocalWorkspaceOwnership({ ...ok, ownershipScope: "bad\u0001scope" })).rejects.toThrow(/ownership scope is invalid/);
    await expect(createLocalWorkspaceOwnership({ ...ok, createdAt: "yesterday" })).rejects.toThrow(/valid timestamp/);
    await expect(createLocalWorkspaceOwnership({ ...ok, rootDir: path.join(base, "gone") })).rejects.toThrow(/Could not inspect local workspace root/);
    await symlink(rootDir, path.join(base, "sym"));
    await expect(createLocalWorkspaceOwnership({ ...ok, rootDir: path.join(base, "sym") })).rejects.toThrow(/not a canonical child/);
    await mkdir(path.join(rootDir, "deep"));
    await expect(createLocalWorkspaceOwnership({ ...ok, rootDir: path.join(rootDir, "deep") })).rejects.toThrow(/not a canonical child/);
  });
});

describe("verifyLocalWorkspaceOwnership", () => {
  it("adopts a live workspace whose marker, token, scope and identity all match", async () => {
    const { workspace, ownership } = await makeWorkspace();
    await expect(verifyLocalWorkspaceOwnership(base, workspace, SCOPE)).resolves.toEqual(ownership);
  });

  it("refuses a different tenant scope, a forged token and a changed creation time", async () => {
    const { workspace } = await makeWorkspace();
    await expect(verifyLocalWorkspaceOwnership(base, workspace, "tenant-b")).rejects.toThrow(/does not match the persisted binding/);
    await expect(verifyLocalWorkspaceOwnership(base, { ...workspace, recoveryToken: "f".repeat(64) }, SCOPE)).rejects.toThrow(/does not match the persisted binding/);
    await expect(verifyLocalWorkspaceOwnership(base, { ...workspace, createdAt: "2026-02-02T00:00:00.000Z" }, SCOPE)).rejects.toThrow(/does not match the persisted binding/);
  });

  it("refuses a persisted handle with a missing or malformed token, id, root or timestamp", async () => {
    const { workspace } = await makeWorkspace();
    const refused = (change: Partial<SandboxWorkspace>, pattern: RegExp) =>
      expect(verifyLocalWorkspaceOwnership(base, { ...workspace, ...change } as SandboxWorkspace, SCOPE)).rejects.toThrow(pattern);
    await refused({ recoveryToken: undefined }, /no valid recovery token/);
    await refused({ recoveryToken: "short" }, /no valid recovery token/);
    await refused({ createdAt: "nope" }, /invalid creation timestamp/);
    await refused({ rootDir: "  " }, /invalid persisted root/);
    await refused({ id: "" }, /workspace id is invalid/);
    await expect(verifyLocalWorkspaceOwnership(base, null as never, SCOPE)).rejects.toThrow(/not an object/);
    await expect(verifyLocalWorkspaceOwnership(base, workspace, "")).rejects.toThrow(/ownership scope is invalid/);
  });

  it("refuses a root that is not the canonical direct child of the approved base", async () => {
    const { workspace } = await makeWorkspace();
    await mkdir(path.join(base, "other", "nested"), { recursive: true });
    await expect(verifyLocalWorkspaceOwnership(base, { ...workspace, rootDir: path.join(base, "other", "nested") }, SCOPE)).rejects.toThrow(/canonical direct child/);
    await expect(verifyLocalWorkspaceOwnership(base, { ...workspace, rootDir: `${workspace.rootDir}/../${workspace.id}` }, SCOPE)).rejects.toThrow(/canonical direct child/);
  });

  it("refuses a root swapped for a symlink or for a file, and a root replaced by a different directory", async () => {
    const swapped = await makeWorkspace();
    await rename(swapped.workspace.rootDir, `${swapped.workspace.rootDir}.moved`);
    await symlink(`${swapped.workspace.rootDir}.moved`, swapped.workspace.rootDir);
    await expect(verifyLocalWorkspaceOwnership(base, swapped.workspace, SCOPE)).rejects.toThrow(/real non-symlink directory/);

    const file = await makeWorkspace();
    await rm(file.workspace.rootDir, { recursive: true });
    await writeFile(file.workspace.rootDir, "now a file");
    await expect(verifyLocalWorkspaceOwnership(base, file.workspace, SCOPE)).rejects.toThrow(/real non-symlink directory/);

    // A different directory at the same path. The original is moved aside, not removed, while the
    // new one is made: ext4 hands a freed inode straight back to the next mkdir, so rm then mkdir
    // gives the same device and inode, which is the same directory as far as the binding can tell.
    const replaced = await makeWorkspace();
    const original = await lstat(replaced.workspace.rootDir);
    await rename(replaced.workspace.rootDir, `${replaced.workspace.rootDir}.old`);
    await mkdir(replaced.workspace.rootDir);
    expect((await lstat(replaced.workspace.rootDir)).ino).not.toBe(original.ino);
    await rm(`${replaced.workspace.rootDir}.old`, { recursive: true });
    await expect(verifyLocalWorkspaceOwnership(base, replaced.workspace, SCOPE)).rejects.toThrow(/does not match the persisted binding/);
  });

  it("refuses when the root is gone, but lets cleanup see that nothing is left", async () => {
    const { workspace } = await makeWorkspace();
    await rm(workspace.rootDir, { recursive: true });
    await expect(verifyLocalWorkspaceOwnership(base, workspace, SCOPE)).rejects.toMatchObject({ code: "workspace_recovery_refused" });
    const proof = await verifyLocalWorkspaceCleanupOwnership(base, workspace, SCOPE);
    expect(proof.rootExists).toBe(false);
    expect(proof.ownership).toMatchObject({ workspaceId: workspace.id });
  });

  it("reports root-gone with no registry or no marker, and refuses a live root with none", async () => {
    const { workspace, markerPath } = await makeWorkspace();
    await rm(markerPath);
    await expect(verifyLocalWorkspaceCleanupOwnership(base, workspace, SCOPE)).rejects.toThrow(/ownership marker is unavailable/);
    await rm(workspace.rootDir, { recursive: true });
    expect(await verifyLocalWorkspaceCleanupOwnership(base, workspace, SCOPE)).toEqual({ rootExists: false });
    await rm(path.dirname(markerPath), { recursive: true });
    expect(await verifyLocalWorkspaceCleanupOwnership(base, workspace, SCOPE)).toEqual({ rootExists: false });

    const live = await makeWorkspace();
    await rm(path.dirname(live.markerPath), { recursive: true });
    await expect(verifyLocalWorkspaceCleanupOwnership(base, live.workspace, SCOPE)).rejects.toThrow(/ownership registry is unavailable/);
  });

  it.each([
    ["a marker with group-readable mode", async (m: string) => chmod(m, 0o640), /malformed ownership marker/],
    ["an empty marker", async (m: string) => writeFile(m, ""), /malformed ownership marker/],
    ["an oversized marker", async (m: string) => writeFile(m, "x".repeat(20_000), { mode: 0o600 }), /malformed ownership marker/],
    ["a marker that is not JSON", async (m: string) => writeFile(m, "{nope\n", { mode: 0o600 }), /could not be verified/],
    ["a marker that is JSON but not an ownership record", async (m: string) => writeFile(m, '{"protocol":"other"}\n', { mode: 0o600 }), /invalid shape/],
    ["a marker that is an array", async (m: string) => writeFile(m, "[]\n", { mode: 0o600 }), /not an object/]
  ])("refuses %s", async (_name, tamper, pattern) => {
    const { workspace, markerPath } = await makeWorkspace();
    await tamper(markerPath);
    await expect(verifyLocalWorkspaceOwnership(base, workspace, SCOPE)).rejects.toThrow(pattern);
  });

  it("refuses a marker replaced by a symlink to a valid one, and an ownership directory that is a symlink or too open", async () => {
    const a = await makeWorkspace();
    const copy = `${a.markerPath}.copy`;
    await writeFile(copy, await readFile(a.markerPath), { mode: 0o600 });
    await rm(a.markerPath);
    await symlink(copy, a.markerPath);
    await expect(verifyLocalWorkspaceOwnership(base, a.workspace, SCOPE)).rejects.toThrow(/malformed ownership marker/);

    const b = await makeWorkspace();
    await chmod(path.dirname(b.markerPath), 0o755);
    await expect(verifyLocalWorkspaceOwnership(base, b.workspace, SCOPE)).rejects.toThrow(/not a real confined directory/);
    await chmod(path.dirname(b.markerPath), 0o700);

    const c = await makeWorkspace();
    const dir = path.dirname(c.markerPath);
    await rename(dir, `${dir}.real`);
    await symlink(`${dir}.real`, dir);
    await expect(verifyLocalWorkspaceOwnership(base, c.workspace, SCOPE)).rejects.toThrow(/not a real confined directory/);
  });

  it("refuses a workspace whose root would hold its own ownership proof", async () => {
    const { workspace } = await makeWorkspace();
    const marker = path.join(base, ".omega-sandbox-ownership");
    await expect(
      verifyLocalWorkspaceOwnership(base, { ...workspace, rootDir: marker }, SCOPE)
    ).rejects.toThrow(/ownership proof cannot live inside the task workspace|does not match/);
  });
});

describe("removeLocalWorkspaceOwnership", () => {
  it("removes exactly the marker and nothing else, and a second call is a no-op", async () => {
    const { ownership, markerPath, workspace } = await makeWorkspace();
    await removeLocalWorkspaceOwnership(ownership);
    await expect(lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(workspace.rootDir)).isDirectory()).toBe(true);
    await expect(removeLocalWorkspaceOwnership(ownership)).resolves.toBeUndefined();
  });

  it("does nothing when the ownership directory itself is already gone", async () => {
    const { ownership, markerPath } = await makeWorkspace();
    await rm(path.dirname(markerPath), { recursive: true });
    await expect(removeLocalWorkspaceOwnership(ownership)).resolves.toBeUndefined();
  });

  it("refuses unsafe_destroy when the marker no longer matches the ownership it is asked to remove", async () => {
    const { ownership, markerPath } = await makeWorkspace();
    const other = { ...ownership, recoveryToken: "a".repeat(64) };
    await expect(removeLocalWorkspaceOwnership(other)).rejects.toMatchObject({ code: "unsafe_destroy" });
    await expect(removeLocalWorkspaceOwnership(other)).rejects.toThrow(/mismatched ownership marker/);
    expect((await lstat(markerPath)).isFile()).toBe(true);
  });

  it("refuses unsafe_destroy when the base changed identity under the proof", async () => {
    const { ownership } = await makeWorkspace();
    await expect(removeLocalWorkspaceOwnership({ ...ownership, baseDir: `${base}/../${path.basename(base)}` })).rejects.toThrow(/base changed before proof cleanup/);
    await expect(removeLocalWorkspaceOwnership({ ...ownership, baseDir: path.join(base, "nope") })).rejects.toMatchObject({ code: "unsafe_destroy" });
  });

  it("with requireRootAbsent refuses while the root exists and succeeds once it is gone", async () => {
    const { ownership, markerPath, workspace } = await makeWorkspace();
    await expect(removeLocalWorkspaceOwnership(ownership, { requireRootAbsent: true })).rejects.toThrow(/Workspace root reappeared/);
    expect((await lstat(markerPath)).isFile()).toBe(true);
    await rm(workspace.rootDir, { recursive: true });
    await removeLocalWorkspaceOwnership(ownership, { requireRootAbsent: true });
    await expect(lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses unsafe_destroy when the ownership directory is no longer private", async () => {
    const { ownership, markerPath } = await makeWorkspace();
    await chmod(path.dirname(markerPath), 0o755);
    await expect(removeLocalWorkspaceOwnership(ownership)).rejects.toMatchObject({ code: "unsafe_destroy" });
    await chmod(path.dirname(markerPath), 0o700);
  });
});
