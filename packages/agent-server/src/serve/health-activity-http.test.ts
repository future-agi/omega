// `GET /health` on a real agent server: anonymous callers get today's body; only a valid serve token adds
// `activity.inFlight`, and a missing, wrong or expired token gets the anonymous body byte for byte (fi-security #9465).
// Real worker + front server, dependency-free module fixtures, no Docker or external services.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer, withoutServerToken, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const handles: AgentServerHandle[] = [];
const dirs: string[] = [];

afterEach(async () => {
  try {
    await Promise.all(handles.splice(0).map((handle) => handle.close()));
  } finally {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  }
});

async function serve() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-health-activity-")));
  dirs.push(dir);
  const projectPath = path.join(dir, "project");
  await mkdir(projectPath);
  await writeFile(path.join(projectPath, "entry.mjs"), `export const workflow = {
    id: "echo", name: "Echo",
    nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
    edges: [{ id: "e", source: "input", target: "final" }]
  };\n`);
  await writeFile(path.join(projectPath, "omega.studio.json"), JSON.stringify({ name: "health-activity", entries: [{ id: "good", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath, host: "127.0.0.1", port: 0, token, storePath: path.join(dir, "runs.sqlite"),
    env: { ...withoutServerToken(process.env) }, allowOrigins: ["https://allowed.example"]
  });
  handles.push(handle);
  return { handle, token };
}

describe("omega serve health activity", { timeout: 60_000 }, () => {
  it("anonymous health keeps today's body, with no activity, from any origin", async () => {
    const { handle } = await serve();
    const anonymous = await fetch(`${handle.url}/health`);
    expect(anonymous.status).toBe(200);
    const text = await anonymous.text();
    expect(JSON.parse(text)).toEqual({ status: "ok", worker: "ready", deployment: null, stopped: null });
    const foreign = await fetch(`${handle.url}/health`, { headers: { origin: "https://foreign.example" } });
    expect(foreign.status).toBe(200);
    expect(await foreign.text()).toBe(text);
  });

  it("a missing, wrong or expired token gets the anonymous body byte for byte, with 200", async () => {
    const { handle, token } = await serve();
    const anonymous = await (await fetch(`${handle.url}/health`)).text();
    const other = await serve();
    for (const authorization of ["Bearer not-the-serve-token", `Bearer ${token}x`, `Bearer ${other.token}`, "Basic not-a-credential", "Bearer"]) {
      const response = await fetch(`${handle.url}/health`, { headers: { authorization } });
      expect(response.status, authorization.slice(0, 12)).toBe(200);
      expect(await response.text(), authorization.slice(0, 12)).toBe(anonymous);
    }
  });

  it("an x-omega header or a cookie with the token does not add the activity count", async () => {
    const { handle, token } = await serve();
    const anonymous = await (await fetch(`${handle.url}/health`)).text();
    for (const headers of [{ "x-omega-actor": "operator" }, { cookie: `omega_token=${token}` }, { "x-omega-project-authorization": `Bearer ${token}` }]) {
      const response = await fetch(`${handle.url}/health`, { headers });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(anonymous);
    }
  });

  it("a valid serve token adds activity.inFlight, one whole number", async () => {
    const { handle, token } = await serve();
    const response = await fetch(`${handle.url}/health`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const body = await response.json() as { activity?: Record<string, unknown> };
    expect(body.activity).toEqual({ inFlight: 0 });
    expect(Object.keys(body.activity!)).toEqual(["inFlight"]);
  });

  it("HEAD answers no body, with or without the token", async () => {
    const { handle, token } = await serve();
    for (const headers of [{}, { authorization: `Bearer ${token}` }]) {
      const head = await fetch(`${handle.url}/health`, { method: "HEAD", headers });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    }
  });
});
