// Layout H: a Python auth worker is spawned as the host with no child identity, so it is refused; nothing is spawned.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAYOUT_H_PYTHON_AUTH_REFUSAL, startPythonAuth } from "./python-auth.js";

const REFUSAL = "Custom auth is not supported on shared hosting yet.";
const saved = { uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
const dirs: string[] = [];
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => { stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
afterEach(async () => {
  stderr.mockRestore();
  for (const [name, value] of [["OMEGA_BRIDGE_CHILD_UID", saved.uid], ["OMEGA_BRIDGE_CHILD_GID", saved.gid]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
// A worker command that would leave a marker file if it were ever spawned.
async function probe() {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-layout-h-auth-"));
  dirs.push(root);
  const marker = path.join(root, "spawned");
  return { root, marker, worker: { command: "/bin/sh", args: ["-c", `touch ${marker}; sleep 1`], env: {} } };
}

describe("Python auth under per-deployment child identities (Layout H)", () => {
  it("refuses to start the worker, spawns nothing and logs a fixed line", async () => {
    process.env.OMEGA_BRIDGE_CHILD_UID = String(process.getuid!() + 1);
    process.env.OMEGA_BRIDGE_CHILD_GID = String(process.getgid!() + 1);
    const { root, marker, worker } = await probe();
    await expect(startPythonAuth(root, path.join(root, "auth.py"), "auth", { worker })).rejects.toThrow(REFUSAL);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(existsSync(marker)).toBe(false);
    expect(String(stderr.mock.calls.map(call => call[0]).join(""))).toContain(LAYOUT_H_PYTHON_AUTH_REFUSAL);
  });
  it("starts the worker as before when the child identity is unset", async () => {
    delete process.env.OMEGA_BRIDGE_CHILD_UID;
    delete process.env.OMEGA_BRIDGE_CHILD_GID;
    const { root, marker, worker } = await probe();
    await startPythonAuth(root, path.join(root, "auth.py"), "auth", { worker, handshakeMs: 300 }).catch(() => undefined);
    expect(existsSync(marker)).toBe(true);
  });
});
