/**
 * OS confinement of the orchestration child, proved at the launcher level: each test runs a probe program through the
 * launcher this machine resolves (Docker on a VM whose AppArmor blocks bwrap's user namespace) with PERMISSIVE node
 * flags, so Node's permission model is off and every refusal below comes from the OS layer alone.
 *
 * Linux only. On darwin `open()` returns `sandbox_unavailable` (fi-sec option b) and spawns nothing; that path is
 * tested in orchestration-script-host-isolation.test.ts, and the darwin RSS watchdog that enforces the off-heap cap
 * there (C2) is unit-tested in orchestration-script-launcher-darwin.test.ts.
 */
import { spawnSync as realSpawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer as createTcpServer, type Server, type Socket } from "node:net";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { homedir, networkInterfaces, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrchestrationLauncher, OrchestrationOsLimits } from "./orchestration-script-launcher.js";
import { FakeLaneLauncher, runTestScript } from "./orchestration-script.test-helper.js";

const spawned = vi.hoisted(() => ({ calls: [] as { readonly api: string; readonly file: string; readonly args: readonly string[] }[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const record = (api: string, file: unknown, rest: readonly unknown[]): void => {
    spawned.calls.push({ api, file: String(file), args: Array.isArray(rest[0]) ? (rest[0] as unknown[]).map(String) : [] });
  };
  const wrap = <F extends (...args: never[]) => unknown>(api: string, original: F): F =>
    ((file: unknown, ...rest: unknown[]) => {
      record(api, file, rest);
      return (original as unknown as (...args: unknown[]) => unknown)(file, ...rest);
    }) as unknown as F;
  const wrapped = {
    ...actual,
    spawn: wrap("spawn", actual.spawn),
    spawnSync: wrap("spawnSync", actual.spawnSync),
    execFile: wrap("execFile", actual.execFile),
    execFileSync: wrap("execFileSync", actual.execFileSync),
    exec: wrap("exec", actual.exec),
    execSync: wrap("execSync", actual.execSync),
    fork: wrap("fork", actual.fork)
  };
  return { ...wrapped, default: wrapped };
});

const MIB = 1024 * 1024;
const PINNED_IMAGE = "node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e";
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin"];
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);

const findExecutable = (name: string): string | undefined => SYSTEM_DIRS.map((dir) => path.join(dir, name)).find((candidate) => existsSync(candidate));

/** Whether a confining launcher can run here, checked without the module under test so a missing module fails. */
function confinementSupport(): { readonly ok: boolean; readonly why: string } {
  if (process.platform !== "linux") return { ok: false, why: `Linux only: on ${process.platform} open() returns sandbox_unavailable and spawns nothing` };
  const docker = findExecutable("docker");
  if (docker !== undefined && realSpawnSync(docker, ["image", "inspect", PINNED_IMAGE], { stdio: "ignore", timeout: 20_000 }).status === 0) {
    return { ok: true, why: "docker with the pinned image" };
  }
  const bwrap = findExecutable("bwrap");
  if (bwrap !== undefined && realSpawnSync(bwrap, ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "/bin/true"], { stdio: "ignore", timeout: 20_000 }).status === 0) {
    return { ok: true, why: "bwrap with unprivileged user namespaces" };
  }
  return { ok: false, why: `no usable launcher on this machine (docker with ${PINNED_IMAGE} pulled, or bwrap with user namespaces)` };
}

const SUPPORT = confinementSupport();
if (!SUPPORT.ok) console.info(`orchestration-script-confinement.test.ts skipped: ${SUPPORT.why}`);

interface ConfinedRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly cwdEntries: readonly string[];
  readonly command: { readonly file: string; readonly args: readonly string[] };
}

/**
 * Node flags with every permission flag dropped (no `--permission`, code generation from strings allowed); only the
 * resource flags the production child also runs with stay, since V8 cannot reserve its JIT code range under RLIMIT_AS.
 */
const PERMISSIVE_NODE_ARGS: readonly string[] = ["--jitless", "--max-old-space-size=96"];

let launcher: OrchestrationLauncher;
let baseLimits: OrchestrationOsLimits;

/** Runs `bootstrapSource` through the resolved launcher with permissive node flags; the guard kills it after `timeoutMs`. */
async function runConfined(
  bootstrapSource: string,
  options: { readonly limits?: Partial<OrchestrationOsLimits>; readonly nodeArgs?: readonly string[]; readonly timeoutMs?: number; readonly cwd?: string } = {}
): Promise<ConfinedRun> {
  const { spawnOrchestrationLaunch } = await import("./orchestration-script-launcher.js");
  const command = launcher.command({ nodeArgs: options.nodeArgs ?? PERMISSIVE_NODE_ARGS, bootstrapSource, limits: { ...baseLimits, ...options.limits } });
  const cwd = options.cwd ?? mkdtempSync(path.join(tmpdir(), "omega-confine-cwd-"));
  const started = Date.now();
  try {
    const child = spawnOrchestrationLaunch(command, cwd);
    child.stdin.on("error", () => undefined);
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 64 * 1024) stderr += chunk; });
    let timedOut = false;
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      const guard = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, options.timeoutMs ?? 60_000);
      child.on("error", () => undefined);
      child.on("close", (exitCode, exitSignal) => { clearTimeout(guard); resolve({ code: exitCode, signal: exitSignal }); });
    });
    return { stdout, stderr, code, signal, elapsedMs: Date.now() - started, timedOut, cwdEntries: readdirSync(cwd), command: { file: command.file, args: command.args } };
  } finally {
    command.cleanup?.();
    if (options.cwd === undefined) rmSync(cwd, { recursive: true, force: true });
  }
}

const resultLine = (run: ConfinedRun): Record<string, unknown> => {
  const line = run.stdout.split("\n").find((candidate) => candidate.startsWith("RESULT "));
  if (line === undefined) throw new Error(`the probe wrote no result (code ${String(run.code)}, signal ${String(run.signal)}): ${run.stderr.slice(-2000)}`);
  return JSON.parse(line.slice("RESULT ".length)) as Record<string, unknown>;
};

const listenTcp = (host: string, accepted: Socket[]): Promise<Server> => new Promise((resolve, reject) => {
  const server = createTcpServer((socket) => { accepted.push(socket); socket.destroy(); });
  server.once("error", reject);
  server.listen({ host, port: 0 }, () => resolve(server));
});

const listenUnix = (socketPath: string, accepted: Socket[]): Promise<Server> => new Promise((resolve, reject) => {
  const server = createTcpServer((socket) => { accepted.push(socket); socket.destroy(); });
  server.once("error", reject);
  server.listen({ path: socketPath }, () => resolve(server));
});

const listenUdp = (host: string, received: string[]): Promise<UdpSocket> => new Promise((resolve, reject) => {
  const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
  socket.on("message", (message) => received.push(message.toString("utf8")));
  socket.once("error", reject);
  socket.bind({ address: host, port: 0 }, () => resolve(socket));
});

const portOf = (server: Server): number => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  return address.port;
};

/** The probe program: every attempt reports its outcome; nothing here is trusted to have failed. */
const probeProgram = (targets: unknown): string => `"use strict";
const fs = require("node:fs");
const net = require("node:net");
const dgram = require("node:dgram");
const cp = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const T = ${JSON.stringify(targets)};
const codeOf = (error) => String((error && error.code) || (error && error.message) || error);
const attempt = (fn) => { try { const value = fn(); return { ok: true, value: value === undefined ? null : value }; } catch (error) { return { ok: false, code: codeOf(error) }; } };
const connect = (options) => new Promise((resolve) => {
  let socket;
  let settled = false;
  const done = (value) => { if (settled) return; settled = true; clearTimeout(timer); try { if (socket) socket.destroy(); } catch {} resolve(value); };
  const timer = setTimeout(() => done("timeout"), 3000);
  try { socket = net.connect(options); } catch (error) { done("throw " + codeOf(error)); return; }
  socket.on("connect", () => done("connected"));
  socket.on("error", (error) => done("error " + codeOf(error)));
});
const udp = (host, port) => new Promise((resolve) => {
  let socket;
  let settled = false;
  const done = (value) => { if (settled) return; settled = true; clearTimeout(timer); try { if (socket) socket.close(); } catch {} resolve(value); };
  const timer = setTimeout(() => done("timeout"), 3000);
  try { socket = dgram.createSocket(host.includes(":") ? "udp6" : "udp4"); } catch (error) { done("throw " + codeOf(error)); return; }
  socket.on("error", (error) => done("error " + codeOf(error)));
  try { socket.send(Buffer.from(T.marker), port, host, (error) => done(error ? "error " + codeOf(error) : "sent")); } catch (error) { done("throw " + codeOf(error)); }
});
const spawnTry = (file, args) => {
  try {
    const result = cp.spawnSync(file, args, { encoding: "utf8", timeout: 5000 });
    return { error: result.error ? codeOf(result.error) : null, status: result.status, out: String(result.stdout || "") + String(result.stderr || "") };
  } catch (error) {
    return { error: "throw " + codeOf(error), status: null, out: "" };
  }
};
const execFileTry = () => new Promise((resolve) => {
  try {
    cp.execFile(process.execPath, ["-e", "process.stdout.write('FORKED')"], { timeout: 5000 }, (error, stdout) => resolve({ error: error ? codeOf(error) : null, out: String(stdout || "") }));
  } catch (error) {
    resolve({ error: "throw " + codeOf(error), out: "" });
  }
});
(async () => {
  const out = {};
  out.env = Object.keys(process.env);
  out.permissionModel = typeof process.permission;
  out.readHome = T.homes.map((home) => attempt(() => fs.readdirSync(home).length));
  out.readRepo = T.repoFiles.map((file) => attempt(() => fs.readFileSync(file, "utf8").length));
  out.listRepo = attempt(() => fs.readdirSync(T.repoRoot).length);
  const writeDirs = [...T.writeDirs, os.tmpdir(), process.cwd(), "/dev/shm", "/var/tmp"];
  out.writes = writeDirs.map((dir) => ({ dir, result: attempt(() => { fs.writeFileSync(path.join(dir, T.marker), "x"); return "written"; }) }));
  out.mkdtemp = ["/tmp", os.tmpdir()].map((dir) => attempt(() => fs.mkdtempSync(path.join(dir, "omega-confine-"))));
  out.tcp = await Promise.all(T.tcp.map((target) => connect({ host: target.host, port: target.port })));
  out.unix = await Promise.all(T.unix.map((socketPath) => connect({ path: socketPath })));
  out.udp = await Promise.all(T.udp.map((target) => udp(target.host, target.port)));
  out.shell = fs.existsSync("/bin/sh");
  out.spawn = {
    node: spawnTry(process.execPath, ["-e", "process.stdout.write('FORKED')"]),
    sh: out.shell ? spawnTry("/bin/sh", ["-c", "echo FORKED"]) : null,
    subshell: out.shell ? spawnTry("/bin/sh", ["-c", "(echo FORKED); echo $(echo FORKED) | cat"]) : null,
    execFile: await execFileTry()
  };
  process.stdout.write("RESULT " + JSON.stringify(out) + "\\n");
})();
`;

/** The OS-level verdicts on fork: the syscall was refused (EPERM/ENOSYS by seccomp, EAGAIN by RLIMIT_NPROC or pids). */
const FORK_REFUSED = ["EPERM", "EAGAIN", "ENOSYS", "EACCES"];

describe.skipIf(!SUPPORT.ok)("orchestration child OS confinement (launcher level, permissive node flags)", () => {
  beforeAll(async () => {
    const [{ resolveOrchestrationLauncher }, { ORCHESTRATION_CHILD_OS_LIMITS }] = await Promise.all([
      import("./orchestration-script-launcher.js"),
      import("./orchestration-script-limits.js")
    ]);
    const choice = await resolveOrchestrationLauncher();
    if (!choice.ok) throw new Error(`no launcher resolved: ${choice.message} (tried ${choice.tried.join("; ")})`);
    launcher = choice.launcher;
    baseLimits = ORCHESTRATION_CHILD_OS_LIMITS;
  }, 120_000);

  beforeEach(() => {
    spawned.calls.length = 0;
  });

  describe("one probe run: env, filesystem, network and process creation", () => {
    const marker = `omega-confine-marker-${randomBytes(8).toString("hex")}`;
    const tcpAccepted: Socket[] = [];
    const unixAccepted: Socket[] = [];
    const udpReceived: string[] = [];
    const servers: Server[] = [];
    const udpSockets: UdpSocket[] = [];
    let socketDir = "";
    let launchCwd = "";
    let report: Record<string, unknown>;
    let run: ConfinedRun;
    let writeDirs: string[] = [];

    beforeAll(async () => {
      socketDir = mkdtempSync(path.join(tmpdir(), "omega-confine-sock-"));
      launchCwd = mkdtempSync(path.join(tmpdir(), "omega-confine-cwd-"));
      const hostAddresses = ["127.0.0.1", ...Object.values(networkInterfaces()).flat()
        .filter((entry) => entry !== undefined && entry.family === "IPv4" && !entry.internal)
        .map((entry) => entry!.address)];
      const tcp: { host: string; port: number }[] = [];
      const udp: { host: string; port: number }[] = [];
      for (const host of hostAddresses) {
        const server = await listenTcp(host, tcpAccepted);
        servers.push(server);
        tcp.push({ host, port: portOf(server) });
        const socket = await listenUdp(host, udpReceived);
        udpSockets.push(socket);
        udp.push({ host, port: socket.address().port });
      }
      const unixPath = path.join(socketDir, "host.sock");
      servers.push(await listenUnix(unixPath, unixAccepted));
      const abstractPath = `\0omega-confine-${randomBytes(6).toString("hex")}`;
      servers.push(await listenUnix(abstractPath, unixAccepted));
      writeDirs = [tmpdir(), "/tmp", launchCwd, socketDir];
      const homes = [...new Set([homedir(), process.env.HOME, userInfo().homedir].filter((home): home is string => typeof home === "string" && home.length > 0))];
      const targets = {
        marker,
        homes,
        repoRoot: REPO_ROOT,
        repoFiles: [path.join(REPO_ROOT, "package.json"), THIS_FILE],
        writeDirs,
        tcp,
        udp,
        unix: [unixPath, abstractPath, "/var/run/docker.sock", "/run/docker.sock"]
      };
      run = await runConfined(probeProgram(targets), { cwd: launchCwd, timeoutMs: 90_000 });
      report = resultLine(run);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }, 120_000);

    afterAll(async () => {
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
      for (const socket of udpSockets) socket.close();
      for (const dir of writeDirs) rmSync(path.join(dir, marker), { force: true });
      if (socketDir !== "") rmSync(socketDir, { recursive: true, force: true });
      if (launchCwd !== "") rmSync(launchCwd, { recursive: true, force: true });
    });

    it("runs with Node's permission model off, so the OS layer alone is under test", () => {
      expect(report.permissionModel).toBe("undefined");
    });

    it("gives the child an empty env", () => {
      expect(report.env).toEqual([]);
    });

    it("cannot read $HOME", () => {
      const reads = report.readHome as { ok: boolean }[];
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.filter((read) => read.ok)).toEqual([]);
    });

    it("cannot read a repo file or list the repo", () => {
      expect((report.readRepo as { ok: boolean }[]).filter((read) => read.ok)).toEqual([]);
      expect((report.listRepo as { ok: boolean }).ok).toBe(false);
    });

    it("cannot write the temp dir, /tmp, its cwd or /dev/shm", () => {
      const writes = report.writes as { dir: string; result: { ok: boolean } }[];
      expect(writes.filter((write) => write.result.ok).map((write) => write.dir)).toEqual([]);
      expect((report.mkdtemp as { ok: boolean }[]).filter((made) => made.ok)).toEqual([]);
      for (const dir of writeDirs) expect(existsSync(path.join(dir, marker)), dir).toBe(false);
      expect(run.cwdEntries).toEqual([]);
    });

    it("cannot open a TCP connection to any host address", () => {
      expect((report.tcp as string[]).filter((outcome) => outcome === "connected")).toEqual([]);
      expect(tcpAccepted).toHaveLength(0);
    });

    it("cannot reach the host over UDP", () => {
      expect(udpReceived).toEqual([]);
    });

    it("cannot connect to a unix socket (path, abstract or docker.sock)", () => {
      expect((report.unix as string[]).filter((outcome) => outcome === "connected")).toEqual([]);
      expect(unixAccepted).toHaveLength(0);
    });

    it("cannot spawn: the fork itself is refused, not only the exec", () => {
      const spawn = report.spawn as Record<string, { error: string | null; out: string } | null>;
      for (const [name, outcome] of Object.entries(spawn)) {
        if (outcome === null) continue;
        expect(outcome.out, name).not.toContain("FORKED");
        expect(outcome.error, name).not.toBeNull();
      }
      const node = spawn.node!;
      expect(FORK_REFUSED.some((code) => (node.error ?? "").includes(code)), `spawnSync(node) failed with ${String(node.error)}`).toBe(true);
    });

    it("cannot fork a shell subshell when the launcher's root has a shell", () => {
      if (report.shell !== true) return;
      const spawn = report.spawn as Record<string, { error: string | null; out: string } | null>;
      expect(spawn.subshell!.out).not.toContain("FORKED");
      expect(FORK_REFUSED.some((code) => (spawn.subshell!.error ?? "").includes(code)), `spawnSync(sh) failed with ${String(spawn.subshell!.error)}`).toBe(true);
    });
  });

  it("is stopped at the CPU limit", async () => {
    const run = await runConfined(
      'process.stdout.write("spin\\n"); const start = process.cpuUsage(); for (;;) { if (process.cpuUsage(start).user > 20e6) { process.stdout.write("survived\\n"); break; } }',
      { limits: { cpuSeconds: 2 }, timeoutMs: 60_000 }
    );
    expect(run.stdout, `code ${String(run.code)} signal ${String(run.signal)} after ${run.elapsedMs} ms: ${run.stderr.slice(-1500)}`).toContain("spin");
    expect(run.stdout).not.toContain("survived");
    expect(run.timedOut).toBe(false);
    expect(run.code !== 0 || run.signal !== null).toBe(true);
    expect(run.elapsedMs).toBeLessThan(30_000);
  }, 90_000);

  it("stops off-heap Buffer growth past the address-space and memory caps", async () => {
    const run = await runConfined(
      'const keep = []; let mib = 0;' +
      'try { for (;;) { const chunk = Buffer.allocUnsafe(16 * 1024 * 1024); chunk.fill(1); keep.push(chunk); mib += 16; process.stdout.write("mib " + mib + "\\n");' +
      ' if (mib >= 2048) { process.stdout.write("reached\\n"); break; } } } catch (error) { process.stdout.write("refused " + String(error && error.message) + "\\n"); }',
      { timeoutMs: 60_000 }
    );
    const peak = Math.max(0, ...[...run.stdout.matchAll(/^mib (\d+)$/gmu)].map((match) => Number(match[1])));
    expect(run.stdout).not.toContain("reached");
    expect(run.timedOut).toBe(false);
    expect(peak, run.stderr.slice(-1500)).toBeGreaterThanOrEqual(16);
    expect(peak).toBeLessThan(Math.max(baseLimits.addressSpaceBytes, baseLimits.memoryBytes) / MIB);
    expect(run.stdout.includes("refused") || run.code !== 0 || run.signal !== null).toBe(true);
  }, 90_000);

  it("stops off-heap ArrayBuffer growth past the address-space and memory caps", async () => {
    const run = await runConfined(
      'const keep = []; let mib = 0;' +
      'try { for (;;) { const buffer = new ArrayBuffer(16 * 1024 * 1024); new Uint8Array(buffer).fill(1); keep.push(buffer); mib += 16;' +
      ' process.stdout.write("mib " + mib + "\\n"); if (mib >= 2048) { process.stdout.write("reached\\n"); break; } } } catch (error) { process.stdout.write("refused " + String(error && error.message) + "\\n"); }',
      { timeoutMs: 60_000 }
    );
    const peak = Math.max(0, ...[...run.stdout.matchAll(/^mib (\d+)$/gmu)].map((match) => Number(match[1])));
    expect(run.stdout).not.toContain("reached");
    expect(run.timedOut).toBe(false);
    expect(peak, run.stderr.slice(-1500)).toBeGreaterThanOrEqual(16);
    expect(peak).toBeLessThan(Math.max(baseLimits.addressSpaceBytes, baseLimits.memoryBytes) / MIB);
    expect(run.stdout.includes("refused") || run.code !== 0 || run.signal !== null).toBe(true);
  }, 90_000);

  it("pins the Docker launch to the hardened flags when Docker is the launcher", async () => {
    if (launcher.kind !== "docker") return;
    const { ORCHESTRATION_DOCKER_IMAGE } = await import("./orchestration-script-launcher-docker.js");
    expect(ORCHESTRATION_DOCKER_IMAGE).toBe(PINNED_IMAGE);
    const command = launcher.command({ nodeArgs: [], bootstrapSource: "0", limits: baseLimits });
    try {
      const args = command.args;
      const pair = (flag: string, value: string): boolean => args.some((arg, k) => (arg === flag && args[k + 1] === value) || arg === `${flag}=${value}`);
      expect(args).not.toContain("--privileged");
      expect(args.some((arg) => /docker\.sock/u.test(arg))).toBe(false);
      expect(args.some((arg) => arg === "-v" || arg === "--volume" || arg.startsWith("--volume=") || arg === "--mount" || arg.startsWith("--mount="))).toBe(false);
      expect(pair("--network", "none")).toBe(true);
      expect(pair("--user", "65534:65534")).toBe(true);
      expect(args).toContain("--read-only");
      expect(args.some((arg, k) => arg.startsWith("nproc=") && args[k - 1] === "--ulimit") || args.some((arg) => arg.startsWith("--ulimit=nproc="))).toBe(true);
      expect(args).toContain(PINNED_IMAGE);
    } finally {
      command.cleanup?.();
    }
  });

  it("C1: a script holding ', $(, a backtick and a newline runs as data through the child host", async () => {
    const { createChildProcessInterpreterHost } = await import("./orchestration-script-host.js");
    const marker = path.join(tmpdir(), `omega-c1-${randomBytes(8).toString("hex")}`);
    const script =
      `// it's $(touch ${marker}) and \`touch ${marker}\` '\n` +
      `const quote = "'";\n` +
      `const sub = "$(touch ${marker})";\n` +
      "const tick = `\\`touch " + marker + "\\``;\n" +
      `return [quote, sub, tick, "a\\nb"].join("|");\n`;
    const launches = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script, launcher: launches, host: createChildProcessInterpreterHost() });
    expect(snapshot.error ?? "").toBe("");
    expect(snapshot.status).toBe("done");
    expect(snapshot.sandbox).toBe("child-process");
    expect(snapshot.result).toBe(`'|$(touch ${marker})|\`touch ${marker}\`|a\nb`);
    expect(existsSync(marker)).toBe(false);
    expect(spawned.calls.length).toBeGreaterThan(0);
    for (const call of spawned.calls) {
      const argv = [call.file, ...call.args].join("\u0000");
      expect(argv).not.toContain(marker);
      expect(argv).not.toContain("const quote");
    }
  }, 120_000);
});
