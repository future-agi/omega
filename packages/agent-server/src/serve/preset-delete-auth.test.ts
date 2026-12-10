// Deleting a preset with its threads through the serve front: deterministic native authorization, real HTTP/worker and
// persisted SQLite threads; no live provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { createPresetDeleteMount } from "./preset-delete.js";
import type { ServeMountContext } from "./mounts/types.js";
import { startAgentServer } from "./agent-server.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const AT = "2026-01-01T00:00:00.000Z";

async function fixture(options: { deletePreset?: boolean; listThreads?: boolean | "malformed" | "all"; deleteByIdFilter?: boolean; defaultPreset?: boolean } = {}) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "preset-delete-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        if (request.operationId === 'deletePreset') return ${options.deletePreset === false ? "{ allow: false, status: 403, reason: 'No' }" : "{ allow: true }"};
        if (request.operationId === 'listThreads') return ${options.listThreads === false ? "{ allow: false, status: 403, reason: 'No list' }" : options.listThreads === "malformed" ? "{ allow: true, filter: { owner: 5 } }" : options.listThreads === "all" ? "{ allow: true }" : "{ allow: true, filter: { owner: 'alice' } }"};
        if (request.operationId === 'deleteThread' && ${options.deleteByIdFilter === true}) return { allow: true, filter: { owner: 'alice' } };
        if (request.operationId === 'deleteThread') {
          const c = request.resourceContext;
          return c && c.state === 'found' && Object.hasOwn(c.metadata, 'deletable') && c.metadata.deletable === true
            ? { allow: true } : { allow: false, status: 403, reason: 'Private refusal details' };
        }
        return { allow: true };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const id of ["P", "Q"]) seed.presets.create({ id, entryId: "greet", name: id, description: null, config: {}, note: null, makeDefault: options.defaultPreset === true && id === "P", at: AT });
  for (const [id, owner, deletable, presetId] of [["a", "alice", true, "P"], ["b", "bob", true, "P"], ["c", "alice", false, "P"], ["d", "alice", true, "Q"]] as const) {
    seed.threads.create({ id, entryId: "greet", name: id, metadata: { owner, deletable, "omega:stamped": ["owner"] }, createdAt: AT, updatedAt: AT });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: "synthetic-preset-delete-token-000000000000000000", storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  // One real run per thread, started with its preset, so the runs record the preset the way a Studio run does.
  for (const [id, presetId] of [["a", "P"], ["b", "P"], ["c", "P"], ["d", "Q"]] as const) {
    const started = await fetch(`${server.url}/studio/v1/threads/${id}/runs`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "world", preset: { id: presetId } }) });
    expect(started.status, await started.clone().text()).toBeLessThan(300);
  }
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const del = (query: string, id = "P") => fetch(`${server.url}/studio/v1/presets/${id}${query}`, { method: "DELETE" });
  const remaining = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return { threads: store.threads.list().map(thread => thread.id).sort(), presets: ["P", "Q"].filter(id => store.presets.get(id) !== undefined) }; }
    finally { store.close(); }
  };
  return { del, seen, remaining };
}

it("deletes the preset's threads the caller may delete, hides the rest like unknown ids, and keeps other principals' threads", async () => {
  const { del, seen, remaining } = await fixture();
  const response = await del("?deleteThreads=true");
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain("Private refusal details");
  expect(JSON.parse(text)).toEqual({ presetId: "P", entryId: "greet", deletedVersions: 1, wasDefault: false,
    threads: { deleted: [{ threadId: "a", deletedRunIds: [expect.any(String)], keptRunIds: [] }], skipped: [{ threadId: "c", code: "thread_not_found" }], prunedCount: 1 } });
  // Bob's thread is outside alice's read scope: never listed, never asked about, never deleted.
  expect(seen.filter(request => request.operationId === "deleteThread").map(request => request.pathname).sort()).toEqual(["/studio/v1/threads/a", "/studio/v1/threads/c"]);
  expect(seen.filter(request => request.operationId === "deletePreset")).toHaveLength(1);
  expect(await remaining()).toEqual({ threads: ["b", "c", "d"], presets: ["Q"] });
}, 60_000);
it("deleting the entry's default preset with its threads still deletes only the caller's threads of that preset and answers wasDefault", async () => {
  const { del, remaining } = await fixture({ defaultPreset: true });
  const response = await del("?deleteThreads=true");
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(JSON.parse(text)).toEqual({ presetId: "P", entryId: "greet", deletedVersions: 1, wasDefault: true,
    threads: { deleted: [{ threadId: "a", deletedRunIds: [expect.any(String)], keptRunIds: [] }], skipped: [{ threadId: "c", code: "thread_not_found" }], prunedCount: 1 } });
  // Bob's thread and the other preset's thread are untouched.
  expect(await remaining()).toEqual({ threads: ["b", "c", "d"], presets: ["Q"] });
}, 60_000);
it("skips a listed thread that the delete handler's by-id filter hides as thread_not_found and never deletes it", async () => {
  const { del, remaining } = await fixture({ listThreads: "all", deleteByIdFilter: true });
  const response = await del("?deleteThreads=true");
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const threads = JSON.parse(text).threads as { deleted: Array<{ threadId: string }>; skipped: unknown[]; prunedCount: number };
  expect(threads.deleted.map(thread => thread.threadId).sort()).toEqual(["a", "c"]);
  expect(threads).toMatchObject({ skipped: [{ threadId: "b", code: "thread_not_found" }], prunedCount: 2 });
  expect(await remaining()).toEqual({ threads: ["b", "d"], presets: ["Q"] });
}, 60_000);
it("refuses a caller without assistants:delete at the front and deletes nothing", async () => {
  const { del, seen, remaining } = await fixture({ deletePreset: false });
  const response = await del("?deleteThreads=true");
  expect(response.status).toBe(403);
  expect(seen.filter(request => request.operationId === "deleteThread")).toEqual([]);
  expect(await remaining()).toEqual({ threads: ["a", "b", "c", "d"], presets: ["P", "Q"] });
}, 60_000);
it("answers an unknown preset with Studio's 404 and deletes no thread", async () => {
  const { del, remaining } = await fixture();
  const response = await del("?deleteThreads=true", "ghost");
  expect(response.status).toBe(404);
  expect(await remaining()).toEqual({ threads: ["a", "b", "c", "d"], presets: ["P", "Q"] });
}, 60_000);
it("leaves any other query to Studio: no deleteThreads keeps every thread, a bad value is a 400", async () => {
  const plain = await fixture();
  expect((await plain.del("")).status).toBe(200);
  expect(await plain.remaining()).toEqual({ threads: ["a", "b", "c", "d"], presets: ["Q"] });
  const bad = await fixture();
  expect((await bad.del("?deleteThreads=yes")).status).toBe(400);
  expect(await bad.remaining()).toEqual({ threads: ["a", "b", "c", "d"], presets: ["P", "Q"] });
}, 60_000);
it("PRESET-DELETE-LIST-REFUSED refuses the whole request with 403 when the caller may not list threads: nothing is deleted", async () => {
  const { del, seen, remaining } = await fixture({ listThreads: false });
  const response = await del("?deleteThreads=true");
  expect(response.status, await response.clone().text()).toBe(403);
  expect(seen.filter(request => request.operationId === "deleteThread")).toEqual([]);
  expect(await remaining()).toEqual({ threads: ["a", "b", "c", "d"], presets: ["P", "Q"] });
}, 60_000);
it("PRESET-DELETE-LIST-MALFORMED-FILTER refuses the whole request with 403 through the real front when the list filter is malformed: nothing is deleted", async () => {
  const { del, seen, remaining } = await fixture({ listThreads: "malformed" });
  const response = await del("?deleteThreads=true");
  const text = await response.text();
  expect(response.status, text).toBe(403);
  expect(JSON.parse(text).error).toMatchObject({ code: "forbidden" });
  expect(seen.filter(request => request.operationId === "deleteThread")).toEqual([]);
  expect(await remaining()).toEqual({ threads: ["a", "b", "c", "d"], presets: ["P", "Q"] });
}, 60_000);
it("PRESET-DELETE-NULL-SCOPE refuses with 403 forbidden when the thread list's scope is null (malformed or unscopable) even without a refusal: nothing is listed or deleted", async () => {
  const calls: Array<{ method: string; url: string }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
    calls.push({ method: init?.method ?? "GET", url });
    return new Response(JSON.stringify({ id: "P", entryId: "greet" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  cleanups.push(() => vi.unstubAllGlobals());
  const errors: Array<{ status: number; code: string; message: string }> = [];
  const sent: unknown[] = [];
  const mount = createPresetDeleteMount();
  const context = {
    pathname: "/studio/v1/presets/P", method: "DELETE", search: "?deleteThreads=true", upstream: { host: "127.0.0.1", port: 1, token: "synthetic-upstream-token" }, cors: {},
    req: { resume: () => undefined, headers: {} },
    authorizeScoped: async () => ({ scope: null }),
    sendError: (status: number, code: string, message: string) => { errors.push({ status, code, message }); },
    sendJson: (_status: number, value: unknown) => { sent.push(value); }
  } as unknown as ServeMountContext;
  await mount.handle(context);
  expect(errors).toEqual([{ status: 403, code: "forbidden", message: "The thread list's authorization scope is invalid; nothing was deleted." }]);
  expect(sent).toEqual([]);
  expect(calls.filter(call => call.method !== "GET")).toEqual([]);
  expect(calls.filter(call => call.url.includes("/studio/v1/threads"))).toEqual([]);
}, 60_000);
// 403: the front's own refusal; 400: Studio's own answer for a flag spelling the front does not forward. %74rue decodes to true, so the front sees it as the flag.
const EXPECTED: Record<string, number> = {
  "?deleteThreads=true&x=1": 400, "?deleteThreads=true&deleteThreads=true": 400, "?deleteThreads=%74rue": 403, "?DeleteThreads=true": 400, "?deleteThreads=TRUE": 400
};
it("PRESET-DELETE-BYPASS no variant of the flag reaches a thread without per-thread authorization", async () => {
  for (const query of ["?deleteThreads=true&x=1", "?deleteThreads=true&deleteThreads=true", "?deleteThreads=%74rue", "?DeleteThreads=true", "?deleteThreads=TRUE"]) {
    const { del, seen, remaining } = await fixture();
    const response = await del(query);
    expect(response.status, query).toBe(EXPECTED[query]);
    expect(seen.filter(request => request.operationId === "deleteThread"), query).toEqual([]);
    expect((await remaining()).threads, query).toEqual(["a", "b", "c", "d"]);
  }
}, 120_000);
