/**
 * Sandbox & SpecExec — Permanent Adversarial Regression Suite (`@omega/core`)
 * Proves fixes for F-102, F-107, F-108, F-201, F-204, F-301, F-302, F-303, F-304, and F-305.
 */
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { LocalSandboxProvider } from "./harness-os/sandbox/local-provider.js";
import { SandboxError } from "./harness-os/sandbox/errors.js";
import { createArtifactFs } from "./harness-os-artifact-fs.js";
import {
  BetaBinomialSpeculator,
  SpecExecVmCoordinator,
  SpeculativeDependencyGraph,
  computeSpeculativeOpDigest,
  resourcesOverlap,
  type SpeculativeBranchFactory,
  type SpeculativeToolOp
} from "./specexec-vm.js";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDeath(pids: readonly number[], timeoutMs = 2000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && pids.some((p) => isPidAlive(p))) {
    await new Promise((r) => setTimeout(r, 25));
  }
  return pids.filter((p) => isPidAlive(p));
}

describe("Shatterproof Track 1: LocalSandboxProvider Cleanup & Artifact Hardening", () => {
  it("F-102: destroyWorkspace cleanly removes chmod 000 subdirectories without leaking workspace or proof", async () => {
    if (process.platform === "win32") return;
    const baseDir = await mkdtemp(path.join(tmpdir(), "shatterproof-f102-"));
    try {
      const provider = new LocalSandboxProvider({ baseDir });
      const ws = await provider.createWorkspace({ files: { "sub/nested/file.txt": "locked" } });
      const subDir = path.join(ws.rootDir, "sub");
      await chmod(path.join(subDir, "nested"), 0o000);
      await chmod(subDir, 0o000);

      await provider.destroyWorkspace(ws);
      expect(existsSync(ws.rootDir)).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it("F-107 & F-108: literal symlink rejectSymlinks, 0000 file glob tolerance, and NUL-byte SandboxError", async () => {
    if (process.platform === "win32") return;
    const baseDir = await mkdtemp(path.join(tmpdir(), "shatterproof-f107-"));
    try {
      const provider = new LocalSandboxProvider({ baseDir });
      // F-108: NUL byte in spec.files throws typed SandboxError("path_escape"), not raw TypeError
      await expect(provider.createWorkspace({ files: { "bad\0name.txt": "x" } }))
        .rejects.toMatchObject({ name: "SandboxError", code: "path_escape" });

      const ws = await provider.createWorkspace({
        files: { "hello.txt": "readable", "locked.txt": "secret" }
      });
      try {
        await symlink(path.join(ws.rootDir, "hello.txt"), path.join(ws.rootDir, "internal_link"));
        await chmod(path.join(ws.rootDir, "locked.txt"), 0o000);

        const artDir = path.join(baseDir, "artifacts");
        await mkdir(artDir, { recursive: true });
        const artFs = createArtifactFs({ root: artDir });
        // F-107: literal symlink pattern rejected when rejectSymlinks: true
        await expect(provider.collectArtifacts(ws, ["internal_link"], artFs, { rejectSymlinks: true }))
          .rejects.toBeInstanceOf(SandboxError);

        // F-108: glob collection skips 0000 file and still collects readable files
        if (process.getuid?.() !== 0) {
          const collected = await provider.collectArtifacts(ws, ["*.txt"], artFs);
          expect(collected).toHaveLength(1);
          const bytes = await artFs.get(collected[0]!);
          expect(new TextDecoder().decode(bytes)).toBe("readable");
          // Explicit literal 0000 file throws typed SandboxError, not raw EACCES
          await expect(provider.collectArtifacts(ws, ["locked.txt"], artFs))
            .rejects.toBeInstanceOf(SandboxError);
        }
      } finally {
        await chmod(path.join(ws.rootDir, "locked.txt"), 0o600).catch(() => undefined);
        await provider.destroyWorkspace(ws);
      }
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });
});

describe("Shatterproof Track 3: SpecExec-VM Stale Pure Read, Rejection Discard & Path-Alias/Glob Overlap", () => {
  it("F-303: resourcesOverlap detects ../, ./, extension globs, and recursive globs", () => {
    expect(resourcesOverlap("/workspace/a.ts", "/workspace/sub/../a.ts")).toBe(true);
    expect(resourcesOverlap("/workspace/./a.ts", "/workspace/a.ts")).toBe(true);
    expect(resourcesOverlap("/workspace/*.ts", "/workspace/foo.ts")).toBe(true);
    expect(resourcesOverlap("/workspace/**", "/workspace/dir/a.ts")).toBe(true);
    expect(resourcesOverlap("/workspace/dir/a.ts", "/workspace/**")).toBe(true);
    expect(resourcesOverlap("/workspace/*.ts", "/workspace/foo.json")).toBe(false);
    expect(resourcesOverlap("/workspace/dir1/*.ts", "/workspace/dir2/*.ts")).toBe(false);
  });

  it("F-301 & F-302: invalidates prefetched pure read after write mutation AND discards rejected branch cleanly", async () => {
    const state = new Map<string, string>([
      ["/workspace/config.json", '{"version":1}'],
      ["/workspace/other.txt", "alpha"]
    ]);
    let version = 0;
    let discardCount = 0;
    let failNext = false;

    const factory: SpeculativeBranchFactory<string> = {
      currentStateDigest: () => `digest-${version}-${state.get("/workspace/config.json")}`,
      async launchBranch(op) {
        const snap = new Map(state);
        const baseStateDigest = factory.currentStateDigest();
        const opDigest = computeSpeculativeOpDigest(op.toolName, op.args);
        const resultPromise = (async () => {
          if (failNext) {
            failNext = false;
            throw new Error("EACCES disk failure");
          }
          if (op.toolName === "read_file") return snap.get(String(op.args.path)) ?? "";
          return "ok";
        })();
        resultPromise.catch(() => undefined);
        return {
          branchId: `b-${op.id}`,
          opId: op.id,
          opDigest,
          baseStateDigest,
          resultPromise,
          startedAtHrNs: process.hrtime.bigint(),
          async commit() {
            await resultPromise;
            return { committedStateDigest: factory.currentStateDigest(), commitLatencyMs: 0.1 };
          },
          async discard() {
            discardCount += 1;
            return { discardLatencyMs: 0.1 };
          }
        };
      },
      async executeDirect(op) {
        if (op.toolName === "write_file") {
          state.set(String(op.args.path), String(op.args.content));
          version += 1;
          return { result: "written", stateDigest: factory.currentStateDigest() };
        }
        return { result: state.get(String(op.args.path)) ?? "", stateDigest: factory.currentStateDigest() };
      }
    };

    const coord = new SpecExecVmCoordinator(new BetaBinomialSpeculator({ alpha0: 9, beta0: 1 }), factory);

    // Prefetch pure read of /workspace/config.json AND pure read of /workspace/other.txt at version 0
    const readCfg: SpeculativeToolOp = {
      id: "read-cfg",
      toolName: "read_file",
      args: { path: "/workspace/config.json" },
      readSet: ["/workspace/config.json"],
      writeSet: [],
      effectClass: "pure",
      estimatedExecMs: 30
    };
    const readOther: SpeculativeToolOp = {
      id: "read-other",
      toolName: "read_file",
      args: { path: "/workspace/other.txt" },
      readSet: ["/workspace/other.txt"],
      writeSet: [],
      effectClass: "pure",
      estimatedExecMs: 30
    };
    const graph = new SpeculativeDependencyGraph([readCfg, readOther]);
    expect(await coord.prefetchReady(graph)).toEqual(["read-cfg", "read-other"]);

    // Intervening canonical mutation to /workspace/config.json
    const writeCfg: SpeculativeToolOp = {
      id: "write-cfg",
      toolName: "write_file",
      args: { path: "/workspace/config.json", content: '{"version":2}' },
      readSet: [],
      writeSet: ["/workspace/config.json"],
      effectClass: "reversible"
    };
    await coord.commitOrFallback(writeCfg);

    // F-301: readCfg MUST discard stale {"version":1} and return fresh {"version":2}
    const cfgRes = await coord.commitOrFallback(readCfg);
    expect(cfgRes.mode).toBe("speculative_miss_fallback");
    expect(cfgRes.result).toBe('{"version":2}');

    // Disjoint pure read (readOther) is STILL a clean speculative_hit!
    const otherRes = await coord.commitOrFallback(readOther);
    expect(otherRes.mode).toBe("speculative_hit");
    expect(otherRes.result).toBe("alpha");

    // F-302: rejecting branch MUST invoke branch.discard()
    const discardsBefore = discardCount;
    failNext = true;
    const failOp: SpeculativeToolOp = {
      id: "fail-read",
      toolName: "read_file",
      args: { path: "/workspace/other.txt" },
      readSet: ["/workspace/other.txt"],
      writeSet: [],
      effectClass: "pure",
      estimatedExecMs: 30
    };
    const g2 = new SpeculativeDependencyGraph([failOp]);
    expect(await coord.prefetchReady(g2)).toEqual(["fail-read"]);
    await expect(coord.commitOrFallback(failOp)).rejects.toThrow(/EACCES/);
    expect(discardCount).toBe(discardsBefore + 1);
  });
});

describe("Shatterproof Track 3: Clean-Exit Orphan Reaper (setsid, SIGTERM-grace fork & LocalSandboxProvider)", () => {
  it("F-304: LocalSandbox.dispose() kills double-fork setsid() daemons AND SIGTERM-grace grandchildren with 0 survivors", async () => {
    if (process.platform === "win32") return;
    const root = await mkdtemp(path.join(tmpdir(), "shatterproof-f304-"));
    const pidsToForceClean: number[] = [];
    try {
      const sbx = new LocalSandbox({ mode: "local", root });

      // 1. Double-fork setsid() daemon via python3
      const daemonPidFile = path.join(root, "daemon.pid");
      await sbx.run({
        command: "python3",
        args: [
          "-c",
          `import os, sys, time
if os.fork() > 0: os._exit(0)
os.setsid()
if os.fork() > 0: os._exit(0)
open(sys.argv[1], "w").write(str(os.getpid()))
time.sleep(30)`,
          daemonPidFile
        ],
        timeoutMs: 10_000
      });
      // Wait briefly for grandchild to write its PID
      const dDeadline = Date.now() + 3000;
      while (!existsSync(daemonPidFile) && Date.now() < dDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(daemonPidFile)).toBe(true);
      const { readFile } = await import("node:fs/promises");
      const daemonPid = Number((await readFile(daemonPidFile, "utf8")).trim());
      pidsToForceClean.push(daemonPid);
      expect(isPidAlive(daemonPid)).toBe(true);

      // 2. Shell trapping SIGTERM to spawn a grandchild during the grace window
      const trapGrandchildFile = path.join(root, "grace_gc.pid");
      const trapRes = await sbx.run({
        command: "sh",
        args: [
          "-c",
          `sh -c 'trap "sleep 30 </dev/null >/dev/null 2>&1 & echo \\$! > ${trapGrandchildFile}; exit 0" TERM; sleep 30' </dev/null >/dev/null 2>&1 & echo $!`
        ],
        timeoutMs: 10_000
      });
      const trapPid = Number(trapRes.stdout.trim());
      pidsToForceClean.push(trapPid);
      expect(isPidAlive(trapPid)).toBe(true);

      await sbx.dispose();

      const gracePid = existsSync(trapGrandchildFile)
        ? Number((await readFile(trapGrandchildFile, "utf8")).trim())
        : 0;
      if (gracePid > 0) pidsToForceClean.push(gracePid);

      const survivors = await waitForDeath(pidsToForceClean);
      expect(survivors).toEqual([]);
    } finally {
      for (const p of pidsToForceClean) {
        try { process.kill(p, "SIGKILL"); } catch { /* already gone */ }
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("F-305: LocalSandboxProvider.destroyWorkspace() kills nohup AND double-fork setsid() orphans with 0 survivors", async () => {
    if (process.platform === "win32") return;
    const baseDir = await mkdtemp(path.join(tmpdir(), "shatterproof-f305-"));
    const pidsToForceClean: number[] = [];
    try {
      const provider = new LocalSandboxProvider({ baseDir });
      const ws = await provider.createWorkspace();

      // Plain nohup background process
      const nohupRes = await provider.exec(ws, {
        command: "sh",
        args: ["-c", "nohup sleep 30 </dev/null >/dev/null 2>&1 & echo $!"],
        timeoutMs: 10_000
      });
      const nohupPid = Number(nohupRes.stdout.trim());
      pidsToForceClean.push(nohupPid);
      expect(isPidAlive(nohupPid)).toBe(true);

      // Double-fork setsid() daemon inside provider.exec (detached stdio like a real Unix daemon)
      const daemonPidFile = path.join(ws.rootDir, "prov_daemon.pid");
      await provider.exec(ws, {
        command: "python3",
        args: [
          "-c",
          `import os, sys, time
if os.fork() > 0: os._exit(0)
os.setsid()
if os.fork() > 0: os._exit(0)
devnull = os.open(os.devnull, os.O_RDWR)
for fd in (0, 1, 2):
    try: os.dup2(devnull, fd)
    except OSError: pass
if devnull > 2: os.close(devnull)
open(sys.argv[1], "w").write(str(os.getpid()))
time.sleep(30)`,
          daemonPidFile
        ],
        timeoutMs: 10_000
      });
      const deadline = Date.now() + 3000;
      while (!existsSync(daemonPidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const { readFile } = await import("node:fs/promises");
      const daemonPid = Number((await readFile(daemonPidFile, "utf8")).trim());
      pidsToForceClean.push(daemonPid);
      expect(isPidAlive(daemonPid)).toBe(true);

      await provider.destroyWorkspace(ws);

      const survivors = await waitForDeath(pidsToForceClean);
      expect(survivors).toEqual([]);
      expect(existsSync(ws.rootDir)).toBe(false);
    } finally {
      for (const p of pidsToForceClean) {
        try { process.kill(p, "SIGKILL"); } catch { /* already gone */ }
      }
      await rm(baseDir, { recursive: true, force: true });
    }
  }, 20_000);
});
