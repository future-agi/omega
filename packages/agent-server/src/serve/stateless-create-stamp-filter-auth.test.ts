// A filter-scoped caller's stateless create (createRun, createRunStream) may stamp a kept pause's thread only with metadata that
// satisfies its own filter. The refusal is up front: 403 before any run starts, nothing created. A thread run create is not a
// stamping create and is unaffected. The rule reads the one exported STAMPING_OPERATIONS list, so a new stamping operation cannot slip past.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { serveActionOf, serveIsStampingDecision, serveSecondActionOf, serveStampsNewThread, STAMPING_OPERATIONS } from "./auth/actions.js";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-stateless-create-stamp-filter-token-0";
const REASON = "A scoped caller's new thread must be stamped for its scope.";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

describe("the create-stamp filter rule covers every stamping operation", () => {
  it("STAMPING_OPERATIONS is a non-empty list of operations the auth table knows", () => {
    expect(Array.isArray(STAMPING_OPERATIONS)).toBe(true);
    expect(STAMPING_OPERATIONS.length).toBeGreaterThan(0);
    for (const operation of STAMPING_OPERATIONS) expect(serveActionOf(operation), operation).toBeDefined();
  });
  it("every member of STAMPING_OPERATIONS is a stamping create, and its first decision is the stamping decision", () => {
    for (const operation of STAMPING_OPERATIONS) {
      expect(serveStampsNewThread(operation), operation).toBe(true);
      const action = serveActionOf(operation)!;
      expect(serveIsStampingDecision({ operationId: operation, ...action }), `${operation} first decision`).toBe(true);
    }
  });
  it("importThread's second decision (runs:create) is not the stamping decision", () => {
    const second = serveSecondActionOf("importThread")!;
    expect(serveIsStampingDecision({ operationId: "importThread", ...second })).toBe(false);
  });
  it("an operation outside the list is not a stamping create (thread runs, reads, batch)", () => {
    for (const operation of ["createThreadRun", "createThreadRunStream", "createRunBatch", "getThread", "listThreads", "updateThread"]) {
      expect(STAMPING_OPERATIONS.includes(operation), operation).toBe(false);
      expect(serveStampsNewThread(operation), operation).toBe(false);
    }
  });
});

// alice: filter owner=alice, no stamp. mallory: filter owner=alice, stamp owner=bob. carol: filter owner=alice, stamp owner=alice. plain: no filter.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: String(headers['x-fixture-user'] ?? 'alice') }),
    auth: { '*': ({ principal }) => {
      const user = principal.id;
      if (user === 'alice') return { allow: true, filter: { owner: 'alice' } };
      if (user === 'mallory') return { allow: true, filter: { owner: 'alice' }, metadata: { owner: 'bob' } };
      if (user === 'carol') return { allow: true, filter: { owner: 'alice' }, metadata: { owner: 'alice' } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "stateless-stamp-"));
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

const input = { name: "Ada" };
const STATELESS: Array<[string, string]> = [["createRun", "/studio/v1/runs"], ["createRunStream", "/studio/v1/runs/stream"]];

describe("a stateless create whose allow carries a filter must stamp within that filter", () => {
  describe.each(STATELESS)("%s", (_name, route) => {
    it("a filter with no stamp is 403 before any run starts, and nothing is created", async () => {
      const f = await fixture();
      const before = await f.counts();
      const response = await f.call("POST", route, "alice", { input });
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(text).toContain(REASON);
      expect(await f.counts()).toEqual(before);
    }, 60_000);

    it("a stamp outside the filter is 403 before any run starts, and nothing is created", async () => {
      const f = await fixture();
      const before = await f.counts();
      const response = await f.call("POST", route, "mallory", { input });
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(text).toContain(REASON);
      expect(await f.counts()).toEqual(before);
    }, 60_000);

    it("a stamp outside the filter is refused with onCompletion keep too, with no thread", async () => {
      const f = await fixture();
      const before = await f.counts();
      const response = await f.call("POST", route, "mallory", { input, onCompletion: "keep" });
      const text = await response.text();
      expect(response.status, text).toBe(403);
      expect(text).toContain(REASON);
      expect(await f.counts()).toEqual(before);
    }, 60_000);

    it("a stamp that satisfies the filter runs, and a kept thread carries the stamp", async () => {
      const f = await fixture();
      const response = await f.call("POST", route, "carol", { input });
      const text = await response.text();
      expect(response.status, text).toBe(200);
      const kept = await f.call("POST", route, "carol", { input, onCompletion: "keep" });
      const keptText = await kept.text();
      expect(kept.status, keptText).toBe(200);
      const created = (await f.threads()).filter(thread => thread.id !== "src");
      expect(created.length).toBeGreaterThan(0);
      for (const thread of created) expect((thread.metadata as Record<string, unknown>).owner, thread.id).toBe("alice");
    }, 60_000);

    it("an allow with no filter is unchanged", async () => {
      const f = await fixture();
      const response = await f.call("POST", route, "plain", { input });
      const text = await response.text();
      expect(response.status, text).toBe(200);
    }, 60_000);
  });

  describe.each([["createThreadRun", "/studio/v1/threads/src/runs"], ["createThreadRunStream", "/studio/v1/threads/src/runs/stream"]])("%s is not a stamping create", (_name, route) => {
    it("a caller whose stamp is outside its filter still runs on a thread its filter matches", async () => {
      const f = await fixture();
      const response = await f.call("POST", route, "mallory", { input });
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expect(text).not.toContain(REASON);
    }, 60_000);
  });
});
