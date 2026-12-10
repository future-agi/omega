import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalSandboxProvider } from "./local-provider.js";
import { inspectLocalSessionMachine } from "./local-session-workspace.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-local-identity-")));
  roots.push(base);
  return { base, metadata: path.join(base, ".omega-session-ownership"), key: path.join(base, ".omega-session-ownership", "host-key") };
}
async function freshProcess(base: string) {
  const result = await promisify(execFile)(process.execPath, ["--import", createRequire(import.meta.url).resolve("tsx"),
    fileURLToPath(new URL("./local-session-workspace.child.ts", import.meta.url)), base],
  { timeout: 10_000, maxBuffer: 16_384, env: { PATH: process.env.PATH } });
  return JSON.parse(result.stdout);
}

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("fresh local session identity without hot-path writes", () => {
  it("reads an existing key without creating temporary files or modifying its ownership directory", async () => {
    const f = await fixture(); const original = await inspectLocalSessionMachine(f.base);
    const before = await stat(f.metadata, { bigint: true });
    const keyBefore = await stat(f.key, { bigint: true });
    for (let i = 0; i < 3; i++) expect(await inspectLocalSessionMachine(f.base)).toEqual(original);
    const after = await stat(f.metadata, { bigint: true });
    expect(after.mtimeNs, "read-only identity checks must not create/fsync/unlink losing keys").toBe(before.mtimeNs);
    expect(after.ctimeNs).toBe(before.ctimeNs);
    expect(await stat(f.key, { bigint: true })).toMatchObject({ ino: keyBefore.ino, mtimeNs: keyBefore.mtimeNs });
    expect(await readdir(f.metadata)).toEqual(["host-key"]);
  });

  it("elects one durable key across concurrent processes and retains identity in a subsequent process", async () => {
    const f = await fixture();
    const [first, second] = await Promise.all([freshProcess(f.base), freshProcess(f.base)]);
    expect(second).toEqual(first);
    expect(await freshProcess(f.base)).toEqual(first);
    expect(await inspectLocalSessionMachine(f.base)).toEqual(first);
    expect(await readdir(f.metadata)).toEqual(["host-key"]);
    expect(await readFile(f.key, "utf8")).toMatch(/^[a-f0-9]{64}$/);
  }, 15_000);

  it("observes valid replacement and deletion immediately without retaining old key bytes", async () => {
    const f = await fixture(); const first = await inspectLocalSessionMachine(f.base);
    const replacement = path.join(f.metadata, "replacement");
    await writeFile(replacement, "a".repeat(64), { mode: 0o600 }); await rename(replacement, f.key);
    const second = await inspectLocalSessionMachine(f.base);
    expect(second).toMatchObject({ machineId: first.machineId, instanceId: first.instanceId });
    expect(second.ownershipNonce).not.toBe(first.ownershipNonce);
    expect(await freshProcess(f.base)).toEqual(second);
    await rm(f.key);
    const third = await inspectLocalSessionMachine(f.base);
    expect(third.ownershipNonce).not.toBe(second.ownershipNonce);
    expect(third.ownershipNonce).not.toBe(first.ownershipNonce);
    expect(await readdir(f.metadata)).toEqual(["host-key"]);
  });

  it("refuses malformed keys and symlinks without replacing or writing through them", async () => {
    const f = await fixture(); await inspectLocalSessionMachine(f.base);
    await writeFile(f.key, "g".repeat(64));
    await expect(inspectLocalSessionMachine(f.base)).rejects.toMatchObject({ code: "workspace_unavailable" });
    expect(await readFile(f.key, "utf8")).toBe("g".repeat(64));
    const target = path.join(f.base, "foreign-key"); await writeFile(target, "b".repeat(64));
    await rm(f.key); await symlink(target, f.key);
    await expect(inspectLocalSessionMachine(f.base)).rejects.toBeDefined();
    expect(await readFile(target, "utf8")).toBe("b".repeat(64));
  });

  it("fresh workspace inspections refuse changed keys, absent proofs, and replaced directories before transport", async () => {
    const f = await fixture(); const provider = createLocalSandboxProvider({ baseDir: f.base });
    const workspace = await provider.createSessionWorkspace({ baseDir: f.base, ownershipScope: "session-identity-guard" });
    const key = await readFile(f.key, "utf8"); const proofPath = path.join(f.metadata, `${workspace.id}.json`);
    const proof = await readFile(proofPath);
    await provider.inspectSessionWorkspace(workspace);
    await writeFile(f.key, "c".repeat(64));
    await expect(provider.inspectSessionWorkspace(workspace)).rejects.toBeDefined();
    await expect(provider.openWorkspaceTransport(workspace, { port: 1 })).rejects.toBeDefined();
    await rm(f.key);
    await expect(provider.inspectSessionWorkspace(workspace)).rejects.toBeDefined();
    await writeFile(f.key, key);
    await rm(proofPath);
    await expect(provider.inspectSessionWorkspace(workspace)).rejects.toBeDefined();
    await writeFile(proofPath, proof);
    expect(await provider.inspectSessionWorkspace(workspace)).toMatchObject({ workspaceId: workspace.id });
    await rm(workspace.rootDir, { recursive: true }); await symlink(f.base, workspace.rootDir);
    await expect(provider.inspectSessionWorkspace(workspace)).rejects.toBeDefined();
    await expect(provider.openWorkspaceTransport(workspace, { port: 1 })).rejects.toBeDefined();
  });
});
