import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServer, type FrontServerOptions } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";

const token = Buffer.alloc(32, 5).toString("base64url");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function start(options: Partial<FrontServerOptions> = {}): Promise<FrontServer> {
  const upstream = createServer((req, res) => { req.resume(); res.writeHead(404); res.end(); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token },
    origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false, env: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...options
  });
  cleanups.push(() => front.close(100));
  return front;
}

describe("front server public origin", () => {
  it("reports the advertised origin on the started front", async () => {
    const loopback = await start();
    expect(loopback.publicOrigin).toBe(`http://127.0.0.1:${loopback.port}`);
    expect((await start({ host: "0.0.0.0" })).publicOrigin).toBeUndefined();
    expect((await start({ host: "0.0.0.0", publicOrigin: "https://agent.example" })).publicOrigin).toBe("https://agent.example");
    expect((await start({ env: { OMEGA_SERVE_PUBLIC_ORIGIN: "https://agent.example:8443" } })).publicOrigin).toBe("https://agent.example:8443");
  });
});
