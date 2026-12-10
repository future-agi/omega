// Actual auth policy, front proxy, Studio worker and SQLite; deterministic function-model fixture only.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule } from "@omega/studio";
import type { StudioRunView } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const ROOT = "/studio/v1/runs/batch";
const TOKEN = "synthetic-batch-deployment-token-00000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const batch = { runs: ["Ada", "Grace"].map(name => ({ entry: "greet", input: { name } })) };

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "runs-batch-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    auth: { path: "./auth.mjs:auth" }
  }));
  // Header identities are test credentials, not an example of production authentication.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'denied' ? 'denied' : 'allowed' }),
      auth: {
        'runs:create': request => {
          seen.push(request);
          return request.principal.id === 'denied'
            ? { allow: false, status: 403, reason: 'Run creation denied' } : { allow: true };
        },
        '*': () => ({ allow: true })
      }
    };
  `);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN,
    storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const call = (user: string, method: string, route: string, body?: unknown) => fetch(server.url + route, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const list = async () => {
    const response = await call("allowed", "GET", "/studio/v1/runs");
    expect(response.status).toBe(200);
    return response.json();
  };
  return { call, list, seen };
}

it("denies batch creation through runs:create with 403 and starts no runs", async () => {
  const f = await fixture();
  const before = await f.list();
  const response = await f.call("denied", "POST", ROOT, batch);
  expect(response.status).toBe(403);
  await response.text();
  expect(f.seen).toEqual([expect.objectContaining({ resource: "runs", action: "create", method: "POST", pathname: ROOT,
    principal: expect.objectContaining({ id: "denied" }) })]);
  expect(await f.list()).toEqual(before);
}, 60_000);

it("allows runs:create and forwards the batch to create two independently readable runs", async () => {
  const f = await fixture();
  const response = await f.call("allowed", "POST", ROOT, batch);
  expect(response.status).toBe(200);
  const { runs } = await response.json() as { runs: StudioRunView[] };
  expect(runs).toHaveLength(2);
  expect(new Set(runs.map(run => run.id)).size).toBe(2);
  expect(f.seen).toEqual([expect.objectContaining({ resource: "runs", action: "create", method: "POST", pathname: ROOT,
    principal: expect.objectContaining({ id: "allowed" }) })]);
  for (const run of runs) {
    expect(run).toMatchObject({ id: expect.any(String), entryId: "greet", threadId: null });
    const stored = await f.call("allowed", "GET", `/studio/v1/runs/${encodeURIComponent(run.id)}`);
    expect(stored.status).toBe(200);
    expect(await stored.json()).toMatchObject({ id: run.id, entryId: "greet", threadId: null });
    const joined = await f.call("allowed", "GET", `/studio/v1/runs/${encodeURIComponent(run.id)}/join`);
    expect(joined.status).toBe(200);
    expect(await joined.json()).toMatchObject({ id: run.id, status: "succeeded" });
  }
  expect((await f.list()).runs.map((run: StudioRunView) => run.id).sort()).toEqual(runs.map(run => run.id).sort());
}, 60_000);
