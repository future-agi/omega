import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/output-truncation-fixture", import.meta.url));
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-output-truncation-test-"));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function serve(env?: NodeJS.ProcessEnv) {
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`),
    ...(env === undefined ? {} : { env })
  });
  handles.push(handle);
  const call = (method: string, pathname: string, body?: unknown) => fetch(handle.url + pathname, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(50_000)
  });
  return { handle, call };
}

function envWithout(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (extra.OMEGA_OUTPUT_TRUNCATION_BYTES === undefined) delete env.OMEGA_OUTPUT_TRUNCATION_BYTES;
  return env;
}

async function infoLimit(env: NodeJS.ProcessEnv): Promise<unknown> {
  const { call } = await serve(env);
  const info = await (await call("GET", "/studio/v1/info")).json() as { limits: { outputTruncationBytes?: unknown } };
  return info.limits.outputTruncationBytes;
}

describe("served output byte cap", () => {
  it("a served run over the byte limit reports byte_limit on GET run and on studio.end", async () => {
    const { call } = await serve(envWithout());
    const info = await (await call("GET", "/studio/v1/info")).json() as { limits: { outputTruncationBytes: number } };
    const limit = info.limits.outputTruncationBytes;
    expect(limit).toBe(262144);
    const started = await call("POST", "/studio/v1/runs", { entry: "big", input: "go" });
    expect([200, 201, 202]).toContain(started.status);
    const { id } = await started.json() as { id: string };
    let run: { status: string; outputTruncation?: unknown } = { status: "running" };
    for (let attempt = 0; attempt < 200 && !["succeeded", "failed", "cancelled"].includes(run.status); attempt += 1) {
      run = await (await call("GET", `/studio/v1/runs/${encodeURIComponent(id)}`)).json() as typeof run;
      if (!["succeeded", "failed", "cancelled"].includes(run.status)) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const marker = { reason: "byte_limit", limitBytes: limit, keptBytes: limit, originalBytes: 1048576 };
    expect(run.status).toBe("succeeded");
    expect(run.outputTruncation).toEqual(marker);
    const stream = await call("GET", `/studio/v1/runs/${encodeURIComponent(id)}/stream?streamMode=events`);
    expect(stream.status).toBe(200);
    const text = await stream.text();
    const lines = text.split("\n");
    const at = lines.findIndex((line) => line === "event: studio.end");
    expect(at).toBeGreaterThanOrEqual(0);
    const dataLine = lines.slice(at).find((line) => line.startsWith("data: "));
    const end = JSON.parse((dataLine ?? "data: {}").slice(6)) as { runId?: string; outputTruncation?: unknown };
    expect(end.runId).toBe(id);
    expect(end.outputTruncation).toEqual(marker);
  }, 60_000);

  it("GET /studio/v1/info reports limits.outputTruncationBytes from OMEGA_OUTPUT_TRUNCATION_BYTES, false for 0 or off, or the 262144 default", async () => {
    expect(await infoLimit(envWithout())).toBe(262144);
    expect(await infoLimit(envWithout({ OMEGA_OUTPUT_TRUNCATION_BYTES: "4096" }))).toBe(4096);
    expect(await infoLimit(envWithout({ OMEGA_OUTPUT_TRUNCATION_BYTES: "0" }))).toBe(false);
    expect(await infoLimit(envWithout({ OMEGA_OUTPUT_TRUNCATION_BYTES: "off" }))).toBe(false);
  }, 60_000);
});
