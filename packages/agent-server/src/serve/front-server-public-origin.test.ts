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

  it("names the setting that holds an unusable origin and the next step, never its value", async () => {
    for (const value of ["http://agent.example", "agent.example", "https://agent.example/agent"]) {
      for (const [setting, options] of [
        ["--public-origin", { publicOrigin: value }],
        ["OMEGA_SERVE_PUBLIC_ORIGIN", { env: { OMEGA_SERVE_PUBLIC_ORIGIN: value } }],
        ["OMEGA_DEPLOY_PUBLIC_ORIGIN", { env: { OMEGA_DEPLOY_PUBLIC_ORIGIN: value } }]
      ] as const) {
        const error = await start(options).then(() => undefined, (thrown: unknown) => thrown as Error);
        expect(error?.message).toContain("A2A public origin must be an absolute HTTPS origin");
        expect(error?.message).toContain(`Set ${setting} to https:// and your public host name, nothing after it, or leave it out`);
        expect(error?.message).not.toContain("agent.example");
      }
    }
  });

  it("takes an empty variable as not set, as a platform passes it when its own value is missing", async () => {
    const front = await start({ host: "0.0.0.0", env: { OMEGA_SERVE_PUBLIC_ORIGIN: "", OMEGA_DEPLOY_PUBLIC_ORIGIN: "" } });
    expect(front.publicOrigin).toBeUndefined();
    const deployed = await start({ host: "0.0.0.0", env: { OMEGA_SERVE_PUBLIC_ORIGIN: "", OMEGA_DEPLOY_PUBLIC_ORIGIN: "https://deployed.example" } });
    expect(deployed.publicOrigin).toBe("https://deployed.example");
  });
});
