import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox, SandboxEgressProxy, type LocalSandboxPolicy } from "./index.js";
import * as confinement from "./sandbox-network-confinement.js";
import { resolveSandboxNetworkConfinement, type SandboxNetworkConfinement } from "./sandbox-network-confinement.js";

/**
 * Known issue (help/known-issues.md, "A local sandbox cannot hold every network setting on every host"): on Linux a local
 * sandbox refused `network: "egress"` for every command, because nothing brought the allowlisting proxy into the
 * command's own network namespace. Now `egress` on Linux runs the command in a new network namespace whose loopback a
 * bridge brings up and serves, forwarding to the sandbox's proxy over an inherited descriptor (no socket path); a host that cannot make the
 * namespace still refuses, with the measured sysctl in the fix.
 */
const LINUX = process.platform === "linux";
const UNSHARE = { executable: "/usr/bin/unshare", args: ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"] as readonly string[] };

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

/** A client that honours HTTP_PROXY, as curl, pip and git do: an absolute-URI request to the proxy. */
const proxiedGetArgs = (url: string): string[] => [
  "-e",
  "const p = new URL(process.env.HTTP_PROXY); const r = require('http').request({ host: p.hostname, port: p.port, path: process.argv[1], headers: { host: new URL(process.argv[1]).host } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => process.stdout.write(res.statusCode + ' ' + b.trim())); }); r.on('error', (e) => process.stdout.write('ERR ' + e.code)); r.end();",
  url
];

describe("resolveSandboxNetworkConfinement: egress on Linux", () => {
  it("is enforced by a network namespace with the proxy bridged in, when the namespace probe passes", () => {
    const plan = resolveSandboxNetworkConfinement({
      network: "egress", egressAllowlist: ["api.example.com"], platform: "linux",
      probeEgressNamespace: () => ({ ok: true, ...UNSHARE, ip: "/usr/sbin/ip", setpriv: "/usr/bin/setpriv" })
    } as never);
    expect(plan).toMatchObject({
      requested: "egress", mechanism: "linux-network-namespace", enforcement: "enforced", egressAllowlist: ["api.example.com"],
      namespaceCommand: UNSHARE, egressBridge: { ip: "/usr/sbin/ip", setpriv: "/usr/bin/setpriv", port: 3128 }
    });
    expect(plan.reason).toBeUndefined();
    expect(plan.fix).toBeUndefined();
    expect(confinement.describeSandboxNetwork(plan).summary).toBe(
      "network: egress to api.example.com only, through a proxy on 127.0.0.1 inside the command's own network namespace, enforced by linux-network-namespace"
    );
  });

  it("is refused where user namespaces are restricted, and the fix names the measured sysctl", () => {
    const plan = resolveSandboxNetworkConfinement({
      network: "egress", egressAllowlist: ["api.example.com"], platform: "linux",
      probeEgressNamespace: () => ({ ok: false, reason: "uid map denied", restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" } })
    } as never);
    expect(plan).toMatchObject({ enforcement: "refused", mechanism: "none", reason: "uid map denied" });
    expect(plan.fix).toMatch(/^use a remote sandbox with an egressAllowlist, or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0, /u);
    expect(plan.fix).toMatch(/a local sandbox holds "egress" on macOS, and on Linux where unprivileged user namespaces are allowed$/u);
  });

  it("is refused without iproute2's ip, and the fix says to install it", () => {
    const plan = resolveSandboxNetworkConfinement({
      network: "egress", egressAllowlist: ["api.example.com"], platform: "linux",
      probeEgressNamespace: () => ({ ok: false, reason: "no ip executable", missingIp: true })
    } as never);
    expect(plan.enforcement).toBe("refused");
    expect(plan.fix).toMatch(/^install iproute2, which provides ip, /u);
  });

  it("leaves none on Linux as it was", () => {
    const plan = resolveSandboxNetworkConfinement({ network: "none", platform: "linux", probeNamespace: () => ({ ok: true, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }) });
    expect(plan).toMatchObject({ mechanism: "linux-network-namespace", enforcement: "enforced" });
    expect((plan as SandboxNetworkConfinement & { egressBridge?: unknown }).egressBridge).toBeUndefined();
  });
});

describe.runIf(LINUX)("LocalSandbox network egress on Linux (namespace simulated: a stand-in unshare that runs the rest)", () => {
  async function linuxEgress(policy: Partial<LocalSandboxPolicy>): Promise<LocalSandbox> {
    const bin = await scratch("omega-fake-unshare-");
    const fake = path.join(bin, "unshare");
    await writeFile(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    await chmod(fake, 0o755);
    const setProbe = (confinement as { setSandboxEgressNamespaceProbeForTests?: (probe: unknown) => void }).setSandboxEgressNamespaceProbeForTests;
    expect(typeof setProbe).toBe("function");
    const setprivStub = path.join(bin, "setpriv");
    await writeFile(setprivStub, '#!/bin/sh\nwhile [ "${1#--}" != "$1" ]; do shift; done\nexec "$@"\n');
    await chmod(setprivStub, 0o755);
    setProbe!({ ok: true, executable: fake, args: UNSHARE.args, ip: "/bin/true", setpriv: setprivStub, port: await freePort() });
    const root = await scratch("omega-linux-egress-");
    const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
    sandboxes.push(sandbox);
    return sandbox;
  }

  it("runs a proxied request to an allowed host, refuses one to another, and reports the plan", async () => {
    const allowed = await linuxEgress({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    expect(allowed.describeConfinement().network).toMatchObject({ requested: "egress", mechanism: "linux-network-namespace", enforcement: "enforced" });
    expect((await allowed.run({ command: process.execPath, args: proxiedGetArgs(`http://127.0.0.1:${port}/`) })).stdout).toBe("200 reached-host-loopback");
    const refused = await linuxEgress({ network: "egress", egressAllowlist: ["10.255.255.1/32"] });
    expect((await refused.run({ command: process.execPath, args: proxiedGetArgs(`http://127.0.0.1:${port}/`) })).stdout)
      .toBe("403 egress refused by the Omega sandbox: 127.0.0.1 is not in egressAllowlist");
  });
});

const realProbe = LINUX ? (confinement as { probeSandboxEgressNamespace?: () => { ok: boolean } }).probeSandboxEgressNamespace?.() : undefined;

describe.runIf(realProbe?.ok === true)("LocalSandbox network egress on Linux (a real network namespace)", () => {
  it("reaches an allowed host only through the proxy; a client that ignores the proxy reaches nothing", async () => {
    const root = await scratch("omega-linux-egress-live-");
    const sandbox = new LocalSandbox({ mode: "local", root, network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    sandboxes.push(sandbox);
    expect((await sandbox.run({ command: process.execPath, args: proxiedGetArgs(`http://127.0.0.1:${port}/`) })).stdout).toBe("200 reached-host-loopback");
    const direct = await sandbox.run({
      command: process.execPath,
      args: ["-e", `fetch('http://127.0.0.1:${port}/').then(r => r.text()).then(t => process.stdout.write(t.trim()), e => process.stdout.write('BLOCKED ' + (e.cause?.code ?? e.message)))`]
    });
    expect(direct.stdout).toMatch(/^BLOCKED /u);
  });
});
