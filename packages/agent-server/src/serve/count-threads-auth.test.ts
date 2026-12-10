// Deterministic native authorization, real HTTP/worker and persisted SQLite threads; no live provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture(decision: string) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "count-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        return request.operationId === 'countThreads' || request.operationId === 'listThreads' ? ${decision} : { allow: true };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [id, owner, team] of [["a1", "alice", "red"], ["a2", "alice", "blue"], ["a3", "alice", "red"], ["b1", "bob", "red"]] as const) {
    seed.threads.create({ id, entryId: null, name: id, metadata: { owner, team, "omega:stamped": ["owner"] },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  }
  // A caller-set owner value is not stamped, so a scope never matches it.
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice", team: "red" },
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: "synthetic-count-deployment-token-000000000000000", storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const count = (body: unknown, headers: Record<string, string> = {}) => fetch(server.url + "/studio/v1/threads/count", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  const list = async (query: string) => (await (await fetch(`${server.url}/studio/v1/threads?limit=1${query}`)).json()) as { total: number };
  return { count, list, seen };
}

it("counts only the caller's scoped threads, exactly as listThreads totals them", async () => {
  const { count, list, seen } = await fixture("{ allow: true, filter: { owner: 'alice' } }");
  for (const [body, query, expected] of [
    [{}, "", 3], [{ metadata: { team: "red" } }, `&metadata=${encodeURIComponent(JSON.stringify({ team: "red" }))}`, 2],
    // The scope overrides the caller's own value for its keys.
    [{ metadata: { owner: "bob" } }, `&metadata=${encodeURIComponent(JSON.stringify({ owner: "bob" }))}`, 3]
  ] as const) {
    const response = await count(body, { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) });
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(await response.json()).toEqual({ count: expected });
    expect((await list(query)).total).toBe(expected);
  }
  expect(seen.find(request => request.operationId === "countThreads")).toMatchObject({
    resource: "threads", action: "search", method: "POST", pathname: "/studio/v1/threads/count", principal: { id: "alice" }
  });
}, 60_000);

it("a denying handler refuses the count with 403", async () => {
  const { count } = await fixture("{ allow: false, status: 403, reason: 'No thread search' }");
  const response = await count({});
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
}, 60_000);
