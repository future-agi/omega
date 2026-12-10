import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createTenantRouter } from "./router.js";

const servers: Array<Server | HttpsServer> = [];
let certificateDirectory: string | undefined;
let certificate: Buffer;
let testOnlyPrivateKey: Buffer;

beforeAll(() => {
  certificateDirectory = mkdtempSync(join(tmpdir(), "tenant-router-tls-test-"));
  const configPath = join(certificateDirectory, "test-only-certificate.cnf");
  const keyPath = join(certificateDirectory, "test-only-private-key.pem");
  const certificatePath = join(certificateDirectory, "test-only-certificate.pem");
  writeFileSync(configPath, [
    "[req]",
    "distinguished_name = subject",
    "x509_extensions = extensions",
    "prompt = no",
    "[subject]",
    "CN = localhost",
    "[extensions]",
    "subjectAltName = DNS:localhost,IP:127.0.0.1",
    "basicConstraints = critical,CA:TRUE",
    "keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign",
    "extendedKeyUsage = serverAuth",
    ""
  ].join("\n"));
  // Generated only when the test runs; no checked-in key and no external service.
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
    "-config", configPath, "-keyout", keyPath, "-out", certificatePath
  ], { stdio: "ignore", timeout: 10_000 });
  certificate = readFileSync(certificatePath);
  testOnlyPrivateKey = readFileSync(keyPath);
}, 15_000);

afterAll(() => {
  if (certificateDirectory !== undefined) {
    rmSync(certificateDirectory, { recursive: true, force: true });
  }
});

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  }
});

async function listen(server: Server | HttpsServer, protocol = "http"): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a TCP listener");
  }
  return `${protocol}://127.0.0.1:${address.port}`;
}

interface Reply {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

async function send(base: string, path = "/tenants/sample/work", body?: string): Promise<Reply> {
  const address = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: address.hostname,
      port: address.port,
      path,
      method: body === undefined ? "GET" : "POST",
      headers: { "x-test-request": "forwarded", connection: "close" },
      agent: false
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.setTimeout(2_000, () => req.destroy(new Error("router request timed out")));
    req.end(body);
  });
}

describe("tenant router HTTPS upstream transport", () => {
  it("relays an HTTPS upstream reply using an explicitly trusted CA", async () => {
    const seen: Array<{ method: string | undefined; path: string | undefined; header: unknown; body: string }> = [];
    const upstream = await listen(createHttpsServer({ key: testOnlyPrivateKey, cert: certificate }, (req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
        seen.push({ method: req.method, path: req.url, header: req.headers["x-test-request"], body });
        res.writeHead(202, { "content-type": "text/plain", "x-test-upstream": "secure" });
        res.write("accepted ");
        res.end(body);
      });
    }), "https");
    const options = { nodes: [{ name: "secure", url: upstream }], upstreamTrustedCa: certificate };
    const router = await listen(createServer(createTenantRouter(options).handler));
    const reply = await send(router, "/tenants/sample/work", "payload");
    expect(reply.status).toBe(202);
    expect(reply.body).toBe("accepted payload");
    expect(reply.headers["x-test-upstream"]).toBe("secure");
    expect(reply.headers["x-omega-routed-to"]).toBe("secure");
    expect(reply.headers["x-omega-route-hops"]).toBe("1");
    expect(seen).toEqual([{ method: "POST", path: "/tenants/sample/work", header: "forwarded", body: "payload" }]);
  });

  it("reports an untrusted HTTPS certificate as an upstream failure and stays healthy", async () => {
    let requests = 0;
    const upstream = await listen(createHttpsServer({ key: testOnlyPrivateKey, cert: certificate }, (req, res) => {
      requests += 1;
      req.resume();
      res.end("must not be accepted");
    }), "https");
    const router = await listen(createServer(createTenantRouter({ nodes: [{ name: "secure", url: upstream }] }).handler));
    const reply = await send(router);
    expect(reply.status).toBe(502);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: "bad_gateway", router: true, triedNode: "secure",
      detail: expect.stringMatching(/certificate|self.signed|issuer|verify/iu)
    });
    expect(requests).toBe(0);
    expect((await send(router, "/__router/healthz")).status).toBe(200);
  });

  it("preserves HTTP upstream request and response behavior", async () => {
    const upstream = await listen(createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
        res.writeHead(201, { "content-type": "application/json", "x-test-upstream": "plain" });
        res.end(JSON.stringify({ method: req.method, path: req.url, header: req.headers["x-test-request"], body }));
      });
    }));
    const options = { nodes: [{ name: "plain", url: `${upstream}/v1/` }], upstreamTrustedCa: certificate };
    const router = await listen(createServer(createTenantRouter(options).handler));
    const reply = await send(router, "/tenants/sample/work?tag=a%2Fb", "payload");
    expect(reply.status).toBe(201);
    expect(JSON.parse(reply.body)).toEqual({
      method: "POST", path: "/v1/tenants/sample/work?tag=a%2Fb", header: "forwarded", body: "payload"
    });
    expect(reply.headers["x-test-upstream"]).toBe("plain");
    expect(reply.headers["x-omega-routed-to"]).toBe("plain");
    expect(reply.headers["x-omega-route-hops"]).toBe("1");
  });

  it("preserves the upstream base path and query over HTTPS", async () => {
    const upstream = await listen(createHttpsServer({ key: testOnlyPrivateKey, cert: certificate }, (req, res) => {
      req.resume();
      res.end(req.url);
    }), "https");
    for (const prefix of ["/v1", "/v1/", "/v1///"]) {
      const options = { nodes: [{ name: "secure", url: `${upstream}${prefix}` }], upstreamTrustedCa: certificate };
      const router = await listen(createServer(createTenantRouter(options).handler));
      const reply = await send(router, "/tenants/sample/work?tag=a%2Fb&tag=c+%20d");
      expect(reply.status).toBe(200);
      expect(reply.body).toBe("/v1/tenants/sample/work?tag=a%2Fb&tag=c+%20d");
    }
  });

  it("refuses unsupported upstream schemes as upstream failures", async () => {
    for (const url of ["ftp://127.0.0.1:1234", "ws://127.0.0.1:1234", "file:///test-only-node"]) {
      const router = await listen(createServer(createTenantRouter({ nodes: [{ name: "unsupported", url }] }).handler));
      const reply = await send(router);
      expect(reply.status).toBe(502);
      expect(JSON.parse(reply.body)).toMatchObject({
        error: "bad_gateway", router: true, triedNode: "unsupported",
        detail: expect.stringMatching(/unsupported.*protocol/iu)
      });
    }
  });

  it("follows a lease refusal to a trusted HTTPS owner", async () => {
    const owner = await listen(createHttpsServer({ key: testOnlyPrivateKey, cert: certificate }, (req, res) => {
      req.resume();
      res.writeHead(200, { "x-test-upstream": "owner" });
      res.end(req.url);
    }), "https");
    const initial = await listen(createServer((req, res) => {
      req.resume();
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "lease_held", currentOwnerId: "owner" }));
    }));
    const options = {
      nodes: [{ name: "initial", url: initial }],
      resolveEndpoint: (name: string) => name === "owner" ? `${owner}/owner/` : undefined,
      upstreamTrustedCa: certificate
    };
    const router = await listen(createServer(createTenantRouter(options).handler));
    const reply = await send(router);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe("/owner/tenants/sample/work");
    expect(reply.headers["x-omega-routed-to"]).toBe("owner");
    expect(reply.headers["x-omega-route-hops"]).toBe("2");
  });

  it("falls back to HTTP when an HTTPS upstream certificate is untrusted", async () => {
    let secureRequests = 0;
    const secure = await listen(createHttpsServer({ key: testOnlyPrivateKey, cert: certificate }, (req, res) => {
      secureRequests += 1;
      req.resume();
      res.end("must not be accepted");
    }), "https");
    const plain = await listen(createServer((req, res) => {
      req.resume();
      res.end("fallback reply");
    }));
    const router = await listen(createServer(createTenantRouter({
      nodes: [{ name: "secure", url: secure }, { name: "plain", url: plain }],
      chooseInitialNode: () => "secure"
    }).handler));
    const reply = await send(router);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe("fallback reply");
    expect(reply.headers["x-omega-routed-to"]).toBe("plain");
    expect(reply.headers["x-omega-route-hops"]).toBe("2");
    expect(secureRequests).toBe(0);
  });
});
