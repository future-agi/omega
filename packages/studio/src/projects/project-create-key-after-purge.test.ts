// A keyed project create retried after its project was deleted and purged: the purge keeps the key (its fingerprint) without its
// answer, so the retry is refused (409 idempotency_conflict, not retryable) every time. It creates no second project and its answer
// names nothing of the purged one. Both stores: the SQLite file, and a Postgres run store (the keys beside the runs) when
// OMEGA_TEST_POSTGRES_URL names a database.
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
import { PROJECT_RESTORE_MS } from "./store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface AdminClient { connect(): Promise<void>; query(text: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
async function admin(text: string): Promise<Record<string, unknown>[]> {
  const specifier = "pg";
  const { default: pg } = await import(specifier) as { default: { Client: new (config: { connectionString: string }) => AdminClient } };
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try { return (await client.query(text)).rows; } finally { await client.end(); }
}

let serial = 0;
type Kind = "sqlite" | "postgres";

async function serve(kind: Kind) {
  serial += 1;
  const dir = await mkdtemp(path.join(tmpdir(), "studio-project-create-key-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  let store: StudioDevStore, masks: { key: Buffer; deployment: string } | undefined, schema: string | undefined;
  if (kind === "postgres") {
    schema = `omega_project_create_key_${String(process.pid)}_${String(serial)}`;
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
    server = await startStudioServer({ project, devStore: store, ...(masks === undefined ? {} : { sharedMasks: masks }) });
  };
  await boot();
  cleanups.push(async () => { await server?.close(); });
  const call = (method: string, route: string, body?: unknown, extra: Record<string, string> = {}) => fetch(server!.url + route, withStudioToken(server!.token, {
    method, headers: { ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  /** Every stored project row and keyed-write row, on the SQLite file and (with a run store URL) in Postgres. */
  const stored = async (): Promise<string> => JSON.stringify([
    store.sqlite.prepare("SELECT * FROM studio_projects").all(),
    store.sqlite.prepare("SELECT * FROM studio_write_keys").all(),
    ...(schema === undefined ? [] : [await admin(`SELECT * FROM "${schema}".studio_write_keys`)])
  ]);
  const projectCount = () => Number(store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_projects").get()?.n);
  const deletedAt = (id: string) => Date.parse(String(store.sqlite.prepare("SELECT deleted_at FROM studio_projects WHERE id = ?").get(id)?.deleted_at));
  return { call, boot, stored, projectCount, deletedAt };
}

const stores: Array<[Kind, boolean]> = [["sqlite", false], ["postgres", url === undefined || url === ""]];
/** What purges the project once its window has passed: another request, a server start, or the retry itself. */
const purges = ["a request", "a server start", "the retry itself"] as const;

describe.each(stores)("tracing projects: a keyed create retried after its project was purged (%s)", (kind, skip) => {
  it.skipIf(skip).each(purges)("purged by %s, the retry answers 409 idempotency_conflict, creates no project and names nothing of it", async (trigger) => {
    const f = await serve(kind);
    const key = { "idempotency-key": "create-1" };
    const body = { name: "alpha", description: "the alpha lane" };
    const created = await f.call("POST", "/studio/v1/projects", body, key);
    expect(created.status).toBe(201);
    const project = parseStudioTracingProjectCreated(await created.json()).project;
    expect((await f.call("DELETE", `/studio/v1/projects/${project.id}`)).status).toBe(200);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.deletedAt(project.id) + PROJECT_RESTORE_MS + 1);
    if (trigger === "a request") expect((await f.call("GET", "/studio/v1/projects")).status).toBe(200);
    if (trigger === "a server start") await f.boot();
    if (trigger !== "the retry itself") expect(f.projectCount()).toBe(0);

    // The same answer every time: refused, not replayed, never a new project.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retried = await f.call("POST", "/studio/v1/projects", body, key);
      const text = await retried.text();
      expect(retried.status, text).toBe(409);
      expect(retried.headers.get("idempotent-replayed")).toBeNull();
      const error = (JSON.parse(text) as { error: { code: string; retryable?: boolean } }).error;
      expect(error.code).toBe("idempotency_conflict");
      expect(error.retryable).not.toBe(true);
      expect(text).not.toMatch(/alpha/);
      expect(f.projectCount()).toBe(0);
    }
    expect(await f.stored()).not.toMatch(/alpha/);
    const listed = await (await f.call("GET", "/studio/v1/projects")).json() as { items: unknown[] };
    expect(listed.items).toEqual([]);

    // Another body under the key is still the other-request refusal; a new key creates the project again.
    expect((await f.call("POST", "/studio/v1/projects", { name: "beta" }, key)).status).toBe(422);
    expect((await f.call("POST", "/studio/v1/projects", body, { "idempotency-key": "create-2" })).status).toBe(201);
    expect(f.projectCount()).toBe(1);
  }, 60_000);
});
