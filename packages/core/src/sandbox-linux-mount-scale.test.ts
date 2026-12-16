import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LINUX_MOUNT_SOCKET_CENSUS_ROOTS,
  linuxMountCommand,
  planLinuxMountConfinement,
  probeLinuxMountConfinement,
  setLinuxProcNetUnixPathForTests
} from "./sandbox-linux-mount-confinement.js";
import { LocalSandbox } from "./sandbox.js";

const LINUX = process.platform === "linux";
const createdDirs: string[] = [];
const servers: Server[] = [];

async function scratch(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

/** A scratch directory directly under /tmp (not `$TMPDIR`): these tests are about /tmp itself. */
async function scratchInTmp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join("/tmp", prefix)));
  createdDirs.push(dir);
  return dir;
}

function hiddenPathsOf(sandbox: LocalSandbox): readonly string[] {
  return (sandbox.describeConfinement().shell as unknown as { mountNamespace: { hiddenPaths: string[] } }).mountNamespace.hiddenPaths;
}

async function listenSocket(socketPath: string): Promise<void> {
  const server = createNetServer((socket) => {
    socket.on("error", () => {});
    socket.end("ok");
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
}

function staleSocket(socketPath: string): void {
  spawnSync(process.execPath, [
    "-e",
    `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, "SIGKILL"))`
  ]);
}

afterEach(async () => {
  setLinuxProcNetUnixPathForTests(undefined);
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe.runIf(LINUX)("linux mount /tmp tmpfs isolation and scale", () => {
  it("allows confined commands and stays fast with 200,000 entries under /tmp while keeping only workspace and private temp dir", async () => {
    const clutterRoot = await scratch("omega-scale-200k-");
    const hostSock = path.join(clutterRoot, "host-daemon.sock");
    await listenSocket(hostSock);
    // Populate 200,000 real filesystem entries (200 dirs x 999 files + 200 dirs = 200,000 entries) inside /tmp.
    const dirCount = 200;
    const filesPerDir = 999;
    for (let d = 0; d < dirCount; d += 1) {
      const sub = path.join(clutterRoot, `d${d}`);
      mkdirSync(sub);
      for (let f = 0; f < filesPerDir; f += 1) {
        closeSync(openSync(path.join(sub, `${f}`), "w"));
      }
    }

    const workspace = await scratch("omega-scale-ws-200k-");
    await mkdir(path.join(workspace, ".git"));
    const privateTmp = await scratch("omega-tmp-priv-200k-");

    const t0 = performance.now();
    const plan = planLinuxMountConfinement({
      root: workspace,
      protectedPaths: [".git"],
      isolateTmp: true,
      preserveTmpPaths: [privateTmp],
      socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
    });
    const planMs = performance.now() - t0;

    expect(plan.socketCensusComplete).toBe(true);
    expect(plan.tmpRoot).toBe(await realpath("/tmp"));
    expect(plan.tmpKeep).toEqual([privateTmp, workspace].sort());
    expect(plan.hidden).not.toContain(hostSock);
    expect(plan.readOnly).toEqual([path.join(workspace, ".git")]);
    expect(planMs).toBeLessThan(500);

    // Run setup script simulation with stub mount/setpriv and verify tmpfs over /tmp preserves ONLY workspace + privateTmp before ro binds.
    const simDir = await scratch("omega-scale-sim-");
    const callLog = path.join(simDir, "calls.log");
    const mountinfo = path.join(simDir, "mountinfo");
    const roEntries = [...plan.readOnly, ...plan.hidden, ...(plan.socketParents ?? [])]
      .map((entry) => `36 25 0:30 / ${entry} ro,relatime - ext4 /dev/sda1 rw`)
      .join("\n");
    await writeFile(mountinfo, `${roEntries}\n`);
    const stubMount = path.join(simDir, "mount");
    await writeFile(stubMount, `#!/bin/sh\necho "mount $*" >> "${callLog}"\n`);
    await chmod(stubMount, 0o755);
    const stubSetpriv = path.join(simDir, "setpriv");
    await writeFile(stubSetpriv, `#!/bin/sh\nwhile [ "$1" != "--" ] && [ $# -gt 0 ]; do shift; done; shift; exec "$@"\n`);
    await chmod(stubSetpriv, 0o755);

      const stubStat = path.join(simDir, "stat");
    await writeFile(stubStat, '#!/bin/sh\nfor a in "$@"; do [ "$a" = "%F %t:%T" ] && exec /usr/bin/stat -L -c "%F %t:%T" -- /dev/null; done\nexec /usr/bin/stat "$@"\n');
    await chmod(stubStat, 0o755);

    const wrapped = linuxMountCommand(
      undefined,
      plan,
      { mount: stubMount, setpriv: stubSetpriv, shell: "/bin/sh", stat: stubStat },
      "/bin/echo",
      ["confined-ok"],
      { unshare: "/bin/true", mountinfo }
    );
    const rawScript = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
    const probeAt = rawScript.indexOf(process.execPath);
    const script = probeAt >= 0 ? [...rawScript.slice(0, probeAt), "/bin/true", ...rawScript.slice(probeAt + 1)] : rawScript;
    const res = spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe("confined-ok\n");

    const calls = (await readFile(callLog, "utf8")).trim().split("\n");
    expect(calls[0]).toBe("mount --make-rprivate /");
    expect(calls[1]).toBe(`mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs ${plan.tmpRoot}`);
    const bindCalls = calls.filter((c) => c.startsWith("mount --no-canonicalize --bind -- /proc/self/fd/"));
    expect(bindCalls).toHaveLength(2);
    expect(bindCalls.some((c) => c.endsWith(` ${workspace}`))).toBe(true);
    expect(bindCalls.some((c) => c.endsWith(` ${privateTmp}`))).toBe(true);
    expect(calls.some((c) => c.includes(clutterRoot))).toBe(false);
  }, 60_000);

  it("keeps planning time within 2x between 200 and 2,000 populated peer sandbox dirs under /tmp", async () => {
    const peerContainer = await scratch("omega-scale-peers-");
    const createPeers = async (from: number, to: number): Promise<void> => {
      const batch = 100;
      for (let i = from; i < to; i += batch) {
        const end = Math.min(i + batch, to);
        await Promise.all(
          Array.from({ length: end - i }, async (_, offset) => {
            const sub = path.join(peerContainer, `omega-tmp-peer-${i + offset}`);
            await mkdir(sub);
            await Promise.all([
              writeFile(path.join(sub, "f1.txt"), "x"),
              writeFile(path.join(sub, "f2.txt"), "y"),
              writeFile(path.join(sub, "f3.txt"), "z")
            ]);
          })
        );
      }
    };

    const workspace = await scratch("omega-scale-bench-ws-");
    const privateTmp = await scratch("omega-scale-bench-priv-");

    const measureAvgMs = (iterations: number): number => {
      // Warmup
      planLinuxMountConfinement({ root: workspace, isolateTmp: true, preserveTmpPaths: [privateTmp], socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS });
      const t0 = performance.now();
      for (let i = 0; i < iterations; i += 1) {
        const p = planLinuxMountConfinement({
          root: workspace,
          isolateTmp: true,
          preserveTmpPaths: [privateTmp],
          socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
        });
        expect(p.socketCensusComplete).toBe(true);
      }
      return (performance.now() - t0) / iterations;
    };

    await createPeers(0, 200);
    const avg200 = measureAvgMs(20);

    await createPeers(200, 2000);
    const avg2000 = measureAvgMs(20);

    // O(1) w.r.t. /tmp contents: 2000 vs 200 stays within 2x (plus 1ms floor against timer quantization)
    expect(avg2000).toBeLessThanOrEqual(Math.max(avg200 * 2, 5));
    expect(avg2000).toBeLessThan(20);
  }, 30_000);

  it("still reports unreadable directories under explicit custom census roots in skipped", async () => {
    if (process.getuid?.() === 0) return;
    const census = await scratch("omega-scale-unreadable-");
    const locked = path.join(census, "locked");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const workspace = await scratch("omega-scale-ws-");
      const plan = planLinuxMountConfinement({ root: workspace, socketCensusRoots: [census] });
      expect(plan.skipped.some((entry) => entry.path === locked)).toBe(true);
    } finally {
      await chmod(locked, 0o700).catch(() => {});
    }
  });

  it("keeps /tmp in the census when the plan mounts no private tmpfs: a /tmp socket, its hard link, a relative-path-bound and a stale (cross-netns) socket are hidden", async () => {
    const workspace = await scratch("omega-scale-ws-");
    const dir = await scratchInTmp("omega-scale-shared-");
    const sockPath = path.join(dir, "daemon.sock");
    await listenSocket(sockPath);
    const hardLinkPath = path.join(dir, "alias.sock");
    await link(sockPath, hardLinkPath);
    const relSockPath = path.join(dir, "rel-bound.sock");
    const prevCwd = process.cwd();
    try {
      process.chdir(dir);
      await listenSocket("./rel-bound.sock");
    } finally {
      process.chdir(prevCwd);
    }
    // No listener in this network namespace (as for a socket bound in another one): found by file type, not by /proc/net/unix.
    const staleSock = path.join(dir, "other-netns.sock");
    staleSocket(staleSock);
    // `isolateTmp` unset and `false` (what `tempDirectory: "shared"` passes) both leave the plan without a tmpRoot.
    for (const isolateTmp of [undefined, false] as const) {
      const plan = planLinuxMountConfinement({
        root: workspace,
        ...(isolateTmp === undefined ? {} : { isolateTmp }),
        socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
      });
      expect(plan.tmpRoot).toBeUndefined();
      expect(plan.socketCensusComplete).toBe(true);
      for (const sock of [sockPath, hardLinkPath, relSockPath, staleSock]) {
        expect(plan.sockets ?? [], sock).toContain(sock);
        expect(plan.hidden, sock).toContain(sock);
      }
    }
  });

  it("takes /tmp out of the census only when the plan mounts the private tmpfs over it", async () => {
    const workspace = await scratch("omega-scale-ws-");
    const dir = await scratchInTmp("omega-scale-private-");
    const sockPath = path.join(dir, "daemon.sock");
    await listenSocket(sockPath);
    const plan = planLinuxMountConfinement({ root: workspace, isolateTmp: true, socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS });
    expect(plan.tmpRoot).toBe(await realpath("/tmp"));
    expect(plan.socketCensusComplete).toBe(true);
    expect(plan.sockets ?? []).not.toContain(sockPath);
    expect(plan.hidden).not.toContain(sockPath);
  });

  it('LocalSandbox plans a host /tmp socket hidden under tempDirectory: "shared" and leaves it to the private tmpfs by default', async () => {
    const dir = await scratchInTmp("omega-scale-wiring-");
    const sockPath = path.join(dir, "daemon.sock");
    await listenSocket(sockPath);
    const shared = new LocalSandbox({ mode: "local", root: await scratch("omega-scale-ws-shared-"), confineShell: "auto", tempDirectory: "shared" });
    const isolated = new LocalSandbox({ mode: "local", root: await scratch("omega-scale-ws-private-"), confineShell: "auto" });
    try {
      expect(hiddenPathsOf(shared)).toContain(sockPath);
      expect(hiddenPathsOf(isolated)).not.toContain(sockPath);
    } finally {
      await shared.dispose();
      await isolated.dispose();
    }
  });

  const liveMount = probeLinuxMountConfinement().ok === true;
  it.skipIf(!liveMount)("live: host and cross-netns /tmp sockets and sibling temp dirs stay unreachable inside the isolated /tmp tmpfs", async () => {
    const peerTmp = await scratch("omega-scale-live-peer-");
    const hostSock = path.join(peerTmp, "host.sock");
    const staleOtherNsSock = path.join(peerTmp, "other-netns.sock");
    await listenSocket(hostSock);
    staleSocket(staleOtherNsSock);
    const peerSecret = path.join(peerTmp, "secret.txt");
    await writeFile(peerSecret, "top-secret");

    const ws = await scratch("omega-scale-live-ws-");
    const sandbox = new LocalSandbox({ mode: "local", root: ws, confineShell: "auto", network: "none" });
    try {
      const probeScript = [
        'const fs = require("node:fs");',
        'const net = require("node:net");',
        'const [hostSock, staleSock, peerSecret, ws] = process.argv.slice(1);',
        'const check = (p) => new Promise((resolve) => { const s = net.connect(p); s.on("connect", () => { s.destroy(); resolve("CONNECTED"); }); s.on("error", (e) => resolve(e.code)); });',
        '(async () => {',
        '  const c1 = await check(hostSock);',
        '  const c2 = await check(staleSock);',
        '  const peerExists = fs.existsSync(peerSecret);',
        '  const wsWritable = (() => { fs.writeFileSync(ws + "/ok", "yes"); return true; })();',
        '  fs.writeFileSync("/tmp/isolated-probe", "1");',
        '  console.log(JSON.stringify({ c1, c2, peerExists, wsWritable, tmpWritten: fs.existsSync("/tmp/isolated-probe") }));',
        '})();'
      ].join("\n");
      const out = await sandbox.run({ command: process.execPath, args: ["-e", probeScript, hostSock, staleOtherNsSock, peerSecret, ws] });
      expect(out.exitCode, out.stderr).toBe(0);
      const parsed = JSON.parse(out.stdout.trim()) as { c1: string; c2: string; peerExists: boolean; wsWritable: boolean; tmpWritten: boolean };
      expect(parsed.c1).toBe("ENOENT");
      expect(parsed.c2).toBe("ENOENT");
      expect(parsed.peerExists).toBe(false);
      expect(parsed.wsWritable).toBe(true);
      expect(parsed.tmpWritten).toBe(true);
    } finally {
      await sandbox.dispose();
    }
  });

  it.skipIf(!liveMount)('live: under tempDirectory: "shared" a host /tmp socket is /dev/null\'s character device inside and connect() to it fails', async () => {
    const dir = await scratchInTmp("omega-scale-live-shared-");
    const hostSock = path.join(dir, "host.sock");
    await listenSocket(hostSock);
    const ws = await scratch("omega-scale-live-ws-shared-");
    const sandbox = new LocalSandbox({ mode: "local", root: ws, confineShell: "auto", network: "none", tempDirectory: "shared" });
    try {
      const nul = spawnSync("/usr/bin/stat", ["-L", "-c", "%F %t:%T", "/dev/null"], { encoding: "utf8" }).stdout.trim();
      const kind = await sandbox.run({ command: "/usr/bin/stat", args: ["-c", "%F %t:%T", hostSock] });
      expect(kind.exitCode, kind.stderr).toBe(0);
      expect(kind.stdout.trim()).toBe(nul);
      const probe = 'const s = require("node:net").connect(process.argv[1]); s.on("connect", () => { console.log("CONNECTED"); s.destroy(); }); s.on("error", (e) => console.log("BLOCKED " + e.code));';
      const out = await sandbox.run({ command: process.execPath, args: ["-e", probe, hostSock] });
      expect(out.exitCode, out.stderr).toBe(0);
      expect(out.stdout.trim()).toMatch(/^BLOCKED /u);
    } finally {
      await sandbox.dispose();
    }
  });
});
