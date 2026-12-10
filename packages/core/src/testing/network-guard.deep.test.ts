import { createServer } from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NetworkBlockedError, installNetworkGuard } from "./network-guard.js";

describe("installNetworkGuard edge cases", () => {
  it("blocks URL objects and Request objects, and names the Request's own method", async () => {
    installNetworkGuard();
    await expect(fetch(new URL("https://example.org/a"))).rejects.toBeInstanceOf(NetworkBlockedError);
    await expect(fetch(new Request("https://example.org/b", { method: "DELETE" }))).rejects.toThrow("so DELETE https://example.org/b was blocked");
  });

  it("blocks an unparseable URL and a hostname that only starts with a loopback label", async () => {
    installNetworkGuard();
    await expect(fetch("not a url")).rejects.toBeInstanceOf(NetworkBlockedError);
    await expect(fetch("http://localhost.evil.test/")).rejects.toBeInstanceOf(NetworkBlockedError);
    await expect(fetch("http://127.0.0.1.evil.test/")).rejects.toBeInstanceOf(NetworkBlockedError);
    await expect(fetch("http://user@evil.test/")).rejects.toBeInstanceOf(NetworkBlockedError);
  });

  it("blocks every raw-socket argument form for a remote host, and lets a Unix socket path through", async () => {
    installNetworkGuard();
    expect(() => net.connect({ port: 80, host: "93.184.215.14" })).toThrow(NetworkBlockedError);
    expect(() => net.createConnection(443, "example.com")).toThrow(NetworkBlockedError);
    expect(() => new net.Socket().connect(80, "example.com")).toThrow(NetworkBlockedError);
    // The string-port form must not be mistaken for a Unix socket path.
    expect(() => new net.Socket().connect("443" as unknown as number, "example.com")).toThrow(NetworkBlockedError);
    const dir = mkdtempSync(join(tmpdir(), "omega-guard-"));
    const path = join(dir, "s.sock");
    const server = net.createServer((s) => s.end("unix"));
    await new Promise<void>((r) => server.listen(path, r));
    try {
      const got = await new Promise<string>((resolve, reject) => {
        const s = net.connect(path);
        let data = "";
        s.on("data", (d) => (data += String(d)));
        s.on("end", () => resolve(data));
        s.on("error", reject);
      });
      expect(got).toBe("unix");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes loopback fetch through with method, headers and body intact", async () => {
    installNetworkGuard();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => res.end(JSON.stringify({ method: req.method, h: req.headers["x-t"], body })));
    });
    await new Promise<void>((r) => server.listen(0, "localhost", r));
    try {
      const { port } = server.address() as net.AddressInfo;
      const res = await fetch(`http://localhost:${port}/`, { method: "PUT", headers: { "x-t": "1" }, body: "payload" });
      expect(await res.json()).toEqual({ method: "PUT", h: "1", body: "payload" });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
