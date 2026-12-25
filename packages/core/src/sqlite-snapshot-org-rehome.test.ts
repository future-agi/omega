/**
 * S8b (round 0d, follow-up F1 of S8) on core's SqliteMemoryStore: a record keeps its orgId through a snapshot bundle's
 * JSON, and a restore that would move a record the database holds to another organization is refused inside the
 * restore's BEGIN IMMEDIATE transaction, unless the platform administrator sets allowOrgRehome with an actor, which
 * the snapshot.restore entry records. At f49b64885 the JSON had no orgId and the restore moved the record silently.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySnapshotOrgRehomeError, SqliteMemoryStore, createMemorySnapshotBundle, memorySnapshotBundleFingerprint, memorySnapshotBundleToJson, type MemorySnapshotBundle } from "./index.js";

const SHARED = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", importance: 0.5 } as const;

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function open(): Promise<SqliteMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s8b-sqlite-"));
  dirs.push(dir);
  const store = await SqliteMemoryStore.open(path.join(dir, "memory.sqlite"));
  closers.push(() => store.close());
  return store;
}
async function seeded(): Promise<SqliteMemoryStore> {
  const store = await open();
  await store.put({ ...SHARED, tags: [], orgId: "acme", content: "Acme invoices close on the 25th." });
  await store.put({ ...SHARED, tags: [], orgId: "globex", content: "Globex invoices close on the 3rd." });
  return store;
}
const orgs = async (store: SqliteMemoryStore) => Object.fromEntries((await store.list()).map((record) => [record.content, record.orgId ?? null]));

describe("SqliteMemoryStore: a snapshot bundle keeps each record's organization", () => {
  it("its export is sha256-v3, its JSON keeps orgId, and another database restored from that JSON holds it", async () => {
    const bundle = await (await seeded()).exportSnapshot();
    expect(bundle.fingerprintVersion).toBe("sha256-v3");
    const json = JSON.parse(JSON.stringify(memorySnapshotBundleToJson(bundle))) as MemorySnapshotBundle;
    const other = await open();
    await other.restoreSnapshot(json);
    expect(await orgs(other)).toEqual({ "Acme invoices close on the 25th.": "acme", "Globex invoices close on the 3rd.": "globex" });
  });

  it("a restore that moves acme's record to globex is refused, and the database is left as it was", async () => {
    const store = await seeded();
    const bundle = await store.exportSnapshot();
    const moved = createMemorySnapshotBundle({
      snapshot: bundle.snapshot, blocks: [], links: [], operations: [],
      records: bundle.records.map((record) => (record.orgId === "acme" ? { ...record, orgId: "globex" } : record))
    });
    const refused = await store.restoreSnapshot(moved).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MemorySnapshotOrgRehomeError);
    expect(refused).toMatchObject({ reason: "not-allowed", moves: [{ fromOrgId: "acme", toOrgId: "globex", count: 1 }] });
    expect(await orgs(store)).toEqual({ "Acme invoices close on the 25th.": "acme", "Globex invoices close on the 3rd.": "globex" });
    await expect(store.restoreSnapshot(moved, { allowOrgRehome: true })).rejects.toMatchObject({ reason: "no-actor" });

    await store.restoreSnapshot(moved, { allowOrgRehome: true, actor: { agentId: "migration-bot" } });
    expect(await orgs(store)).toEqual({ "Acme invoices close on the 25th.": "globex", "Globex invoices close on the 3rd.": "globex" });
    expect((await store.listOperations({ kind: "snapshot.restore" })).at(-1)).toMatchObject({
      actorAgentId: "migration-bot",
      metadata: { orgRehome: { actorAgentId: "migration-bot", count: 1, moves: [{ fromOrgId: "acme", toOrgId: "globex", count: 1 }] } }
    });
  });
});

/**
 * A sha256-v2 bundle (as f49b64885 created every bundle) keeps verifying, but its orgIds are
 * outside its fingerprint: the database restores a record naming an organization only into the restoring caller's
 * (`orgId`), and its snapshot.restore entry records the bundle re-sealed as sha256-v3. Red at 01495d453.
 */
describe("SqliteMemoryStore: a sha256-v2 bundle's orgIds are untrusted", () => {
  it("restores only into the caller's own organization, and re-seals the bundle as sha256-v3 on its entry", async () => {
    const source = await open();
    await source.put({ ...SHARED, tags: [], orgId: "acme", content: "Acme invoices close on the 25th." });
    const sealed = await source.exportSnapshot();
    const fingerprint = memorySnapshotBundleFingerprint({ ...sealed, fingerprintVersion: "sha256-v2" });
    const v2: MemorySnapshotBundle = { ...sealed, fingerprintVersion: "sha256-v2", fingerprint, id: `memb_${fingerprint}` };
    const store = await open();
    await expect(store.restoreSnapshot(v2)).rejects.toMatchObject({ reason: "not-allowed", restoringOrgId: null, unsealed: [{ orgId: "acme", count: 1 }] });
    await expect(store.restoreSnapshot(v2, { orgId: "globex" })).rejects.toBeInstanceOf(MemorySnapshotOrgRehomeError);
    expect(await orgs(store)).toEqual({});
    await store.restoreSnapshot(v2, { orgId: "acme" });
    expect(await orgs(store)).toEqual({ "Acme invoices close on the 25th.": "acme" });
    const after = (await store.listOperations({ kind: "snapshot.restore" })).at(-1)!.after as unknown as MemorySnapshotBundle;
    expect([after.fingerprintVersion, after.fingerprint === memorySnapshotBundleFingerprint({ ...v2, fingerprintVersion: "sha256-v3" }), after.id === v2.id]).toEqual(["sha256-v3", true, false]);
  });
});

