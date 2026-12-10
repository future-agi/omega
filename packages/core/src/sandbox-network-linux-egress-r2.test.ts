import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox, SandboxEgressProxy, parseSandboxEgressAllowlist, type LocalSandboxPolicy } from "./index.js";
import * as confinement from "./sandbox-network-confinement.js";
import { linuxWrapperEnvironment } from "./sandbox-linux-mount-confinement.js";

/**
 * fi-security #9144 r2 (F1 P1, F4, F6): the proxy must be reachable only by the command it serves, a command leaves nothing
 * running, and the command runs without the namespace's capabilities. The namespace is simulated by a stand-in `unshare`
 * that runs the rest, so these hold on any host; the live namespace is `sandbox-network-linux-egress.test.ts`.
 */
const LINUX = process.platform === "linux";
const UNSHARE_ARGS = ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"] as const;

let server: Server;
let port = 0;
const created: string[] = [];
const sandboxes: LocalSandbox[] = [];
const proxies: SandboxEgressProxy[] = [];

beforeAll(async () => {
  server = createServer((_request, response) => response.end("reached-host-loopback\n"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
afterEach(async () => {
  (confinement as { setSandboxEgressNamespaceProbeForTests?: (probe: unknown) => void }).setSandboxEgressNamespaceProbeForTests?.(undefined);
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const proxy of proxies.splice(0)) await proxy.close();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function scratch(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(directory);
  return directory;
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const free = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return free;
}

/** A stand-in `setpriv` that logs its arguments (one per line) to `log`, drops the options and runs the program. */
async function stubSetpriv(log: string): Promise<string> {
  const bin = await scratch("omega-fake-setpriv-");
  const fake = path.join(bin, "setpriv");
  await writeFile(fake, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\nwhile [ "\${1#--}" != "$1" ]; do shift; done\nexec "$@"\n`);
  await chmod(fake, 0o755);
  return fake;
}

async function linuxEgress(policy: Partial<LocalSandboxPolicy>, setprivLog?: string): Promise<LocalSandbox> {
  const bin = await scratch("omega-fake-unshare-");
  const fake = path.join(bin, "unshare");
  await writeFile(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
  await chmod(fake, 0o755);
  const setProbe = (confinement as { setSandboxEgressNamespaceProbeForTests?: (probe: unknown) => void }).setSandboxEgressNamespaceProbeForTests;
  setProbe!({
    ok: true, executable: fake, args: UNSHARE_ARGS, ip: "/bin/true", port: await freePort(),
    setpriv: await stubSetpriv(setprivLog ?? path.join(await scratch("omega-setpriv-log-"), "log"))
  });
  const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-linux-egress-r2-"), ...policy });
  sandboxes.push(sandbox);
  return sandbox;
}

/** Scans the temp directory for every `omega-egress-*` directory, tries each `proxy.sock` as a client, and prints what it got. */
const SCAN_FOR_PROXY_SOCKETS = `
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const found = [];
for (const dir of fs.readdirSync(os.tmpdir())) {
  if (!dir.startsWith('omega-egress-')) continue;
  const candidate = path.join(os.tmpdir(), dir, 'proxy.sock');
  if (fs.existsSync(candidate)) found.push(candidate);
}
if (found.length === 0) { process.stdout.write('no-socket-to-name'); process.exit(0); }
let pending = found.length; const results = [];
for (const candidate of found) {
  const socket = net.connect(candidate);
  socket.on('connect', () => socket.write('CONNECT 127.0.0.1:${"$"}{TARGET}'.replace('${"$"}{TARGET}', process.argv[1]) + ' HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n'));
  socket.on('data', (data) => { results.push(String(data).split('\\r\\n')[0]); socket.destroy(); });
  socket.on('error', (error) => { results.push('ERR ' + error.code); });
  socket.on('close', () => { if (--pending === 0) process.stdout.write('found:' + results.join('|')); });
}
`;

describe.runIf(LINUX)("F1: the proxy socket cannot be named or opened by a command", () => {
  it("leaves no omega-egress-*/proxy.sock on the filesystem while an egress command runs", async () => {
    const sandbox = await linuxEgress({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    const result = await sandbox.run({ command: process.execPath, args: ["-e", SCAN_FOR_PROXY_SOCKETS, String(port)] });
    expect(result.stdout).toBe("no-socket-to-name");
  });

  it("gives a concurrent sandbox A no egress through sandbox B's allowlist", async () => {
    const b = await linuxEgress({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    const a = await linuxEgress({ network: "egress", egressAllowlist: ["10.255.255.1/32"] });
    const holdB = b.run({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 2500)"] });
    await new Promise((resolve) => setTimeout(resolve, 700));
    const result = await a.run({ command: process.execPath, args: ["-e", SCAN_FOR_PROXY_SOCKETS, String(port)] });
    await holdB;
    expect(result.stdout).not.toContain("200");
    expect(result.stdout).toBe("no-socket-to-name");
  });
});

describe("the egress channel (the bridge run here in the host's own namespace, with the proxy on its inherited fd 3)", () => {
  it("serves 127.0.0.1:<port>, forwards over the channel to the sandbox's proxy, which admits only the allowlist", async () => {
    const source = (confinement as { LINUX_EGRESS_BRIDGE_SOURCE?: string }).LINUX_EGRESS_BRIDGE_SOURCE;
    const run = async (allowlist: string[]): Promise<string> => {
      const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(allowlist), { allowedPorts: [80, 443, port] });
      proxies.push(proxy);
      const bridgePort = await freePort();
      const log = path.join(await scratch("omega-chan-"), "setpriv.log");
      const child = spawn(process.execPath, ["-e", source!, "--", String(bridgePort), await stubSetpriv(log), process.execPath, "-e",
        "const p = new URL(process.env.HTTP_PROXY); const r = require('http').request({ host: p.hostname, port: p.port, path: process.argv[1], headers: { host: new URL(process.argv[1]).host } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => process.stdout.write(res.statusCode + ' ' + b.trim())); }); r.on('error', (e) => process.stdout.write('ERR ' + e.code)); r.end();",
        `http://127.0.0.1:${port}/`
      ], { env: linuxWrapperEnvironment({ PATH: process.env.PATH ?? "/usr/bin:/bin", HTTP_PROXY: `http://127.0.0.1:${bridgePort}` }), stdio: ["ignore", "pipe", "pipe", "pipe"] });
      (proxy as unknown as { serveChannel: (stream: unknown) => void }).serveChannel(child.stdio[3]);
      let out = "";
      child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      expect(await new Promise<number | null>((resolve) => child.on("close", resolve))).toBe(0);
      return out;
    };
    expect(await run(["127.0.0.1/32"])).toBe("200 reached-host-loopback");
    expect(await run(["10.255.255.1/32"])).toBe("403 egress refused by the Omega sandbox: 127.0.0.1 is not in egressAllowlist");
  });

  it("does not hand the command the channel: fd 3 is closed in the command", async () => {
    const source = (confinement as { LINUX_EGRESS_BRIDGE_SOURCE?: string }).LINUX_EGRESS_BRIDGE_SOURCE;
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1/32"]));
    proxies.push(proxy);
    const log = path.join(await scratch("omega-chan-"), "setpriv.log");
    const child = spawn(process.execPath, ["-e", source!, "--", String(await freePort()), await stubSetpriv(log), process.execPath, "-e",
      "const fs = require('fs'); let socket = false; try { socket = fs.fstatSync(3).isSocket(); } catch {} process.stdout.write(socket ? 'fd3-open' : 'fd3-closed')"
    ], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
    (proxy as unknown as { serveChannel: (stream: unknown) => void }).serveChannel(child.stdio[3]);
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(out).toBe("fd3-closed");
  });
});

describe.runIf(LINUX)("F6: the command runs without the namespace's capabilities", () => {
  it("runs the command under setpriv dropping the inheritable and bounding capability sets", async () => {
    const log = path.join(await scratch("omega-setpriv-log-"), "log");
    const sandbox = await linuxEgress({ network: "egress", egressAllowlist: ["127.0.0.1/32"] }, log);
    const result = await sandbox.run({ command: process.execPath, args: ["-e", "process.stdout.write('ran')"] });
    expect(result.stdout).toBe("ran");
    const args = (await readFile(log, "utf8")).split("\n");
    expect(args).toContain("--inh-caps=-all");
    expect(args).toContain("--bounding-set=-all");
  });

  it("probes with a PID namespace, so nothing outlives the command (the live proof is the namespace test)", () => {
    const plan = confinement.resolveSandboxNetworkConfinement({ network: "none", platform: "linux" });
    if (plan.enforcement === "enforced") expect(plan.namespaceCommand?.args).toEqual(expect.arrayContaining(["--pid", "--fork", "--kill-child"]));
    expect(confinement.probeSandboxEgressNamespace().ok === true ? "ok" : "unavailable").toMatch(/^(ok|unavailable)$/u);
    const source = String(confinement.LINUX_EGRESS_BRIDGE_SOURCE);
    expect(source).toContain("setpriv");
  });
});

describe.runIf(LINUX)("F4: nothing outlives the command", () => {
  it("kills a backgrounded child when the command returns", async () => {
    const sandbox = await linuxEgress({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"] });
    const pid = Number(result.stdout.trim());
    expect(Number.isInteger(pid) && pid > 1).toBe(true);
    const alive = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try { process.kill(pid, 0); } catch { return false; }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return true;
    };
    const stillThere = await alive();
    if (stillThere) process.kill(pid, "SIGKILL");
    expect(stillThere).toBe(false);
  });
});

const realProbe = LINUX ? confinement.probeSandboxEgressNamespace() : undefined;

/** Runs only where unprivileged user namespaces are allowed (on Ubuntu 24.04: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`). */
describe.runIf(realProbe?.ok === true)("live network namespace: F1, F4, F6 and the network-off probe", () => {
  const live = async (policy: Partial<LocalSandboxPolicy>): Promise<LocalSandbox> => {
    const sandbox = new LocalSandbox({ mode: "local", root: await scratch("omega-live-r2-"), ...policy });
    sandboxes.push(sandbox);
    return sandbox;
  };
  const proxiedGet = (url: string): string[] => [
    "-e",
    "const p = new URL(process.env.HTTP_PROXY); const r = require('http').request({ host: p.hostname, port: p.port, path: process.argv[1], headers: { host: new URL(process.argv[1]).host } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => process.stdout.write(res.statusCode + ' ' + b.trim())); }); r.on('error', (e) => process.stdout.write('ERR ' + e.code)); r.end();",
    url
  ];

  it("F1: sandbox A, even with network none, finds no proxy socket of sandbox B and gets no egress through B's allowlist", async () => {
    const b = await live({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    const holdB = b.run({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 2500)"] });
    await new Promise((resolve) => setTimeout(resolve, 700));
    for (const policy of [{ network: "none" }, { network: "egress", egressAllowlist: ["10.255.255.1/32"] }] as const) {
      const a = await live(policy);
      expect((await a.run({ command: process.execPath, args: ["-e", SCAN_FOR_PROXY_SOCKETS, String(port)] })).stdout).toBe("no-socket-to-name");
    }
    await holdB;
  });

  it("F4: a backgrounded child is gone when the command returns (PID namespace)", async () => {
    const sandbox = await live({ network: "none" });
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", "sleep 60 >/dev/null 2>&1 & echo started"] });
    expect(result.stdout.trim()).toBe("started");
    // -x: the whole command line is `sleep 60`, so the `sh -c` that runs pgrep (whose own line names it) is not counted.
    const leftover = spawn("/bin/sh", ["-c", "pgrep -c -x -f 'sleep 60'"]);
    let out = "";
    leftover.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    await new Promise((resolve) => leftover.on("close", resolve));
    expect(Number(out.trim())).toBe(0);
  });

  it("F6: the command holds no capability in the namespace", async () => {
    const sandbox = await live({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", "grep -E '^Cap(Inh|Prm|Eff|Bnd)' /proc/self/status"] });
    for (const line of result.stdout.trim().split("\n")) expect(line).toMatch(/:\s0+$/u);
  });

  it("with network none a command reaches neither 1.1.1.1:443 nor a host 127.0.0.1 listener; an allowlisted address is reached through the proxy", async () => {
    const none = await live({ network: "none" });
    const probe = (host: string, hostPort: number): string[] => ["-e", `require('net').connect({ host: '${host}', port: ${hostPort}, timeout: 3000 }).on('connect', () => { process.stdout.write('CONNECTED'); process.exit(0); }).on('error', (e) => { process.stdout.write('BLOCKED ' + e.code); process.exit(0); }).on('timeout', () => { process.stdout.write('BLOCKED timeout'); process.exit(0); })`];
    expect((await none.run({ command: process.execPath, args: probe("1.1.1.1", 443) })).stdout).toMatch(/^BLOCKED /u);
    expect((await none.run({ command: process.execPath, args: probe("127.0.0.1", port) })).stdout).toMatch(/^BLOCKED /u);
    const egress = await live({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    expect((await egress.run({ command: process.execPath, args: proxiedGet(`http://127.0.0.1:${port}/`) })).stdout).toBe("200 reached-host-loopback");
  });
});
