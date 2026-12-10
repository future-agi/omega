// A scoped caller's new thread must carry a stamp that satisfies its filter. The handler is RAW (it never reads
// resourceContext). Every create that stamps a new thread asks one decision; when that allow carries a `filter`, its
// `metadata` stamp must satisfy it (every filter entry an own, equal metadata entry), else 403 and nothing is created.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-scoped-create-stamp-deployment-token-00";
const REASON = "A scoped caller's new thread must be stamped for its scope.";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// alice: (a) filter owner=principal, no stamp. mallory: (b) filter owner=alice, stamp owner=bob. carol: (c) filter owner=alice,
// stamp owner=alice. plain: (d) no filter. The filter is matched on every by-id read; only a create reads the stamp.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: String(headers['x-fixture-user'] ?? 'alice') }),
    auth: { '*': ({ principal }) => {
      const user = principal.id;
      if (user === 'alice') return { allow: true, filter: { owner: user } };
      if (user === 'mallory') return { allow: true, filter: { owner: 'alice' }, metadata: { owner: 'bob' } };
      if (user === 'carol') return { allow: true, filter: { owner: 'alice' }, metadata: { owner: 'alice' } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "scoped-create-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "src", entryId: "greet", name: "source", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, route: string, user: string, body?: unknown) => fetch(server.url + route, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
  });
  // Every table's row count read through the store, so a thread, run, link, copy or import anywhere shows.
  const counts = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try {
      return JSON.stringify(store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
        .map(row => [row.name, store.sqlite.prepare(`SELECT COUNT(*) AS n FROM "${String(row.name).replaceAll('"', '""')}"`).get()?.n]));
    } finally { store.close(); }
  };
  const threads = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.list(); } finally { store.close(); }
  };
  return { call, counts, threads };
}

const importBody = () => ({
  entryId: "greet", name: "Imported", source: { url: "https://staging.example.test", threadId: "t_src" },
  runs: [{ runId: "r_src", checkpoints: [{
    id: "cp1", phase: "finished", superstep: 0, createdAt: at, completedNodeIds: [], scheduledNodeIds: [],
    matchedEdgeIds: [], nextNodeIds: [], state: {}
  }] }]
});
const input = { name: "Ada" };
// [path name, method, route, body, the id the created thread has (when the route names it), success status]
const CREATES: Array<[string, string, string, unknown, string | undefined]> = [
  ["createThread", "POST", "/studio/v1/threads", {}, undefined],
  ["createThreadRun ifNotExists create", "POST", "/studio/v1/threads/ghost/runs", { input, ifNotExists: "create" }, "ghost"],
  ["createThreadRunStream ifNotExists create", "POST", "/studio/v1/threads/ghost/runs/stream", { input, ifNotExists: "create" }, "ghost"],
  ["copyThread target", "POST", "/studio/v1/threads/src/copy", {}, undefined],
  ["importThread", "POST", "/studio/v1/threads/import", importBody(), undefined],
  ["createRun keep", "POST", "/studio/v1/runs", { input, onCompletion: "keep" }, undefined],
  ["createRunStream keep", "POST", "/studio/v1/runs/stream", { input, onCompletion: "keep" }, undefined],
  ["createRunBatch keep", "POST", "/studio/v1/runs/batch", { runs: [{ input, onCompletion: "keep" }] }, undefined]
];

describe("a scoped caller's new thread must be stamped for its scope", () => {
  describe.each(CREATES)("%s", (_name, method, route, body, id) => {
    it("(a) a filter with no stamp is 403, and nothing is created", async () => {
      const f = await fixture();
      const before = await f.counts();
      const response = await f.call(method, route, "alice", body);
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(text).toContain(REASON);
      expect(await f.counts()).toEqual(before);
    }, 60_000);

    it("(b) a stamp that does not satisfy the filter is 403, and nothing is created", async () => {
      const f = await fixture();
      const before = await f.counts();
      const response = await f.call(method, route, "mallory", body);
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(text).toContain(REASON);
      expect(await f.counts()).toEqual(before);
    }, 60_000);

    it("(c) a stamp that satisfies the filter creates the thread stamped, readable through the by-id matcher", async () => {
      const f = await fixture();
      const response = await f.call(method, route, "carol", body);
      const text = await response.text();
      expect(response.status, text).toBeLessThan(300);
      const created = (await f.threads()).filter(thread => thread.id !== "src" && (thread.metadata as Record<string, unknown>).owner === "alice");
      expect(created.length).toBeGreaterThan(0);
      const target = id ?? created[0]!.id;
      const read = await f.call("GET", `/studio/v1/threads/${encodeURIComponent(target)}`, "carol");
      expect(read.status, await read.text()).toBe(200);
    }, 60_000);

    it("(d) no filter is created as before", async () => {
      const f = await fixture();
      const before = (await f.threads()).length;
      const response = await f.call(method, route, "plain", body);
      const text = await response.text();
      expect(response.status, text).toBeLessThan(300);
      expect((await f.threads()).length).toBeGreaterThan(before);
    }, 60_000);
  });
});
