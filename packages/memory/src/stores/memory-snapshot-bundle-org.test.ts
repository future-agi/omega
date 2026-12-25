/**
 * S8b (round 0d, follow-up F1 of S8): a record's organization survives a snapshot bundle's JSON, and a restore never
 * moves a record to another organization unless the platform administrator asks, on the record.
 *
 * At f49b64885 `memorySnapshotBundleToJson` (so `omega memory snapshot export`) wrote each record without its `orgId`,
 * and the bundle's `memb_` fingerprint did not cover it. Measured there, each a test below that fails at f49b64885:
 * - a bundle restored from its JSON brought every record back with no organization, and another organization's
 *   recall found them;
 * - an `orgId` edited in the JSON passed the fingerprint check;
 * - a consolidation apply given that JSON as its source bundle (as `omega memory consolidation receipt apply
 *   --bundle` reads it) wrote every record of it back with no organization, not only the one its receipt adds;
 * - a restore replaced a record the store held under one organization with the bundle's copy under another, or none.
 *
 * Now the bundle's JSON carries `orgId`; a bundle with a record that has one is `sha256-v3`, whose fingerprint covers
 * it; a bundle whose records have none stays `sha256-v2`, with the id earlier versions gave it. A restore that would
 * move a record the store holds to another organization throws `MemorySnapshotOrgRehomeError` unless
 * `allowOrgRehome: true` with an actor, which the `snapshot.restore` entry records (a store with no operation log
 * refuses it). A consolidation apply or rollback whose bundle would move one is blocked by `restore_keeps_record_orgs`.
 *
 * Older bundles: `testdata/s8b-bundle-json-f49b64885.json` is the JSON f49b64885 wrote for a store holding an acme, a
 * globex and an org-less record (no `orgId` anywhere, `sha256-v2`); `testdata/s8b-bundle-raw-f49b64885.json` is the
 * same bundle object saved with `JSON.stringify` (its records keep `orgId`, still `sha256-v2`). Both still verify and
 * load. The first restores its records with no organization (it never held one), and over a store that holds those
 * records under their organizations it is refused as a move to none. A `sha256-v2` bundle's fingerprint does not cover
 * `orgId` (pinned below), so its orgIds are untrusted: it restores a record naming an
 * organization only into the restoring caller's own (`orgId`), any other is refused unless the administrator's audited
 * re-home, and a restore that passes re-seals it as `sha256-v3` on the snapshot.restore entry. Those tests are at the end.
 */
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import { MemorySnapshotFingerprintError, MemorySnapshotOrgRehomeError } from "./memory-store-guards.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  assertMemorySnapshotRestoreAllowed,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  createMemorySnapshotBundle,
  memorySnapshotBundleFingerprint,
  memorySnapshotBundleToJson,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  type MemoryConnector,
  type MemoryConsolidationApplyResult,
  type MemoryConsolidationPlan,
  type MemorySnapshotBundle,
  type MemorySnapshotRestoreOptions
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const SHARED = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic" } as const;
const ACME = { ...SHARED, orgId: "acme", content: "Acme invoices close on the 25th.", tags: [], importance: 0.5 };
const GLOBEX = { ...SHARED, orgId: "globex", content: "Globex invoices close on the 3rd.", tags: [], importance: 0.5 };
const NO_ORG = { ...SHARED, content: "Every organization closes the books in UTC.", tags: [], importance: 0.5 };
const POLICY = { ...SHARED, orgId: "acme", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 };
const ADMIN = { userId: "platform-admin" } as const;

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s8b-bundle-org-"));
  dirs.push(dir);
  return dir;
}

/** A FileMemoryStore on disk holding an acme, a globex and an org-less record in one workspace. */
async function sharedFileStore() {
  const file = path.join(await scratch(), "memory.json");
  const store = new FileMemoryStore(file, { embedder: null });
  for (const record of [ACME, GLOBEX, NO_ORG]) await store.put({ ...record, tags: [...record.tags] });
  return { file, store };
}

/** Each kind of store that restores bundles, empty. */
async function emptyStores(): Promise<Array<[string, MemoryConnector, () => Promise<MemoryRecord[]>]>> {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const file = path.join(await scratch(), "restored.json");
  const onDisk = new FileMemoryStore(file, { embedder: null });
  return [
    ["InMemoryMemoryStore", memory, async () => await memory.list()],
    ["FileMemoryStore", onDisk, async () => await new FileMemoryStore(file, { embedder: null }).list()]
  ];
}

/** A bundle through JSON text, as `omega memory snapshot export` writes it and `--bundle` reads it back. */
const throughJson = (bundle: MemorySnapshotBundle): MemorySnapshotBundle =>
  JSON.parse(JSON.stringify(memorySnapshotBundleToJson(bundle))) as MemorySnapshotBundle;
const orgsByContent = (records: readonly MemoryRecord[]) =>
  Object.fromEntries(records.map((record) => [record.content, record.orgId ?? null]));
const fixture = async (name: string): Promise<MemorySnapshotBundle> =>
  JSON.parse(await readFile(new URL(`./testdata/${name}`, import.meta.url), "utf8")) as MemorySnapshotBundle;
const recallFor = async (store: MemoryConnector, orgId: string, text: string) =>
  (await store.search({ text, scopes: ["workspace"], workspaceId: "default", agentId: "assistant", orgId })).map((hit) => hit.record.content);

/** `bundle` with `edit` applied to its records and a fingerprint recomputed for the result (a valid bundle). */
function rebuilt(bundle: MemorySnapshotBundle, edit: (record: MemoryRecord) => MemoryRecord): MemorySnapshotBundle {
  return createMemorySnapshotBundle({ snapshot: bundle.snapshot, records: bundle.records.map(edit), blocks: bundle.blocks, links: bundle.links, operations: [] });
}
/** A valid bundle (`sha256-v3` when a record names an organization) holding `records`, as an export would carry them. */
async function bundleOf(records: readonly MemoryRecord[]): Promise<MemorySnapshotBundle> {
  const { snapshot } = await new InMemoryMemoryStore({ embedder: null }).exportSnapshot({ label: "s8b-guard" });
  return createMemorySnapshotBundle({ snapshot, records, blocks: [], links: [] });
}
/** `bundle` re-exported as this version would: the same records under a `sha256-v3` fingerprint that covers their orgIds. */
const sealedCopy = (bundle: MemorySnapshotBundle): MemorySnapshotBundle => rebuilt(bundle, (record) => record);
const withOrg = (record: MemoryRecord, orgId: string | undefined): MemoryRecord => {
  const { orgId: _drop, ...rest } = record;
  return orgId === undefined ? rest : { ...rest, orgId };
};

describe("F1: a record's orgId survives a snapshot bundle's JSON", () => {
  it("memorySnapshotBundleToJson writes each record's orgId, and a restore from that JSON brings it back", async () => {
    const { store } = await sharedFileStore();
    const json = throughJson(await store.exportSnapshot({ label: "s8b-json", includeOperations: true }));
    expect(json.records.map((record) => record.orgId ?? null).sort()).toEqual(["acme", "globex", null].sort());
    for (const [name, restored, reread] of await emptyStores()) {
      await restored.restoreSnapshot(json);
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
      expect(await recallFor(restored, "globex", "Acme invoices close"), name).not.toContain(ACME.content);
      expect(await recallFor(restored, "acme", "Acme invoices close"), name).toContain(ACME.content);
    }
  });

  it("a bundle with a record that has an orgId is sha256-v3, whose fingerprint covers it: an edited orgId is refused", async () => {
    const { store } = await sharedFileStore();
    const exported = await store.exportSnapshot({ label: "s8b-edit", includeOperations: true });
    expect(exported.fingerprintVersion).toBe("sha256-v3");
    const json = throughJson(exported);
    const edits: Array<[string, (record: MemoryRecord) => MemoryRecord]> = [
      ["acme's record moved to globex", (record) => (record.orgId === "acme" ? withOrg(record, "globex") : record)],
      ["acme's orgId removed", (record) => (record.orgId === "acme" ? withOrg(record, undefined) : record)],
      ["an orgId added to the org-less record", (record) => (record.orgId === undefined ? withOrg(record, "acme") : record)]
    ];
    for (const [edit, change] of edits) {
      const edited: MemorySnapshotBundle = { ...json, records: json.records.map(change) };
      expect(memorySnapshotBundleFingerprint(edited), edit).not.toBe(json.fingerprint);
      for (const [name, restored, reread] of await emptyStores()) {
        await expect(restored.restoreSnapshot(edited), `${edit} ${name}`).rejects.toBeInstanceOf(MemorySnapshotFingerprintError);
        expect(await reread(), `${edit} ${name}`).toEqual([]);
      }
    }
  });

  it("a bundle whose records name no organization stays sha256-v2, with the id f49b64885 gave it, and its JSON has no orgId", async () => {
    const legacy = await fixture("s8b-bundle-json-f49b64885.json");
    // The same snapshot, records and operations, bundled now: the id f49b64885 printed.
    const again = createMemorySnapshotBundle({ snapshot: legacy.snapshot, records: legacy.records, blocks: legacy.blocks, links: legacy.links, operations: legacy.operations });
    expect([again.fingerprintVersion, again.id]).toEqual(["sha256-v2", "memb_0ab42f532d3f4833f81fbc3ca678d67dc47dd9c0971aa81ae45711ed9ee34719"]);
    expect(JSON.stringify(memorySnapshotBundleToJson(again))).not.toContain("orgId");
  });

  it("an apply given the store's bundle read back from its JSON keeps every record's orgId (receipt apply --bundle)", async () => {
    const { file, store } = await sharedFileStore();
    const fromJson = throughJson(await store.exportSnapshot({ label: "s8b-json-source", includeOperations: true }));
    const planned = createMemoryConsolidationPlanForRecordWrite(fromJson, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
    expect((await apply(store, fromJson, planned.plan)).applied).toBe(true);
    const held = await new FileMemoryStore(file, { embedder: null }).list();
    expect(orgsByContent(held)).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null, [POLICY.content]: "acme" });
    expect(await recallFor(new FileMemoryStore(file, { embedder: null }), "globex", "Acme invoices close")).not.toContain(ACME.content);
  });
});

describe("bundles written by f49b64885 (and earlier)", () => {
  it("its JSON still verifies and loads into a store that does not hold its records; they have no orgId, as it never held one", async () => {
    const legacy = await fixture("s8b-bundle-json-f49b64885.json");
    expect(legacy.fingerprintVersion).toBe("sha256-v2");
    for (const [name, restored, reread] of await emptyStores()) {
      await restored.restoreSnapshot(legacy);
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: null, [GLOBEX.content]: null, [NO_ORG.content]: null });
    }
  });

  it("restored over a store that holds those records under their organizations, it is refused as a move to none", async () => {
    for (const [name, restored, reread] of await emptyStores()) {
      await restored.restoreSnapshot(sealedCopy(await fixture("s8b-bundle-raw-f49b64885.json")));
      const before = await reread();
      const refused = await restored.restoreSnapshot(await fixture("s8b-bundle-json-f49b64885.json")).catch((error: unknown) => error);
      expect(refused, name).toBeInstanceOf(MemorySnapshotOrgRehomeError);
      expect((refused as MemorySnapshotOrgRehomeError).moves.map(({ fromOrgId, toOrgId, count }) => ({ fromOrgId, toOrgId, count })), name)
        .toEqual([{ fromOrgId: "acme", toOrgId: null, count: 1 }, { fromOrgId: "globex", toOrgId: null, count: 1 }]);
      expect(await reread(), name).toEqual(before);
    }
  });

  it("the bundle object f49b64885 held, saved with JSON.stringify, still verifies; its orgIds are untrusted, so only the audited re-home restores it", async () => {
    const raw = await fixture("s8b-bundle-raw-f49b64885.json");
    expect(raw.fingerprintVersion).toBe("sha256-v2");
    expect(memorySnapshotBundleFingerprint(raw)).toBe(raw.fingerprint);
    const ids = (orgId: string) => raw.records.filter((record) => record.orgId === orgId).map((record) => record.id);
    for (const [name, restored, reread] of await emptyStores()) {
      // It names acme and globex: no restoring organization, or acme alone, does not cover both.
      await expect(restored.restoreSnapshot(raw), name).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_ORG_REHOME", reason: "not-allowed", moves: [],
        restoringOrgId: null, unsealed: [{ orgId: "acme", count: 1, recordIds: ids("acme") }, { orgId: "globex", count: 1, recordIds: ids("globex") }] });
      await expect(restored.restoreSnapshot(raw, { orgId: "acme" }), name).rejects.toMatchObject({ restoringOrgId: "acme", unsealed: [{ orgId: "globex", count: 1 }] });
      expect(await reread(), name).toEqual([]);
      await restored.restoreSnapshot(raw, { allowOrgRehome: true, actor: ADMIN });
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
    }
  });

  it("documented: a sha256-v2 bundle's fingerprint does not cover orgId, but the organization check still refuses a move", async () => {
    const raw = await fixture("s8b-bundle-raw-f49b64885.json");
    const edited: MemorySnapshotBundle = { ...raw, records: raw.records.map((record) => (record.orgId === "acme" ? withOrg(record, "globex") : record)) };
    expect(memorySnapshotBundleFingerprint(edited)).toBe(raw.fingerprint);
    for (const [name, restored, reread] of await emptyStores()) {
      await restored.restoreSnapshot(sealedCopy(raw));
      await expect(restored.restoreSnapshot(edited), name).rejects.toBeInstanceOf(MemorySnapshotOrgRehomeError);
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
    }
  });
});

describe("a restore never moves a record the store holds to another organization unless the administrator asks", () => {
  /** Each store kind holding the shared records, with the export of that state. */
  async function heldStores() {
    const out: Array<{ name: string; store: MemoryConnector; reread: () => Promise<MemoryRecord[]>; bundle: MemorySnapshotBundle }> = [];
    for (const [name, store, reread] of await emptyStores()) {
      for (const record of [ACME, GLOBEX, NO_ORG]) await store.put({ ...record, tags: [...record.tags] });
      out.push({ name, store, reread, bundle: await store.exportSnapshot({ label: "s8b-held", includeOperations: true }) });
    }
    return out;
  }
  const MOVES: Array<[string, (record: MemoryRecord) => MemoryRecord, { fromOrgId: string | null; toOrgId: string | null }]> = [
    ["acme's record to globex", (record) => (record.orgId === "acme" ? withOrg(record, "globex") : record), { fromOrgId: "acme", toOrgId: "globex" }],
    ["acme's record to no organization", (record) => (record.orgId === "acme" ? withOrg(record, undefined) : record), { fromOrgId: "acme", toOrgId: null }],
    ["the org-less record to acme", (record) => (record.orgId === undefined ? withOrg(record, "acme") : record), { fromOrgId: null, toOrgId: "acme" }]
  ];

  for (const [move, edit, pair] of MOVES) {
    it(`${move}: refused with MemorySnapshotOrgRehomeError, and the store is left as it was`, async () => {
      for (const { name, store, reread, bundle } of await heldStores()) {
        const before = await reread();
        const refused = await store.restoreSnapshot(rebuilt(bundle, edit)).catch((error: unknown) => error);
        expect(refused, name).toBeInstanceOf(MemorySnapshotOrgRehomeError);
        expect(refused, name).toMatchObject({ code: "MEMORY_SNAPSHOT_ORG_REHOME", reason: "not-allowed", moves: [{ ...pair, count: 1 }] });
        expect(await reread(), name).toEqual(before);
      }
    });
  }

  it("allowOrgRehome without an actor naming an agent or a user is refused; a value that is not a boolean is a TypeError", async () => {
    for (const { name, store, reread, bundle } of await heldStores()) {
      const before = await reread();
      const moved = rebuilt(bundle, MOVES[0]![1]);
      for (const actor of [undefined, {}, { metadata: { by: "x" } }]) {
        const refused = await store.restoreSnapshot(moved, { allowOrgRehome: true, ...(actor !== undefined ? { actor } : {}) }).catch((error: unknown) => error);
        expect(refused, `${name} ${JSON.stringify(actor)}`).toMatchObject({ code: "MEMORY_SNAPSHOT_ORG_REHOME", reason: "no-actor" });
      }
      // An empty actor id is refused by S4c's actor boundary (lead ruling 117 (2): a non-empty string or absent), before the restore gate.
      await expect(store.restoreSnapshot(moved, { allowOrgRehome: true, actor: { userId: "" } }), `${name} {"userId":""}`).rejects.toThrow(/actor\.userId as a non-empty string/);
      for (const value of ["yes", 1, null]) {
        await expect(store.restoreSnapshot(moved, { allowOrgRehome: value, actor: ADMIN } as unknown as MemorySnapshotRestoreOptions), `${name} ${String(value)}`)
          .rejects.toThrow(/allowOrgRehome is true or false/);
      }
      expect(await reread(), name).toEqual(before);
    }
  });

  it("allowOrgRehome with an actor re-homes, and the snapshot.restore entry records the actor, the organizations and the count", async () => {
    for (const { name, store, reread, bundle } of await heldStores()) {
      const acmeId = bundle.records.find((record) => record.orgId === "acme")!.id;
      await store.restoreSnapshot(rebuilt(bundle, MOVES[0]![1]), { allowOrgRehome: true, actor: ADMIN, metadata: { ticket: "OPS-7" } });
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "globex", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
      const entry = (await store.listOperations({ kind: "snapshot.restore" })).at(-1);
      expect(entry, name).toMatchObject({
        actorUserId: "platform-admin",
        metadata: {
          ticket: "OPS-7",
          orgRehome: { actorUserId: "platform-admin", count: 1, moves: [{ fromOrgId: "acme", toOrgId: "globex", count: 1, recordIds: [acmeId] }] }
        }
      });
    }
  });

  it("a store that keeps no operation log refuses allowOrgRehome (the guard a connector of your own calls)", async () => {
    const held: MemoryRecord[] = [{ id: "mem_1", ...ACME, tags: [], createdAt: NOW, updatedAt: NOW }];
    const state = { records: held, blocks: [], links: [] };
    const heldBundle = await bundleOf(held);
    const moved = await bundleOf([{ ...held[0]!, orgId: "globex" }]);
    expect(() => assertMemorySnapshotRestoreAllowed(state, moved, { allowOrgRehome: true, actor: ADMIN }, { operationLog: false }))
      .toThrow(expect.objectContaining({ code: "MEMORY_SNAPSHOT_ORG_REHOME", reason: "no-operation-log" }));
    expect(assertMemorySnapshotRestoreAllowed(state, moved, { allowOrgRehome: true, actor: ADMIN }, { operationLog: true }).metadata)
      .toMatchObject({ orgRehome: { count: 1 } });
    // Nothing moves: the options' actor and metadata pass through as they were, with or without a log, and the bundle too.
    expect(assertMemorySnapshotRestoreAllowed(state, heldBundle, { actor: ADMIN, metadata: { a: 1 } }, { operationLog: false }))
      .toEqual({ actor: ADMIN, metadata: { a: 1 }, bundle: heldBundle });
  });

  it("reads allowOrgRehome and actor once: a getter cannot pass the check one way and be audited another", async () => {
    const held: MemoryRecord[] = [{ id: "mem_1", ...ACME, tags: [], createdAt: NOW, updatedAt: NOW }];
    const moved = await bundleOf([{ ...held[0]!, orgId: "globex" }]);
    let reads = 0;
    const options = {
      get allowOrgRehome() { reads += 1; return reads === 1; },
      get actor() { reads += 1; return reads <= 2 ? ADMIN : { userId: "someone-else" }; }
    } as MemorySnapshotRestoreOptions;
    const entry = assertMemorySnapshotRestoreAllowed({ records: held, blocks: [], links: [] }, moved, options, { operationLog: true });
    expect(reads).toBe(2);
    expect(entry).toMatchObject({ actor: { userId: "platform-admin" }, metadata: { orgRehome: { actorUserId: "platform-admin" } } });
  });

  it("records the store does not hold restore under whatever organization the bundle names: nothing moves", async () => {
    for (const [name, restored, reread] of await emptyStores()) {
      await restored.put({ ...NO_ORG, content: "Something else entirely.", tags: [] });
      const { store } = await sharedFileStore();
      await restored.restoreSnapshot(await store.exportSnapshot({ label: "s8b-new-ids" }));
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
    }
  });

  it("an orgId that is not a string is refused before anything is restored", async () => {
    for (const [name, restored, reread] of await emptyStores()) {
      const record = { id: "mem_bad", ...NO_ORG, tags: [], createdAt: NOW, updatedAt: NOW, orgId: 7 } as unknown as MemoryRecord;
      const bundle = createMemorySnapshotBundle({ snapshot: (await restored.exportSnapshot()).snapshot, records: [record], blocks: [], links: [], operations: [] });
      await expect(restored.restoreSnapshot(bundle), name).rejects.toThrow(/orgId that is not a string/);
      expect(await reread(), name).toEqual([]);
    }
  });

  it("FileMemoryStore sees, inside its file lock, a record another store object wrote after the restore read the file", async () => {
    const file = path.join(await scratch(), "memory.json");
    const restoring = new FileMemoryStore(file, { embedder: null });
    const other = new FileMemoryStore(file, { embedder: null });
    await restoring.put({ ...NO_ORG, tags: [] });
    const acme = { id: "mem_acme_late", ...ACME, tags: [], createdAt: NOW, updatedAt: NOW };
    const bundle = createMemorySnapshotBundle({
      snapshot: (await restoring.exportSnapshot()).snapshot, records: [...await restoring.list(), { ...acme, orgId: "globex" }], blocks: [], links: [], operations: []
    });
    // The other object writes acme's record after the restore has read the file and before it takes the lock.
    const listBlocks = restoring.listBlocks.bind(restoring);
    let wrote = false;
    restoring.listBlocks = async (...args: Parameters<FileMemoryStore["listBlocks"]>) => {
      const blocks = await listBlocks(...args); // the restore's last read of the file, before it takes the lock
      if (!wrote) {
        wrote = true;
        await other.applyConsolidationWrite(acme);
      }
      return blocks;
    };
    await expect(restoring.restoreSnapshot(bundle)).rejects.toBeInstanceOf(MemorySnapshotOrgRehomeError);
    expect(wrote).toBe(true);
    expect((await new FileMemoryStore(file, { embedder: null }).list()).find((record) => record.id === acme.id)?.orgId).toBe("acme");
  });
});

/** An approved receipt and a ready rehearsal for `plan`, applied to `store` against `bundle`. */
async function apply(
  store: MemoryConnector,
  bundle: MemorySnapshotBundle,
  plan: MemoryConsolidationPlan,
  options: { readonly allowSourceSnapshotDrift?: boolean; readonly includeCandidateBundle?: boolean } = {}
): Promise<MemoryConsolidationApplyResult> {
  const receipt = createMemoryConsolidationReceipt(plan, {
    now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved",
    reviewEvidenceRefs: ["review:s8b"], evalEvidenceRefs: ["eval:s8b"], requireEvalEvidence: true
  });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:s8b"],
    rehearsedActionIds: receipt.actions.map((action) => action.id)
  });
  return await applyMemoryConsolidationReceipt({
    memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", ...options
  });
}
const failed = (result: { readonly checks: readonly { readonly name: string; readonly status: string }[] }) =>
  result.checks.filter((check) => check.status !== "passed").map((check) => check.name);

describe("a consolidation apply or rollback never strips a record's organization (S8 final verification, MEDIUM 1)", () => {
  /** A FileMemoryStore holding f49b64885's three records with their organizations. */
  async function storeOfTheFixture() {
    const file = path.join(await scratch(), "memory.json");
    const store = new FileMemoryStore(file, { embedder: null });
    await store.restoreSnapshot(sealedCopy(await fixture("s8b-bundle-raw-f49b64885.json")));
    return { file, store };
  }

  it("an apply given a source bundle JSON written by f49b64885 (no orgIds) is blocked by restore_keeps_record_orgs and writes nothing", async () => {
    const { file, store } = await storeOfTheFixture();
    const before = await new FileMemoryStore(file, { embedder: null }).list();
    const legacy = await fixture("s8b-bundle-json-f49b64885.json");
    const planned = createMemoryConsolidationPlanForRecordWrite(legacy, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
    const result = await apply(store, legacy, planned.plan);
    expect({ applied: result.applied, failed: failed(result) }).toEqual({ applied: false, failed: ["restore_keeps_record_orgs"] });
    const check = result.checks.find((item) => item.name === "restore_keeps_record_orgs")!;
    expect(check.message).toMatch(/2 record\(s\) the store holds \(1 from acme to no organization, 1 from globex to no organization\)/);
    expect([...check.evidenceRefs].sort()).toEqual(before.filter((record) => record.orgId !== undefined).map((record) => `org-move:memory:${record.id}`).sort());
    expect(await new FileMemoryStore(file, { embedder: null }).list()).toEqual(before);
  });

  it("with allowSourceSnapshotDrift the same apply builds on the store as it is: it lands, and every orgId is kept", async () => {
    const { file, store } = await storeOfTheFixture();
    const legacy = await fixture("s8b-bundle-json-f49b64885.json");
    const planned = createMemoryConsolidationPlanForRecordWrite(legacy, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
    expect((await apply(store, legacy, planned.plan, { allowSourceSnapshotDrift: true })).applied).toBe(true);
    expect(orgsByContent(await new FileMemoryStore(file, { embedder: null }).list()))
      .toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null, [POLICY.content]: "acme" });
  });

  it("a rollback given its rollback bundle as JSON without orgIds is blocked; given the JSON this version writes, it lands", async () => {
    const { file, store } = await sharedFileStore();
    const source = await store.exportSnapshot({ label: "s8b-rollback", includeOperations: true });
    const planned = createMemoryConsolidationPlanForRecordWrite(source, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
    const applied = await apply(store, source, planned.plan, { includeCandidateBundle: true });
    expect(applied.applied).toBe(true);
    const receipt = createMemoryConsolidationReceipt(planned.plan, {
      now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved",
      reviewEvidenceRefs: ["review:s8b"], evalEvidenceRefs: ["eval:s8b"], requireEvalEvidence: true
    });
    const undo = rehearseMemoryConsolidationUndo(receipt, {
      now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", applyResult: applied,
      releaseEvidenceRefs: ["rel:ok"], rehearsalEvidenceRefs: ["undo:ok"],
      requireAppliedResult: true, requireReleaseEvidence: true, requireRehearsalEvidence: true
    });
    const rollback = (rollbackBundle: MemorySnapshotBundle) => applyMemoryConsolidationRollback({
      memory: store, rollbackBundle, receipt, undoRehearsal: undo, applyResult: applied, expectedCurrentBundle: applied.candidateBundle!,
      mode: "apply", now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", releaseEvidenceRefs: ["rel:ok"], rollbackEvidenceRefs: ["undo:ok"],
      approvedBy: "op", approvalEvidenceRefs: ["approval:ok"]
    });
    const json = throughJson(source);
    const withoutOrgs: MemorySnapshotBundle = { ...json, records: json.records.map((record) => withOrg(record, undefined)) };
    const blocked = await rollback(withoutOrgs);
    expect({ applied: blocked.applied, failed: failed(blocked) }).toEqual({ applied: false, failed: ["restore_keeps_record_orgs"] });
    expect(orgsByContent(await new FileMemoryStore(file, { embedder: null }).list()))
      .toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null, [POLICY.content]: "acme" });
    expect((await rollback(json)).applied).toBe(true);
    expect(orgsByContent(await new FileMemoryStore(file, { embedder: null }).list()))
      .toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
  });
});

/**
 * A `sha256-v2` bundle (every bundle
 * f49b64885 and earlier versions created) keeps verifying, but its records' `orgId`s are outside its fingerprint, so
 * they are untrusted: it restores a record naming an organization only into the restoring caller's own (the restore's
 * `orgId`); one naming another is refused unless the administrator's audited re-home; a restore that passes re-seals
 * the bundle as `sha256-v3` on its snapshot.restore entry, and the store's next export is `sha256-v3`. The same holds
 * for an unmarked bundle and for a `sha256-v3` bundle whose fingerprint does not match (`allowFingerprintMismatch`).
 * Red at 01495d453: every v2 bundle restored each record under whatever organization it named.
 */
describe("a sha256-v2 bundle's orgIds are untrusted", () => {
  /** `bundle` as f49b64885 created it: marked `sha256-v2`, so its fingerprint and id do not cover any orgId. */
  const asV2 = (bundle: MemorySnapshotBundle): MemorySnapshotBundle => {
    const fingerprint = memorySnapshotBundleFingerprint({ ...bundle, fingerprintVersion: "sha256-v2" });
    return { ...bundle, fingerprintVersion: "sha256-v2", fingerprint, id: `memb_${fingerprint}` };
  };
  /** An acme record and an org-less one, in a v2 bundle (a rollback bundle a custom store kept since f49b64885). */
  async function acmeV2(): Promise<MemorySnapshotBundle> {
    const store = new InMemoryMemoryStore({ embedder: null });
    for (const record of [ACME, NO_ORG]) await store.put({ ...record, tags: [...record.tags] });
    return asV2(await store.exportSnapshot({ label: "s8b-acme-v2", includeOperations: true }));
  }
  const restoreEntry = async (store: MemoryConnector) => (await store.listOperations({ kind: "snapshot.restore" })).at(-1)!;

  it("a v2 bundle restores a record naming an organization only into the restoring caller's own (orgId)", async () => {
    const bundle = await acmeV2();
    const acmeId = bundle.records.find((record) => record.orgId === "acme")!.id;
    expect(memorySnapshotBundleFingerprint(bundle)).toBe(bundle.fingerprint); // it still verifies
    for (const [name, restored, reread] of await emptyStores()) {
      await expect(restored.restoreSnapshot(bundle), name).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_ORG_REHOME", reason: "not-allowed",
        moves: [], restoringOrgId: null, unsealed: [{ orgId: "acme", count: 1, recordIds: [acmeId] }] });
      await expect(restored.restoreSnapshot(bundle, { orgId: "globex" }), name).rejects.toMatchObject({ restoringOrgId: "globex", unsealed: [{ orgId: "acme" }] });
      expect(await reread(), name).toEqual([]);
      await restored.restoreSnapshot(bundle, { orgId: "acme" });
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "acme", [NO_ORG.content]: null });
    }
  });

  it("an organization other than the caller's lands only through the administrator's re-home, audited on the entry", async () => {
    const raw = await fixture("s8b-bundle-raw-f49b64885.json");
    const globexId = raw.records.find((record) => record.orgId === "globex")!.id;
    for (const [name, restored, reread] of await emptyStores()) {
      await expect(restored.restoreSnapshot(raw, { orgId: "acme", allowOrgRehome: true }), name).rejects.toMatchObject({ reason: "no-actor" });
      await restored.restoreSnapshot(raw, { orgId: "acme", allowOrgRehome: true, actor: ADMIN });
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
      expect((await restoreEntry(restored)).metadata, name).toEqual({
        orgRehome: { actorUserId: "platform-admin", count: 1, moves: [], restoringOrgId: "acme", unsealed: [{ orgId: "globex", count: 1, recordIds: [globexId] }] }
      });
    }
    const state = { records: [], blocks: [], links: [] };
    expect(() => assertMemorySnapshotRestoreAllowed(state, raw, { orgId: "acme", allowOrgRehome: true, actor: ADMIN }, { operationLog: false }))
      .toThrow(expect.objectContaining({ reason: "no-operation-log", unsealed: [expect.objectContaining({ orgId: "globex" })] }));
  });

  it("a restore that passes re-seals the bundle as sha256-v3 on its snapshot.restore entry; the next export is sha256-v3", async () => {
    const bundle = await acmeV2(), resealed = { ...bundle, fingerprintVersion: "sha256-v3" } as const;
    for (const [name, restored] of await emptyStores()) {
      await restored.restoreSnapshot(bundle, { orgId: "acme" });
      const after = (await restoreEntry(restored)).after as unknown as MemorySnapshotBundle;
      expect(after.fingerprintVersion, name).toBe("sha256-v3");
      expect(after.fingerprint, name).toBe(memorySnapshotBundleFingerprint(resealed));
      expect([after.id === `memb_${after.fingerprint}`, after.id === bundle.id], name).toEqual([true, false]);
      expect(after.records.map((record) => record.orgId ?? null).sort(), name).toEqual(["acme", null]);
      const edited = { ...resealed, records: resealed.records.map((record) => (record.orgId === "acme" ? withOrg(record, "globex") : record)) };
      expect(memorySnapshotBundleFingerprint(edited), name).not.toBe(after.fingerprint); // its orgIds are covered now
      expect((await restored.exportSnapshot()).fingerprintVersion, name).toBe("sha256-v3");
    }
    // A v2 bundle whose records name no organization keeps its version and id on the entry.
    const legacy = await fixture("s8b-bundle-json-f49b64885.json");
    for (const [name, restored] of await emptyStores()) {
      await restored.restoreSnapshot(legacy);
      expect((await restoreEntry(restored)).after, name).toMatchObject({ id: legacy.id, fingerprintVersion: "sha256-v2" });
    }
  });

  it("a sha256-v3 bundle whose fingerprint does not match vouches for nothing: with allowFingerprintMismatch it needs the caller's org", async () => {
    const { store } = await sharedFileStore();
    const sealed = await store.exportSnapshot({ label: "s8b-sealed" });
    const edited: MemorySnapshotBundle = { ...sealed, records: sealed.records.map((record) => (record.orgId === "acme" ? { ...record, content: `${record.content} (edited)` } : record)) };
    for (const [name, restored, reread] of await emptyStores()) {
      await expect(restored.restoreSnapshot(edited, { allowFingerprintMismatch: true }), name).rejects.toMatchObject({
        unsealed: [{ orgId: "acme", count: 1 }, { orgId: "globex", count: 1 }] });
      expect(await reread(), name).toEqual([]);
      await restored.restoreSnapshot(sealed); // a matching sha256-v3 fingerprint vouches for each orgId: no caller org needed
      expect(orgsByContent(await reread()), name).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex", [NO_ORG.content]: null });
    }
  });

  it("reads the restore's orgId once, and refuses one that is not a string", async () => {
    const bundle = await acmeV2();
    let reads = 0;
    const options = { get orgId() { reads += 1; return reads === 1 ? "acme" : "globex"; } } as MemorySnapshotRestoreOptions;
    const entry = assertMemorySnapshotRestoreAllowed({ records: [], blocks: [], links: [] }, bundle, options, { operationLog: true });
    expect([reads, entry.bundle.fingerprintVersion]).toEqual([1, "sha256-v3"]);
    for (const orgId of [5, null, { id: "acme" }]) {
      expect(() => assertMemorySnapshotRestoreAllowed({ records: [], blocks: [], links: [] }, bundle, { orgId } as unknown as MemorySnapshotRestoreOptions, { operationLog: true }), String(orgId))
        .toThrow(/orgId names the restoring caller's organization as a string/);
    }
  });

  it("a consolidation rollback given a v2 rollback bundle naming organizations is blocked by restore_keeps_record_orgs, nothing written", async () => {
    const { file, store } = await sharedFileStore();
    // The source bundle as f49b64885 created it: the apply lands (it builds a new sha256-v3 bundle on a source the store
    // matches), and the receipt's rollback bundle is that v2 source.
    const source = asV2(await store.exportSnapshot({ label: "s8b-rollback-v2", includeOperations: true }));
    const planned = createMemoryConsolidationPlanForRecordWrite(source, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
    const applied = await apply(store, source, planned.plan, { includeCandidateBundle: true });
    expect(applied.applied).toBe(true);
    const receipt = createMemoryConsolidationReceipt(planned.plan, {
      now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved",
      reviewEvidenceRefs: ["review:s8b"], evalEvidenceRefs: ["eval:s8b"], requireEvalEvidence: true
    });
    const undo = rehearseMemoryConsolidationUndo(receipt, {
      now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", applyResult: applied,
      releaseEvidenceRefs: ["rel:ok"], rehearsalEvidenceRefs: ["undo:ok"],
      requireAppliedResult: true, requireReleaseEvidence: true, requireRehearsalEvidence: true
    });
    const before = await new FileMemoryStore(file, { embedder: null }).list();
    const blocked = await applyMemoryConsolidationRollback({
      memory: store, rollbackBundle: source, receipt, undoRehearsal: undo, applyResult: applied, expectedCurrentBundle: applied.candidateBundle!,
      mode: "apply", now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", releaseEvidenceRefs: ["rel:ok"], rollbackEvidenceRefs: ["undo:ok"],
      approvedBy: "op", approvalEvidenceRefs: ["approval:ok"]
    });
    expect({ applied: blocked.applied, failed: failed(blocked) }).toEqual({ applied: false, failed: ["restore_keeps_record_orgs"] });
    const check = blocked.checks.find((item) => item.name === "restore_keeps_record_orgs")!;
    expect(check.message).toMatch(/fingerprint does not cover orgId .* name an organization \(1 of acme, 1 of globex\)/);
    expect([...check.evidenceRefs].sort()).toEqual(source.records.filter((record) => record.orgId !== undefined).map((record) => `org-unsealed:memory:${record.id}`).sort());
    expect(await new FileMemoryStore(file, { embedder: null }).list()).toEqual(before);
  });
});
