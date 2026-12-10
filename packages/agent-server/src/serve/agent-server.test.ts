import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { startsRun } from "./front-server.js";
import { mintServeToken, serveTokenDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-agent-server-test-"));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function serve(options: { studio?: boolean; allowOrigins?: string[]; env?: NodeJS.ProcessEnv; store?: string; graceMs?: number; digestOnly?: boolean } = {}) {
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token: options.digestOnly === true ? serveTokenDigest(token) : token, storePath: options.store ?? path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`),
    ...(options.studio === undefined ? {} : { studio: options.studio }),
    ...(options.allowOrigins === undefined ? {} : { allowOrigins: options.allowOrigins }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs })
  });
  handles.push(handle);
  return { handle, token, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe("omega serve's agent server", () => {
  it("answers /health without a token and refuses everything else without the bearer token", async () => {
    const { handle, token } = await serve({ studio: false });
    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", worker: "ready", deployment: null, stopped: null });
    const refused = await fetch(`${handle.url}/studio/v1/info`);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain("Bearer");
    expect((await refused.json()).error.code).toBe("unauthorized");
    const wrong = await fetch(`${handle.url}/studio/v1/info`, { headers: { authorization: `Bearer ${mintServeToken()}` } });
    expect(wrong.status).toBe(401);
    const info = await fetch(`${handle.url}/studio/v1/info`, { headers: { authorization: `Bearer ${token}` } });
    expect(info.status).toBe(200);
    // No Studio page with studio: false: even with the token it is not served. The OpenAPI document and /docs are
    // (they hold no project data), with or without the token.
    expect((await fetch(`${handle.url}/`)).status).toBe(401);
    expect((await fetch(`${handle.url}/`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    expect((await fetch(`${handle.url}/docs`)).status).toBe(200);
    expect((await fetch(`${handle.url}/docs`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect((await fetch(`${handle.url}/studio/v1/openapi.json`)).status).toBe(200);
    // The worker runs with reloading off and no inspector.
    expect(handle.worker.info()).toMatchObject({ reload: "off", inspector: null, state: "ready" });
  });

  it("runs an entry through the served API with the Studio protocol client and lists it", async () => {
    const { client } = await serve();
    const entries = await client.entries();
    expect(entries.entries.map((entry) => entry.id)).toEqual(["greet", "env-probe", "wait"]);
    const run = await client.run({ entry: "greet", input: "Ada" });
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(run.output)).toContain("Hello, Ada");
    const listed = await client.listRuns();
    expect(listed.runs.map((item) => item.id)).toContain(run.id);
    expect((await client.getRun(run.id)).entryId).toBe("greet");
  });

  it("gives the project's code the deploy environment but never the server token", async () => {
    const env = { ...process.env, SERVE_FIXTURE_GREETING: "from-deploy", OMEGA_SERVE_TOKEN: mintServeToken() };
    const { client } = await serve({ env: (await import("./agent-server.js")).withoutServerToken(env) });
    const run = await client.run({ entry: "env-probe", input: {} });
    expect(run.status).toBe("succeeded");
    const text = JSON.stringify(run.steps);
    expect(text).toContain("from-deploy");
    expect(text).toContain('"serverTokenVisible":false');
  });

  it("works from the token's digest alone: the token is accepted, any other refused, and Studio never gets it", async () => {
    const { handle, token, client } = await serve({ digestOnly: true, studio: true });
    expect((await fetch(`${handle.url}/studio/v1/info`)).status).toBe(401);
    expect((await fetch(`${handle.url}/studio/v1/info`, { headers: { authorization: `Bearer ${mintServeToken()}` } })).status).toBe(401);
    // The digest itself is not a credential.
    expect((await fetch(`${handle.url}/studio/v1/info`, { headers: { authorization: `Bearer ${serveTokenDigest(token)}` } })).status).toBe(401);
    const run = await client.run({ entry: "greet", input: "Digest" });
    expect(JSON.stringify(run.output)).toContain("Hello, Digest");
    // With --studio the page still loads without a token, and its API calls carry the token as before.
    expect((await fetch(`${handle.url}/`)).status).toBe(200);
    // Studio answers on loopback with a token of its own: the presented token does not open it.
    const direct = await fetch(`http://127.0.0.1:${handle.studioPort}/studio/v1/info`, { headers: { authorization: `Bearer ${token}` } });
    expect(direct.status).toBe(401);
  });

  it("decides origins itself: its own page, an allowed origin with CORS, and nothing else", async () => {
    const { handle, token } = await serve({ allowOrigins: ["https://tools.example"] });
    const auth = { authorization: `Bearer ${token}` };
    const same = await fetch(`${handle.url}/studio/v1/info`, { headers: { ...auth, origin: handle.url } });
    expect(same.status).toBe(200);
    expect(same.headers.get("access-control-allow-origin")).toBeNull();
    const cross = await fetch(`${handle.url}/studio/v1/info`, { headers: { ...auth, origin: "https://tools.example" } });
    expect(cross.status).toBe(200);
    expect(cross.headers.get("access-control-allow-origin")).toBe("https://tools.example");
    const preflight = await fetch(`${handle.url}/studio/v1/runs`, {
      method: "OPTIONS", headers: { origin: "https://tools.example", "access-control-request-method": "POST", "access-control-request-private-network": "true" }
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-private-network")).toBe("true");
    const foreign = await fetch(`${handle.url}/studio/v1/info`, { headers: { ...auth, origin: "https://evil.example" } });
    expect(foreign.status).toBe(403);
    expect((await foreign.json()).error.code).toBe("origin_forbidden");
  });

  it("serves the Studio page without a token by default, and the page's API calls work through the front", async () => {
    const { handle, token } = await serve();
    const page = await fetch(`${handle.url}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    expect(await page.text()).toContain("<html");
    const runs = await fetch(`${handle.url}/studio/v1/runs`, { headers: { authorization: `Bearer ${token}`, origin: handle.url } });
    expect(runs.status).toBe(200);
  });

  it("drains on shutdown: /health turns 503, new runs are refused, the in-flight run finishes, then it closes", async () => {
    const { handle, token, client } = await serve({ graceMs: 8_000 });
    const started = await client.run({ entry: "wait", input: {} }, { background: true });
    expect(started.status).toBe("running");
    const drained = handle.drain();
    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(503);
    expect((await health.json()).status).toBe("draining");
    const refused = await fetch(`${handle.url}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ entry: "greet", input: "late" })
    });
    expect(refused.status).toBe(503);
    expect((await refused.json()).error.code).toBe("server_closing");
    // Reads still pass while draining.
    expect((await fetch(`${handle.url}/studio/v1/runs`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    const report = await drained;
    expect(report.unfinished).toBe(0);
    expect((await client.getRun(started.id)).status).toBe("succeeded");
    await handle.close();
    await expect(fetch(`${handle.url}/health`)).rejects.toThrow();
  });

  it("interrupts a run still executing when the grace period ends, and the next start on the store continues it", async () => {
    const store = path.join(dir, "grace.sqlite");
    const first = await serve({ store, graceMs: 100 });
    const started = await first.client.run({ entry: "wait", input: {} }, { background: true });
    const report = await first.handle.close();
    handles.splice(handles.indexOf(first.handle), 1);
    expect(report.unfinished).toBe(1);
    const second = await serve({ store });
    const after = await second.client.getRun(started.id);
    expect(after.status).toBe("interrupted");
    const continued = await second.client.continueRun(started.id);
    expect(continued.status).toBe("succeeded");
    expect(continued.id).toBe(started.id);
  });

  it("starts a new worker when the project's worker dies, and the run it was executing can be continued", async () => {
    const { handle, client } = await serve();
    const started = await client.run({ entry: "wait", input: {} }, { background: true });
    // Kill it inside the run's 1.5 s tool step, once the input step is recorded (at most 1 s in).
    for (let waited = 0; waited < 1_000; waited += 50) {
      if ((await client.getRun(started.id)).steps.length >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const pid = handle.worker.info().pid!;
    process.kill(pid, "SIGKILL");
    let health: { status: string; worker: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      health = await (await fetch(`${handle.url}/health`)).json();
      if (health?.status === "ok" && handle.worker.info().pid !== pid) break;
    }
    expect(health).toMatchObject({ status: "ok", worker: "ready" });
    expect(handle.worker.info().pid).not.toBe(pid);
    expect((await client.getRun(started.id)).status).toBe("interrupted");
    expect((await client.continueRun(started.id)).status).toBe("succeeded");
  });

  it("keeps runs in the durable store across a restart", async () => {
    const store = path.join(dir, "durable.sqlite");
    const first = await serve({ store });
    const run = await first.client.run({ entry: "greet", input: "Grace" });
    await first.handle.close();
    handles.splice(handles.indexOf(first.handle), 1);
    const second = await serve({ store });
    const again = await second.client.getRun(run.id);
    expect(again.status).toBe("succeeded");
    expect(JSON.stringify(again.output)).toContain("Hello, Grace");
  });
});

describe("startsRun", () => {
  it("names the requests that start or continue a run, a chat message, a rerun and an experiment included", () => {
    expect(startsRun("POST", "/studio/v1/runs")).toBe(true);
    expect(startsRun("POST", "/studio/v1/runs/")).toBe(true);
    expect(startsRun("POST", "/studio/v1/threads/t1/runs")).toBe(true);
    expect(startsRun("POST", "/studio/v1/runs/r1/continue")).toBe(true);
    expect(startsRun("POST", "/studio/v1/runs/r1/resume")).toBe(true);
    expect(startsRun("POST", "/studio/v1/runs/r1/rerun")).toBe(true);
    expect(startsRun("POST", "/studio/v1/threads/t1/chat/messages")).toBe(true);
    expect(startsRun("POST", "/studio/v1/experiments")).toBe(true);
    expect(startsRun("POST", "/studio/v1/runs/r1/cancel")).toBe(false);
    expect(startsRun("GET", "/studio/v1/runs")).toBe(false);
    expect(startsRun("POST", "/studio/v1/threads")).toBe(false);
  });
});
