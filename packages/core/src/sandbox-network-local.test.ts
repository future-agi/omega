import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  SandboxEgressProxy,
  createSandbox,
  parseSandboxEgressAllowlist,
  resolveSandboxNetworkConfinement,
  validateAgentSpec,
  type LocalSandboxPolicy
} from "./index.js";

// Audit L05-F01 (probe p01): a local sandbox ignored `network`. {network:"none"}, {network:"egress",
// egressAllowlist:[...]} and none with confineShell:"auto" all passed validation and let a command reach an
// HTTP server on the host's loopback ("reached-host-loopback"), and describeConfinement() had no network
// line. Now none is enforced by the kernel (macOS seatbelt; a network namespace on Linux) or every command is
// refused, egress goes through an allowlisting proxy, and the report has a `network` line.

const SEATBELT = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
let server: Server;
let port = 0;
const created: string[] = [];
const sandboxes: LocalSandbox[] = [];

beforeAll(async () => {
  server = createServer((_request, response) => response.end("reached-host-loopback\n"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function local(policy: Partial<LocalSandboxPolicy>): Promise<LocalSandbox> {
  return (await localWithRoot(policy)).sandbox;
}

async function localWithRoot(policy: Partial<LocalSandboxPolicy>): Promise<{ sandbox: LocalSandbox; root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-f01-"));
  created.push(root);
  const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
  sandboxes.push(sandbox);
  return { sandbox, root };
}

/** Node's fetch ignores the proxy variables: it reaches the server directly or not at all. */
const directFetch = () => ({
  command: process.execPath,
  args: ["-e", `fetch('http://127.0.0.1:${port}/').then(r => r.text()).then(t => process.stdout.write(t.trim()), e => process.stdout.write('BLOCKED ' + (e.cause?.code ?? e.message)))`]
});

/** A client that honours HTTP_PROXY, as curl, pip and git do: an absolute-URI request to the proxy. */
const proxiedGet = (url: string) => ({
  command: process.execPath,
  args: [
    "-e",
    "const p = new URL(process.env.HTTP_PROXY); const r = require('http').request({ host: p.hostname, port: p.port, path: process.argv[1], headers: { host: new URL(process.argv[1]).host } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => process.stdout.write(res.statusCode + ' ' + b.trim())); }); r.on('error', (e) => process.stdout.write('ERR ' + e.code)); r.end();",
    url
  ]
});

/**
 * A command that tries to listen on 127.0.0.1 and on a Unix socket in its workspace (argv[1]) and serves a secret to
 * whatever connects. Each address it listens on is appended to `listening.txt` there, so this process can connect to
 * it while the command runs; stdout says, per endpoint, `listening` or the error code.
 */
const listener = (root: string) => ({
  command: process.execPath,
  args: [
    "-e",
    [
      "const net = require('net'); const fs = require('fs'); const path = require('path'); const root = process.argv[1];",
      "const attempt = (label, target) => new Promise((done) => {",
      "  const server = net.createServer((socket) => socket.end('secret-from-sandbox'));",
      "  server.on('error', (error) => done(label + ' ' + error.code));",
      "  server.listen(target, () => { fs.appendFileSync(path.join(root, 'listening.txt'), JSON.stringify(server.address()) + '\\n'); setTimeout(() => server.close(), 3000); done(label + ' listening'); });",
      "});",
      "Promise.all([attempt('tcp', { host: '127.0.0.1', port: 0 }), attempt('unix', path.join(root, 'l.sock'))]).then((lines) => process.stdout.write(lines.join('\\n')));"
    ].join("\n"),
    root
  ]
});

/** Connects to every address the listener records while `run` is pending; what each connection received. */
async function connectWhileRunning(root: string, run: Promise<unknown>): Promise<string[]> {
  let finished = false;
  run.then(() => { finished = true; }, () => { finished = true; });
  const seen = new Set<string>();
  const received: string[] = [];
  const file = path.join(root, "listening.txt");
  while (!finished) {
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    for (const line of lines.filter((entry) => !seen.has(entry))) {
      seen.add(line);
      const address = JSON.parse(line) as string | { port: number };
      received.push(await new Promise<string>((resolve) => {
        let data = "";
        const socket = typeof address === "string" ? connect(address) : connect(address.port, "127.0.0.1");
        socket.on("data", (chunk) => { data += String(chunk); });
        socket.on("end", () => resolve(data));
        socket.on("error", (error: NodeJS.ErrnoException) => resolve(`connect failed: ${error.code}`));
      }));
    }
    await sleep(20);
  }
  return received;
}

describe("LocalSandbox network on this host", () => {
  it("full (the default) reaches the network, and the report says so", async () => {
    const sandbox = await local({});
    expect((await sandbox.run(directFetch())).stdout).toBe("reached-host-loopback");
    expect(sandbox.describeConfinement().network).toMatchObject({ requested: "full", enforcement: "unrestricted" });
  });

  for (const policy of [{ network: "none" as const }, { network: "none" as const, confineShell: "auto" as const }]) {
    it(`never lets ${JSON.stringify(policy)} reach the host's loopback server`, async () => {
      const sandbox = await local(policy);
      const outcome = await sandbox.run(directFetch()).then(
        (result) => result.stdout,
        (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`
      );
      // Enforced (the kernel blocks the connection), or refused before the command starts; never reached.
      expect(outcome).toMatch(/^BLOCKED |^refused: Sandbox network 'none' cannot be enforced for a local command on this host/);
      const report = sandbox.describeConfinement().network;
      expect(report?.enforcement).toBe(outcome.startsWith("refused") ? "refused" : "enforced");
      expect(sandbox.describeConfinement().summary).toContain(outcome.startsWith("refused") ? "network: none cannot be enforced here" : "network: none, enforced by");
    });
  }

  it("keeps the file tools working when the host refuses the network setting", async () => {
    const sandbox = await local({ network: "none" });
    await sandbox.writeFile("note.txt", "hello");
    expect(await sandbox.readFile("note.txt")).toBe("hello");
  });
});

describe("LocalSandbox network on a host with no mechanism", () => {
  // The plan is resolved when the sandbox is built, so a sandbox built while the process reports a
  // platform with no mechanism (Windows) keeps that plan after the platform is restored.
  async function builtOn(platform: NodeJS.Platform, policy: Partial<LocalSandboxPolicy>): Promise<LocalSandbox> {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: platform });
    try {
      return await local(policy);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  }

  it("refuses every command before it starts, and says why, instead of running it with the network", async () => {
    const sandbox = await builtOn("win32", { network: "none" });
    await expect(sandbox.run(directFetch())).rejects.toThrow(
      "Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: no network confinement mechanism on platform \"win32\""
    );
    expect((await sandbox.inspectCommand(directFetch())).refusal).toMatch(/^Sandbox network 'none' cannot be enforced/);
    expect(sandbox.describeConfinement().network).toMatchObject({ requested: "none", mechanism: "none", enforcement: "refused" });
    await sandbox.writeFile("note.txt", "hello");
    expect(await sandbox.readFile("note.txt")).toBe("hello");
  });
});

describe.runIf(SEATBELT)("LocalSandbox network none (macOS)", () => {
  it("refuses a connection to a Unix socket on the filesystem too", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-f01-sock-"));
    created.push(directory);
    const socketPath = path.join(directory, "s");
    const unixServer = createNetServer((socket) => socket.end("reached-unix-socket"));
    await new Promise<void>((resolve) => unixServer.listen(socketPath, resolve));
    try {
      const sandbox = await local({ network: "none" });
      const result = await sandbox.run({
        command: process.execPath,
        args: ["-e", "require('net').connect(process.argv[1]).on('data', (d) => process.stdout.write(String(d))).on('error', (e) => process.stdout.write('BLOCKED ' + e.code))", socketPath]
      });
      expect(result.stdout).toMatch(/^BLOCKED /);
    } finally {
      await new Promise<void>((resolve) => unixServer.close(() => resolve()));
    }
  });
});

describe.runIf(SEATBELT)("LocalSandbox network none and egress refuse a listen (macOS)", () => {
  // Verify finding HIGH-1 (R1-CORE-SANDBOX-RECONCILE): with only (deny network-outbound), a command listened on
  // 127.0.0.1 and on a Unix socket, and this process connected and read what it served. (deny network-inbound)
  // makes the listen fail, so nothing can connect to the command.
  for (const policy of [
    { network: "none" as const },
    { network: "none" as const, confineShell: "auto" as const },
    { network: "egress" as const, egressAllowlist: ["127.0.0.1/32"] }
  ]) {
    it(`refuses ${JSON.stringify(policy)} a listen on loopback and on a Unix socket, so nothing reaches the command`, async () => {
      const { sandbox, root } = await localWithRoot(policy);
      const run = sandbox.run(listener(root));
      const received = await connectWhileRunning(root, run);
      const result = await run;
      expect(received).toEqual([]);
      expect(result.stdout).toBe("tcp EPERM\nunix EPERM");
      expect(sandbox.describeConfinement().network).toMatchObject({ requested: policy.network, enforcement: "enforced", mechanism: "macos-seatbelt" });
    }, 20_000);
  }
});

describe.runIf(SEATBELT)("LocalSandbox network egress (macOS)", () => {
  it("sends an allowlisted host through the proxy, and refuses one that is not", async () => {
    const allowed = await local({ network: "egress", egressAllowlist: ["127.0.0.1/32"], egressAllowedPorts: [80, 443, port] });
    expect((await allowed.run(proxiedGet(`http://127.0.0.1:${port}/`))).stdout).toBe("200 reached-host-loopback");
    expect(allowed.describeConfinement().network).toMatchObject({ requested: "egress", enforcement: "enforced", mechanism: "macos-seatbelt" });
    expect(allowed.describeConfinement().network!.proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const refused = await local({ network: "egress", egressAllowlist: ["10.255.255.1/32"], egressAllowedPorts: [80, 443, port] });
    expect((await refused.run(proxiedGet(`http://127.0.0.1:${port}/`))).stdout).toBe("403 egress refused by the Omega sandbox: 127.0.0.1 is not in egressAllowlist");
  });

  it("refuses a program that ignores the proxy variables, whatever the allowlist", async () => {
    const sandbox = await local({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    expect((await sandbox.run(directFetch())).stdout).toMatch(/^BLOCKED /);
  });

  it("closes the proxy on dispose", async () => {
    const sandbox = await local({ network: "egress", egressAllowlist: ["127.0.0.1/32"] });
    await sandbox.run({ command: "true" });
    const proxy = new URL(sandbox.describeConfinement().network!.proxy!);
    await sandbox.dispose();
    const reachable = await new Promise<boolean>((resolve) => {
      const socket = connect(Number(proxy.port), "127.0.0.1", () => { socket.destroy(); resolve(true); });
      socket.on("error", () => resolve(false));
    });
    expect(reachable).toBe(false);
  });
});

describe("resolveSandboxNetworkConfinement", () => {
  it("uses seatbelt on macOS, a network namespace on Linux when the probe passes, and refuses otherwise", () => {
    const darwin = resolveSandboxNetworkConfinement({ network: "none", platform: "darwin", hasExecutable: () => true });
    expect(darwin).toMatchObject({ mechanism: "macos-seatbelt", enforcement: "enforced" });
    const linux = resolveSandboxNetworkConfinement({
      network: "none", platform: "linux",
      probeNamespace: () => ({ ok: true, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] })
    });
    expect(linux).toMatchObject({ mechanism: "linux-network-namespace", enforcement: "enforced" });
    const restricted = resolveSandboxNetworkConfinement({ network: "none", platform: "linux", probeNamespace: () => ({ ok: false, reason: "uid map denied" }) });
    expect(restricted).toMatchObject({ enforcement: "refused", reason: "uid map denied" });
    expect(resolveSandboxNetworkConfinement({ network: "egress", egressAllowlist: ["example.com"], platform: "linux", probeEgressNamespace: () => ({ ok: false, reason: "uid map denied" }) }).enforcement).toBe("refused");
    expect(resolveSandboxNetworkConfinement({ network: "none", platform: "win32" }).enforcement).toBe("refused");
  });

  it("throws for egress without an allowlist, and for an entry that is no host, address or block", () => {
    expect(() => resolveSandboxNetworkConfinement({ network: "egress", platform: "darwin" })).toThrow(/needs a non-empty egressAllowlist/);
    expect(() => resolveSandboxNetworkConfinement({ network: "egress", egressAllowlist: ["http://x"], platform: "darwin" })).toThrow(/is not a host name/);
  });

  it("is reported by schema validation for a local spec too", () => {
    const issues = validateAgentSpec({ id: "a", name: "a", instructions: "x", model: "openai:gpt-4o-mini", sandbox: { mode: "local", network: "egress" } }).issues;
    expect(issues.map((issue) => issue.path)).toContain("$.sandbox.egressAllowlist");
    expect(() => createSandbox({ mode: "local", network: "egress" })).toThrow(/needs a non-empty egressAllowlist/);
  });
});

describe("SandboxEgressProxy", () => {
  async function through(allowlist: string[], target: string, resolve: (host: string) => Promise<string[]>): Promise<string> {
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(allowlist), { resolve, allowedPorts: [80, 443, port] });
    const proxyPort = await proxy.start();
    try {
      return await new Promise<string>((done) => {
        const outgoing = request({ host: "127.0.0.1", port: proxyPort, path: target, headers: { host: new URL(target).host } }, (response) => {
          let body = "";
          response.on("data", (chunk) => { body += chunk; });
          response.on("end", () => done(`${response.statusCode} ${body.trim()}`));
        });
        outgoing.on("error", (error) => done(`ERR ${error.message}`));
        outgoing.end();
      });
    } finally {
      await proxy.close();
    }
  }
  const toLoopback = async () => ["127.0.0.1"];

  it("never connects a name to a loopback address unless an address entry admits it", async () => {
    expect(await through(["svc.test"], `http://svc.test:${port}/`, toLoopback)).toBe(
      "403 egress refused by the Omega sandbox: svc.test resolves only to local addresses (127.0.0.1), which a name alone never admits"
    );
    expect(await through(["svc.test", "127.0.0.1"], `http://svc.test:${port}/`, toLoopback)).toBe("200 reached-host-loopback");
  });

  it("matches a wildcard below its domain only, and refuses a name not on the list", async () => {
    const list = ["*.svc.test", "127.0.0.0/8"];
    expect(await through(list, `http://api.svc.test:${port}/`, toLoopback)).toBe("200 reached-host-loopback");
    expect(await through(["*.svc.test"], `http://other.test:${port}/`, toLoopback)).toBe("403 egress refused by the Omega sandbox: other.test is not in egressAllowlist");
  });

  it("tunnels CONNECT to an admitted address and refuses one that is not", async () => {
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["127.0.0.1"]), { resolve: toLoopback, allowedPorts: [80, 443, port] });
    const proxyPort = await proxy.start();
    const connectTo = (authority: string) => new Promise<string>((done) => {
      const outgoing = request({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: authority });
      outgoing.on("connect", (response, socket) => {
        if (response.statusCode !== 200) { done(`${response.statusCode}`); socket.destroy(); return; }
        socket.write(`GET / HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
        let body = "";
        socket.on("data", (chunk) => { body += chunk; });
        socket.on("end", () => done(body.includes("reached-host-loopback") ? "tunnelled" : body));
      });
      outgoing.on("error", (error) => done(`ERR ${error.message}`));
      outgoing.end();
    });
    try {
      expect(await connectTo(`127.0.0.1:${port}`)).toBe("tunnelled");
      expect(await connectTo(`127.0.0.2:${port}`)).toBe("403");
      expect(proxy.decisions().map((decision) => decision.allowed)).toEqual([true, false]);
    } finally {
      await proxy.close();
    }
  });
});
