import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

// A refused read of a run's totals (GET /studio/v1/runs/{runId}/totals) names the decision that refused it
// (`details.decision`: runs:read) with the policy's own message, as run analytics does, so a reader such as
// `omega runs stats` can say which permission the run needs. A caller the policy admits reads the totals.

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-totals-decision-token-0000000000000000000";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const AUTH = `export const auth = {
  authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
  auth: {
    'threads:create': ({ principal }) => ({ allow: true, metadata: { owner: 'team' } }),
    'runs:read': ({ principal }) => principal.id === 'noread' ? { allow: false, status: 403, reason: 'noread may not read run details.' } : { allow: true, filter: { owner: 'team' } },
    '*': () => ({ allow: true })
  }
};`;

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-totals-decision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), AUTH);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return async (route: string, user: string, body?: unknown) => {
    const response = await fetch(server.url + route, { signal: AbortSignal.timeout(30_000), method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as unknown };
  };
}

describe("a refused read of a run's totals names the decision that refused it", { timeout: 90_000 }, () => {
  it("marks a runs:read refusal with details.decision and keeps the policy's message", async () => {
    const call = await serve();
    const thread = await call("/studio/v1/threads", "alice", { metadata: {} });
    expect(thread.status).toBe(201);
    const created = await call(`/studio/v1/threads/${encodeURIComponent((thread.body as { id: string }).id)}/runs`, "alice", { entry: "greet", input: { name: "Ada" } });
    expect(created.status).toBe(200);
    const runId = (created.body as { id: string }).id;
    expect(await call(`/studio/v1/runs/${encodeURIComponent(runId)}/totals`, "noread")).toEqual({
      status: 403, body: { error: { code: "forbidden", message: "noread may not read run details.", details: { decision: "runs:read" } } }
    });
    const read = await call(`/studio/v1/runs/${encodeURIComponent(runId)}/totals`, "alice");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ runId });
  });
});
