import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { createHash } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import net from "node:net";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "./harness-os-artifact-fs.js";
import { createGroundTruthReceipt } from "./harness-os-contracts.js";
import {
  createLocalSandboxProvider,
  LocalSandboxProvider,
  SandboxError,
  type SandboxProvider,
  type SandboxWorkspace
} from "./harness-os-sandbox.js";

const NODE = process.execPath;

function localOwnershipMarker(workspace: SandboxWorkspace): string {
  const key = createHash("sha256").update(workspace.id).digest("hex");
  return path.join(path.dirname(workspace.rootDir), ".omega-sandbox-ownership", `${key}.json`);
}

/** Grab a currently-free loopback TCP port (used as the fixed service port for the local provider). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** GET a URL and resolve its body text. */
function httpGetBody(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 4_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve(body));
    });
    req.once("timeout", () => {
      req.destroy();
      reject(new Error("http get timed out"));
    });
    req.once("error", reject);
  });
}

/** A node one-liner HTTP server that serves `body` on `port` and logs `marker` when listening. */
function nodeHttpServer(port: number, body: string, marker: string): { command: string; argv: string[] } {
  const script =
    `require('http').createServer((_,r)=>r.end(${JSON.stringify(body)}))` +
    `.listen(${port},'127.0.0.1',()=>console.log(${JSON.stringify(marker)}))`;
  return { command: NODE, argv: ["-e", script] };
}

/** Probe whether a loopback port accepts a TCP connection (used to prove a stopped service is refused). */
function portReachable(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const settle = (ok: boolean): void => {
      if (done) {
        return;
      }
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
    socket.connect(port, "127.0.0.1");
  });
}

describe("Omega harness OS LocalSandboxProvider", () => {
  let baseDir: string;
  let artifactRoot: string;
  let provider: SandboxProvider;
  let artifactFs: ArtifactFS;
  const workspaces: SandboxWorkspace[] = [];

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-base-"));
    artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-artifacts-"));
    provider = createLocalSandboxProvider({ baseDir });
    artifactFs = createArtifactFs({ root: artifactRoot });
  });

  afterEach(async () => {
    for (const workspace of workspaces.splice(0)) {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
    await rm(baseDir, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  async function freshWorkspace(): Promise<SandboxWorkspace> {
    const workspace = await provider.createWorkspace({ prefix: "test" });
    workspaces.push(workspace);
    return workspace;
  }

  it("runs a real command and returns ground-truth-shaped evidence", async () => {
    const workspace = await freshWorkspace();
    const result = await provider.exec(workspace, {
      command: NODE,
      args: ["-e", "process.stdout.write('hello from sandbox')"]
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello from sandbox");
    expect(result.timedOut).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.signal).toBeUndefined();
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.evidence.command).toEqual([NODE, "-e", "process.stdout.write('hello from sandbox')"]);
    expect(result.evidence.exitCode).toBe(0);
    expect(result.evidence.cwd).toBe(path.resolve(workspace.rootDir));

    // The evidence normalizes through the ground-truth receipt path without throwing.
    const receipt = createGroundTruthReceipt({
      subject: { kind: "sandbox_run", id: workspace.id },
      verifier: { id: "local-sandbox", kind: "execution", trustTier: "strong", independent: true },
      checks: [{ id: "run", status: "passed", assertions: ["command exited 0"], command: result.evidence }]
    });
    expect(receipt.status).toBe("passed");
  });

  it("treats a non-zero exit as a result, not an exception", async () => {
    const workspace = await freshWorkspace();
    const result = await provider.exec(workspace, {
      command: NODE,
      args: ["-e", "process.exit(3)"]
    });
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
  });

  it("throws SandboxError spawn_failed when the binary cannot be spawned", async () => {
    const workspace = await freshWorkspace();
    await expect(
      provider.exec(workspace, { command: path.join(workspace.rootDir, "no-such-binary-xyz") })
    ).rejects.toMatchObject({ code: "spawn_failed" });
  });

  it("throws typed errors for an empty command or a non-existent workspace", async () => {
    const workspace = await freshWorkspace();
    await expect(provider.exec(workspace, { command: "   " })).rejects.toMatchObject({ code: "invalid_command" });
    const bogus: SandboxWorkspace = { ...workspace, rootDir: path.join(baseDir, "does-not-exist") };
    await expect(provider.exec(bogus, { command: NODE, args: ["-e", ""] })).rejects.toMatchObject({
      code: "invalid_workspace"
    });
  });

  it("ACTUATION: real command writes a file, collectArtifacts stores it, workspace is destroyed, artifact survives and verifies", async () => {
    const workspace = await freshWorkspace();
    const write = await provider.exec(workspace, {
      command: NODE,
      args: ["-e", "require('fs').writeFileSync('output.txt', 'durable artifact bytes')"]
    });
    expect(write.exitCode).toBe(0);

    const refs = await provider.collectArtifacts(workspace, ["output.txt"], artifactFs);
    expect(refs).toHaveLength(1);
    const ref = refs[0]!;
    expect(ref.kind).toBe("file");
    expect(ref.metadata).toMatchObject({ relativePath: "output.txt", workspaceId: workspace.id });
    expect(ref.metadata).not.toHaveProperty("sourceLabel");
    const [labelled] = await provider.collectArtifacts(workspace, ["output.txt"], artifactFs, { label: "nightly-report" });
    expect(labelled!.metadata).toMatchObject({ relativePath: "output.txt", sourceLabel: "nightly-report" });

    // Destroy the workspace entirely; the collected artifact lives in a separate store.
    await provider.destroyWorkspace(workspace);
    workspaces.splice(0);
    await expect(stat(workspace.rootDir)).rejects.toThrow();

    // The artifact is still retrievable by hash and integrity-verified.
    expect(await artifactFs.getText(ref)).toBe("durable artifact bytes");
    expect((await artifactFs.verify(ref)).status).toBe("verified");
  });

  it("collectArtifacts matches wildcard patterns and confines to the workspace root", async () => {
    const workspace = await freshWorkspace();
    await provider.exec(workspace, {
      command: NODE,
      args: [
        "-e",
        "const fs=require('fs');fs.mkdirSync('sub');fs.writeFileSync('sub/a.log','A');fs.writeFileSync('sub/b.log','B');fs.writeFileSync('keep.txt','K')"
      ]
    });
    const refs = await provider.collectArtifacts(workspace, ["**/*.log"], artifactFs);
    const texts = await Promise.all(refs.map((ref) => artifactFs.getText(ref)));
    expect(texts.sort()).toEqual(["A", "B"]);
  });

  it("SECURITY: the child env is scrubbed - a parent sentinel does not leak into the sandbox", async () => {
    const sentinelKey = "OMEGA_LEAK_SENTINEL";
    const sentinelValue = `secret-${Math.random().toString(36).slice(2)}`;
    const previous = process.env[sentinelKey];
    process.env[sentinelKey] = sentinelValue;
    try {
      const workspace = await freshWorkspace();
      const result = await provider.exec(workspace, {
        command: NODE,
        args: ["-e", `process.stdout.write(process.env.${sentinelKey} || 'ABSENT')`]
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("ABSENT");
      expect(result.stdout).not.toContain(sentinelValue);

      // Explicit allowlisting is the only way a value reaches the child.
      const allowed = await provider.exec(workspace, {
        command: NODE,
        args: ["-e", "process.stdout.write(process.env.EXPLICIT || 'ABSENT')"],
        env: { EXPLICIT: "provided" }
      });
      expect(allowed.stdout).toBe("provided");
    } finally {
      if (previous === undefined) {
        delete process.env[sentinelKey];
      } else {
        process.env[sentinelKey] = previous;
      }
    }
  });

  it("SECURITY/ACTUATION: a long-running command is killed at the timeout via SIGTERM", async () => {
    const workspace = await freshWorkspace();
    const startedAt = Date.now();
    const result = await provider.exec(workspace, {
      command: NODE,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 400
    });
    const elapsed = Date.now() - startedAt;

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.signal).toBe("SIGTERM");
    expect(result.evidence.metadata).toMatchObject({ timedOut: true, signal: "SIGTERM" });
    expect(elapsed).toBeLessThan(8000);
  });

  it("SECURITY/ACTUATION: a process that ignores SIGTERM is still killed by SIGKILL after the grace", async () => {
    const workspace = await freshWorkspace();
    const startedAt = Date.now();
    const result = await provider.exec(workspace, {
      command: NODE,
      args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      timeoutMs: 300
    });
    const elapsed = Date.now() - startedAt;

    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe("SIGKILL");
    expect(result.evidence.metadata).toMatchObject({ signal: "SIGKILL" });
    // SIGTERM at 300ms is trapped; SIGKILL fires after the 1.5s grace. Bounded well under 10s.
    expect(elapsed).toBeGreaterThan(400);
    expect(elapsed).toBeLessThan(10000);
  });

  it("caps output: a command emitting more than the cap is truncated, marked in evidence, not buffered without bound", async () => {
    const workspace = await freshWorkspace();
    const result = await provider.exec(workspace, {
      command: NODE,
      args: ["-e", "process.stdout.write('x'.repeat(50000))"],
      maxOutputBytes: 1000
    });
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBe(1000);
    expect(result.evidence.metadata).toMatchObject({ truncated: true, stdoutBytes: 50000 });
  });

  it("seeds workspace files and confines exec cwd to the root", async () => {
    const workspace = await provider.createWorkspace({ files: { "seed.txt": "seeded" } });
    workspaces.push(workspace);
    const result = await provider.exec(workspace, {
      command: NODE,
      args: ["-e", "process.stdout.write(require('fs').readFileSync('seed.txt','utf8'))"]
    });
    expect(result.stdout).toBe("seeded");
    await expect(
      provider.exec(workspace, { command: NODE, args: ["-e", ""], cwd: "../escape" })
    ).rejects.toMatchObject({ code: "path_escape" });
  });

  it("SECURITY: exec cwd through an in-workspace symlink is path_escape (realpath confinement)", async () => {
    const workspace = await freshWorkspace();
    // A directory OUTSIDE the workspace, with in-workspace symlinks pointing at it: lexically
    // `link-out` is inside the root, but its realpath is not - exec must refuse, not run there.
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-cwd-outside-"));
    try {
      symlinkSync(outsideDir, path.join(workspace.rootDir, "link-out"));
      mkdirSync(path.join(workspace.rootDir, "real-sub"));
      symlinkSync(outsideDir, path.join(workspace.rootDir, "real-sub", "nested-link-out"));

      await expect(
        provider.exec(workspace, { command: NODE, args: ["-e", ""], cwd: "link-out" })
      ).rejects.toMatchObject({ code: "path_escape" });
      await expect(
        provider.exec(workspace, { command: NODE, args: ["-e", ""], cwd: "real-sub/nested-link-out" })
      ).rejects.toMatchObject({ code: "path_escape" });

      // A real subdirectory still works, and evidence carries the canonical (realpath) cwd.
      const ok = await provider.exec(workspace, {
        command: NODE,
        args: ["-e", "process.stdout.write(process.cwd())"],
        cwd: "real-sub"
      });
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toBe(path.join(workspace.rootDir, "real-sub"));
      expect(ok.evidence.cwd).toBe(path.join(workspace.rootDir, "real-sub"));
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("destroyWorkspace is idempotent and refuses to delete a path the provider did not create", async () => {
    const workspace = await freshWorkspace();
    await provider.destroyWorkspace(workspace);
    // Second destroy of the same (now-gone) workspace is a no-op, not an error.
    await expect(provider.destroyWorkspace(workspace)).resolves.toBeUndefined();

    // A crafted workspace pointing at a real directory the provider never created is refused.
    const foreign = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-foreign-"));
    try {
      const crafted: SandboxWorkspace = { ...workspace, rootDir: foreign };
      await expect(provider.destroyWorkspace(crafted)).rejects.toMatchObject({ code: "unsafe_destroy" });
      // The foreign directory is untouched.
      expect((await stat(foreign)).isDirectory()).toBe(true);
    } finally {
      await rm(foreign, { recursive: true, force: true });
    }
    workspaces.splice(0);
  });

  it("SECURITY: collectArtifacts refuses paths outside the workspace root (traversal + symlink)", async () => {
    const workspace = await freshWorkspace();
    // A secret file OUTSIDE the workspace, plus an in-workspace symlink pointing at it.
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-outside-"));
    const secret = path.join(outsideDir, "secret.txt");
    writeFileSync(secret, "TOP SECRET");
    try {
      symlinkSync(secret, path.join(workspace.rootDir, "link-to-secret.txt"));
      writeFileSync(path.join(workspace.rootDir, "ok.txt"), "fine");

      const refs = await provider.collectArtifacts(
        workspace,
        [
          path.relative(workspace.rootDir, secret), // ../..-style traversal
          secret, // absolute-path escape
          "link-to-secret.txt", // in-workspace symlink to a host file
          "ok.txt" // the only legitimate in-root file
        ],
        artifactFs
      );
      const texts = await Promise.all(refs.map((ref) => artifactFs.getText(ref)));
      expect(texts).not.toContain("TOP SECRET");
      expect(texts).toEqual(["fine"]);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("SECURITY: refuses to destroy a workspace the provider did not create", async () => {
    const workspace = await freshWorkspace();
    // baseDir is not in the created-set, so this exits via the foreign-path guard (unsafe_destroy).
    // (The stateless base/home/root backstop is defense-in-depth: a created-set member can never
    // equal those paths via mkdtemp, so it is unreachable through the public API by design.)
    const crafted: SandboxWorkspace = { ...workspace, rootDir: baseDir };
    await expect(provider.destroyWorkspace(crafted)).rejects.toBeInstanceOf(SandboxError);
    expect((await stat(baseDir)).isDirectory()).toBe(true);
  });
});

describe("LocalSandboxProvider durable workspace ownership", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-recovery-"));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it("adopts a proof-bound workspace after a hard provider restart and removes proof after cleanup", async () => {
    const original = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
    const workspace = await original.createWorkspace({
      ownershipScope: "tenant-a",
      files: { "state.txt": "survived" }
    });
    const marker = localOwnershipMarker(workspace);
    expect(marker.startsWith(`${workspace.rootDir}${path.sep}`)).toBe(false);
    expect(existsSync(marker)).toBe(true);

    const restarted = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
    await expect(
      restarted.exec(workspace, { command: NODE, args: ["-e", "process.exit(0)"] })
    ).rejects.toMatchObject({ code: "invalid_workspace" });
    const adopted = await restarted.adoptWorkspace(workspace, {
      approvedBaseDir: baseDir,
      ownershipScope: "tenant-a"
    });

    expect(adopted.providerId).not.toBe(workspace.providerId);
    expect(adopted.rootDir).toBe(workspace.rootDir);
    expect(adopted.recoveryToken).toBe(workspace.recoveryToken);
    const read = await restarted.exec(adopted, {
      command: NODE,
      args: ["-e", "process.stdout.write(require('fs').readFileSync('state.txt','utf8'))"]
    });
    expect(read.stdout).toBe("survived");

    await restarted.destroyWorkspace(adopted);
    expect(existsSync(workspace.rootDir)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a tampered recovery token and a tampered provider-owned registry record", async () => {
    const original = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
    const workspace = await original.createWorkspace({ ownershipScope: "tenant-a" });
    const restarted = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;

    await expect(
      restarted.adoptWorkspace(
        { ...workspace, recoveryToken: "f".repeat(64) },
        { approvedBaseDir: baseDir, ownershipScope: "tenant-a" }
      )
    ).rejects.toMatchObject({ code: "workspace_recovery_refused" });
    await expect(
      restarted.adoptWorkspace(workspace, { approvedBaseDir: baseDir, ownershipScope: "tenant-b" })
    ).rejects.toMatchObject({ code: "workspace_recovery_refused" });

    const marker = localOwnershipMarker(workspace);
    const tampered = JSON.parse(readFileSync(marker, "utf8")) as Record<string, unknown>;
    tampered.ownershipScope = "tenant-b";
    writeFileSync(marker, `${JSON.stringify(tampered)}\n`);
    await expect(
      restarted.adoptWorkspace(workspace, { approvedBaseDir: baseDir, ownershipScope: "tenant-a" })
    ).rejects.toMatchObject({ code: "workspace_recovery_refused" });
    await expect(original.destroyWorkspace(workspace)).rejects.toMatchObject({ code: "unsafe_destroy" });
    expect(existsSync(workspace.rootDir)).toBe(true);
    expect(existsSync(marker)).toBe(true);
  });

  it("rejects symlinked approved bases, workspaces, and ownership registries", async () => {
    const original = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
    const workspace = await original.createWorkspace({ ownershipScope: "tenant-a" });
    const restarted = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
    const options = { approvedBaseDir: baseDir, ownershipScope: "tenant-a" } as const;

    const linkedBase = `${baseDir}-link`;
    symlinkSync(baseDir, linkedBase, "dir");
    await expect(
      restarted.adoptWorkspace(workspace, { ...options, approvedBaseDir: linkedBase })
    ).rejects.toMatchObject({ code: "workspace_recovery_refused" });
    unlinkSync(linkedBase);

    const displacedRoot = `${workspace.rootDir}-real`;
    renameSync(workspace.rootDir, displacedRoot);
    symlinkSync(displacedRoot, workspace.rootDir, "dir");
    await expect(restarted.adoptWorkspace(workspace, options)).rejects.toMatchObject({
      code: "workspace_recovery_refused"
    });
    unlinkSync(workspace.rootDir);
    renameSync(displacedRoot, workspace.rootDir);

    const registry = path.dirname(localOwnershipMarker(workspace));
    const displacedRegistry = `${registry}-real`;
    renameSync(registry, displacedRegistry);
    symlinkSync(displacedRegistry, registry, "dir");
    await expect(restarted.adoptWorkspace(workspace, options)).rejects.toMatchObject({
      code: "workspace_recovery_refused"
    });
  });

  it("ignores token markers inside the task root and refuses an inode-changing path swap", async () => {
    const original = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
    const insideOnly = await original.createWorkspace({ ownershipScope: "tenant-a" });
    const marker = localOwnershipMarker(insideOnly);
    const markerBytes = readFileSync(marker);
    rmSync(marker);
    const insideRegistry = path.join(insideOnly.rootDir, ".omega-sandbox-ownership");
    mkdirSync(insideRegistry);
    writeFileSync(path.join(insideRegistry, path.basename(marker)), markerBytes);
    const restarted = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
    await expect(
      restarted.adoptWorkspace(insideOnly, { approvedBaseDir: baseDir, ownershipScope: "tenant-a" })
    ).rejects.toMatchObject({ code: "workspace_recovery_refused" });

    const swapped = await original.createWorkspace({ ownershipScope: "tenant-a" });
    const originalRoot = `${swapped.rootDir}-displaced`;
    renameSync(swapped.rootDir, originalRoot);
    mkdirSync(swapped.rootDir);
    const sentinel = path.join(swapped.rootDir, "do-not-delete.txt");
    writeFileSync(sentinel, "foreign replacement");
    await expect(
      restarted.recoverWorkspaceCleanup(swapped, { approvedBaseDir: baseDir, ownershipScope: "tenant-a" })
    ).rejects.toMatchObject({ code: "workspace_recovery_refused" });
    expect(readFileSync(sentinel, "utf8")).toBe("foreign replacement");
    expect(existsSync(localOwnershipMarker(swapped))).toBe(true);

    const outside = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-external-"));
    const outsideSentinel = path.join(outside, "external.txt");
    writeFileSync(outsideSentinel, "external");
    try {
      await expect(
        restarted.recoverWorkspaceCleanup(
          { ...swapped, rootDir: outside },
          { approvedBaseDir: baseDir, ownershipScope: "tenant-a" }
        )
      ).rejects.toMatchObject({ code: "workspace_recovery_refused" });
      expect(readFileSync(outsideSentinel, "utf8")).toBe("external");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Long-running services: a DETACHED process that outlives the call, binds a real
// host port, stays reachable until stopped, and dies with the sandbox. Distinct
// from `exec`, which is a bounded, timeout-killed one-shot.
// ---------------------------------------------------------------------------
describe("LocalSandboxProvider long-running services", () => {
  let baseDir: string;
  let provider: LocalSandboxProvider;
  const workspaces: SandboxWorkspace[] = [];

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-svc-base-"));
    provider = createLocalSandboxProvider({ baseDir }) as LocalSandboxProvider;
  });

  afterEach(async () => {
    for (const workspace of workspaces.splice(0)) {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
    await rm(baseDir, { recursive: true, force: true });
  });

  async function freshWorkspace(): Promise<SandboxWorkspace> {
    const workspace = await provider.createWorkspace({ prefix: "svc" });
    workspaces.push(workspace);
    return workspace;
  }

  it("advertises the service capability", () => {
    expect(provider.supportsServices).toBe(true);
  });

  it("starts a service, proves it REACHABLE with the served body, captures logs, then stop refuses the port", async () => {
    const ws = await freshWorkspace();
    const port = await freePort();
    const body = "OMEGA_LOCAL_SERVICE_BODY";
    const marker = "LOCAL_SVC_UP";
    const { command, argv } = nodeHttpServer(port, body, marker);

    const record = await provider.startService(ws, {
      id: "web",
      command,
      argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 10_000
    });

    expect(record.status).toBe("running");
    expect(record.pid).toBeGreaterThan(0);
    expect(record.ports).toHaveLength(1);
    const binding = record.ports[0]!;
    // hostPort === containerPort for the local provider; host is loopback (never 0.0.0.0).
    expect(binding.hostPort).toBe(port);
    expect(binding.host).toBe("127.0.0.1");
    expect(binding.url).toBe(`http://127.0.0.1:${port}`);

    // The service is genuinely reachable and serves the fixed body.
    expect(await httpGetBody(binding.url!)).toBe(body);

    // Output is captured (bounded); the startup marker shows up.
    let logs = await provider.serviceLogs(ws, "web");
    for (let i = 0; i < 20 && !logs.stdout.includes(marker); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      logs = await provider.serviceLogs(ws, "web");
    }
    expect(logs.stdout).toContain(marker);

    // listServices reflects the running service.
    const listed = await provider.listServices(ws);
    expect(listed.some((s) => s.id === "web" && s.status === "running")).toBe(true);

    // Stop => killed, and the port is refused afterward.
    const stopped = await provider.stopService(ws, "web");
    expect(stopped.status === "killed" || stopped.status === "exited").toBe(true);
    expect(await portReachable(port)).toBe(false);
  }, 30_000);

  it("destroying the workspace stops the service (services die with the sandbox)", async () => {
    const ws = await freshWorkspace();
    const port = await freePort();
    const { command, argv } = nodeHttpServer(port, "X", "UP");
    const record = await provider.startService(ws, {
      id: "doomed",
      command,
      argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 10_000
    });
    expect(record.status).toBe("running");

    await provider.destroyWorkspace(ws);
    workspaces.splice(0);
    expect(await portReachable(port)).toBe(false);
    // The workspace's service registry is cleared after destroy.
    expect(await provider.listServices(ws)).toHaveLength(0);
  }, 30_000);

  it("fails closed with service_unreachable when the process never binds the port", async () => {
    const ws = await freshWorkspace();
    const port = await freePort();
    await expect(
      provider.startService(ws, {
        id: "never",
        command: NODE,
        argv: ["-e", "setInterval(()=>{},1000)"], // alive but never listens
        ports: [{ containerPort: port, protocol: "tcp" }],
        readinessTimeoutMs: 1_200
      })
    ).rejects.toMatchObject({ code: "service_unreachable" });
    // No live binding was left behind, and the service was torn down.
    expect(await portReachable(port)).toBe(false);
    expect(await provider.listServices(ws)).toHaveLength(0);
  }, 30_000);

  it("rejects a duplicate live service id and a portless request", async () => {
    const ws = await freshWorkspace();
    const port = await freePort();
    const { command, argv } = nodeHttpServer(port, "Y", "UP");
    await provider.startService(ws, {
      id: "dup",
      command,
      argv,
      ports: [{ containerPort: port, protocol: "http" }],
      healthPath: "/",
      readinessTimeoutMs: 10_000
    });
    await expect(
      provider.startService(ws, { id: "dup", command: NODE, argv: ["-e", ""], ports: [{ containerPort: await freePort() }] })
    ).rejects.toMatchObject({ code: "duplicate_service" });
    await expect(
      provider.startService(ws, { id: "noports", command: NODE, argv: ["-e", ""], ports: [] })
    ).rejects.toMatchObject({ code: "invalid_service" });
  }, 30_000);

  it("rejects a service cwd that escapes through an in-workspace symlink (path_escape)", async () => {
    const ws = await freshWorkspace();
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "omega-svc-cwd-outside-"));
    try {
      symlinkSync(outsideDir, path.join(ws.rootDir, "link-out"));
      await expect(
        provider.startService(ws, {
          id: "escape",
          command: NODE,
          argv: ["-e", "setInterval(()=>{},1000)"],
          cwd: "link-out",
          ports: [{ containerPort: await freePort(), protocol: "tcp" }],
          readinessTimeoutMs: 1_000
        })
      ).rejects.toMatchObject({ code: "path_escape" });
      // Nothing was spawned: the refusal happened before any process existed.
      expect(await provider.listServices(ws)).toHaveLength(0);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Additive live-output streaming seam (Session Theater): exec observes stdout/
// stderr AS IT STREAMS, bounded by the same cap, and NEVER changes the result.
// ---------------------------------------------------------------------------
describe("LocalSandboxProvider live-output observer (onOutput)", () => {
  let baseDir: string;
  let provider: SandboxProvider;
  const workspaces: SandboxWorkspace[] = [];

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-sbx-stream-"));
    provider = createLocalSandboxProvider({ baseDir });
  });

  afterEach(async () => {
    for (const workspace of workspaces.splice(0)) {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
    }
    await rm(baseDir, { recursive: true, force: true });
  });

  async function freshWorkspace(): Promise<SandboxWorkspace> {
    const workspace = await provider.createWorkspace({ prefix: "stream" });
    workspaces.push(workspace);
    return workspace;
  }

  it("streams stdout/stderr chunks incrementally, and the concatenation equals the final result", async () => {
    const workspace = await freshWorkspace();
    const chunks: Array<{ stream: "stdout" | "stderr"; data: string }> = [];
    // Two stdout writes separated by a real delay force two distinct data events (proves incremental
    // delivery, not a single buffered flush at the end), plus a stderr write.
    const script = "process.stdout.write('one\\n');setTimeout(()=>{process.stdout.write('two\\n');process.stderr.write('err\\n');},60)";
    const result = await provider.exec(
      workspace,
      { command: NODE, args: ["-e", script] },
      (chunk) => chunks.push(chunk)
    );

    expect(result.exitCode).toBe(0);
    const stdoutChunks = chunks.filter((c) => c.stream === "stdout");
    const stderrChunks = chunks.filter((c) => c.stream === "stderr");
    // Incremental: the two time-separated writes arrived as separate observed chunks.
    expect(stdoutChunks.length).toBeGreaterThanOrEqual(2);
    // Faithful: the observed stream reassembles to exactly the captured result.
    expect(stdoutChunks.map((c) => c.data).join("")).toBe(result.stdout);
    expect(stderrChunks.map((c) => c.data).join("")).toBe(result.stderr);
    expect(result.stdout).toBe("one\ntwo\n");
    expect(result.stderr).toBe("err\n");
  });

  it("is byte-identical to an exec WITHOUT an observer (additive seam)", async () => {
    const a = await freshWorkspace();
    const b = await freshWorkspace();
    const input = { command: NODE, args: ["-e", "process.stdout.write('X');process.stderr.write('Y');process.exit(3)"] };
    const withObs = await provider.exec(a, input, () => {});
    const without = await provider.exec(b, input);
    expect({ exitCode: withObs.exitCode, stdout: withObs.stdout, stderr: withObs.stderr, truncated: withObs.truncated })
      .toEqual({ exitCode: without.exitCode, stdout: without.stdout, stderr: without.stderr, truncated: without.truncated });
  });

  it("honors the output cap: stops emitting past maxOutputBytes and the result is truncated", async () => {
    const workspace = await freshWorkspace();
    const chunks: string[] = [];
    // Two time-separated 20-byte writes with a 10-byte cap: the first chunk is emitted (cap not yet hit),
    // the second is dropped by the observer once the cap is reached; the result is truncated either way.
    const script = "process.stdout.write('a'.repeat(20));setTimeout(()=>process.stdout.write('b'.repeat(20)),60)";
    const result = await provider.exec(
      workspace,
      { command: NODE, args: ["-e", script], maxOutputBytes: 10 },
      (chunk) => chunks.push(chunk.data)
    );
    expect(result.truncated).toBe(true);
    const observed = chunks.join("");
    expect(observed).toContain("a");
    expect(observed).not.toContain("b"); // emission stopped once the cap was reached.
  });

  it("swallows a throw from the observer — observation never fails the exec", async () => {
    const workspace = await freshWorkspace();
    const result = await provider.exec(
      workspace,
      { command: NODE, args: ["-e", "process.stdout.write('ok')"] },
      () => {
        throw new Error("observer boom");
      }
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok");
  });
});
