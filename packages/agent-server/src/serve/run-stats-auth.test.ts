// The run stats route is authorized as runs:search (listRuns): a denied caller is refused and a filtered caller sees only its
// scope's counts and no server-wide worker capacity.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-stats-auth-token-000000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(auth: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-stats-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), auth);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const get = (route: string, user = "a") => fetch(server.url + route, { headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user } });
  const post = (route: string, user: string, body: unknown) => fetch(server.url + route, { method: "POST", signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { server, get, post };
}

describe("GET /studio/v1/runs/stats authorization", { timeout: 90_000 }, () => {
  it("is refused to a caller denied listRuns, with the same status", async () => {
    const { get } = await serve(`export const auth = {
      authenticate: () => ({ kind: 'user', id: 'u' }),
      auth: { 'runs:search': () => ({ allow: false, status: 403, reason: 'no' }), '*': () => ({ allow: true }) } };`);
    expect((await get("/studio/v1/runs")).status).toBe(403);
    expect((await get("/studio/v1/runs/stats")).status).toBe(403);
  });

  it("counts only the runs a filtered caller's scope covers and omits the server-wide workers", async () => {
    const { get, post } = await serve(`export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'a' }),
      auth: {
        'threads:create': (request) => ({ allow: true, metadata: { tenant: request.principal.id } }),
        'runs:search': (request) => request.principal.id === 'a' ? { allow: true, filter: { tenant: 'a' } } : { allow: true },
        '*': () => ({ allow: true })
      } };`);
    const runOn = async (user: string) => {
      const thread = (await (await post("/studio/v1/threads", user, {})).json()).id as string;
      const started = await post(`/studio/v1/threads/${thread}/runs`, user, { entry: "greet", input: "Ada" });
      expect(started.status).toBe(200);
    };
    await runOn("a");
    await runOn("b");
    await runOn("b");
    const scoped = await (await get("/studio/v1/runs/stats", "a")).json();
    expect(scoped.runs.succeeded).toBe(1);
    expect(scoped.lifecycle.count).toBe(1);
    expect(scoped.workers).toBeUndefined();
    const whole = await (await get("/studio/v1/runs/stats", "b")).json();
    expect(whole.runs.succeeded).toBe(3);
    expect(whole.workers).toBeDefined();
    // The same scope applies to the run list, so the two never disagree.
    expect((await (await get("/studio/v1/runs", "a")).json()).total).toBe(1);
  });
});
