import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalSandboxProvider, LocalSandboxProvider, type SandboxWorkspace } from "./index.js";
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

// Audit L05-F05, harness half: the local SandboxProvider (the managed agents' exec path) puts every
// workspace under the OS temp directory by default and gave every command the host's TMPDIR, so two
// workspaces' commands shared one temp directory. Each workspace's commands now get a directory of its own,
// outside the root, deleted with the workspace. Its services get the same directory (verify HIGH-2: they
// still got the host's TMPDIR).

const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

const node = (script: string, ...args: string[]) => ({
  command: process.execPath,
  args: ["-e", `const fs = require("fs"); const path = require("path"); const T = process.env.TMPDIR; ${script}`, ...args]
});

/** Diagnose a failed child before its empty stdout can masquerade as a temp-directory result. */
function successfulStdout(result: Awaited<ReturnType<LocalSandboxProvider["exec"]>>): string {
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
}

/** A currently free loopback port, for a service the test starts itself. */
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

/** A service that writes its TMPDIR to `tmpdir.txt` in its root and `same.txt` in that directory, then listens on 127.0.0.1. */
async function startTempService(provider: LocalSandboxProvider, workspace: SandboxWorkspace, text: string, env?: Record<string, string>): Promise<string> {
  const port = await freePort();
  const script = "const fs = require('fs'); const path = require('path'); const T = process.env.TMPDIR;" +
    " fs.writeFileSync(path.join(T, 'same.txt'), process.argv[1]); fs.writeFileSync('tmpdir.txt', T);" +
    ` require('net').createServer(() => {}).listen(${port}, '127.0.0.1');`;
  await provider.startService(workspace, {
    id: "temp", command: process.execPath, argv: ["-e", script, text],
    ports: [{ containerPort: port }], readinessTimeoutMs: 10_000, ...(env !== undefined ? { env } : {})
  });
  return readFile(path.join(workspace.rootDir, "tmpdir.txt"), "utf8");
}

describe("LocalSandboxProvider private temp directory per workspace", () => {
  it("gives two workspaces their own file under the same temp name, outside their roots", async () => {
    const baseDir = await mkdtemp(path.join(tmpdir(), "omega-f05-harness-"));
    created.push(baseDir);
    const provider = createLocalSandboxProvider({ baseDir });
    const a = await provider.createWorkspace({});
    const b = await provider.createWorkspace({});
    const write = (text: string) => node("fs.writeFileSync(path.join(T, 'same.txt'), process.argv[1]); process.stdout.write(T);", text);
    const tempA = successfulStdout(await provider.exec(a, write("from a")));
    const tempB = successfulStdout(await provider.exec(b, write("from b")));
    expect(tempA).not.toBe(tempB);
    const read = node("process.stdout.write(fs.readFileSync(path.join(T, 'same.txt'), 'utf8'))");
    expect(successfulStdout(await provider.exec(a, read))).toBe("from a");
    expect(successfulStdout(await provider.exec(b, read))).toBe("from b");
    expect(tempA.startsWith(a.rootDir)).toBe(false);
    await provider.destroyWorkspace(a);
    expect(existsSync(tempA)).toBe(false);
    expect(existsSync(tempB)).toBe(true);
    await provider.destroyWorkspace(b);
    expect(existsSync(tempB)).toBe(false);
  });

  it("gives two workspaces' services their own temp directory, the one their commands get, deleted with the workspace", async () => {
    const baseDir = await mkdtemp(path.join(tmpdir(), "omega-f05-harness-svc-"));
    created.push(baseDir);
    const provider = new LocalSandboxProvider({ baseDir });
    const a = await provider.createWorkspace({});
    const b = await provider.createWorkspace({});
    try {
      const tempA = await startTempService(provider, a, "from a");
      const tempB = await startTempService(provider, b, "from b");
      expect(tempA).not.toBe(tempB);
      expect(tempA.startsWith(a.rootDir)).toBe(false);
      expect(await readFile(path.join(tempA, "same.txt"), "utf8")).toBe("from a");
      expect(await readFile(path.join(tempB, "same.txt"), "utf8")).toBe("from b");
      expect(successfulStdout(await provider.exec(a, node("process.stdout.write(T)")))).toBe(tempA);
      await provider.destroyWorkspace(a);
      expect(existsSync(tempA)).toBe(false);
      expect(existsSync(tempB)).toBe(true);
      await provider.destroyWorkspace(b);
      expect(existsSync(tempB)).toBe(false);
    } finally {
      // A failed assertion above must not leave the two services running (lead 16:4x: this test's red runs left
      // them, detached, with ppid 1): destroyWorkspace stops a workspace's services, and is a no-op for one
      // already destroyed. harness-os-sandbox-service-lifetime.test.ts holds the provider to that.
      await provider.destroyWorkspace(a);
      await provider.destroyWorkspace(b);
    }
  }, 30_000);

  it("keeps a TMPDIR the caller sets for a service", async () => {
    const baseDir = await mkdtemp(path.join(tmpdir(), "omega-f05-harness-svc-env-"));
    created.push(baseDir);
    const provider = new LocalSandboxProvider({ baseDir });
    const workspace = await provider.createWorkspace({});
    try {
      expect(await startTempService(provider, workspace, "caller", { TMPDIR: baseDir })).toBe(baseDir);
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  }, 30_000);

  it("keeps a TMPDIR the caller sets", async () => {
    const baseDir = await mkdtemp(path.join(tmpdir(), "omega-f05-harness-env-"));
    created.push(baseDir);
    const provider = createLocalSandboxProvider({ baseDir });
    const workspace = await provider.createWorkspace({});
    try {
      const result = await provider.exec(workspace, { ...node("process.stdout.write(T + ' ' + process.env.TMP)"), env: { TMPDIR: baseDir } });
      const [tmpdirSeen, tmpSeen] = successfulStdout(result).split(" ");
      expect(tmpdirSeen).toBe(baseDir);
      expect(tmpSeen).not.toBe(baseDir);
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  });
});
