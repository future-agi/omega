import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { envProxyFetch, isBypassedByNoProxy, resolveEnvProxyUrl } from "./env-proxy-fetch.js";

describe("envProxyFetch (HTTP_PROXY / HTTPS_PROXY / NO_PROXY)", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startProxyServer(
    handler: http.RequestListener,
    onConnect?: (req: http.IncomingMessage, socket: import("node:stream").Duplex) => void
  ): Promise<string> {
    const server = http.createServer(handler);
    if (onConnect) server.on("connect", onConnect);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  it("resolves HTTP_PROXY, HTTPS_PROXY, and respects NO_PROXY bypass rules", () => {
    const env = {
      HTTP_PROXY: "http://proxy.internal:8080",
      HTTPS_PROXY: "http://secure-proxy.internal:8443",
      NO_PROXY: "localhost,127.0.0.1,.corp.local,api.direct.test:9000"
    };
    expect(resolveEnvProxyUrl("http://example.com/v1", env)?.href).toBe("http://proxy.internal:8080/");
    expect(resolveEnvProxyUrl("https://example.com/v1", env)?.href).toBe("http://secure-proxy.internal:8443/");
    expect(resolveEnvProxyUrl("http://localhost:3000/health", env)).toBeUndefined();
    expect(resolveEnvProxyUrl("http://127.0.0.1:4395/studio/v1/info", env)).toBeUndefined();
    expect(resolveEnvProxyUrl("https://svc.corp.local/api", env)).toBeUndefined();
    expect(resolveEnvProxyUrl("https://api.direct.test:9000/ok", env)).toBeUndefined();
    expect(resolveEnvProxyUrl("https://api.direct.test:443/ok", env)?.href).toBe("http://secure-proxy.internal:8443/");
    expect(isBypassedByNoProxy(new URL("https://any.example/"), { NO_PROXY: "*" })).toBe(true);
  });

  it("uses no proxy when NODE_USE_ENV_PROXY is 0, and does for every other value", () => {
    const env = { HTTP_PROXY: "http://proxy.internal:8080", HTTPS_PROXY: "http://proxy.internal:8443" };
    for (const target of ["http://runs.internal:4395/v1", "https://example.com/page"]) {
      expect(resolveEnvProxyUrl(target, { ...env, NODE_USE_ENV_PROXY: "0" })).toBeUndefined();
      for (const value of [undefined, "", "1", "true"])
        expect(resolveEnvProxyUrl(target, { ...env, NODE_USE_ENV_PROXY: value })?.host).toContain("proxy.internal");
    }
  });

  it("routes outbound HTTP requests through HTTP_PROXY instead of failing on unresolvable host", async () => {
    let seenUrl = "";
    let seenHost = "";
    let seenAuth = "";
    const proxyUrl = await startProxyServer((req, res) => {
      seenUrl = req.url ?? "";
      seenHost = String(req.headers.host ?? "");
      seenAuth = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: true }));
    });

    const token = "synthetic-bearer-token-999999";
    const res = await envProxyFetch(
      "http://unresolvable.invalid/workspace/deployments",
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
      { env: { HTTP_PROXY: proxyUrl } }
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ proxied: true });
    expect(seenUrl).toBe("http://unresolvable.invalid/workspace/deployments");
    expect(seenHost).toBe("unresolvable.invalid");
    expect(seenAuth).toBe(`Bearer ${token}`);
  });

  it("sends HTTPS CONNECT through HTTPS_PROXY and never leaks Authorization or proxy credentials on error", async () => {
    let seenConnectAuthority = "";
    const proxyUrl = await startProxyServer(
      (_req, res) => {
        res.writeHead(405);
        res.end();
      },
      (req, socket) => {
        seenConnectAuthority = req.url ?? "";
        socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        socket.end();
      }
    );
    const parsedProxy = new URL(proxyUrl);
    const authedProxy = `http://proxyuser:SuperSecretProxyPass123@${parsedProxy.host}`;
    const bearer = "SuperSecretBearerToken987654";

    let caught: unknown;
    try {
      await envProxyFetch(
        "https://control-plane.invalid/workspace/deployments",
        { method: "GET", headers: { authorization: `Bearer ${bearer}` } },
        { env: { HTTPS_PROXY: authedProxy } }
      );
    } catch (err) {
      caught = err;
    }

    expect(seenConnectAuthority).toBe("control-plane.invalid:443");
    expect(caught).toBeInstanceOf(TypeError);
    const rendered = `${String(caught)} ${caught instanceof Error && caught.cause ? String(caught.cause) : ""}`;
    expect(rendered).toContain("502");
    expect(rendered).not.toContain(bearer);
    expect(rendered).not.toContain("SuperSecretProxyPass123");
  });

  it("bypasses loopback hosts by default even when HTTP_PROXY is set and NO_PROXY is unset", () => {
    const env = { HTTP_PROXY: "http://proxy.internal:8080", HTTPS_PROXY: "http://proxy.internal:8443" };
    expect(isBypassedByNoProxy(new URL("http://localhost:4395/runs"), env)).toBe(true);
    expect(isBypassedByNoProxy(new URL("http://127.0.0.1:4395/runs"), env)).toBe(true);
    expect(isBypassedByNoProxy(new URL("http://[::1]:4395/runs"), env)).toBe(true);
    expect(resolveEnvProxyUrl("http://127.0.0.1:4395/runs", env)).toBeUndefined();
    expect(resolveEnvProxyUrl("http://localhost:4395/runs", env)).toBeUndefined();
  });

  it("resolves response headers immediately without waiting for the proxied body to end", async () => {
    let finishBody!: () => void;
    const proxyUrl = await startProxyServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      finishBody = () => {
        res.write("data: second\n\n");
        res.end();
      };
    });

    const res = await envProxyFetch(
      "http://stream-target.invalid/events",
      { method: "GET" },
      { env: { HTTP_PROXY: proxyUrl } }
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value ?? []).toString("utf8")).toContain("data: first");
    finishBody();
    const restChunks: string[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      restChunks.push(Buffer.from(next.value).toString("utf8"));
    }
    expect(restChunks.join("")).toContain("data: second");
  });

  it("tunnels HTTPS requests through HTTP CONNECT with TLS verification inside the tunnel", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omega-proxy-tls-"));
    const keyPath = path.join(tmpDir, "key.pem");
    const certPath = path.join(tmpDir, "cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=tunnel.internal",
      "-addext",
      "subjectAltName=DNS:tunnel.internal"
    ]);
    const key = fs.readFileSync(keyPath, "utf8");
    const cert = fs.readFileSync(certPath, "utf8");
    fs.rmSync(tmpDir, { recursive: true, force: true });

    const upstream = https.createServer({ key, cert }, (req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization ?? "" }));
    });
    servers.push(upstream as unknown as http.Server);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    let seenAuthority = "";
    const tunnelSockets: import("node:stream").Duplex[] = [];
    const proxyUrl = await startProxyServer(
      (_req, res) => {
        res.writeHead(405);
        res.end();
      },
      (req, clientSocket) => {
        seenAuthority = req.url ?? "";
        tunnelSockets.push(clientSocket);
        const serverSocket = net.connect(upstreamPort, "127.0.0.1", () => {
          tunnelSockets.push(serverSocket);
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          serverSocket.pipe(clientSocket);
          clientSocket.pipe(serverSocket);
        });
        serverSocket.on("error", () => clientSocket.destroy());
      }
    );

    const prevCa = https.globalAgent.options.ca;
    https.globalAgent.options.ca = cert;
    try {
      const res = await envProxyFetch(
        `https://tunnel.internal:${upstreamPort}/v1/deployments?follow=1`,
        { method: "GET", headers: { authorization: "Bearer tunnel-ok-token" } },
        { env: { HTTPS_PROXY: proxyUrl } }
      );
      expect(seenAuthority).toBe(`tunnel.internal:${upstreamPort}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        path: "/v1/deployments?follow=1",
        auth: "Bearer tunnel-ok-token"
      });
    } finally {
      https.globalAgent.options.ca = prevCa;
      for (const s of tunnelSockets) s.destroy();
    }
  });
});
