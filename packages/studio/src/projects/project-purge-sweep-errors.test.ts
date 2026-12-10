// With a run store URL the sweep removes each taken project's run tags on the run store, one project at a time. When that fails for
// one project, the sweep logs its id, leaves its row taken (no read names it, no restore brings it back) and goes on with the rest;
// a later sweep finishes it. Run with a stand-in run store map, and against Postgres when OMEGA_TEST_POSTGRES_URL names a database.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import type { StudioRunProjectMap } from "./run-projects.js";
import { PROJECT_RESTORE_MS, studioTracingProjects } from "./store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

let serial = 0;
type Kind = "run store map" | "postgres";

/** A store whose run → project map is on another database: a stand-in map over the SQLite file, or a Postgres run store. */
async function open(kind: Kind): Promise<{ store: StudioDevStore; map: StudioRunProjectMap }> {
  serial += 1;
  const dir = await mkdtemp(path.join(tmpdir(), "studio-project-sweep-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  if (kind === "postgres") {
    const schema = `omega_project_sweep_${String(process.pid)}_${String(serial)}`;
    await dropPostgresStudioRunStoreSchema(url!, schema);
    const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
    cleanups.push(async () => { await external.close(); await dropPostgresStudioRunStoreSchema(url!, schema); });
    const store = await StudioDevStore.open({ location, runs: external.runs, runStore: external.store });
    cleanups.push(() => store.close());
    return { store, map: store.runProjects };
  }
  const file = await StudioDevStore.open({ location });
  cleanups.push(() => file.close());
  const map: StudioRunProjectMap = { ...file.runProjects, removeProject: (id) => file.runProjects.removeProject(id) };
  // The sweep reads only these three: the SQLite file, the run store map and whether that map is on another database.
  const store = { sqlite: file.sqlite, runProjects: map, runStoreExternal: true } as unknown as StudioDevStore;
  return { store, map };
}

const kinds: Array<[Kind, boolean]> = [["run store map", false], ["postgres", url === undefined || url === ""]];

describe.each(kinds)("tracing projects: a sweep that fails for one project (%s)", (kind, skip) => {
  it.skipIf(skip)("logs the project, keeps it taken, removes the others, and a later sweep removes it", async () => {
    const { store, map } = await open(kind);
    const projects = studioTracingProjects(store);
    const row = (id: string) => store.sqlite.prepare("SELECT * FROM studio_projects WHERE id = ?").get(id);
    const first = projects.create({ name: "first", description: "one", actor: "tester" });
    const failing = projects.create({ name: "failing", description: "two", actor: "tester" });
    const last = projects.create({ name: "last", description: "three", actor: "tester" });
    for (const project of [first, failing, last]) expect(projects.remove(project.id)).toBeDefined();
    const removeProject = map.removeProject.bind(map);
    const remove = vi.spyOn(map, "removeProject").mockImplementation((id) => {
      if (id === failing.id) throw new Error("run store unavailable");
      return removeProject(id);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const past = Date.now() + PROJECT_RESTORE_MS + 1;

    expect(await projects.sweep(past)).toBe(2);
    expect(remove.mock.calls.map(([id]) => id)).toEqual([first.id, failing.id, last.id]);
    expect(row(first.id)).toBeUndefined();
    expect(row(last.id)).toBeUndefined();
    expect(row(failing.id)).toMatchObject({ name: "", description: null, actor: "" });
    expect(row(failing.id)?.purged_at).not.toBeNull();
    expect(JSON.stringify(warn.mock.calls)).toContain(failing.id);
    // Taken: no read names it and a restore does not bring it back.
    expect(projects.get(failing.id)).toBeUndefined();
    expect(projects.resolve(failing.id)).toBeUndefined();
    expect(projects.deletedCovered(failing.id, undefined)).toBeUndefined();
    expect(projects.page({ limit: 10 }).items).toEqual([]);
    expect(projects.restore(failing.id, undefined)).toBeUndefined();
    expect(row(failing.id)?.deleted_at).not.toBeNull();

    remove.mockRestore();
    expect(await projects.sweep(past)).toBe(1);
    expect(row(failing.id)).toBeUndefined();
    expect(await projects.sweep(past)).toBe(0);
  }, 60_000);
});
