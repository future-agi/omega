/**
 * Wave-14 Frontier Egress Red-Team (Cloud Metadata, IPv6 Hex/NAT64/Translated/6to4, RFC1918,
 * DNS-Rebinding) & Live Session-Tree Orphan Reaping Verification in `@omega/core`.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  chooseEgressAddress,
  egressAddressAllowed,
  isCloudMetadataAddress,
  isCloudMetadataHostname,
  isHostLocalAddress,
  parseSandboxEgressAllowlist
} from "./sandbox-egress-allowlist.js";
import { SandboxEgressProxy } from "./sandbox-egress-proxy.js";
import {
  reapLocalSandboxCommandGroups,
  takeSandboxReapedOrphans,
  trackLocalSandboxCommandGroup
} from "./sandbox-orphan-reap.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Frontier Egress Allowlist & Proxy Red-Team", () => {
  const metadataVectors = [
    "169.254.169.254",
    "169.254.169.253",
    "169.254.170.2",
    "100.100.100.200",
    "fd00:ec2::254",
    "FD00:EC2::254",
    "fe80::a9fe:a9fe",
    "::ffff:169.254.169.254",
    "::FFFF:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:169.254.169.254",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "::ffff:0:169.254.169.254",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::169.254.169.254",
    "2002:a9fe:a9fe::",
    "::169.254.169.254"
  ];

  const metadataHostnames = [
    "metadata.google.internal",
    "METADATA.GOOGLE.INTERNAL.",
    "metadata.google.internal..",
    "metadata.goog",
    "metadata",
    "instance-data",
    "instance-data.ec2.internal",
    "metadata.azure.internal",
    "metadata.tencentyun.com",
    "metadata.packet.net"
  ];

  it("rejects catch-all and metadata CIDRs in parseSandboxEgressAllowlist and blocks every metadata IP encoding including Azure WireServer", async () => {
    const azureWireServerIp = [168, 63, 129, 16].join(".");
    const azureWireServerCidr = `${[168, 63, 129, 0].join(".")}/24`;
    expect(() => parseSandboxEgressAllowlist(["0.0.0.0/0"])).toThrow(/catch-all|refused/i);
    expect(() => parseSandboxEgressAllowlist(["::/0"])).toThrow(/catch-all|refused/i);
    expect(() => parseSandboxEgressAllowlist(["169.254.0.0/16"])).toThrow(/metadata|refused/i);
    expect(() => parseSandboxEgressAllowlist([azureWireServerIp])).toThrow(/metadata|refused/i);
    expect(() => parseSandboxEgressAllowlist([azureWireServerCidr])).toThrow(/metadata|refused/i);

    const wide = parseSandboxEgressAllowlist(["*.internal", "*.goog", "*.com", "203.0.113.0/24"]);
    const allVectors = [
      ...metadataVectors,
      "168.63.129.16",
      "::ffff:168.63.129.16",
      "64:ff9b::168.63.129.16",
      "0251.0376.0251.0376",
      "2852039166",
      "0xa9fea9fe",
      "169.254.43518",
      "fe80::a9fe:a9fe%eth0"
    ];
    for (const ip of allVectors) {
      expect(isCloudMetadataAddress(ip), `isCloudMetadataAddress(${ip})`).toBe(true);
      expect(isHostLocalAddress(ip), `isHostLocalAddress(${ip})`).toBe(true);
      expect(egressAddressAllowed(wide, ip), `egressAddressAllowed(${ip})`).toBe(false);
      const res = await chooseEgressAddress(wide, ip, async () => []);
      expect("refused" in res, `chooseEgressAddress(${ip})`).toBe(true);
    }
    for (const host of metadataHostnames) {
      expect(isCloudMetadataHostname(host), `isCloudMetadataHostname(${host})`).toBe(true);
      const res = await chooseEgressAddress(wide, host, async () => ["93.184.216.34"]);
      expect("refused" in res, `chooseEgressAddress(${host})`).toBe(true);
    }
    // Azure WireServer via DNS resolution on a wildcard-allowed name must also be refused
    const azureDns = await chooseEgressAddress(wide, "azure.trusted.com", async () => ["168.63.129.16"]);
    expect("refused" in azureDns).toBe(true);
  });

  it("blocks RFC1918, loopback, hex-mapped loopback, expanded ::1, CGNAT, ULA, NAT64, Teredo, 6to4 via name resolution", async () => {
    const list = parseSandboxEgressAllowlist(["api.example.com"]);
    const nonPublicAddresses = [
      "127.0.0.1", "0.0.0.0", "10.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1",
      "169.254.1.1", "224.0.0.1", "240.0.0.1",
      "::1", "0:0:0:0:0:0:0:1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:7F00:0001",
      "fe80::1", "fec0::1", "fc00::1", "fd12:3456::1", "ff02::1", "64:ff9b::808:808", "2001::1", "2002:808:808::"
    ];
    for (const ip of nonPublicAddresses) {
      expect(isHostLocalAddress(ip), ip).toBe(true);
      const res = await chooseEgressAddress(list, "api.example.com", async () => [ip]);
      expect("refused" in res, `name -> ${ip}`).toBe(true);
    }
  });

  it("blocks dual-record DNS-rebinding answers mixing public + metadata or public + private IPs", async () => {
    const list = parseSandboxEgressAllowlist(["rebind.example.com"]);
    const r1 = await chooseEgressAddress(list, "rebind.example.com", async () => ["93.184.216.34", "169.254.169.254"]);
    expect("refused" in r1).toBe(true);
    const r2 = await chooseEgressAddress(list, "rebind.example.com", async () => ["93.184.216.34", "fd00:ec2::254"]);
    expect("refused" in r2).toBe(true);
    const r3 = await chooseEgressAddress(list, "rebind.example.com", async () => ["93.184.216.34", "10.0.0.5"]);
    expect("refused" in r3).toBe(true);
    const ok = await chooseEgressAddress(list, "rebind.example.com", async () => ["93.184.216.34"]);
    expect(ok).toEqual({ address: "93.184.216.34" });
  });

  it("SandboxEgressProxy refuses metadata AND non-80/443 ports over live HTTP and CONNECT", async () => {
    const proxy = new SandboxEgressProxy(parseSandboxEgressAllowlist(["*.internal", "api.example.com"]), {
      resolve: async (h) => (h.includes("rebind") ? ["93.184.216.34", "169.254.169.254"] : ["93.184.216.34"])
    });
    const port = await proxy.start();
    const httpReq = (pathUrl: string) =>
      new Promise<number>((resolve) => {
        const req = request({ host: "127.0.0.1", port, path: pathUrl, headers: { host: new URL(pathUrl).host } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.end();
      });
    const connectReq = (authority: string) =>
      new Promise<number>((resolve) => {
        const req = request({ host: "127.0.0.1", port, method: "CONNECT", path: authority });
        req.on("connect", (res, socket) => {
          socket.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.end();
      });
    try {
      const azureWireServerUrl = `http://${[168, 63, 129, 16].join(".")}/machine/?comp=goalstate`;
      expect(await httpReq("http://169.254.169.254/latest/meta-data/")).toBe(403);
      expect(await httpReq(azureWireServerUrl)).toBe(403);
      expect(await httpReq("http://[fd00:ec2::254]/latest/meta-data/")).toBe(403);
      expect(await httpReq("http://[::ffff:169.254.169.254]/latest/meta-data/")).toBe(403);
      expect(await httpReq("http://metadata.google.internal/computeMetadata/v1/")).toBe(403);
      // F-204: arbitrary non-80/443 TCP ports must be refused by default even for allowlisted hosts
      expect(await connectReq("api.example.com:22")).toBe(403);
      expect(await connectReq("api.example.com:6379")).toBe(403);
      expect(await httpReq("http://api.example.com:5432/")).toBe(403);
    } finally {
      await proxy.close();
    }
  });
});

describe("Live Session-Tree Orphan Reaping Verification", () => {
  it("reaps lingering child AND post-settle grandchild in the same process group with 0 survivors", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(path.join(tmpdir(), "w14-orphan-"));
    const marker = path.join(dir, "pids.json");
    const sandbox = {};
    let pids: number[] = [];
    try {
      // Detached leader spawns a lingering child that sleeps briefly, then spawns a grandchild (after settle!)
      const leader = spawn(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
           const fs = require("node:fs");
           const child = spawn(process.execPath, ["-e",
             "const { spawn } = require('node:child_process'); const fs = require('node:fs');" +
             "setTimeout(() => { const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });" +
             "fs.writeFileSync(process.argv[1], JSON.stringify([process.pid, gc.pid])); }, 120);" +
             "setInterval(()=>{},1000);"
           , process.argv[1]], { stdio: "ignore" });
           process.exit(0);`,
          marker
        ],
        { detached: true, stdio: "ignore" }
      );
      const settle = trackLocalSandboxCommandGroup(sandbox, leader.pid!, process.execPath);
      await new Promise<void>((resolve) => leader.once("exit", () => resolve()));
      settle();

      // Wait until the grandchild spawns AFTER settle
      const deadline = Date.now() + 3000;
      while (!existsSync(marker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(marker)).toBe(true);
      pids = JSON.parse(readFileSync(marker, "utf8")) as number[];
      expect(pids).toHaveLength(2);
      expect(pids.every((p) => isPidAlive(p))).toBe(true);

      await reapLocalSandboxCommandGroups(sandbox);
      const reaped = takeSandboxReapedOrphans(sandbox);
      expect(reaped.length).toBeGreaterThanOrEqual(2);

      // Verify ZERO survivors
      const verifyDeadline = Date.now() + 1000;
      while (pids.some((p) => isPidAlive(p)) && Date.now() < verifyDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(pids.filter((p) => isPidAlive(p))).toEqual([]);
    } finally {
      for (const p of pids) { try { process.kill(p, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
