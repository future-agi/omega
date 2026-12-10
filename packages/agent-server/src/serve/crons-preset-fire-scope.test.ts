// A schedule re-checks its preset when it FIRES, under the scope its creator had when it was created: a preset that left
// that scope (or was deleted) refuses the firing with a fixed, value-free code, and a firing that goes ahead carries the
// creator's scope so the run resolves its preset under it. Real SQLite storage and the mount; only Studio's HTTP is replaced.
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { StudioDevStore, type StudioProject } from "@omega/studio";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { bindThreadResourceAuth } from "./auth/thread-resources.js";
import { serveCronFire, serveCrons } from "./crons.js";
import type { ServeMountContext } from "./mounts/types.js";

const AT = "2026-11-12T10:00:30.000Z";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.unstubAllGlobals(); for (const close of cleanups.splice(0).reverse()) await close(); });

const SCOPED: ServeAuthHandlers = { "*": () => ({ allow: true, filter: { owner: "alice" } }) };

async function fixture(auth?: ServeAuthHandlers) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-fire-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const upstream = { host: "127.0.0.1", port: 9876, token: "synthetic-loopback-cron-token" };
  let sequence = 0;
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: `run_${++sequence}`, status: "queued", threadId: null }), { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  let crons: ReturnType<typeof serveCrons>;
  crons = serveCrons({
    devStore, upstream, clock: () => Date.parse(AT), checkRun: true, runEvents: true, tokenDigest: "ab".repeat(32),
    project: () => ({ entries: [{ id: "greet" }] } as unknown as StudioProject),
    auth: bindThreadResourceAuth(auth, devStore, () => crons.store)
  });
  cleanups.push(() => crons.stop());
  const preset = (id: string, owner: string) => devStore.presets.create({
    id, entryId: "greet", name: `Setting ${id}`, description: null, config: { metadata: { team: id } }, note: null, makeDefault: false,
    at: AT, stamp: { owner }
  });
  const call = async (method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const req = Object.assign(Readable.from(text === "" ? [] : [Buffer.from(text)]), {
      headers, rawHeaders: Object.entries(headers).flatMap(([key, value]) => [key, value])
    }) as unknown as IncomingMessage;
    let answer: { status: number; body: any } | undefined;
    const context = {
      req, res: { headersSent: false, destroyed: false }, method, pathname, cors: {}, principal: { kind: "user", id: "alice" },
      sendJson: (status: number, result: unknown) => { answer = { status, body: result }; },
      sendError: (status: number, code: string, message: string) => { answer = { status, body: { error: { code, message } } }; }
    } as unknown as ServeMountContext;
    await crons.mount.handle(context);
    expect(answer).toBeDefined();
    return answer!;
  };
  const createCron = async (presetId: string | null) => {
    const made = await call("POST", "/studio/v1/crons", { schedule: "@hourly", entry: "greet", input: "Ada", preset: presetId === null ? null : { id: presetId } });
    expect([made.status, JSON.stringify(made.body)]).toEqual([201, JSON.stringify(made.body)]);
    return crons.store.get(made.body.id)!;
  };
  const fire = (cron: NonNullable<ReturnType<typeof crons.store.get>>) =>
    serveCronFire(upstream, crons.store, undefined, devStore.presets)({ cron, scheduledAt: AT, idempotencyKey: `fire-${cron.id}` });
  return { devStore, fetcher, preset, createCron, fire, crons, call };
}

it("a schedule whose preset left the creator's scope is refused when it fires (fixed code, no values)", async () => {
  const f = await fixture(SCOPED);
  f.preset("p_alice", "alice");
  const cron = await f.createCron("p_alice");
  f.devStore.sqlite.prepare("UPDATE studio_presets SET stamp_json = ? WHERE id = ?").run(JSON.stringify({ owner: "bob" }), "p_alice");
  const outcome = await f.fire(cron);
  expect(outcome).toEqual({ skipped: "preset_not_covered" });
  expect(JSON.stringify(outcome)).not.toMatch(/p_alice|alice|bob|owner/);
  expect(f.fetcher).not.toHaveBeenCalled();
});

it("a schedule whose preset was deleted and re-created under another scope is refused when it fires", async () => {
  const f = await fixture(SCOPED);
  f.preset("p_alice", "alice");
  const cron = await f.createCron("p_alice");
  f.devStore.sqlite.prepare("DELETE FROM studio_presets WHERE id = ?").run("p_alice");
  f.devStore.sqlite.prepare("DELETE FROM studio_preset_versions WHERE preset_id = ?").run("p_alice");
  expect(await f.fire(cron)).toEqual({ skipped: "preset_not_covered" });
  f.preset("p_alice", "bob");
  expect(await f.fire(cron)).toEqual({ skipped: "preset_not_covered" });
  expect(f.fetcher).not.toHaveBeenCalled();
});

it("a schedule whose preset is still covered fires under the creator's scope", async () => {
  const f = await fixture(SCOPED);
  f.preset("p_alice", "alice");
  const cron = await f.createCron("p_alice");
  expect(cron.scope).toEqual({ owner: "alice" });
  const outcome = await f.fire(cron);
  expect(outcome).toMatchObject({ runId: expect.any(String) });
  const init = f.fetcher.mock.calls[0]![1] as RequestInit;
  expect(new Headers(init.headers).get("x-omega-thread-scope")).toBe(JSON.stringify({ owner: "alice" }));
});

it("unscoped schedules fire as before", async () => {
  const f = await fixture();
  const cron = f.crons.store.create({
    threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab",
    request: { entry: "greet", input: "Ada", preset: { id: "anything" } }
  });
  expect(cron.scope).toBeUndefined();
  expect(await f.fire(cron)).toMatchObject({ runId: expect.any(String) });
  const init = f.fetcher.mock.calls[0]![1] as RequestInit;
  expect(new Headers(init.headers).has("x-omega-thread-scope")).toBe(false);
});

it("a scoped schedule with preset null fires", async () => {
  const f = await fixture(SCOPED);
  const cron = await f.createCron(null);
  expect(cron.scope).toEqual({ owner: "alice" });
  expect(await f.fire(cron)).toMatchObject({ runId: expect.any(String) });
  const init = f.fetcher.mock.calls[0]![1] as RequestInit;
  expect(new Headers(init.headers).get("x-omega-thread-scope")).toBe(JSON.stringify({ owner: "alice" }));
});

it("updating a schedule never changes its stored scope", async () => {
  // A scoped caller may touch only a cron whose owner a thread stamp proves, so the schedule is bound to the caller's own thread.
  let scoped = true;
  const f = await fixture({ "*": () => (scoped ? { allow: true, filter: { owner: "alice" } } : { allow: true }) });
  f.preset("p_alice", "alice");
  f.devStore.threads.create({ id: "thread_alice", entryId: "greet", name: "alice", metadata: { owner: "alice", "omega:stamped": ["owner"] }, createdAt: AT, updatedAt: AT });
  const made = await f.call("POST", "/studio/v1/threads/thread_alice/crons", { schedule: "@hourly", input: "Ada", preset: { id: "p_alice" } });
  expect([made.status, JSON.stringify(made.body)]).toEqual([201, JSON.stringify(made.body)]);
  const id: string = made.body.id;
  expect(f.crons.store.get(id)).toMatchObject({ threadId: "thread_alice", scope: { owner: "alice" } });
  const scoped200 = await f.call("PATCH", `/studio/v1/crons/${id}`, { paused: true, input: "Grace" });
  expect([scoped200.status, JSON.stringify(scoped200.body)]).toEqual([200, JSON.stringify(scoped200.body)]);
  expect(f.crons.store.get(id)).toMatchObject({ paused: true, scope: { owner: "alice" } });
  // An unscoped caller (no filter) may update it too; that never clears or widens the creator's scope.
  scoped = false;
  const unscoped200 = await f.call("PATCH", `/studio/v1/crons/${id}`, { paused: false, input: "Linus" });
  expect([unscoped200.status, JSON.stringify(unscoped200.body)]).toEqual([200, JSON.stringify(unscoped200.body)]);
  expect(f.crons.store.get(id)).toMatchObject({ paused: false, scope: { owner: "alice" } });
  // The creator's scope is written once, by create: the store has no way to rewrite it.
  expect(Object.hasOwn(Object.getPrototypeOf(f.crons.store), "setScope")).toBe(false);
});

it("naming the entry's own id with no version is the implicit assistant: no preset coverage check at create or fire", async () => {
  const f = await fixture(SCOPED);
  const made = await f.call("POST", "/studio/v1/crons", { schedule: "@hourly", entry: "greet", input: "Ada", preset: { id: "greet" } });
  expect([made.status, JSON.stringify(made.body)]).toEqual([201, JSON.stringify(made.body)]);
  const cron = f.crons.store.get(made.body.id)!;
  expect(cron.scope).toEqual({ owner: "alice" });
  expect(await f.fire(cron)).toMatchObject({ runId: expect.any(String) });
  // Pinning a version makes it a preset again: nothing stamped under that id covers the scope, so create and fire refuse.
  const pinned = await f.call("POST", "/studio/v1/crons", { schedule: "@hourly", entry: "greet", input: "Ada", preset: { id: "greet", version: 1 } });
  expect(pinned.status).toBe(404);
  const stored = f.crons.store.create({
    threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab", scope: { owner: "alice" },
    request: { entry: "greet", input: "Ada", preset: { id: "greet", version: 1 } }
  });
  expect(await f.fire(stored)).toEqual({ skipped: "preset_not_covered" });
});
