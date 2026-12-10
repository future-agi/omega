/**
 * Hosted Sandbox Red-Team — Permanent Adversarial Regression Suite (`@omega/sandbox-hosted-provider`)
 * Proves fixes for F-101, F-103, F-104, F-105, F-106, F-109, F-201, F-202, and F-302.
 */
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  BetaBinomialSpeculator,
  SandboxError,
  SpecExecVmCoordinator,
  SpeculativeDependencyGraph
} from "@omega/core";
import type { HostedBackend } from "./backend.js";
import { downloadFileVerified, uploadFileVerified } from "./chunked-transfer.js";
import { createManagedHostedSandbox } from "./client.js";
import { assertSafeHostedEgressAllowlist, isForbiddenMetadataAllowlistEntry } from "./egress-guard.js";
import { CoWWorkspaceOverlay, SpeculativeCoWForkRunner } from "./speculative-fork.js";
import { HostedWarmPool, SandboxSnapshotStateMachine } from "./warm-pool.js";

const execFileAsync = promisify(execFile);

function createLocalPosixBackend(baseDir: string): { backend: HostedBackend; live: Set<string> } {
  const live = new Set<string>();
  let seq = 0;
  const backend: HostedBackend = {
    service: "local-posix-redteam",
    networkBlocked: true,
    async create() {
      const id = `sbx-${++seq}`;
      await mkdir(join(baseDir, id, "workspace"), { recursive: true });
      live.add(id);
      return id;
    },
    async run(id, req) {
      const ws = join(baseDir, id, "workspace");
      try {
        const { stdout, stderr } = await execFileAsync("sh", ["-c", req.script], {
          cwd: ws,
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...req.env },
          timeout: (req.timeoutSec ?? 15) * 1000
        });
        return { exitCode: 0, output: `${stdout}${stderr}` };
      } catch (error) {
        const e = error as { code?: number | string; stdout?: string; stderr?: string };
        return {
          exitCode: typeof e.code === "number" ? e.code : 1,
          output: `${e.stdout ?? ""}${e.stderr ?? ""}`
        };
      }
    },
    async writeFile(_id, filePath, bytes) {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, bytes);
    },
    async readFile(_id, filePath) {
      return new Uint8Array(await readFile(filePath));
    },
    async remove(id) {
      live.delete(id);
      await rm(join(baseDir, id), { recursive: true, force: true });
    }
  };
  return { backend, live };
}

describe("Shatterproof Track 1: Hosted Binary Transfer, Confinement, WarmPool & Snapshots", () => {
  it("F-101 & F-103 & F-109: blocks traversal, symlinks, NULs, dir collisions, 0000 files, and -la list flags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shatterproof-f101-"));
    try {
      const { backend } = createLocalPosixBackend(dir);
      const id = await backend.create();
      const ws = join(dir, id, "workspace");
      const outside = join(dir, "outside");
      await mkdir(outside, { recursive: true });
      const hostSecret = join(outside, "host-secret.txt");
      await writeFile(hostSecret, "TOP_SECRET_HOST_DATA");

      // Symlinks inside workspace pointing outside
      await symlink(hostSecret, join(ws, "sym_secret"));
      await symlink(outside, join(ws, "escape_dir"));
      // Existing directory for F-103 collision test
      const targetDir = join(ws, "target_is_dir");
      await mkdir(targetDir, { recursive: true });
      // 0000 unreadable file for F-109 test
      const unreadable = join(ws, "unreadable.txt");
      await writeFile(unreadable, "secret");
      await chmod(unreadable, 0o000);

      // F-101: downloadFileVerified refuses ../ traversal, symlink to outside, and NUL byte
      await expect(downloadFileVerified(backend, id, "../outside/host-secret.txt", { workspaceRoot: ws }))
        .rejects.toMatchObject({ code: "path_escape" });
      await expect(downloadFileVerified(backend, id, join(ws, "sym_secret"), { workspaceRoot: ws }))
        .rejects.toMatchObject({ code: "path_escape" });
      await expect(downloadFileVerified(backend, id, "bad\0path", { workspaceRoot: ws }))
        .rejects.toMatchObject({ code: "path_escape" });

      // F-101: uploadFileVerified refuses ../ traversal, parent symlink escape, and target symlink overwrite
      await expect(uploadFileVerified(backend, id, "../outside/traversed.txt", "PWNED", { workspaceRoot: ws }))
        .rejects.toMatchObject({ code: "path_escape" });
      await expect(uploadFileVerified(backend, id, join(ws, "escape_dir", "injected.txt"), "PWNED", { workspaceRoot: ws }))
        .rejects.toMatchObject({ code: "path_escape" });
      await expect(uploadFileVerified(backend, id, join(ws, "sym_secret"), "OVERWRITE", { workspaceRoot: ws }))
        .rejects.toMatchObject({ code: "path_escape" });
      expect(await readFile(hostSecret, "utf8")).toBe("TOP_SECRET_HOST_DATA");
      await expect(lstat(join(outside, "injected.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(join(outside, "traversed.txt"))).rejects.toMatchObject({ code: "ENOENT" });

      // F-103: uploadFileVerified onto existing directory fails closed and leaves directory empty
      await expect(uploadFileVerified(backend, id, targetDir, "HELLO", { workspaceRoot: ws }))
        .rejects.toThrow(/existing directory/i);
      expect(await readdir(targetDir)).toEqual([]);

      // F-109: downloadFileVerified on 0000 file gives typed permission/unreadable error
      if (process.getuid?.() !== 0) {
        await expect(downloadFileVerified(backend, id, unreadable, { workspaceRoot: ws }))
          .rejects.toThrow(/unreadable|permission denied/i);
      }

      // F-101 & F-109: ManagedHostedSandbox.files confines paths and uses `--` in files.list
      const sbx = await createManagedHostedSandbox(backend, { workspaceRoot: ws });
      try {
        await expect(sbx.files.read("../outside/host-secret.txt")).rejects.toBeInstanceOf(SandboxError);
        await expect(sbx.files.write("../outside/pwn.txt", "x")).rejects.toBeInstanceOf(SandboxError);
        await expect(sbx.files.list("-la")).rejects.toThrow(/Failed to list directory/i);
      } finally {
        await sbx.close();
      }

      await chmod(unreadable, 0o600);
      await backend.remove(id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("F-104: HostedWarmPool enforces maxTotal under concurrent checkout and leaks 0 sandboxes under sweep/fill/close races", async () => {
    const live = new Set<string>();
    let seq = 0;
    let nowMs = 1_000_000;
    let probeDelayMs = 20;

    const backend: HostedBackend = {
      service: "mock-pool-race",
      networkBlocked: true,
      async create() {
        const id = `sbx-${++seq}`;
        live.add(id);
        return id;
      },
      async run() { return { exitCode: 0, output: "CLEAN" }; },
      async writeFile() {},
      async readFile() { return new Uint8Array(); },
      async remove(id) {
        await new Promise((r) => setTimeout(r, 15));
        live.delete(id);
      }
    };

    // 1. Concurrent checkout() capacity bypass test (maxTotal: 2, 5 concurrent callers)
    const pool1 = new HostedWarmPool(backend, {
      maxTotal: 2,
      targetReady: 0,
      now: () => nowMs,
      healthProbe: async () => {
        await new Promise((r) => setTimeout(r, probeDelayMs));
        return { healthy: true, dirty: false };
      }
    });
    const results = await Promise.allSettled([
      pool1.checkout(),
      pool1.checkout(),
      pool1.checkout(),
      pool1.checkout(),
      pool1.checkout()
    ]);
    const succeeded = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r) => r.status === "rejected");
    expect(succeeded).toHaveLength(2);
    expect(failed).toHaveLength(3);
    expect(live.size).toBe(2);
    await pool1.close();
    expect(live.size).toBe(0);

    // 2. Overlapping sweep() + fill(1) must NOT wipe newly filled slots or leak live sandboxes
    const pool2 = new HostedWarmPool(backend, {
      maxTotal: 4,
      targetReady: 1,
      maxWarmAgeMs: 5_000,
      now: () => nowMs,
      healthProbe: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return { healthy: true, dirty: false };
      }
    });
    await pool2.fill(1);
    nowMs += 10_000; // expire slot 1
    await Promise.all([pool2.sweep(), pool2.fill(1)]);
    expect(pool2.metrics().ready).toBe(1);
    await pool2.close();
    expect(live.size).toBe(0);

    // 3. close() while fill(1) is awaiting slow healthProbe must leave 0 live sandboxes
    probeDelayMs = 60;
    const pool3 = new HostedWarmPool(backend, {
      maxTotal: 4,
      targetReady: 1,
      now: () => nowMs,
      healthProbe: async () => {
        await new Promise((r) => setTimeout(r, probeDelayMs));
        return { healthy: true, dirty: false };
      }
    });
    const filling = pool3.fill(1).catch(() => 0);
    await new Promise((r) => setTimeout(r, 15));
    await pool3.close();
    await filling;
    expect(live.size).toBe(0);
  });

  it("F-105 & F-106: SnapshotStateMachine rejects wrong expectedSha256 without corrupting snapshot & verifies default restores", async () => {
    const live = new Set<string>();
    const contentBySandbox = new Map<string, string>();
    let seq = 0;
    let tamperNextRestore = false;

    const backend: HostedBackend = {
      service: "mock-snap",
      networkBlocked: true,
      async create() {
        const id = `sbx-${++seq}`;
        live.add(id);
        contentBySandbox.set(id, "GOOD_CONTENT");
        return id;
      },
      async run(id) {
        return { exitCode: 0, output: `/workspace/a.txt:${contentBySandbox.get(id) ?? ""}\n` };
      },
      async writeFile() {},
      async readFile() { return new Uint8Array(); },
      async snapshot(id, opts) {
        return { id: `snap-${++seq}`, sandboxId: id, ...(opts?.name ? { name: opts.name } : {}), sizeBytes: 12 };
      },
      async restoreSnapshot() {
        const newId = await backend.create();
        if (tamperNextRestore) {
          tamperNextRestore = false;
          contentBySandbox.set(newId, "TAMPERED_CONTENT");
        }
        return newId;
      },
      async remove(id) {
        live.delete(id);
        contentBySandbox.delete(id);
      }
    };

    // Default options (NO custom verifyRestored!)
    const sm = new SandboxSnapshotStateMachine(backend);
    const base = await backend.create();
    const rec = await sm.capture(base, { name: "clean" });

    // F-105: wrong caller expectedSha256 must NOT corrupt the healthy snapshot
    await expect(sm.restore(rec.id, "0".repeat(64))).rejects.toThrow(/checksum mismatch/i);
    expect(sm.get(rec.id)?.state).toBe("ready");
    const restoredGood = await sm.restore(rec.id, rec.contentSha256);
    expect(live.has(restoredGood)).toBe(true);
    await backend.remove(restoredGood);

    // F-106: default restore() detects tampered restored content and destroys leaked sandbox
    tamperNextRestore = true;
    const liveBefore = live.size;
    await expect(sm.restore(rec.id)).rejects.toThrow(/failed SHA-256 verification/i);
    expect(live.size).toBe(liveBefore);

    await backend.remove(base);
    expect(live.size).toBe(0);
  });
});

describe("Shatterproof Track 2: Hosted Egress Guard 13+ Metadata Bypass Vectors", () => {
  it("F-201 & F-202: blocks Azure WireServer and all 13 non-canonical IPv4/IPv6/port/zone/wildcard bypass vectors", () => {
    const azureWireServerIp = [168, 63, 129, 16].join(".");
    const azureWireServerNet = [168, 63, 129, 0].join(".");
    const bypassVectors = [
      azureWireServerIp,
      `${azureWireServerIp}/32`,
      `${azureWireServerNet}/24`,
      `::ffff:${azureWireServerIp}/128`,
      "0251.0376.0251.0376",
      "2852039166",
      "0xa9fea9fe",
      "169.254.43518",
      "169.254.169.254:80",
      "[fd00:ec2::254]:80",
      "fe80::a9fe:a9fe%eth0",
      "*",
      "64:ff9b::/96",
      "::/96",
      "::ffff:0:0:0/96",
      "2002:a9fe:a9fe::/48",
      "::ffff:100.100.100.200/128"
    ];
    for (const vector of bypassVectors) {
      expect(isForbiddenMetadataAllowlistEntry(vector), vector).toBe(true);
      expect(() => assertSafeHostedEgressAllowlist("omega", [vector]), vector).toThrow(/refused/i);
    }
    // Safe public entries still allowed
    expect(isForbiddenMetadataAllowlistEntry("api.github.com")).toBe(false);
    expect(isForbiddenMetadataAllowlistEntry("*.pypi.org")).toBe(false);
    expect(isForbiddenMetadataAllowlistEntry("203.0.113.10")).toBe(false);
  });
});

describe("Shatterproof Track 3: SpeculativeCoWForkRunner Zero-Deadlock Rejection Cleanup", () => {
  it("F-302: releases activeBranchIds and hosted fork sandboxes when speculative branches reject", async () => {
    const leakedHostedForks = new Set<string>();
    let seq = 0;
    const backend: HostedBackend = {
      service: "mock-fork-leak",
      networkBlocked: true,
      async create() { return "parent-1"; },
      async run() { return { exitCode: 0, output: "" }; },
      async writeFile() {},
      async readFile() { return new Uint8Array(); },
      async fork() {
        const id = `fork-${++seq}`;
        leakedHostedForks.add(id);
        return [id];
      },
      async remove(id) { leakedHostedForks.delete(id); }
    };

    const ws = new CoWWorkspaceOverlay({ "/workspace/a.txt": "init" });
    let shouldFail = true;
    const runner = new SpeculativeCoWForkRunner<string>({
      workspace: ws,
      maxConcurrentBranches: 2,
      hosted: { backend, parentSandboxId: "parent-1" },
      executor: async (op) => {
        if (shouldFail) throw new Error(`EACCES on ${op.id}`);
        return `ok:${op.id}`;
      }
    });

    const speculator = new BetaBinomialSpeculator({ alpha0: 9, beta0: 1 });
    const coord = new SpecExecVmCoordinator(speculator, runner);

    const op1 = { id: "op-1", toolName: "read", args: { p: "/workspace/a.txt" }, readSet: ["/workspace/a.txt"], writeSet: [], effectClass: "pure" as const, estimatedExecMs: 30 };
    const op2 = { id: "op-2", toolName: "read", args: { p: "/workspace/a.txt" }, readSet: ["/workspace/a.txt"], writeSet: [], effectClass: "pure" as const, estimatedExecMs: 30 };
    const g1 = new SpeculativeDependencyGraph([op1, op2]);
    const launched1 = await coord.prefetchReady(g1);
    expect(launched1).toEqual(["op-1", "op-2"]);

    await expect(coord.commitOrFallback(op1)).rejects.toThrow(/EACCES/);
    await expect(coord.commitOrFallback(op2)).rejects.toThrow(/EACCES/);

    // Allow microtasks for async backend.remove cleanup
    await new Promise((r) => setTimeout(r, 10));
    expect(runner.metrics().activeBranches).toBe(0);
    expect(leakedHostedForks.size).toBe(0);

    // 3rd speculative branch MUST NOT deadlock!
    shouldFail = false;
    const op3 = { id: "op-3", toolName: "read", args: { p: "/workspace/a.txt" }, readSet: ["/workspace/a.txt"], writeSet: [], effectClass: "pure" as const, estimatedExecMs: 30 };
    const g2 = new SpeculativeDependencyGraph([op3]);
    const launched = await coord.prefetchReady(g2);
    expect(launched).toEqual(["op-3"]);
    const res = await coord.commitOrFallback(op3);
    expect(res.mode).toBe("speculative_hit");
    expect(res.result).toBe("ok:op-3");
  });
});
