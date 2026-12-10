// `omega serve` serves the Studio page by default: on loopback, or when an auth handler is configured. On a
// non-loopback address with no auth handler it stays off (and says why) unless the page is asked for explicitly.
// `studio: false` and OMEGA_SERVE_NO_STUDIO=1 opt out everywhere. Deterministic: the serve fixture, a loopback port.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-studio-default-on-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function serve(extra: Partial<AgentServerOptions> = {}): Promise<{ handle: AgentServerHandle; token: string; page: (token?: boolean) => Promise<Response> }> {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`), ...extra });
  handles.push(handle);
  // 0.0.0.0 is not a destination; the page is read over loopback.
  const url = `http://127.0.0.1:${handle.port}/`;
  return { handle, token, page: (withToken = false) => fetch(url, withToken ? { headers: { authorization: `Bearer ${token}` } } : {}) };
}

const withAuth = { auth: { "*": () => ({ allow: true }) } } as unknown as Partial<AgentServerOptions>;

describe("the Studio page is on by default", () => {
  it("serves the Studio page when no studio option is given", async () => {
    const { handle, page } = await serve();
    const response = await page();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<html");
    expect(handle.studioPage).toBe(true);
  });

  it("OMEGA_SERVE_NO_STUDIO=1 leaves the page out unless studio: true is passed", async () => {
    const env = { ...process.env, OMEGA_SERVE_NO_STUDIO: "1" };
    const off = await serve({ env });
    expect(off.handle.studioPage).toBe(false);
    expect((await off.page(true)).status).toBe(404);
    const on = await serve({ env, studio: true });
    expect((await on.page()).status).toBe(200);
    await expect(serve({ env: { ...process.env, OMEGA_SERVE_NO_STUDIO: "yes" } })).rejects.toThrow("OMEGA_SERVE_NO_STUDIO must be 1 or true, or empty/unset");
  });

  it("studio: false leaves the page out on loopback", async () => {
    const { handle, page } = await serve({ studio: false });
    expect(handle.studioPage).toBe(false);
    expect((await page(true)).status).toBe(404);
  });
});

describe("the Studio page on a non-loopback address", () => {
  it("stays off on 0.0.0.0 with no auth handler, and the notice says why and how to turn it on", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { handle, page } = await serve({ host: "0.0.0.0" });
    expect(handle.studioPage).toBe(false);
    expect((await page(true)).status).toBe(404);
    const said = write.mock.calls.map((call) => String(call[0])).join("");
    expect(said).toContain("Studio page is off");
    expect(said).toContain("--studio");
    expect(said).toContain("auth");
  });

  it("is on at 0.0.0.0 when an auth handler is configured", async () => {
    const { handle, page } = await serve({ host: "0.0.0.0", ...withAuth });
    expect(handle.studioPage).toBe(true);
    expect((await page()).status).toBe(200);
  });

  it("is on at 0.0.0.0 with no auth handler only when studio: true is passed, and warns", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { handle, page } = await serve({ host: "0.0.0.0", studio: true });
    expect(handle.studioPage).toBe(true);
    expect((await page()).status).toBe(200);
    const said = write.mock.calls.map((call) => String(call[0])).join("");
    expect(said).toContain("Warning");
    expect(said).toContain("no auth handler");
  });

  it("studio: false and OMEGA_SERVE_NO_STUDIO=1 leave the page out at 0.0.0.0 even with an auth handler", async () => {
    const off = await serve({ host: "0.0.0.0", studio: false, ...withAuth });
    expect(off.handle.studioPage).toBe(false);
    const env = await serve({ host: "0.0.0.0", env: { ...process.env, OMEGA_SERVE_NO_STUDIO: "true" }, ...withAuth });
    expect(env.handle.studioPage).toBe(false);
  });
});
