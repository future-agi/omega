// A managed candidate is admitted before it migrates the shared store: the admission CAS runs on a store opened without
// schema setup or core records, and the schema is brought up only after the CAS committed. A rejected candidate leaves
// the store's schema and rows exactly as the live revision has them.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import type { RevisionActivationReceipt, RevisionActivationRequest, RevisionControlRuntime } from "./revision-control.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "admission-first-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks();
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

// Everything a migration could change: every schema object and every table's rows (leases, admission and ledger included).
function dump(store: StudioDevStore) {
  const schema = store.sqlite.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as { type: string; name: string }[];
  const rows = Object.fromEntries(schema.filter((item) => item.type === "table" && !item.name.startsWith("sqlite_"))
    // Some tables are WITHOUT ROWID: compare each table's rows as a sorted set, not in rowid order.
    .map((item) => [item.name, store.sqlite.prepare(`SELECT * FROM "${item.name}"`).all().map((row) => JSON.stringify(row)).sort()]));
  return { schema, rows };
}
const hasIndex = (store: StudioDevStore) => store.sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'studio_runs_by_status'").get() !== undefined;
const hasColumn = (store: StudioDevStore) => store.sqlite.prepare("PRAGMA table_info(studio_chat_starts)").all().some((column) => column.name === "incarnation");

// The live revision's store, held open as the live revision holds it, made older-shaped: an index and a column that the
// current schema setup adds under the same schema_version are absent. The admission objects stay.
async function olderStoreFixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "admission-first-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  store.sqlite.exec("DROP INDEX studio_runs_by_status; ALTER TABLE studio_chat_starts DROP COLUMN incarnation;");
  const old = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "old-process", incarnation: "old-boot" };
  store.revisionOwnership.register(old, 300_000);
  store.revisionOwnership.activate(old, 0, 1);
  const config = {
    projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-admission-first", graceMs: 8_000,
    env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "2" }
  };
  const prepared = prepareAgentServerRevision(config);
  cleanups.push(() => prepared.close());
  const ready = await prepared.ready() as { readonly runtime?: RevisionControlRuntime };
  const runtime = ready.runtime ?? { ...old, revision: 2, runtimeId: "unbound", incarnation: "unbound-boot" };
  const request: RevisionActivationRequest = { operationId: "admission-first", runtime, expectedAdmissionGeneration: 1 };
  const activate = prepared.activate as unknown as (request: RevisionActivationRequest) => Promise<RevisionActivationReceipt>;
  expect(hasIndex(store)).toBe(false);
  expect(hasColumn(store)).toBe(false);
  return { store, request, activate };
}

describe("admission before migration", () => {
  it("ADMISSION-FIRST-REJECTED-LEAVES-STORE: a candidate whose admission CAS is rejected leaves schema and rows identical, and never opens the store for writing", async () => {
    const f = await olderStoreFixture();
    const before = dump(f.store);
    const open = vi.spyOn(StudioDevStore, "open");
    await expect(f.activate({ ...f.request, expectedAdmissionGeneration: 0 }))
      .rejects.toMatchObject({ committedAdmissionGeneration: undefined, message: "Activation failed before admission commit" });
    expect(dump(f.store)).toEqual(before);
    expect(hasIndex(f.store)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("ADMISSION-FIRST-ADMITTED-MIGRATES: an admitted candidate brings the older store up to the current schema after the CAS", async () => {
    const f = await olderStoreFixture();
    const receipt = await f.activate(f.request);
    expect(receipt).toMatchObject({ phase: "active", committedAdmissionGeneration: 2 });
    expect(hasIndex(f.store)).toBe(true);
    expect(hasColumn(f.store)).toBe(true);
  });

  it("ADMISSION-FIRST-MIGRATES-ONLY-AFTER-COMMIT: migrate runs after the admission row moved, never before", async () => {
    const f = await olderStoreFixture();
    const seen: unknown[] = [];
    const original = StudioDevStore.prototype.migrate;
    vi.spyOn(StudioDevStore.prototype, "migrate").mockImplementation(function (this: StudioDevStore) {
      seen.push(f.store.sqlite.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT));
      return original.call(this);
    });
    await f.activate(f.request);
    expect(seen).toEqual([{ generation: 2 }]);
  });

  it("ADMISSION-FIRST-MIGRATE-FAILS-REPORTS-COMMITTED: a migration that fails after the CAS reports the committed generation, so the host compensates", async () => {
    const f = await olderStoreFixture();
    vi.spyOn(StudioDevStore.prototype, "migrate").mockImplementation(() => { throw new Error("fixture: migration failed"); });
    await expect(f.activate(f.request)).rejects.toMatchObject({ committedAdmissionGeneration: 2 });
  });
});
