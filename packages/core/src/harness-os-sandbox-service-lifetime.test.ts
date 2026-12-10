import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandboxProvider, SANDBOX_TEMP_DIRECTORY_PREFIX, type SandboxWorkspace } from "./index.js";
import type { SandboxTempDirectoryOptions } from "./sandbox-temp-directory.js";

// Private-temp integration assumes a usable Linux per-user runtime directory. Supply only
// that capability seam: keep the actual platform, allocation, subprocesses and teardown real.
// The no-runtime withholding rule is covered separately by the runtime-directory specs.
// vitest.setup.ts imports the temp module before this file, so clear that cached module first.
vi.hoisted(() => { vi.resetModules(); });
vi.mock("./sandbox-temp-directory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sandbox-temp-directory.js")>();
  return {
    ...actual,
    SandboxTempDirectory: class extends actual.SandboxTempDirectory {
      constructor(options: SandboxTempDirectoryOptions = {}) {
        super({ userRuntimeDirectoryUsable: () => true, ...options });
      }
    }
  };
});

// Lead 16:4x (R1-CORE-SANDBOX-RECONCILE): a service the harness OS's local provider starts under the workspace's
// private temp directory (L05-F05) must not outlive the workspace. The provider has no dispose() or close():
// destroyWorkspace() is its teardown, and stopService() stops one service. After either, no process the service
// started is alive: the service, a child it started, or any member of its process group. Outcome-only: the test
// records pids and checks them with signal 0. afterEach kills only the pids and groups of the services this file
// started, so a failed run leaves nothing behind (the orphans of 16:4x came from a test that did not stop them).

const created: string[] = [];
/** The services this file started (each leads its own process group), and the children they started. */
const startedServices: number[] = [];
const startedChildren: number[] = [];
afterEach(async () => {
  for (const pid of startedServices.splice(0)) {
    if (process.platform !== "win32") {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const pid of startedChildren.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

const alive = (target: number): boolean => {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** True once `check` is false, polled for up to 6 s (the provider's SIGTERM grace is 1.5 s, then SIGKILL). */
async function gone(check: () => boolean): Promise<boolean> {
  const end = Date.now() + 6_000;
  while (Date.now() < end) {
    if (!check()) return true;
    await sleep(50);
  }
  return !check();
}

async function waitForText(file: string): Promise<string> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8").trim();
      if (text.length > 0) return text;
    }
    await sleep(25);
  }
  throw new Error(`${file} was not written`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

interface StartedService {
  readonly servicePid: number;
  readonly childPid: number;
  readonly tempDirectory: string;
}

/**
 * A service that starts one child (in the service's process group, no stdio), writes the child's pid and its TMPDIR
 * to files in the workspace root, then listens on 127.0.0.1.
 */
async function startServiceWithChild(provider: LocalSandboxProvider, workspace: SandboxWorkspace): Promise<StartedService> {
  const port = await freePort();
  const script = "const cp = require('child_process'); const fs = require('fs');" +
    " const c = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
    " fs.writeFileSync('tmpdir.txt', process.env.TMPDIR); fs.writeFileSync('child.pid', String(c.pid));" +
    ` require('net').createServer(() => {}).listen(${port}, '127.0.0.1');`;
  const record = await provider.startService(workspace, {
    id: "lifetime", command: process.execPath, argv: ["-e", script],
    ports: [{ containerPort: port }], readinessTimeoutMs: 10_000
  });
  const servicePid = record.pid;
  if (servicePid === undefined) throw new Error("the service record has no pid");
  startedServices.push(servicePid);
  const childPid = Number(await waitForText(path.join(workspace.rootDir, "child.pid")));
  startedChildren.push(childPid);
  const tempDirectory = await waitForText(path.join(workspace.rootDir, "tmpdir.txt"));
  return { servicePid, childPid, tempDirectory };
}

async function expectNothingLeft(service: StartedService): Promise<void> {
  expect(await gone(() => alive(service.servicePid))).toBe(true);
  expect(await gone(() => alive(service.childPid))).toBe(true);
  if (process.platform !== "win32") expect(await gone(() => alive(-service.servicePid))).toBe(true);
}

describe.skipIf(process.platform === "win32")("LocalSandboxProvider service lifetime (lead 16:4x)", () => {
  it("destroyWorkspace stops a service under the private temp directory, its child and its process group", async () => {
    const baseDir = await mkdtemp(path.join(tmpdir(), "omega-svc-lifetime-"));
    created.push(baseDir);
    const provider = new LocalSandboxProvider({ baseDir });
    const workspace = await provider.createWorkspace({});
    try {
      const service = await startServiceWithChild(provider, workspace);
      expect(path.basename(service.tempDirectory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
      expect(alive(service.servicePid)).toBe(true);
      expect(alive(service.childPid)).toBe(true);
      await provider.destroyWorkspace(workspace);
      await expectNothingLeft(service);
      expect(existsSync(service.tempDirectory)).toBe(false);
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  }, 30_000);

  it("stopService stops a service under the private temp directory, its child and its process group", async () => {
    const baseDir = await mkdtemp(path.join(tmpdir(), "omega-svc-lifetime-stop-"));
    created.push(baseDir);
    const provider = new LocalSandboxProvider({ baseDir });
    const workspace = await provider.createWorkspace({});
    try {
      const service = await startServiceWithChild(provider, workspace);
      expect(path.basename(service.tempDirectory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
      await provider.stopService(workspace, "lifetime");
      await expectNothingLeft(service);
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  }, 30_000);
});
