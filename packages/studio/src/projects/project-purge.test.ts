// A deleted tracing project is kept for its restore window (PROJECT_RESTORE_MS) and then purged: its row (name, description, actor,
// stamp) and its runs' tags are removed, so a run of it lists with no project and no deletedProject. The sweep runs on reads, on
// writes and on server start, is idempotent, and a restore racing it at the window edge either restores the project whole (row and
// every tag) or answers 404, never a row without its tags or tags of a removed row. Both stores: the SQLite file, and a Postgres run
// store (run tags in Postgres, the project rows on the SQLite file) when OMEGA_TEST_POSTGRES_URL names a database.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStudioTracingProjectCreated, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { PROJECT_RESTORE_MS, studioTracingProjects } from "./store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface AdminClient { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
async function admin(text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  const specifier = "pg";
  const { default: pg } = await import(specifier) as { default: { Client: new (config: { connectionString: string }) => AdminClient } };
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}

let serial = 0;
type Kind = "sqlite" | "postgres";

async function serve(kind: Kind) {
  serial += 1;
  const dir = await mkdtemp(path.join(tmpdir(), "studio-project-purge-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  let store: StudioDevStore, masks: { key: Buffer; deployment: string } | undefined, schema: string | undefined;
  if (kind === "postgres") {
    schema = `omega_project_purge_${String(process.pid)}_${String(serial)}`;
    await dropPostgresStudioRunStoreSchema(url!, schema);
    const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
    const dropped = schema;
    cleanups.push(async () => { await external.close(); await dropPostgresStudioRunStoreSchema(url!, dropped); });
    store = await StudioDevStore.open({ location, runs: external.runs, runStore: external.store });
    masks = external.masks;
  } else {
    store = await StudioDevStore.open({ location });
  }
  cleanups.push(() => store.close());
  let server: StudioServerHandle | undefined;
  const boot = async () => {
    if (server !== undefined) await server.close();
    const started = await startStudioServer({ project, devStore: store, ...(masks === undefined ? {} : { sharedMasks: masks }) });
    server = started;
    return started;
  };
  await boot();
  cleanups.push(async () => { await server?.close(); });
  const call = (method: string, route: string, body?: unknown, extra: Record<string, string> = {}) => fetch(server!.url + route, withStudioToken(server!.token, {
    method, headers: { ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  const start = async (projectRef: string) =>
    (await (await call("POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" }, project: projectRef })).json()) as { id: string };
  const make = async (name: string, description?: string) =>
    parseStudioTracingProjectCreated(await (await call("POST", "/studio/v1/projects", { name, ...(description === undefined ? {} : { description }) })).json()).project;
  const runs = async () =>
    (await (await call("GET", "/studio/v1/runs")).json() as { runs: Array<{ id: string; project: string | null; deletedProject?: { id: string; name: string } }> }).runs;
  const projects = studioTracingProjects(store);
  /** The stored row (deleted or not), straight from the SQLite file. */
  const row = (id: string) => store.sqlite.prepare("SELECT * FROM studio_projects WHERE id = ?").get(id);
  const deletedAt = (id: string) => Date.parse(String(row(id)?.deleted_at));
  /** Tags whose project has no row on the SQLite file: there must never be any. */
  const orphanTags = async (runIds: readonly string[]) => {
    const tags = await projects.tagsOf(runIds);
    return [...tags.values()].filter((projectId) => row(projectId) === undefined);
  };
  /** Every stored keyed-write answer, on the SQLite file and (with a run store URL) in Postgres. */
  const keyedAnswers = async (): Promise<string[]> => [
    ...store.sqlite.prepare("SELECT body_json FROM studio_write_keys").all().map((found) => String(found.body_json)),
    ...(schema === undefined ? [] : (await admin(`SELECT body_json FROM "${schema}".studio_write_keys`)).map((found) => String(found.body_json)))
  ];
  return { store, call, start, make, runs, projects, row, deletedAt, orphanTags, boot, keyedAnswers };
}

const stores: Array<[Kind, boolean]> = [["sqlite", false], ["postgres", url === undefined || url === ""]];

describe.each(stores)("tracing projects: the purge after the restore window (%s)", (kind, skip) => {
  it.skipIf(skip)("after the window the row and its run tags are gone and the run lists with no project and no deletedProject", async () => {
    const f = await serve(kind);
    const project = await f.make("alpha", "the alpha lane");
    const run = await f.start(project.id);
    expect((await f.call("DELETE", `/studio/v1/projects/${project.id}`)).status).toBe(200);
    expect((await f.runs()).find((item) => item.id === run.id)?.deletedProject).toEqual({ id: project.id, name: "alpha" });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.deletedAt(project.id) + PROJECT_RESTORE_MS + 1);
    const listed = (await f.runs()).find((item) => item.id === run.id);
    expect(listed?.project).toBeNull();
    expect(listed).not.toHaveProperty("deletedProject");
    expect(f.row(project.id)).toBeUndefined();
    expect(await f.projects.projectOf(run.id)).toBeUndefined();
    expect([...await f.projects.runIdsOf(project.id)]).toEqual([]);
    expect(JSON.stringify(f.store.sqlite.prepare("SELECT * FROM studio_projects").all())).not.toMatch(/alpha/);
    expect((await f.call("POST", `/studio/v1/projects/${project.id}/restore`)).status).toBe(404);
  }, 60_000);

  it.skipIf(skip)("the purge also removes the stored answers of the project's keyed writes, which carry its name and description", async () => {
    const f = await serve(kind);
    const key = (value: string) => ({ "idempotency-key": value });
    const created = await f.call("POST", "/studio/v1/projects", { name: "alpha", description: "the alpha lane" }, key("create-alpha"));
    expect(created.status).toBe(201);
    const project = parseStudioTracingProjectCreated(await created.json()).project;
    expect((await f.call("PATCH", `/studio/v1/projects/${project.id}`, { name: "alpha-2", description: "the second lane" }, key("rename-alpha"))).status).toBe(200);
    expect((await f.call("DELETE", `/studio/v1/projects/${project.id}`, undefined, key("delete-alpha"))).status).toBe(200);
    expect((await f.call("POST", `/studio/v1/projects/${project.id}/restore`, undefined, key("restore-alpha"))).status).toBe(200);
    expect((await f.call("DELETE", `/studio/v1/projects/${project.id}`, undefined, key("delete-alpha-again"))).status).toBe(200);
    const other = await f.call("POST", "/studio/v1/projects", { name: "beta", description: "kept" }, key("create-beta"));
    expect(other.status).toBe(201);
    expect((await f.keyedAnswers()).join("\n")).toMatch(/alpha/);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.deletedAt(project.id) + PROJECT_RESTORE_MS + 1);
    await f.projects.sweep();
    const left = (await f.keyedAnswers()).join("\n");
    expect(left).not.toMatch(/alpha|the second lane/);
    // Another project's keyed answer stays, and an answer that keeps only the purged project's id may stay.
    expect(left).toMatch(/beta/);
  }, 60_000);

  it.skipIf(skip)("a keyed retry of a purged project's write after the window does not answer its stored name or description", async () => {
    const f = await serve(kind);
    const key = (value: string) => ({ "idempotency-key": value });
    const project = await f.make("alpha");
    const rename = { name: "alpha-2", description: "the second lane" };
    expect((await f.call("PATCH", `/studio/v1/projects/${project.id}`, rename, key("rename-alpha"))).status).toBe(200);
    expect((await f.call("DELETE", `/studio/v1/projects/${project.id}`, undefined, key("delete-alpha"))).status).toBe(200);
    // No request comes in the window: the first after it is the keyed retry itself.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.deletedAt(project.id) + PROJECT_RESTORE_MS + 1);
    const retried = await f.call("PATCH", `/studio/v1/projects/${project.id}`, rename, key("rename-alpha"));
    expect(retried.headers.get("idempotent-replayed")).toBeNull();
    expect(retried.status).toBe(404);
    expect(await retried.text()).not.toMatch(/alpha-2|the second lane/);
    const deleted = await f.call("DELETE", `/studio/v1/projects/${project.id}`, undefined, key("delete-alpha"));
    expect(deleted.headers.get("idempotent-replayed")).toBeNull();
    expect(deleted.status).toBe(404);
    expect(f.row(project.id)).toBeUndefined();
  }, 60_000);

  it.skipIf(skip || kind === "sqlite")("a sweep inside a keyed write's run store transaction that rolls back leaves no tag of a removed project row", async () => {
    const f = await serve(kind);
    const project = await f.make("alpha");
    const runIds = [(await f.start(project.id)).id];
    await f.call("DELETE", `/studio/v1/projects/${project.id}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.deletedAt(project.id) + PROJECT_RESTORE_MS + 1);
    const transact = f.store.records.writeKeys.transact;
    expect(transact).toBeDefined();
    // A keyed project write sweeps (a route's sweep) in its transaction, then fails: the transaction rolls back.
    await expect(transact!.call(f.store.records.writeKeys, async () => { await f.projects.sweep(); throw new Error("the write fails"); })).rejects.toThrow("the write fails");
    expect(await f.orphanTags(runIds)).toEqual([]);
    // A sweep outside a transaction (the next run list) finishes the purge.
    const listed = (await f.runs()).find((item) => item.id === runIds[0]);
    expect(listed?.project).toBeNull();
    expect(listed).not.toHaveProperty("deletedProject");
    expect(f.row(project.id)).toBeUndefined();
    expect([...(await f.projects.tagsOf(runIds)).entries()]).toEqual([]);
  }, 60_000);

  it.skipIf(skip)("within the window a sweep keeps the project, and a restore brings it back with its runs", async () => {
    const f = await serve(kind);
    const project = await f.make("alpha");
    const run = await f.start(project.id);
    await f.call("DELETE", `/studio/v1/projects/${project.id}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.deletedAt(project.id) + PROJECT_RESTORE_MS);
    expect(await f.projects.sweep()).toBe(0);
    const restored = await f.call("POST", `/studio/v1/projects/${project.id}/restore`);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ id: project.id, name: "alpha", runCount: 1 });
    expect((await f.runs()).find((item) => item.id === run.id)?.project).toBe(project.id);
  }, 60_000);

  it.skipIf(skip)("the sweep is idempotent: a second sweep after the window finds nothing and changes nothing", async () => {
    const f = await serve(kind);
    const gone = await f.make("gone"), kept = await f.make("kept");
    const goneRun = await f.start(gone.id), keptRun = await f.start(kept.id);
    await f.call("DELETE", `/studio/v1/projects/${gone.id}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.deletedAt(gone.id) + PROJECT_RESTORE_MS + 1);
    expect(await f.projects.sweep()).toBe(1);
    const after = { rows: f.store.sqlite.prepare("SELECT * FROM studio_projects ORDER BY id").all(), tags: [...(await f.projects.tagsOf([goneRun.id, keptRun.id])).entries()] };
    expect(await f.projects.sweep()).toBe(0);
    expect({ rows: f.store.sqlite.prepare("SELECT * FROM studio_projects ORDER BY id").all(), tags: [...(await f.projects.tagsOf([goneRun.id, keptRun.id])).entries()] }).toEqual(after);
    expect(after.tags).toEqual([[keptRun.id, kept.id]]);
    expect(await f.orphanTags([goneRun.id, keptRun.id])).toEqual([]);
  }, 60_000);

  it.skipIf(skip)("the sweep runs on a write and on server start, not only on a run list", async () => {
    const f = await serve(kind);
    const first = await f.make("first"), second = await f.make("second");
    const firstRun = await f.start(first.id), secondRun = await f.start(second.id);
    await f.call("DELETE", `/studio/v1/projects/${first.id}`);
    await f.call("DELETE", `/studio/v1/projects/${second.id}`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Math.max(f.deletedAt(first.id), f.deletedAt(second.id)) + PROJECT_RESTORE_MS + 1);
    // A write: creating another project sweeps the first one's row and tags.
    await f.make("third");
    expect(f.row(first.id)).toBeUndefined();
    expect(await f.projects.projectOf(firstRun.id)).toBeUndefined();
    expect(f.row(second.id)).toBeUndefined();
    // Server start: a project whose window passed while no request came is swept as the server starts.
    const fourth = await f.make("fourth");
    const fourthRun = await f.start(fourth.id);
    await f.call("DELETE", `/studio/v1/projects/${fourth.id}`);
    vi.setSystemTime(f.deletedAt(fourth.id) + PROJECT_RESTORE_MS + 1);
    await f.boot();
    expect(f.row(fourth.id)).toBeUndefined();
    expect(await f.projects.projectOf(fourthRun.id)).toBeUndefined();
    expect(await f.orphanTags([firstRun.id, secondRun.id, fourthRun.id])).toEqual([]);
  }, 60_000);

  it.skipIf(skip)("a restore racing the sweep at the window edge restores the project whole or answers 404, never a half state", async () => {
    const f = await serve(kind);
    // Each case: the sweep's clock and the restore's clock, relative to the end of the window, and which starts first.
    const cases: Array<{ sweepAt: number; restoreAt: number; first: "sweep" | "restore" }> = [
      { sweepAt: 0, restoreAt: 0, first: "sweep" }, { sweepAt: 0, restoreAt: 0, first: "restore" },
      { sweepAt: 1, restoreAt: 1, first: "sweep" }, { sweepAt: 1, restoreAt: 1, first: "restore" },
      // The clock moves on between the two: the sweep has passed the window, the restore's clock has not.
      { sweepAt: 1, restoreAt: 0, first: "sweep" }, { sweepAt: 1, restoreAt: 0, first: "restore" }
    ];
    for (const [index, race] of cases.entries()) {
      vi.useRealTimers();
      const project = await f.make(`race-${String(index)}`, "kept for ten minutes");
      const runIds = [(await f.start(project.id)).id, (await f.start(project.id)).id];
      await f.call("DELETE", `/studio/v1/projects/${project.id}`);
      const edge = f.deletedAt(project.id) + PROJECT_RESTORE_MS;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(edge + race.restoreAt);
      const sweep = () => f.projects.sweep(edge + race.sweepAt);
      const restore = () => f.call("POST", `/studio/v1/projects/${project.id}/restore`).then((response) => response.status);
      const [status] = race.first === "sweep"
        ? await Promise.all([(async () => { const swept = sweep(); const answered = await restore(); await swept; return answered; })()])
        : await Promise.all([(async () => { const answered = restore(); await sweep(); return answered; })()]);
      // A later sweep settles whatever the race left: a restored project stays, a purged one stays gone.
      vi.setSystemTime(edge + 1);
      await f.projects.sweep();
      const tags = await f.projects.tagsOf(runIds);
      expect([200, 404], JSON.stringify(race)).toContain(status);
      if (status === 200) {
        expect(f.row(project.id)?.deleted_at ?? null, JSON.stringify(race)).toBeNull();
        expect(f.row(project.id)?.name, JSON.stringify(race)).toBe(project.name);
        expect([...tags.entries()].sort(), JSON.stringify(race)).toEqual(runIds.map((id) => [id, project.id]).sort());
      } else {
        expect(f.row(project.id), JSON.stringify(race)).toBeUndefined();
        expect([...tags.entries()], JSON.stringify(race)).toEqual([]);
      }
      expect(await f.orphanTags(runIds), JSON.stringify(race)).toEqual([]);
      // At the edge itself the window is still open: a restore there succeeds unless a sweep past the edge took the project first.
      if (race.sweepAt === 0 && race.restoreAt === 0) expect(status, JSON.stringify(race)).toBe(200);
      if (race.restoreAt === 1) expect(status, JSON.stringify(race)).toBe(404);
    }
  }, 120_000);
});
