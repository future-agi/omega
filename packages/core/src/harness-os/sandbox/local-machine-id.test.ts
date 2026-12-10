import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLocalMachineId } from "./local-machine-id.js";

const roots: string[] = [];
const digest = (id: string): string => createHash("sha256").update(id).digest("hex");
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-machine-id-"))); roots.push(root);
  const state = path.join(root, "omega-state"); const os = path.join(root, "container-os");
  await mkdir(state, { mode: 0o700 }); await mkdir(os);
  const systemPaths = [path.join(os, "etc-machine-id"), path.join(os, "dbus-machine-id")] as const;
  return { root, state, os, systemPaths, id: path.join(state, ".omega-machine-id") };
}
async function fresh(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await promisify(execFile)(process.execPath, ["--import", createRequire(import.meta.url).resolve("tsx"),
    fileURLToPath(new URL("./local-machine-id.child.ts", import.meta.url)), f.state, ...f.systemPaths],
  { timeout: 10_000, maxBuffer: 16_384, env: { PATH: process.env.PATH } });
  return result.stdout;
}

describe("durable private Linux machine identity", () => {
  it("elects one ID across concurrent process starts and a container restart with state retained", async () => {
    const f = await fixture();
    const [one, two] = await Promise.all([fresh(f), fresh(f)]);
    expect(two).toBe(one); expect(await fresh(f)).toBe(one);
    // Simulated container replacement: its OS files disappear, the Omega state volume stays.
    await rm(f.os, { recursive: true }); await mkdir(f.os);
    expect(await fresh(f)).toBe(one);
    // A new container now has BOTH OS ids. Previously elected state must not rotate.
    await writeFile(f.systemPaths[0], "1".repeat(32)); await writeFile(f.systemPaths[1], "2".repeat(32));
    expect(await fresh(f)).toBe(one);
    await rm(f.os, { recursive: true }); await mkdir(f.os);
    expect(await fresh(f)).toBe(one);
    expect(await readdir(f.state)).toEqual([".omega-machine-id"]);
  }, 15_000);

  it("uses /etc before dbus when no fallback has been elected, without creating state", async () => {
    const f = await fixture();
    await writeFile(f.systemPaths[0], "1".repeat(32) + "\n"); await writeFile(f.systemPaths[1], "2".repeat(32));
    expect(digest(await readLocalMachineId(f.state, f))).toBe(digest("1".repeat(32)));
    expect(await fresh(f)).toBe(digest("1".repeat(32)));
    expect(await readdir(f.state)).toEqual([]);
    await rm(f.systemPaths[0]);
    expect(digest(await readLocalMachineId(f.state, f))).toBe(digest("2".repeat(32)));
    expect(await readdir(f.state)).toEqual([]);
  });

  it("preserves OS identity reads for the legacy shared-temp base without writing there", async () => {
    const f = await fixture(); await chmod(f.state, 0o777);
    await writeFile(f.systemPaths[0], "1".repeat(32));
    expect(digest(await readLocalMachineId(f.state, f))).toBe(digest("1".repeat(32)));
    expect(await readdir(f.state)).toEqual([]);
    expect((await stat(f.state)).mode & 0o7777).toBe(0o777);
  });

  it("uses dbus for empty/uninitialized /etc and does not conceal malformed OS identity", async () => {
    const f = await fixture(); await writeFile(f.systemPaths[1], "2".repeat(32));
    for (const absent of ["", "uninitialized\n"]) {
      await writeFile(f.systemPaths[0], absent);
      expect(digest(await readLocalMachineId(f.state, f))).toBe(digest("2".repeat(32)));
    }
    await writeFile(f.systemPaths[0], "malformed");
    await expect(readLocalMachineId(f.state, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
    expect(await readdir(f.state)).toEqual([]);
  });

  it("publishes mode 0600 and owner-only state, with no hot-path writes", async () => {
    const f = await fixture(); await readLocalMachineId(f.state, f);
    const before = await stat(f.id, { bigint: true }); const dirBefore = await stat(f.state, { bigint: true });
    expect(Number(before.mode) & 0o7777).toBe(0o600); expect(Number(before.uid)).toBe(process.getuid!());
    await fresh(f); await readLocalMachineId(f.state, f);
    expect(await stat(f.id, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs });
    expect(await stat(f.state, { bigint: true })).toMatchObject({ mtimeNs: dirBefore.mtimeNs, ctimeNs: dirBefore.ctimeNs });
  });

  it("refuses existing readable, executable or malformed state instead of replacing it", async () => {
    const f = await fixture(); await writeFile(f.id, "3".repeat(32), { mode: 0o600 });
    for (const mode of [0o644, 0o640, 0o700]) {
      await chmod(f.id, mode);
      await expect(readLocalMachineId(f.state, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
      expect((await stat(f.id)).mode & 0o7777).toBe(mode);
    }
    await chmod(f.id, 0o600); await writeFile(f.id, "broken");
    await expect(readLocalMachineId(f.state, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
    expect((await stat(f.id)).size).toBe(6);
  });

  it("refuses a wrong-owner state file even when OS identity is available", async () => {
    const f = await fixture(); await writeFile(f.id, "3".repeat(32), { mode: 0o600 });
    await writeFile(f.systemPaths[0], "1".repeat(32));
    const uid = process.getuid!();
    // Directory is owned; the file's actual uid differs from the simulated reader uid.
    vi.spyOn(process as NodeJS.Process & { getuid: () => number }, "getuid").mockReturnValueOnce(uid).mockReturnValue(uid + 1);
    await expect(readLocalMachineId(f.state, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
  });

  it("refuses a state symlink, including a dangling link, without touching its target", async () => {
    const f = await fixture(); const target = path.join(f.root, "target");
    await writeFile(target, "4".repeat(32), { mode: 0o600 }); await symlink(target, f.id);
    const before = await stat(target, { bigint: true });
    await expect(readLocalMachineId(f.state, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
    expect(await stat(target, { bigint: true })).toMatchObject({ mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs });
    await rm(target);
    await expect(readLocalMachineId(f.state, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
    expect((await lstat(f.id)).isSymbolicLink()).toBe(true);
  });

  it("refuses a linked or writable state directory and never initializes during cleanup", async () => {
    const f = await fixture(); const alias = path.join(f.root, "linked-state"); await symlink(f.state, alias);
    await expect(readLocalMachineId(alias, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await chmod(f.state, 0o777);
    await expect(readLocalMachineId(f.state, f)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await chmod(f.state, 0o700);
    await expect(readLocalMachineId(f.state, { ...f, initialize: false })).rejects.toMatchObject({ code: "workspace_unavailable" });
    expect(await readdir(f.state)).toEqual([]);
    const first = digest(await readLocalMachineId(f.state, f));
    expect(digest(await readLocalMachineId(f.state, { ...f, initialize: false }))).toBe(first);
  });
});
