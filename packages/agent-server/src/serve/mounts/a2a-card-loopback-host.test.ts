import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";

// A loopback origin (the bound socket's, or a deploy-set http loopback one) is advertised only to a request whose
// Host is a loopback name with that port. Behind a reverse proxy the Host is the public name, so the card stays relative.
const token = Buffer.alloc(32, 7).toString("base64url");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function serve(options: Partial<FrontServerOptions> = {}) {
  const entry = { id: "greet", label: "Greet", kind: "workflow", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "workflow" }, loadError: null, default: true, fingerprint: null };
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(req.url === "/studio/v1/entries/greet" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/studio/v1/entries/greet" ? entry : { error: { code: "not_found", message: "Not found" } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token },
    origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false, env: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...options
  });
  cleanups.push(() => front.close(100));
  const get = (path: string, hostHeader: string | undefined, version = "1.0", extra: Record<string, string> = {}) => new Promise<any>((resolve, reject) => {
    const req = request({ host: options.host === "::1" ? "::1" : "127.0.0.1", port: front.port, path, method: "GET",
      headers: { authorization: `Bearer ${token}`, "a2a-version": version, ...(hostHeader === undefined ? {} : { host: hostHeader }), ...extra } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } });
    });
    req.on("error", reject);
    req.end();
  });
  const urls = (card: { supportedInterfaces: { url: string }[]; url?: string }) => [...card.supportedInterfaces.map((item) => item.url), ...(card.url === undefined ? [] : [card.url])];
  return { front, port: front.port, card: (hostHeader: string | undefined, version = "1.0", extra: Record<string, string> = {}) => get("/a2a/greet/.well-known/agent-card.json", hostHeader, version, extra), urls };
}

const RELATIVE = ["/a2a/greet", "/a2a/greet", "/a2a/greet/v1"];

const HINT = "omega serve: an A2A card was requested through another address (for example a reverse proxy), so its URLs are relative; set --public-origin https://<host> so SDK clients can connect.";

describe("a relative card on a loopback bind says why, once", () => {
  const capture = async (run: () => Promise<void>) => {
    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try { await run(); } finally { process.stderr.write = original; }
    return written.join("").split("\n").filter((line) => line !== "");
  };

  it("writes one hint line for a non-loopback Host, with no Host text in it, and none on the second fetch", async () => {
    const f = await serve();
    const lines = await capture(async () => {
      await f.card("proxy-host.example.test");
      await f.card("other-host.example.test");
    });
    expect(lines).toEqual([HINT]);
    expect(lines.join("\n")).not.toContain("example.test");
  });

  it("is silent for a loopback Host, an explicit origin, and a header the server ignores", async () => {
    const f = await serve(), explicit = await serve({ publicOrigin: "https://agent.example" });
    const lines = await capture(async () => {
      await f.card(`127.0.0.1:${f.port}`, "1.0", { "x-forwarded-host": "proxy-host.example.test" });
      await explicit.card("proxy-host.example.test");
    });
    expect(lines).toEqual([]);
  });

  it("also covers the 0.3 card", async () => {
    const f = await serve();
    expect(await capture(async () => { await f.card("proxy-host.example.test", "0.3"); })).toEqual([HINT]);
  });
});

describe("a loopback origin follows the request's Host", () => {
  it.each(["1.0", "0.3"])("a loopback bind with Host agent.example.com gives a relative %s card", async (version) => {
    const f = await serve(), card = await f.card("agent.example.com", version);
    expect(card.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(RELATIVE);
    if (version === "0.3") expect(card.url).toBe("/a2a/greet");
  });

  it("Host 127.0.0.1 with the bound port gives an absolute card on the bound origin", async () => {
    const f = await serve(), card = await f.card(`127.0.0.1:${f.port}`);
    expect(f.urls(card)).toEqual([`http://127.0.0.1:${f.port}/a2a/greet`, `http://127.0.0.1:${f.port}/a2a/greet`, `http://127.0.0.1:${f.port}/a2a/greet/v1`]);
  });

  it("Host 127.0.0.1 with another port gives a relative card", async () => {
    const f = await serve(), card = await f.card(`127.0.0.1:${f.port === 65000 ? 65001 : f.port + 1}`);
    expect(card.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(RELATIVE);
  });

  it("a Host with no port, or a host that only starts like a loopback name, gives a relative card", async () => {
    const f = await serve();
    for (const host of ["127.0.0.1", "localhost", `127.0.0.1.evil.example:${f.port}`, `localhost.evil.example:${f.port}`, `127.0.0.1:${f.port}x`, `127.0.0.256:${f.port}`]) {
      expect((await f.card(host)).supportedInterfaces.map((item: { url: string }) => item.url), host).toEqual(RELATIVE);
    }
  });

  it("Host localhost with the bound port gives the bound literal, not the localhost string", async () => {
    const f = await serve(), card = await f.card(`localhost:${f.port}`);
    expect(f.urls(card)[0]).toBe(`http://127.0.0.1:${f.port}/a2a/greet`);
    expect(JSON.stringify(card)).not.toContain("localhost");
  });

  it("Host [::1] with the bound port gives an absolute card on an IPv6 loopback bind", async (context) => {
    let f: Awaited<ReturnType<typeof serve>>;
    try { f = await serve({ host: "::1" }); } catch { context.skip(); return; }
    const card = await f.card(`[::1]:${f.port}`);
    expect(f.urls(card)[0]).toBe(`http://[::1]:${f.port}/a2a/greet`);
    expect((await f.card("agent.example.com")).supportedInterfaces[0].url).toBe("/a2a/greet");
  });

  it("an explicit origin is used whatever the Host", async () => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    for (const host of ["agent.example.com", `127.0.0.1:${f.port}`, undefined]) {
      expect(f.urls(await f.card(host))[0], String(host)).toBe("https://agent.example/a2a/greet");
    }
    const env = await serve({ env: { OMEGA_SERVE_PUBLIC_ORIGIN: "https://environment.example" } });
    expect((await env.card("other.example")).supportedInterfaces[0].url).toBe("https://environment.example/a2a/greet");
  });

  it("X-Forwarded-Host and Forwarded never change the card", async () => {
    const f = await serve();
    const forwarded = { "x-forwarded-host": `127.0.0.1:${f.port}`, forwarded: `host=127.0.0.1:${f.port}`, "x-forwarded-proto": "http" };
    expect((await f.card("agent.example.com", "1.0", forwarded)).supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(RELATIVE);
    expect((await f.card(`127.0.0.1:${f.port}`, "1.0", { "x-forwarded-host": "evil.example" })).supportedInterfaces[0].url).toBe(`http://127.0.0.1:${f.port}/a2a/greet`);
  });

  it("a deploy-set loopback origin follows the same Host rule", async () => {
    const port = await freePort();
    const f = await serve({ port, env: { OMEGA_DEPLOY_PUBLIC_ORIGIN: `http://127.0.0.1:${port}` } });
    expect(f.port).toBe(port);
    expect((await f.card("agent.example.com")).supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(RELATIVE);
    expect((await f.card(`127.0.0.1:${port}`)).supportedInterfaces[0].url).toBe(`http://127.0.0.1:${port}/a2a/greet`);
    expect((await f.card(`localhost:${port}`)).supportedInterfaces[0].url).toBe(`http://127.0.0.1:${port}/a2a/greet`);
  });

  it("an https deploy-set origin is used as is, whatever the Host", async () => {
    const f = await serve({ env: { OMEGA_DEPLOY_PUBLIC_ORIGIN: "https://deployed.example" } });
    for (const host of ["agent.example.com", `127.0.0.1:${f.port}`]) {
      expect((await f.card(host)).supportedInterfaces[0].url, host).toBe("https://deployed.example/a2a/greet");
    }
  });

  it("the authenticated 0.3 extended card follows the same rule", async () => {
    const f = await serve();
    const extended = (hostHeader: string) => new Promise<any>((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "agent/getAuthenticatedExtendedCard" });
      const req = request({ host: "127.0.0.1", port: f.port, path: "/a2a/greet", method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", host: hostHeader, "content-length": Buffer.byteLength(body) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      });
      req.on("error", reject);
      req.end(body);
    });
    expect((await extended("agent.example.com")).result.url).toBe("/a2a/greet");
    expect((await extended(`127.0.0.1:${f.port}`)).result.url).toBe(`http://127.0.0.1:${f.port}/a2a/greet`);
  });
});
