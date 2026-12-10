// Deterministic native authorization, real HTTP/worker and persisted SQLite threads; no live provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture(scoped = false, refusalStatus = 403, withRuns = false) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "prune-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        if (request.operationId === 'pruneThreads') return ${scoped ? "{ allow: true, filter: { owner: 'alice' } }" : "{ allow: true }"};
        if (request.operationId === 'deleteThread') {
          const c = request.resourceContext;
          return ${scoped ? "true" : "c && c.state === 'found' && Object.hasOwn(c.metadata, 'deletable') && c.metadata.deletable === true"}
            ? { allow: true } : { allow: false, status: ${refusalStatus}, reason: 'Private refusal details' };
        }
        return { allow: true };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [id, owner, deletable] of [["a", "alice", true], ["b", "bob", false]] as const) {
    seed.threads.create({ id, entryId: null, name: id, metadata: { owner, deletable, "omega:stamped": ["owner"] },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: "synthetic-prune-deployment-token-000000000000000", storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  if (withRuns) {
    // Two finished runs per thread, so keep_latest has an older run to trim (seeded after start, which sweeps unknown rows).
    const runs = await StudioDevStore.open({ location: storePath });
    try {
      for (const id of ["a", "b"]) for (const [index, at] of ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:02.000Z"].entries()) {
        runs.sqlite.prepare(`INSERT INTO studio_runs
          (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
          VALUES (?, 'greet', 'succeeded', 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(`run-${id}-${index}`, at, at, at);
        runs.threads.link({ runId: `run-${id}-${index}`, threadId: id, entryId: null, createdAt: at });
      }
    } finally { runs.close(); }
  }
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const prune = (headers: Record<string, string> = {}, body: unknown = { threadIds: ["a", "b", "unknown"] }) => fetch(server.url + "/studio/v1/threads/prune", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  const remaining = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.list().map(thread => thread.id); } finally { store.close(); }
  };
  const runsOf = async (threadId: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.runsOf(threadId); } finally { store.close(); }
  };
  return { prune, seen, remaining, runsOf };
}
it("prune asks deleteThread for each id with native metadata and hides denied threads exactly like unknown ids", async () => {
  const { prune, seen, remaining } = await fixture();
  const response = await prune();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: [{ threadId: "a", deletedRunIds: [], keptRunIds: [] }],
    skipped: [{ threadId: "b", code: "thread_not_found" }, { threadId: "unknown", code: "thread_not_found" }], prunedCount: 1 });
  const decisions = seen.filter(request => request.operationId === "deleteThread");
  expect(decisions).toHaveLength(3);
  expect(decisions[0]).toMatchObject({ resource: "threads", action: "delete", method: "DELETE", pathname: "/studio/v1/threads/a",
    principal: { id: "alice" }, resourceContext: { kind: "thread", state: "found", metadata: { deletable: true } } });
  expect(decisions[1]).toMatchObject({ resourceContext: { kind: "thread", state: "found", threadId: "b", metadata: { deletable: false } } });
  expect(decisions[2]).toMatchObject({ resourceContext: { kind: "thread", state: "missing", threadId: "unknown" } });
  expect(await remaining()).toEqual(["b"]);
}, 60_000);
it("prune with only allowed ids still deletes them and decides every id before the first deletion", async () => {
  const { prune, seen, remaining } = await fixture();
  const response = await prune({}, { threadIds: ["a"] });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ prunedCount: 1 });
  expect(seen.filter(request => request.operationId === "deleteThread")).toHaveLength(1);
  expect(await remaining()).toEqual(["b"]);
}, 60_000);
it("prune honors the principal scope even when every per-thread policy allows deletion", async () => {
  const { prune, remaining } = await fixture(true);
  const response = await prune({ "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: [{ threadId: "a", deletedRunIds: [], keptRunIds: [] }],
    skipped: [{ threadId: "b", code: "thread_not_found" }, { threadId: "unknown", code: "thread_not_found" }], prunedCount: 1 });
  expect(await remaining()).toEqual(["b"]);
}, 60_000);
it("prune does not forward expiry or cron cleanup headers to delegated deletions", async () => {
  const { prune } = await fixture();
  const response = await prune({ "x-omega-expire-before": "invalid", "x-omega-cron-cleanup": "terminal" }, { threadIds: ["a"] });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ prunedCount: 1 });
}, 60_000);
it.each([["a", "a"], ["a", "\ud800"]])("prune validates all ids before asking per-thread policies or deleting anything %#", async (...threadIds) => {
  const { prune, seen, remaining } = await fixture();
  const response = await prune({}, { threadIds });
  expect(response.status).toBe(400);
  expect(seen.filter(request => request.operationId === "deleteThread")).toEqual([]);
  expect((await remaining()).sort()).toEqual(["a", "b"]);
}, 60_000);
it("prune forwards updatedBefore to the server's per-thread check", async () => {
  const { prune, remaining } = await fixture();
  // Thread a was last updated 2026-01-01: a cutoff at that instant keeps it, a later cutoff deletes it.
  const kept = await (await prune({}, { threadIds: ["a"], updatedBefore: "2026-01-01T00:00:00.000Z" })).json();
  expect(kept).toEqual({ deleted: [], skipped: [{ threadId: "a", code: "thread_changed" }], prunedCount: 0 });
  expect(await remaining()).toContain("a");
  const gone = await (await prune({}, { threadIds: ["a"], updatedBefore: "2026-01-02T00:00:00.000Z" })).json();
  expect(gone).toMatchObject({ deleted: [{ threadId: "a" }], prunedCount: 1 });
});
it("prune keep_latest skips a refused id as thread_not_found and trims only the allowed one", async () => {
  const { prune, remaining, runsOf } = await fixture(false, 403, true);
  expect(await runsOf("a")).toEqual(["run-a-0", "run-a-1"]);
  const response = await prune({}, { threadIds: ["a", "b", "unknown"], strategy: "keep_latest" });
  expect(response.status).toBe(200);
  const answer = await response.json();
  expect(answer.pruned).toMatchObject([{ threadId: "a", deletedRunIds: ["run-a-0"], keptRunIds: [] }]);
  expect(answer.skipped).toEqual([{ threadId: "b", code: "thread_not_found" }, { threadId: "unknown", code: "thread_not_found" }]);
  expect(JSON.stringify(answer)).not.toContain("Private refusal details");
  expect((await remaining()).sort()).toEqual(["a", "b"]);
  expect(await runsOf("a")).toEqual(["run-a-1"]);
  expect(await runsOf("b")).toEqual(["run-b-0", "run-b-1"]);
}, 60_000);
it.each([403, 404])("prune answers a forbidden id (policy status %i) byte-for-byte like a missing id, and deletes nothing for either", async (status) => {
  const { prune, remaining } = await fixture(false, status);
  const forbidden = await prune({}, { threadIds: ["b"] }), missing = await prune({}, { threadIds: ["unknown"] });
  expect(forbidden.status).toBe(200);
  expect(missing.status).toBe(forbidden.status);
  const forbiddenText = await forbidden.text(), missingText = await missing.text();
  expect(missingText.replace("unknown", "b")).toBe(forbiddenText);
  expect(JSON.parse(forbiddenText)).toEqual({ deleted: [], skipped: [{ threadId: "b", code: "thread_not_found" }], prunedCount: 0 });
  expect(forbidden.headers.get("content-type")).toBe(missing.headers.get("content-type"));
  expect((await remaining()).sort()).toEqual(["a", "b"]);
}, 60_000);
it("prune with one permitted, one forbidden and one missing id deletes only the permitted one and lists the others alike, in request order", async () => {
  const { prune, remaining } = await fixture();
  const response = await prune({}, { threadIds: ["b", "a", "unknown"] });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: [{ threadId: "a", deletedRunIds: [], keptRunIds: [] }],
    skipped: [{ threadId: "b", code: "thread_not_found" }, { threadId: "unknown", code: "thread_not_found" }], prunedCount: 1 });
  expect(await remaining()).toEqual(["b"]);
}, 60_000);
