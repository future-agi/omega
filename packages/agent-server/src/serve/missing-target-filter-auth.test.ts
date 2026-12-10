// A filter-scoped caller cannot create or upsert at a missing thread or run id. The handler is RAW (it never reads
// resourceContext) and returns { allow: true, filter: { owner: principal.id }, metadata: { owner: principal.id } } (a scoped caller's
// creates must stamp for its scope); a filter-bearing allow on a missing
// target is let through, so every route that could create at that id must answer not-found itself.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-missing-target-deployment-token-0000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "missing-target-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => headers['x-fixture-user'] === 'operator' ? { kind: 'user', id: 'operator' } : { kind: 'user', id: 'alice' },
      auth: { '*': ({ principal }) => principal.id === 'operator' ? { allow: true } : { allow: true, filter: { owner: principal.id }, metadata: { owner: principal.id } } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-a", entryId: "greet", name: "alice", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  await importUserModule("./auth.mjs", dir);
  const call = (method: string, route: string, user: string, body?: unknown) => fetch(server.url + route, {
    method, headers: { "x-fixture-user": user, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  // Every table's row count: a create or upsert anywhere shows.
  const counts = () => JSON.stringify(store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => [row.name, store.sqlite.prepare(`SELECT COUNT(*) AS n FROM "${String(row.name).replaceAll('"', '""')}"`).get()?.n]));
  return { call, store, counts };
}

const T = "/studio/v1/threads/ghost-thread", R = "/studio/v1/runs/ghost-run";
// [operationId, method, route, body]: every operation that writes, on an id no thread or run has.
const WRITES: Array<[string, string, string, unknown?]> = [
  ["updateThread", "PATCH", T, { name: "taken", metadata: { owner: "alice" } }],
  ["updateThreadState", "POST", `${T}/state`, { values: { a: 1 } }],
  ["copyThread", "POST", `${T}/copy`, {}],
  ["deleteThread", "DELETE", T],
  ["createThreadRun", "POST", `${T}/runs`, { input: "Ada" }],
  ["createThreadRunStream", "POST", `${T}/runs/stream`, { input: "Ada" }],
  ["sendChatMessage", "POST", `${T}/chat/messages`, { content: "hi" }],
  ["editChatMessage", "POST", `${T}/chat/turns/t1/edit`, { content: "hi" }],
  ["retryChatReply", "POST", `${T}/chat/replies/ghost-run/retry`, {}],
  ["putRunBreakpoints", "PUT", `${R}/breakpoints`, { before: ["greet"] }],
  ["createRunMemory", "POST", `${R}/memory`, { content: "planted" }],
  ["updateRunMemory", "PATCH", `${R}/memory/rec-1`, { content: "planted" }],
  ["deleteRunMemory", "DELETE", `${R}/memory/rec-1`],
  ["deleteRun", "DELETE", R],
  ["cancelRun", "POST", `${R}/cancel`, {}],
  ["resumeRun", "POST", `${R}/resume`, { checkpointId: "cp-1" }],
  ["continueRun", "POST", `${R}/continue`, {}],
  ["rerunRun", "POST", `${R}/rerun`, {}],
  ["forkRun", "POST", `${R}/fork`, { checkpointId: "cp-1" }],
  ["evaluateRun", "POST", `${R}/evaluations`, { evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] }],
  ["resolveInterrupt", "POST", "/studio/v1/interrupts/ghost-run:approval:k1/resolve", { decision: "approve" }]
];

describe("a filter-scoped caller at a missing thread or run id", () => {
  it.each(WRITES)("%s answers not-found and leaves nothing at the id", async (_operationId, method, route, body) => {
    const f = await fixture();
    const before = f.counts();
    const response = await f.call(method, route, "alice", body);
    expect(response.status, `${method} ${route}: ${await response.clone().text()}`).toBe(404);
    expect(f.counts()).toEqual(before);
    expect(f.store.threads.get("ghost-thread")).toBeUndefined();
    expect(f.store.threads.linkOf("ghost-run")).toBeUndefined();
  }, 60_000);

  it("a thread run that asks ifNotExists create passes threads:create first, so it is createThread's own path", async () => {
    const f = await fixture();
    const created = await f.call("POST", `${T}/runs`, "alice", { input: "Ada", ifNotExists: "create" });
    expect(created.status).toBe(200);
    expect(f.store.threads.get("ghost-thread")).toBeDefined();
  }, 60_000);

  it("an unscoped operator keeps the route's own behaviour: missing is 404 or the route's validation error, never a create", async () => {
    const f = await fixture();
    for (const [, method, route, body] of WRITES.filter(([operationId]) => !operationId.startsWith("createThreadRun"))) {
      const before = f.counts();
      const response = await f.call(method, route, "operator", body);
      expect([400, 404, 409, 422], `${method} ${route}`).toContain(response.status);
      expect(f.counts()).toEqual(before);
    }
  }, 120_000);
});
