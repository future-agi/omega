import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";

const TOKEN = "synthetic-public-origin-token-000000000000000";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

async function start(options: { host?: string; publicOrigin?: string }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-public-origin-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const handle = await startAgentServer({ projectPath: FIXTURE, token: TOKEN, port: 0, storePath: path.join(dir, "runs.sqlite"), env: {}, ...options });
  cleanups.push(() => handle.close());
  return handle;
}
const card = async (url: string) => (await fetch(`${url}/a2a/greet/.well-known/agent-card.json`,
  { headers: { authorization: `Bearer ${TOKEN}`, "a2a-version": "1.0" } })).json();

describe("startAgentServer public origin", () => {
  it("startAgentServer passes publicOrigin to the front", async () => {
    const handle = await start({ publicOrigin: "https://agent.example" });
    expect((await card(handle.url)).supportedInterfaces[0].url).toBe("https://agent.example/a2a/greet");
  });

  it("advertises the bound loopback address when no origin is given", async () => {
    const handle = await start({});
    expect((await card(handle.url)).supportedInterfaces[0].url).toBe(`${handle.url}/a2a/greet`);
  });

  it("prints one notice on a wildcard bind with no origin: relative cards, SDK clients cannot connect, both fixes and the docs anchor", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const handle = await start({ host: "0.0.0.0" });
    const notices = write.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("OMEGA_SERVE_PUBLIC_ORIGIN"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.trimEnd().split("\n")).toHaveLength(2);
    expect(notices[0]).toContain("relative interface URLs");
    expect(notices[0]).toContain("A2A SDK clients that take the URL from the card cannot connect");
    expect(notices[0]).toContain("--public-origin https://<host>");
    expect(notices[0]).toContain("OMEGA_SERVE_PUBLIC_ORIGIN");
    expect(notices[0]).toContain("deploy/a2a-endpoint.md#public-origin");
    expect(handle.a2aCardOrigin).toEqual({ origin: undefined, source: "relative" });
  });

  it("reports the origin source on the handle", async () => {
    expect((await start({ publicOrigin: "https://agent.example" })).a2aCardOrigin).toEqual({ origin: "https://agent.example", source: "option" });
    const loopback = await start({});
    expect(loopback.a2aCardOrigin).toEqual({ origin: loopback.url, source: "loopback-bound" });
  });

  it("prints no startup line when an origin is in effect", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await start({ host: "0.0.0.0", publicOrigin: "https://agent.example" });
    expect(write.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("OMEGA_SERVE_PUBLIC_ORIGIN"))).toHaveLength(0);
  });
});
