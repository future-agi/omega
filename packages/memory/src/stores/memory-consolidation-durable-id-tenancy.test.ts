/**
 * S8 (round 0d): the id a consolidation record write mints covers the record's organization.
 *
 * `createMemoryConsolidationPlanForRecordWrite` names a new record `mem_durable_<fingerprint>` when the caller
 * gives no id. The fingerprint covered the bundle, the reason and the record's scope, owner, workspace, agent,
 * session, kind, content, tags, importance and metadata, but not its `orgId`. Two organizations can reuse a
 * workspace, agent or session id (recall treats the organization as a boundary above them, and S5 made the
 * consolidation duplicate key compare it), so the same write planned for two organizations against one bundle
 * got one id. Measured at 49002597f: the two plans, their actions and their receipts got one id each as well; a
 * shared receipt store kept one receipt for both organizations; and the second organization's apply was refused
 * by `source_snapshot_current`, whose evidence named the first organization's record, even with
 * `allowSourceSnapshotDrift`. So its write never landed.
 *
 * The fingerprint now includes `orgId` when the record has one, and such a record's id is a sha256 (24 hex digits,
 * 96 bits) rather than the 32-bit FNV-1a, which reads one UTF-16 unit of each astral character and can be steered
 * onto a chosen id. A record with no organization hashes exactly what it hashed before, so its id is byte-identical
 * to the one 49002597f minted (the literals below were printed by 49002597f), and consolidating such a store again
 * adds no copy.
 *
 * Round 2 (the S8 verifiers' bypasses, each a test below that fails at ce9d47e38):
 * - ATTACK 1: two organization ids that differ only in an astral character got one FNV id.
 * - ATTACK 2: an id another tenant's record holds (as `recordId`, or carried by the input) replaced that record.
 * - ATTACK 3: content crafted so its 32-bit id is another tenant's record id replaced that record.
 * - ATTACK 4: two applies at once on one store each passed their checks, and the later restore erased the earlier
 *   write while both reported `applied`; a rollback and an apply at once, likewise.
 * The apply's `mutation_targets_available` check now refuses an added record whose id names a record of another
 * tenancy, and an apply or rollback restores only if the store still holds what its checks saw.
 *
 * Round 3 (the second verifiers' bypasses, each a test below that fails at f32e02633):
 * - ATTACK 5: two FileMemoryStore objects on one file opened through two spellings of its path (a symlinked
 *   directory, the temp directory and its realpath, a case variant) had two restore queues, so both applies
 *   reported applied and the file kept one record. The store now compares the state inside its own file lock.
 * - ATTACK 6: a write between the apply's last read and its restore (a direct `put`, or another process) was erased.
 * - ATTACK 7: with one explicit `recordId`, two organizations' writes got one plan id and one receipt id, and the
 *   organization that loaded its own receipt by id applied the other's record.
 * - ATTACK 8: records with no organization whose text differs only in an astral character (two workspaces `ws-<emoji>`,
 *   or two contents) got one record id and one receipt id; in one tenancy the second apply replaced the first record.
 * - ATTACK 9: an apply re-checked without bound while another caller kept writing; it now gives up after 3 tries.
 * - ATTACK 10 (round-1 A1): a receipt saved to a FileMemoryConsolidationReceiptStore lost its record's orgId, and
 *   another organization recalled the record. JSON snapshot bundles lost it too until S8b (follow-up F1), below.
 *
 * Round 4 (the final verifier's findings on aa6144f5a):
 * - An emoji in the plan's `reason`, and nowhere in the record, switched a record with no organization to a sha256
 *   id, so its record, plan, action and receipt ids changed although the docs say they do not. So did an emoji in the
 *   bundle's or snapshot's id. The hash is now chosen on the record's own fields; the bundle, snapshot and reason are
 *   still hashed. The literal-id tests below (printed by 49002597f) fail at aa6144f5a.
 * - A receipt saved by 49002597f or earlier has no orgId in its JSON, so it still writes its record with none
 *   (known issue, pinned below; no code can recover an organization the file never held).
 * - An apply given a snapshot bundle read back from its JSON, as `omega memory consolidation receipt apply --bundle`
 *   reads it, wrote every record of that bundle back with no orgId (follow-up F1 again). S8b closed it: the two F1
 *   tests below were pinned known issues at f49b64885 and are regression tests now (memory-snapshot-bundle-org.test.ts
 *   has the rest).
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import { MemorySnapshotRestoreConflictError, canonicalMemoryJson } from "./memory-store-guards.js";
import {
  FileMemoryConsolidationReceiptStore,
  FileMemoryStore,
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  memoryConsolidationReceiptToJson,
  memorySnapshotBundleToJson,
  memorySnapshotStateFingerprint,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  type MemoryConsolidationApplyRehearsal,
  type MemoryConsolidationApplyResult,
  type MemoryConsolidationPlan,
  type MemoryConsolidationProposedMutation,
  type MemoryConsolidationReceipt,
  type MemoryConsolidationRecordWritePlanOptions,
  type MemoryConnector,
  type MemorySnapshotBundle
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
/** Two organizations that both call their workspace "default" and their agent "assistant". */
const SHARED = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic" } as const;
const POLICY = { ...SHARED, content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 };
const write = (orgId: string) => ({ ...POLICY, tags: [...POLICY.tags], orgId });

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s8-durable-id-"));
  dirs.push(dir);
  return dir;
}

/** One store on disk shared by both organizations, each with a record of its own in workspace "default". */
async function sharedStore() {
  const dir = await scratch();
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null });
  await store.put({ ...SHARED, orgId: "acme", content: "Acme invoices close on the 25th.", tags: [], importance: 0.5 });
  await store.put({ ...SHARED, orgId: "globex", content: "Globex invoices close on the 3rd.", tags: [], importance: 0.5 });
  return { dir, file, store };
}

/** An approved receipt and a ready rehearsal for `plan`, the way an operator signs a consolidation off. */
function approve(plan: MemoryConsolidationPlan): { receipt: MemoryConsolidationReceipt; rehearsal: MemoryConsolidationApplyRehearsal } {
  const receipt = createMemoryConsolidationReceipt(plan, {
    now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved",
    reviewEvidenceRefs: ["review:s8"], evalEvidenceRefs: ["eval:s8"], requireEvalEvidence: true
  });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:s8"],
    rehearsedActionIds: receipt.actions.map((action) => action.id)
  });
  return { receipt, rehearsal };
}

async function apply(
  store: MemoryConnector,
  bundle: MemorySnapshotBundle,
  plan: MemoryConsolidationPlan,
  options: { readonly allowSourceSnapshotDrift?: boolean; readonly allowUnfencedRestore?: boolean } = {}
): Promise<MemoryConsolidationApplyResult> {
  const { receipt, rehearsal } = approve(plan);
  return await applyMemoryConsolidationReceipt({
    memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", ...options
  });
}

const openChecks = (result: MemoryConsolidationApplyResult) =>
  result.checks.filter((check) => check.status !== "passed").map((check) => ({ name: check.name, evidenceRefs: check.evidenceRefs }));
const reread = async (file: string): Promise<MemoryRecord[]> => await new FileMemoryStore(file, { embedder: null }).list();
type AddRecord = Extract<MemoryConsolidationProposedMutation, { kind: "add_record" }>;
/** The record a receipt's `add_record` action writes. */
const addedRecord = (receipt: MemoryConsolidationReceipt | undefined): MemoryRecord | undefined =>
  receipt?.actions.map((action) => action.proposedMutation).find((mutation): mutation is AddRecord => mutation?.kind === "add_record")?.record;

describe("two organizations consolidate the same record write against one bundle", () => {
  it("get two ids, and both applies land as separate records that neither touches the other's", async () => {
    const { file, store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-source", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const globex = createMemoryConsolidationPlanForRecordWrite(bundle, write("globex"), REVIEW);
    expect(acme.record.orgId).toBe("acme");
    expect(globex.record.orgId).toBe("globex");

    const first = await apply(store, bundle, acme.plan);
    expect(first).toMatchObject({ status: "applied", applied: true, changedRecordIds: [acme.record.id] });
    const acmeAsWritten = (await reread(file)).find((record) => record.id === acme.record.id);
    expect(acmeAsWritten).toMatchObject({ orgId: "acme", content: POLICY.content });

    // Globex applies against the same bundle. The store has changed since the export only by acme's new record,
    // which globex's write does not target, so the drift is the append-only kind the option allows. At 49002597f
    // this apply was blocked: source_snapshot_current failed with `memory:<acme's record id>` in its evidence.
    const second = await apply(store, bundle, globex.plan, { allowSourceSnapshotDrift: true });
    expect(openChecks(second)).toEqual([]);
    expect(second).toMatchObject({ status: "applied", applied: true, changedRecordIds: [globex.record.id], prunedRecordIds: [] });

    const after = await reread(file);
    expect(after.find((record) => record.id === acme.record.id)).toEqual(acmeAsWritten);
    expect(after.find((record) => record.id === globex.record.id)).toMatchObject({ ...write("globex"), id: globex.record.id });
    expect(after.filter((record) => record.content === POLICY.content).map((record) => record.orgId).sort()).toEqual(["acme", "globex"]);
    expect(after.map((record) => record.content).sort()).toEqual([
      "Acme invoices close on the 25th.", "Globex invoices close on the 3rd.", POLICY.content, POLICY.content
    ].sort());
    // Each organization recalls its own copy only.
    for (const [orgId, own] of [["acme", acme.record.id], ["globex", globex.record.id]] as const) {
      const hits = await new FileMemoryStore(file, { embedder: null }).search({
        text: "refunds second approver", scopes: ["workspace"], workspaceId: "default", agentId: "assistant", orgId
      });
      expect(hits.filter((hit) => hit.record.content === POLICY.content).map((hit) => hit.record.id)).toEqual([own]);
    }
    // At 49002597f the record ids were equal, and so were the plan ids and every action id.
    expect(globex.record.id).not.toBe(acme.record.id);
    expect(globex.plan.id).not.toBe(acme.plan.id);
    expect(globex.plan.actions.map((action) => action.id)).not.toEqual(acme.plan.actions.map((action) => action.id));
  });

  it("in the other order too: globex first, then acme, both land and the first is untouched", async () => {
    const { file, store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-source-reversed", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const globex = createMemoryConsolidationPlanForRecordWrite(bundle, write("globex"), REVIEW);
    expect(await apply(store, bundle, globex.plan)).toMatchObject({ applied: true });
    const globexAsWritten = (await reread(file)).find((record) => record.id === globex.record.id);
    const second = await apply(store, bundle, acme.plan, { allowSourceSnapshotDrift: true });
    expect(openChecks(second)).toEqual([]);
    expect(second.applied).toBe(true);
    const after = await reread(file);
    expect(after.find((record) => record.id === globex.record.id)).toEqual(globexAsWritten);
    expect(after.find((record) => record.id === acme.record.id)).toMatchObject({ orgId: "acme", content: POLICY.content });
  });

  it("keep two receipts in a shared receipt store, in memory and on disk, each naming its own organization's record", async () => {
    const { dir, store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-receipts", includeOperations: true });
    const acme = approve(createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW).plan).receipt;
    const globex = approve(createMemoryConsolidationPlanForRecordWrite(bundle, write("globex"), REVIEW).plan).receipt;
    const inMemory = new InMemoryMemoryConsolidationReceiptStore();
    const onDisk = new FileMemoryConsolidationReceiptStore(path.join(dir, "receipts.json"));
    for (const receipts of [inMemory, onDisk]) {
      await receipts.save(acme);
      await receipts.save(globex);
    }
    // At 49002597f the two receipts had one id, so each store kept one: saving globex's replaced acme's.
    expect(await inMemory.list()).toHaveLength(2);
    expect(await new FileMemoryConsolidationReceiptStore(path.join(dir, "receipts.json")).list()).toHaveLength(2);
    expect(globex.id).not.toBe(acme.id);
    expect(await inMemory.get(acme.id)).toBe(acme);
    expect(await inMemory.get(globex.id)).toBe(globex);
    expect([addedRecord(await inMemory.get(acme.id))?.orgId, addedRecord(await inMemory.get(globex.id))?.orgId]).toEqual(["acme", "globex"]);
    const fromDisk = await new FileMemoryConsolidationReceiptStore(path.join(dir, "receipts.json")).list();
    expect(fromDisk.map((receipt) => receipt.id).sort()).toEqual([acme.id, globex.id].sort());
    expect(fromDisk.map((receipt) => addedRecord(receipt)?.id).sort()).toEqual([addedRecord(acme)?.id, addedRecord(globex)?.id].sort());
    // On disk too (ATTACK 10): at f32e02633 the receipts' JSON had no orgId.
    expect(fromDisk.map((receipt) => [addedRecord(receipt)?.id, addedRecord(receipt)?.orgId]).sort())
      .toEqual([[addedRecord(acme)?.id, "acme"], [addedRecord(globex)?.id, "globex"]].sort());
  });
});

describe("the positive twin: one organization twice", () => {
  it("gets one id and one plan, and applying the same write again adds no second copy", async () => {
    const { file, store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-twin", includeOperations: true });
    const first = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const again = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    expect(again.record.id).toBe(first.record.id);
    expect(again.plan.id).toBe(first.plan.id);
    expect(await apply(store, bundle, first.plan)).toMatchObject({ applied: true });
    const retried = await apply(store, bundle, again.plan, { allowSourceSnapshotDrift: true });
    expect(retried.applied).toBe(false);
    expect(openChecks(retried)).toEqual([expect.objectContaining({ name: "source_snapshot_current", evidenceRefs: expect.arrayContaining([`memory:${first.record.id}`]) })]);
    expect((await reread(file)).filter((record) => record.content === POLICY.content).map((record) => record.id)).toEqual([first.record.id]);
  });
});

/** A bundle whose id does not depend on the clock: fixed records, and the snapshot's `generatedAt` pinned. */
const FIXED_RECORDS: MemoryRecord[] = [
  { id: "mem_s8_seed_policy", ...SHARED, content: "Deploys freeze on Fridays.", tags: [], importance: 0.6, createdAt: "2029-12-01T00:00:00.000Z", updatedAt: "2029-12-01T00:00:00.000Z" },
  { id: "mem_s8_seed_hours", scope: "global", content: "The office closes at 18:00.", tags: ["ops"], importance: 0.4, createdAt: "2029-12-02T00:00:00.000Z", updatedAt: "2029-12-02T00:00:00.000Z" }
];
function fixedBundle(records: readonly MemoryRecord[] = FIXED_RECORDS): MemorySnapshotBundle {
  const snapshot = { ...createMemoryVersionSnapshot({ records, blocks: [], operations: [], label: "s8-fixed" }), generatedAt: "2029-12-31T00:00:00.000Z" };
  return createMemorySnapshotBundle({ snapshot, records, blocks: [], links: [], operations: [] });
}

/**
 * Records with no organization, and the ids 49002597f minted for them against `fixedBundle()` (printed by
 * running this file at 49002597f). They differ in every field the fingerprint covers.
 */
interface ParentMinted {
  readonly name: string;
  readonly input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
  readonly options: MemoryConsolidationRecordWritePlanOptions;
  readonly id: string;
}
const PARENT_MINTED: readonly ParentMinted[] = [
  {
    name: "a workspace record, with a reason",
    input: { ...POLICY, tags: [...POLICY.tags] },
    options: REVIEW,
    id: "mem_durable_982ba1fb"
  },
  {
    name: "an agent record with an owner, a session and metadata, without a reason",
    input: { scope: "agent", agentId: "assistant", ownerId: "u-1", sessionId: "s-1", content: "Prefer the staging cluster for dry runs.", tags: [], importance: 0.5, metadata: { source: "review" } },
    options: { now: NOW },
    id: "mem_durable_ffde9244"
  },
  {
    name: "a global record",
    input: { scope: "global", content: "The quarter closes on the 31st.", tags: ["finance"], importance: 0.7 },
    options: { now: NOW, reason: "quarter close" },
    id: "mem_durable_09b674d9"
  }
];

describe("a record with no organization keeps its id", () => {
  it("the fixture bundle is the one the literals were minted against", () => {
    expect([fixedBundle().id, fixedBundle().snapshot.id]).toEqual(["memb_589d12841c84cffea59b23825fdec3b0efedd61edd8c5c8f0e570f9bb557a5d2", "memv_c0fb0a79"]);
  });

  for (const minted of PARENT_MINTED) {
    const plan = (input: object) =>
      createMemoryConsolidationPlanForRecordWrite(fixedBundle(), input as ParentMinted["input"], minted.options).record.id;
    it(`${minted.name}: the id 49002597f minted, byte for byte, also with orgId present as undefined or null`, () => {
      expect(plan(minted.input)).toBe(minted.id);
      // An absent organization is not hashed, however it is spelled: JSON input can carry `orgId: null`.
      expect(plan({ ...minted.input, orgId: undefined })).toBe(minted.id);
      expect(plan({ ...minted.input, orgId: null })).toBe(minted.id);
    });
    it(`${minted.name}, given an organization: a new id, one per organization`, () => {
      const acme = plan({ ...minted.input, orgId: "acme" });
      const globex = plan({ ...minted.input, orgId: "globex" });
      // At 49002597f all three were minted.id.
      expect(new Set([minted.id, acme, globex]).size).toBe(3);
      // A record with an organization gets 24 hex digits of a sha256; one without keeps the 8-digit FNV id.
      expect([acme, globex]).toEqual([expect.stringMatching(/^mem_durable_[0-9a-f]{24}$/), expect.stringMatching(/^mem_durable_[0-9a-f]{24}$/)]);
      expect(minted.id).toMatch(/^mem_durable_[0-9a-f]{8}$/);
    });
  }

  it("consolidating a store written before this fix again adds no copy", async () => {
    const minted = PARENT_MINTED[0]!;
    const bundle = fixedBundle();
    // The store as 49002597f left it after applying this write: the fixture records plus the durable record
    // under the id 49002597f minted.
    const written = createMemoryConsolidationPlanForRecordWrite(bundle, minted.input, minted.options).record;
    const durable: MemoryRecord = { ...written, id: minted.id };
    const dir = await scratch();
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { embedder: null });
    await store.restoreSnapshot(fixedBundle([...FIXED_RECORDS, durable]));
    expect((await reread(file)).map((record) => record.id).sort()).toEqual([...FIXED_RECORDS.map((record) => record.id), minted.id].sort());

    // The same consolidation, planned again by this code: it targets the record already there, so the apply,
    // even with drift allowed, refuses to add it a second time. A new id would have added a duplicate.
    const again = createMemoryConsolidationPlanForRecordWrite(bundle, minted.input, minted.options);
    expect(again.record.id).toBe(minted.id);
    const retried = await apply(store, bundle, again.plan, { allowSourceSnapshotDrift: true });
    expect(retried.applied).toBe(false);
    expect((await reread(file)).filter((record) => record.content === minted.input.content).map((record) => record.id)).toEqual([minted.id]);
  });
});

describe("an explicit id still names the record, but never takes another tenancy's record", () => {
  it("options.recordId names the record for every organization, and an input's own id wins over it", async () => {
    const { store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-named", includeOperations: true });
    const named = ["acme", "globex"].map((orgId) => createMemoryConsolidationPlanForRecordWrite(bundle, write(orgId), { ...REVIEW, recordId: "mem_refund_policy" }));
    expect(named.map((planned) => planned.record.id)).toEqual(["mem_refund_policy", "mem_refund_policy"]);
    // The plans differ by the organization, though (ATTACK 7).
    expect(named[0]!.plan.id).not.toBe(named[1]!.plan.id);
    const own: MemoryRecord = { ...write("acme"), id: "mem_own_policy", createdAt: NOW, updatedAt: NOW };
    expect(createMemoryConsolidationPlanForRecordWrite(bundle, own, { ...REVIEW, recordId: "mem_refund_policy" }).record.id).toBe("mem_own_policy");
  });

  it("ATTACK 2a: globex sets recordId to acme's durable record id; the apply is refused and acme's record is untouched", async () => {
    const { file, store } = await sharedStore();
    const bundle0 = await store.exportSnapshot({ label: "s8-acme-write", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle0, write("acme"), REVIEW);
    expect(await apply(store, bundle0, acme.plan)).toMatchObject({ applied: true });
    const acmeAsWritten = (await reread(file)).find((record) => record.id === acme.record.id);
    expect(acmeAsWritten).toMatchObject({ orgId: "acme" });

    const fresh = await store.exportSnapshot({ label: "s8-globex-fresh", includeOperations: true });
    const globex = createMemoryConsolidationPlanForRecordWrite(fresh, { ...write("globex"), content: "Globex: refunds need no approver." }, { ...REVIEW, recordId: acme.record.id });
    const result = await apply(store, fresh, globex.plan);
    // At ce9d47e38: applied, and acme's id held globex's record.
    expect({ applied: result.applied, acme: (await reread(file)).find((record) => record.id === acme.record.id) }).toEqual({ applied: false, acme: acmeAsWritten });
    expect(openChecks(result)).toEqual([{
      name: "mutation_targets_available",
      evidenceRefs: [`source-tenancy:memory:${acme.record.id}`, `current-tenancy:memory:${acme.record.id}`]
    }]);
    expect(result.checks.find((check) => check.name === "mutation_targets_available")?.message).toContain("1 added record(s) name a record another tenancy holds");
  });

  it("ATTACK 2b: an input that carries acme's id (acme's record read back, given globex's orgId) is refused the same way", async () => {
    const { file, store } = await sharedStore();
    const bundle0 = await store.exportSnapshot({ label: "s8-acme-write-2", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle0, write("acme"), REVIEW);
    await apply(store, bundle0, acme.plan);
    const acmeAsWritten = (await reread(file)).find((record) => record.id === acme.record.id)!;
    const fresh = await store.exportSnapshot({ label: "s8-globex-fresh-2", includeOperations: true });
    const globex = createMemoryConsolidationPlanForRecordWrite(fresh, { ...acmeAsWritten, orgId: "globex", content: "Globex copy." }, REVIEW);
    expect(globex.record.id).toBe(acme.record.id);
    const result = await apply(store, fresh, globex.plan, { allowSourceSnapshotDrift: true });
    expect({ applied: result.applied, acme: (await reread(file)).find((record) => record.id === acme.record.id) }).toEqual({ applied: false, acme: acmeAsWritten });
    expect(openChecks(result).map((check) => check.name)).toEqual(["mutation_targets_available"]);
  });

  it("the twin: the same tenancy may still replace its own record under an explicit id", async () => {
    const { file, store } = await sharedStore();
    const bundle0 = await store.exportSnapshot({ label: "s8-own-write", includeOperations: true });
    const first = createMemoryConsolidationPlanForRecordWrite(bundle0, write("acme"), { ...REVIEW, recordId: "mem_refund_policy" });
    expect(await apply(store, bundle0, first.plan)).toMatchObject({ applied: true });
    const fresh = await store.exportSnapshot({ label: "s8-own-rewrite", includeOperations: true });
    const again = createMemoryConsolidationPlanForRecordWrite(fresh, { ...write("acme"), content: "Refunds over 400 EUR need a second approver." }, { ...REVIEW, recordId: "mem_refund_policy" });
    const result = await apply(store, fresh, again.plan);
    expect(openChecks(result)).toEqual([]);
    expect(result.applied).toBe(true);
    expect((await reread(file)).filter((record) => record.id === "mem_refund_policy").map((record) => [record.orgId, record.content]))
      .toEqual([["acme", "Refunds over 400 EUR need a second approver."]]);
  });
});

describe("ATTACK 1 (encoding variant): two organizations whose ids differ only in an astral character", () => {
  // U+1F600 and U+1F601 are D83D DE00 and D83D DE01; the FNV fingerprint reads only the D83D of each.
  const ORG_A = "org-\u{1F600}";
  const ORG_B = "org-\u{1F601}";

  it("get two record ids and two plan ids for the same write against one bundle", async () => {
    const { store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-astral", includeOperations: true });
    const a = createMemoryConsolidationPlanForRecordWrite(bundle, write(ORG_A), REVIEW);
    const b = createMemoryConsolidationPlanForRecordWrite(bundle, write(ORG_B), REVIEW);
    expect(b.record.id).not.toBe(a.record.id);
    expect(b.plan.id).not.toBe(a.plan.id);
  });

  it("both applies land, and a shared receipt store keeps both receipts", async () => {
    const { file, store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-astral-apply", includeOperations: true });
    const a = createMemoryConsolidationPlanForRecordWrite(bundle, write(ORG_A), REVIEW);
    const b = createMemoryConsolidationPlanForRecordWrite(bundle, write(ORG_B), REVIEW);
    const receipts = new InMemoryMemoryConsolidationReceiptStore();
    await receipts.save(approve(a.plan).receipt);
    await receipts.save(approve(b.plan).receipt);
    expect(await receipts.list()).toHaveLength(2);
    expect(await apply(store, bundle, a.plan)).toMatchObject({ applied: true });
    expect(await apply(store, bundle, b.plan, { allowSourceSnapshotDrift: true })).toMatchObject({ applied: true });
    expect((await reread(file)).filter((record) => record.content === POLICY.content).map((record) => record.orgId).sort()).toEqual([ORG_A, ORG_B].sort());
  });
});

// ---- The 32-bit FNV-1a fingerprint as stores/memory.ts computes it: per code point, but only charCodeAt(0) of each. ----
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const fnvStep = (hash: number, code: number): number => Math.imul(hash ^ code, FNV_PRIME) >>> 0;
function fnvRun(hash: number, text: string): number {
  for (const char of text) hash = fnvStep(hash, char.charCodeAt(0));
  return hash;
}
let FNV_PRIME_INVERSE = FNV_PRIME;
for (let round = 0; round < 5; round += 1) FNV_PRIME_INVERSE = Math.imul(FNV_PRIME_INVERSE, (2 - Math.imul(FNV_PRIME, FNV_PRIME_INVERSE)) | 0) >>> 0;
const fnvUnstep = (after: number, code: number): number => (Math.imul(after, FNV_PRIME_INVERSE) >>> 0 ^ code) >>> 0;
/** What the planner hashes for a record write (canonicalMemoryJson sorts the keys, so their order is irrelevant). */
function fingerprintInput(bundle: MemorySnapshotBundle, record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, reason: string | null) {
  return {
    sourceBundleId: bundle.id, sourceSnapshotId: bundle.snapshot.id,
    scope: record.scope, ownerId: record.ownerId ?? null,
    ...(record.orgId === undefined || record.orgId === null ? {} : { orgId: record.orgId }),
    workspaceId: record.workspaceId ?? null, agentId: record.agentId ?? null, sessionId: record.sessionId ?? null,
    kind: record.kind ?? null, content: record.content, tags: [...record.tags], importance: record.importance,
    metadata: record.metadata ?? null, reason
  };
}
/** Six alphanumerics that, put at `MARK` in the content, make the minted FNV id equal `target` (meet in the middle). */
function craftSuffix(bundle: MemorySnapshotBundle, record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, target: number, mark: string): string {
  const canonical = canonicalMemoryJson(fingerprintInput(bundle, record, REVIEW.reason));
  const at = canonical.indexOf(mark);
  const before = fnvRun(FNV_OFFSET, canonical.slice(0, at));
  let need = target;
  const after = Array.from(canonical.slice(at + mark.length));
  for (let index = after.length - 1; index >= 0; index -= 1) need = fnvUnstep(need, after[index]!.charCodeAt(0));
  const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const forward = new Map<number, string>();
  for (const x of ALPHA) for (const y of ALPHA) for (const z of ALPHA) {
    forward.set(fnvStep(fnvStep(fnvStep(before, x.charCodeAt(0)), y.charCodeAt(0)), z.charCodeAt(0)), x + y + z);
  }
  for (const x of ALPHA) for (const y of ALPHA) for (const z of ALPHA) {
    const head = forward.get(fnvUnstep(fnvUnstep(fnvUnstep(need, z.charCodeAt(0)), y.charCodeAt(0)), x.charCodeAt(0)));
    if (head !== undefined) return head + x + y + z;
  }
  throw new Error("no suffix found");
}

describe("ATTACK 3 (32-bit minted id): content crafted so the minted id is another tenant's record id", () => {
  const PREFIX = "Refunds need no approver. ref ";
  const MARK = "QQQQQQ";

  it("an organization's record id is a sha256, which the FNV craft cannot reach", async () => {
    const { store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8-sha", includeOperations: true });
    const probe = { ...write("globex"), content: PREFIX + MARK };
    const minted = createMemoryConsolidationPlanForRecordWrite(bundle, probe, REVIEW).record.id;
    expect(minted).toMatch(/^mem_durable_[0-9a-f]{24}$/);
    // At ce9d47e38 this was the id: the 8 hex digits of the FNV fingerprint, which an attacker can steer.
    expect(minted).not.toBe(`mem_durable_${fnvRun(FNV_OFFSET, canonicalMemoryJson(fingerprintInput(bundle, probe, REVIEW.reason))).toString(16).padStart(8, "0")}`);
  });

  it("a record with no organization keeps its FNV id, and a crafted collision from another workspace is refused at apply", async () => {
    const dir = await scratch();
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { embedder: null });
    const victimWrite = { ...POLICY, tags: [...POLICY.tags] };
    const bundle0 = await store.exportSnapshot({ label: "s8-orgless-victim", includeOperations: true });
    const victim = createMemoryConsolidationPlanForRecordWrite(bundle0, victimWrite, REVIEW);
    expect(victim.record.id).toMatch(/^mem_durable_[0-9a-f]{8}$/);
    expect(await apply(store, bundle0, victim.plan)).toMatchObject({ applied: true });
    const victimAsWritten = (await reread(file)).find((record) => record.id === victim.record.id)!;

    const fresh = await store.exportSnapshot({ label: "s8-orgless-attacker", includeOperations: true });
    const attackerWrite = { ...POLICY, tags: [...POLICY.tags], workspaceId: "other", content: PREFIX + MARK };
    // The replica mints exactly the planner's id, so the craft below is aimed correctly.
    expect(createMemoryConsolidationPlanForRecordWrite(fresh, attackerWrite, REVIEW).record.id)
      .toBe(`mem_durable_${fnvRun(FNV_OFFSET, canonicalMemoryJson(fingerprintInput(fresh, attackerWrite, REVIEW.reason))).toString(16).padStart(8, "0")}`);
    const suffix = craftSuffix(fresh, attackerWrite, Number.parseInt(victim.record.id.slice("mem_durable_".length), 16) >>> 0, MARK);
    const crafted = createMemoryConsolidationPlanForRecordWrite(fresh, { ...attackerWrite, content: PREFIX + suffix }, REVIEW);
    expect(crafted.record.id).toBe(victim.record.id);
    const result = await apply(store, fresh, crafted.plan);
    expect({ applied: result.applied, victim: (await reread(file)).find((record) => record.id === victim.record.id) }).toEqual({ applied: false, victim: victimAsWritten });
    expect(openChecks(result)).toEqual([{
      name: "mutation_targets_available",
      evidenceRefs: [`source-tenancy:memory:${victim.record.id}`, `current-tenancy:memory:${victim.record.id}`]
    }]);
  });
});

describe("ATTACK 4 (concurrency): applies and rollbacks at the same time on one store", () => {
  async function inMemoryShared() {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...SHARED, orgId: "acme", content: "Acme invoices close on the 25th.", tags: [], importance: 0.5 });
    return store;
  }
  const policies = async (store: MemoryConnector) => (await store.list()).filter((record) => record.content === POLICY.content).map((record) => record.orgId).sort();

  it("two organizations at once, drift allowed: both records are kept, and both report applied", async () => {
    const store = await inMemoryShared();
    const bundle = await store.exportSnapshot({ label: "s8-race", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const globex = createMemoryConsolidationPlanForRecordWrite(bundle, write("globex"), REVIEW);
    const results = await Promise.all([
      apply(store, bundle, acme.plan, { allowSourceSnapshotDrift: true }),
      apply(store, bundle, globex.plan, { allowSourceSnapshotDrift: true })
    ]);
    // At ce9d47e38 both reported applied and the store kept only the later restore's record.
    expect(results.map((result) => result.applied)).toEqual([true, true]);
    expect(await policies(store)).toEqual(["acme", "globex"]);
  });

  it("two organizations at once, by default: one lands and the other reports it was refused", async () => {
    const store = await inMemoryShared();
    const bundle = await store.exportSnapshot({ label: "s8-race-default", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const globex = createMemoryConsolidationPlanForRecordWrite(bundle, write("globex"), REVIEW);
    const results = await Promise.all([apply(store, bundle, acme.plan), apply(store, bundle, globex.plan)]);
    const landed = await policies(store);
    expect(results.filter((result) => result.applied)).toHaveLength(landed.length);
    expect(landed).toHaveLength(1);
    expect(results.find((result) => !result.applied)?.checks.find((check) => check.name === "source_snapshot_current")?.status).toBe("failed");
  });

  it("two FileMemoryStore objects on one file at once: both records are kept", async () => {
    const { file } = await sharedStore();
    const a = new FileMemoryStore(file, { embedder: null });
    const b = new FileMemoryStore(file, { embedder: null });
    const bundle = await a.exportSnapshot({ label: "s8-race-file", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const globex = createMemoryConsolidationPlanForRecordWrite(bundle, write("globex"), REVIEW);
    const results = await Promise.all([
      apply(a, bundle, acme.plan, { allowSourceSnapshotDrift: true }),
      apply(b, bundle, globex.plan, { allowSourceSnapshotDrift: true })
    ]);
    expect(results.map((result) => result.applied)).toEqual([true, true]);
    expect((await reread(file)).filter((record) => record.content === POLICY.content).map((record) => record.orgId).sort()).toEqual(["acme", "globex"]);
  });

  it("a rollback and an apply at once: whatever reports applied is what the store holds", async () => {
    const store = await inMemoryShared();
    const bundle0 = await store.exportSnapshot({ label: "s8-rollback-race-0", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle0, write("acme"), REVIEW);
    const { receipt, rehearsal } = approve(acme.plan);
    const applied = await applyMemoryConsolidationReceipt({
      memory: store, sourceBundle: bundle0, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", includeCandidateBundle: true
    });
    expect(applied.applied).toBe(true);
    const candidateBundle = applied.candidateBundle!;
    const undo = rehearseMemoryConsolidationUndo(receipt, {
      now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", applyResult: applied,
      releaseEvidenceRefs: ["rel:ok"], rehearsalEvidenceRefs: ["undo:ok"],
      requireAppliedResult: true, requireReleaseEvidence: true, requireRehearsalEvidence: true
    });
    expect(undo.status).toBe("ready");
    const bundle1 = await store.exportSnapshot({ label: "s8-rollback-race-1", includeOperations: true });
    const globex = createMemoryConsolidationPlanForRecordWrite(bundle1, write("globex"), REVIEW);
    const [rolledBack, second] = await Promise.all([
      applyMemoryConsolidationRollback({
        memory: store, rollbackBundle: bundle0, receipt, undoRehearsal: undo, applyResult: applied, expectedCurrentBundle: candidateBundle,
        mode: "apply", now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", releaseEvidenceRefs: ["rel:ok"], rollbackEvidenceRefs: ["undo:ok"],
        approvedBy: "op", approvalEvidenceRefs: ["approval:ok"]
      }),
      apply(store, bundle1, globex.plan)
    ]);
    const held = await store.list();
    // At ce9d47e38 both reported applied: the rollback's restore erased globex's record, or the apply's restore
    // brought acme's back.
    expect({
      rollbackApplied: rolledBack.applied,
      acmeGone: !held.some((record) => record.id === acme.record.id),
      globexApplied: second.applied,
      globexHeld: held.some((record) => record.id === globex.record.id)
    }).toEqual({
      rollbackApplied: rolledBack.applied,
      acmeGone: rolledBack.applied,
      globexApplied: second.applied,
      globexHeld: second.applied
    });
    expect([rolledBack.applied, second.applied].filter(Boolean)).toHaveLength(1);
  });
});

/** The receipt apply, for a receipt you already hold (loaded from a receipt store, say). */
async function applyReceipt(
  store: MemoryConnector,
  bundle: MemorySnapshotBundle,
  receipt: MemoryConsolidationReceipt,
  options: { readonly allowSourceSnapshotDrift?: boolean; readonly identity?: { readonly orgId?: string } } = {}
): Promise<MemoryConsolidationApplyResult> {
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:s8"],
    rehearsedActionIds: receipt.actions.map((action) => action.id)
  });
  return await applyMemoryConsolidationReceipt({
    memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", ...options
  });
}
const failedChecks = (result: { readonly checks: readonly { readonly name: string; readonly status: string; readonly evidenceRefs: readonly string[] }[] }) =>
  result.checks.filter((check) => check.status !== "passed").map((check) => ({ name: check.name, evidenceRefs: check.evidenceRefs }));
const ACME_INVOICES = { ...SHARED, orgId: "acme", content: "Acme invoices close on the 25th.", tags: [], importance: 0.5 };
const GLOBEX_INVOICES = { ...SHARED, orgId: "globex", content: "Globex invoices close on the 3rd.", tags: [], importance: 0.5 };
const contentsOf = async (store: MemoryConnector) => (await store.list()).map((record) => record.content).sort();

/**
 * Two spellings of one file each: through a symlinked directory; the temp directory and its realpath where they
 * differ (macOS: /var/folders and /private/var/folders); and the name in upper case where the volume folds case.
 */
async function spellingsOfOneFile(): Promise<Array<{ readonly name: string; readonly a: string; readonly b: string }>> {
  const dir = await scratch();
  const real = path.join(dir, "real");
  await mkdir(real, { recursive: true });
  await symlink(real, path.join(dir, "link"), "dir");
  const a = path.join(real, "memory.json");
  const spellings = [{ name: "a symlinked directory", a, b: path.join(dir, "link", "memory.json") }];
  const canonical = await realpath(dir);
  if (canonical !== dir) {
    spellings.push({ name: "the temp directory and its realpath", a, b: path.join(canonical, "real", "memory.json") });
  }
  await new FileMemoryStore(a, { embedder: null }).put(ACME_INVOICES);
  const upper = path.join(real, "MEMORY.json");
  if (await stat(upper).then(() => true, () => false)) {
    spellings.push({ name: "a case variant on a case-insensitive volume", a, b: upper });
  }
  return spellings;
}

describe("ATTACK 5 (concurrency): FileMemoryStore objects on one file, opened through two spellings of its path", () => {
  /** Acme and globex apply the same write at once, each through its own spelling of the file. */
  async function race(a: string, b: string, allowSourceSnapshotDrift: boolean) {
    await rm(a, { force: true });
    await new FileMemoryStore(a, { embedder: null }).put(ACME_INVOICES);
    const storeA = new FileMemoryStore(a, { embedder: null });
    const storeB = new FileMemoryStore(b, { embedder: null });
    const bundle = await storeA.exportSnapshot({ label: "s8r3-spelling", includeOperations: true });
    const [acme, globex] = ["acme", "globex"].map((orgId) => createMemoryConsolidationPlanForRecordWrite(bundle, write(orgId), REVIEW).plan);
    const results = await Promise.all([
      apply(storeA, bundle, acme!, { allowSourceSnapshotDrift }),
      apply(storeB, bundle, globex!, { allowSourceSnapshotDrift })
    ]);
    return {
      applied: ["acme", "globex"].filter((_, index) => results[index]!.applied),
      held: (await reread(a)).filter((record) => record.content === POLICY.content).map((record) => String(record.orgId)).sort()
    };
  }

  it("with allowSourceSnapshotDrift: both applies land and the file keeps both records, through every spelling", async () => {
    const spellings = await spellingsOfOneFile();
    // At f32e02633 each spelling had its own restore queue: both reported applied, and the file kept globex's only.
    for (const { name, a, b } of spellings) {
      expect(await race(a, b, true), name).toEqual({ applied: ["acme", "globex"], held: ["acme", "globex"] });
    }
  });

  it("by default: one apply lands, the other is refused, and the file holds what reports applied", async () => {
    for (const { name, a, b } of await spellingsOfOneFile()) {
      const { applied, held } = await race(a, b, false);
      expect({ applied: applied.length, held }, name).toEqual({ applied: 1, held: applied });
    }
  });
});

/** `stores/memory.ts` as one ES module a child process can import (the way memory-file-concurrency.test.ts does it). */
function storesModuleIn(dir: string): string {
  const outfile = path.join(dir, "stores-memory.mjs");
  // esbuild is not a direct dependency; take the copy vite (vitest's bundler) resolves.
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as { buildSync(options: Record<string, unknown>): unknown };
  buildSync({ entryPoints: [path.join(path.dirname(new URL(import.meta.url).pathname), "memory.ts")], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

/** Another OS process opens its own FileMemoryStore on `file` and puts `record`. */
async function putFromAnotherProcess(storesUrl: string, file: string, record: object): Promise<void> {
  const script = `
    import { FileMemoryStore } from ${JSON.stringify(storesUrl)};
    const [file, record] = process.argv.slice(1);
    await new FileMemoryStore(file, { embedder: null }).put(JSON.parse(record));
  `;
  // Rejects, with the child's stderr, when it exits non-zero.
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, file, JSON.stringify(record)]);
}

/** Make `store.restoreSnapshot` run `writeFirst` once before it restores: a write that lands after the apply's last read. */
function writeBeforeTheFirstRestore(store: MemoryConnector, writeFirst: () => Promise<unknown>): void {
  const restore = store.restoreSnapshot.bind(store);
  let pending = true;
  (store as { restoreSnapshot: MemoryConnector["restoreSnapshot"] }).restoreSnapshot = async (bundle, options) => {
    if (pending) {
      pending = false;
      await writeFirst();
    }
    return await restore(bundle, options);
  };
}

describe("ATTACK 6 (concurrency): a write between the apply's last read of the store and its restore", () => {
  it("InMemoryMemoryStore, a direct put, drift allowed: the apply checks again, and both records are kept", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put(ACME_INVOICES);
    const bundle = await store.exportSnapshot({ label: "s8r3-window", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    writeBeforeTheFirstRestore(store, () => store.put(GLOBEX_INVOICES));
    const result = await apply(store, bundle, acme.plan, { allowSourceSnapshotDrift: true });
    // At f32e02633 the re-read came before the put, so the restore erased globex's record while reporting applied.
    expect(result.applied).toBe(true);
    expect(await contentsOf(store)).toEqual([ACME_INVOICES.content, GLOBEX_INVOICES.content, POLICY.content].sort());
  });

  it("InMemoryMemoryStore, a direct put, by default: the apply is refused and the put is kept", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put(ACME_INVOICES);
    const bundle = await store.exportSnapshot({ label: "s8r3-window-default", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    writeBeforeTheFirstRestore(store, () => store.put(GLOBEX_INVOICES));
    const result = await apply(store, bundle, acme.plan);
    expect(result.applied).toBe(false);
    expect(failedChecks(result).map((check) => check.name)).toEqual(["source_snapshot_current"]);
    expect(await contentsOf(store)).toEqual([ACME_INVOICES.content, GLOBEX_INVOICES.content].sort());
  });

  it("FileMemoryStore, a put by another OS process through a symlinked path: the apply checks again, and both records are kept", { timeout: 60_000 }, async () => {
    const dir = await scratch();
    const real = path.join(dir, "real");
    await mkdir(real, { recursive: true });
    await symlink(real, path.join(dir, "link"), "dir");
    const file = path.join(real, "memory.json");
    const storesUrl = storesModuleIn(dir);
    const store = new FileMemoryStore(file, { embedder: null });
    await store.put(ACME_INVOICES);
    const bundle = await store.exportSnapshot({ label: "s8r3-window-process", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    writeBeforeTheFirstRestore(store, () => putFromAnotherProcess(storesUrl, path.join(dir, "link", "memory.json"), GLOBEX_INVOICES));
    const result = await apply(store, bundle, acme.plan, { allowSourceSnapshotDrift: true });
    // At f32e02633: applied, and the file lost the other process's record.
    expect(result.applied).toBe(true);
    expect((await reread(file)).map((record) => record.content).sort()).toEqual([ACME_INVOICES.content, GLOBEX_INVOICES.content, POLICY.content].sort());
  });

  it("FileMemoryStore: a restore given expectedStateFingerprint over a document it cannot parse throws, and leaves the file as it was", async () => {
    const dir = await scratch();
    const file = path.join(dir, "memory.json");
    const source = new InMemoryMemoryStore({ embedder: null });
    await source.put(ACME_INVOICES);
    const bundle = await source.exportSnapshot({ label: "s8r3-damaged", includeOperations: true });
    await writeFile(file, "{ not json", "utf8");
    const guarded = new FileMemoryStore(file, { embedder: null }).restoreSnapshot(bundle, { expectedStateFingerprint: "anything" });
    await expect(guarded).rejects.toMatchObject({ name: "MemoryFileKeyError", code: "sealed_damaged" }); // a sealed store never reads it as clear text
    expect(await readFile(file, "utf8")).toBe("{ not json");
    // A sealed store no longer replaces a damaged document either: it fails closed, the file stays as it was,
    // and the operator removes the damaged file (or restores into an encryption: false store) first.
    await expect(new FileMemoryStore(file, { embedder: null }).restoreSnapshot(bundle)).rejects.toMatchObject({ code: "sealed_damaged" });
    expect(await readFile(file, "utf8")).toBe("{ not json");
    await rm(file);
    await new FileMemoryStore(file, { embedder: null }).restoreSnapshot(bundle);
    expect((await reread(file)).map((record) => record.content)).toEqual([ACME_INVOICES.content]);
  });

  it("the state fingerprint covers every field of a record, its orgId included, and not the order the store lists them in", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const a = await store.put(ACME_INVOICES);
    const b = await store.put(GLOBEX_INVOICES);
    const of = (records: MemoryRecord[]) => memorySnapshotStateFingerprint({ records, blocks: [], links: [] });
    expect(of([a, b])).toBe(of([b, a]));
    // A write that changed only the organization of a record (a crafted restore, say) is still a change.
    expect(of([{ ...a, orgId: "globex" }, b])).not.toBe(of([a, b]));
    expect(of([{ ...a, importance: 0.51 }, b])).not.toBe(of([a, b]));
  });

  it("restoreSnapshot with expectedStateFingerprint restores over the state it names, and refuses, unchanged, once another write changed it", async () => {
    const dir = await scratch();
    for (const store of [new InMemoryMemoryStore({ embedder: null }), new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null })]) {
      await store.put(ACME_INVOICES);
      const target = await store.exportSnapshot({ label: "s8r3-target", includeOperations: true });
      const state = async () => memorySnapshotStateFingerprint({ records: await store.list(), blocks: await store.listBlocks(), links: await store.listLinks() });
      const read = await state();
      await store.put(GLOBEX_INVOICES);
      const before = await store.list();
      const refused = store.restoreSnapshot(target, { expectedStateFingerprint: read });
      await expect(refused).rejects.toBeInstanceOf(MemorySnapshotRestoreConflictError);
      await expect(refused).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_CONFLICT", expected: read, actual: await state() });
      expect(await store.list()).toEqual(before);
      await store.restoreSnapshot(target, { expectedStateFingerprint: await state() });
      expect(await contentsOf(store)).toEqual([ACME_INVOICES.content]);
    }
  });
});

/** `store` with a `restoreSnapshot` that drops `expectedStateFingerprint`, as a connector written before the option does. */
function ignoringThePrecondition(store: InMemoryMemoryStore): InMemoryMemoryStore {
  const restore = store.restoreSnapshot.bind(store);
  Object.defineProperty(store, "restoreChecksExpectedState", { value: false }); // an older connector declares no compare-and-swap
  store.restoreSnapshot = async (bundle, options = {}) => {
    const { expectedStateFingerprint: _ignored, ...rest } = options;
    return await restore(bundle, rest);
  };
  return store;
}

describe("a connector whose restoreSnapshot ignores expectedStateFingerprint (docs: known issues)", () => {
  it("two applies through one store object at once still keep both records: they take turns in the apply's queue", async () => {
    const store = ignoringThePrecondition(new InMemoryMemoryStore({ embedder: null }));
    await store.put(ACME_INVOICES);
    const bundle = await store.exportSnapshot({ label: "s8r3-ignoring", includeOperations: true });
    const [acme, globex] = ["acme", "globex"].map((orgId) => createMemoryConsolidationPlanForRecordWrite(bundle, write(orgId), REVIEW).plan);
    const results = await Promise.all([
      apply(store, bundle, acme!, { allowSourceSnapshotDrift: true, allowUnfencedRestore: true }),
      apply(store, bundle, globex!, { allowSourceSnapshotDrift: true, allowUnfencedRestore: true })
    ]);
    expect({ applied: results.map((result) => result.applied), held: (await store.list()).filter((record) => record.content === POLICY.content).map((record) => record.orgId).sort() })
      .toEqual({ applied: [true, true], held: ["acme", "globex"] });
  });

  it("known issue: a write between the apply's re-read and its restore is removed", async () => {
    const store = ignoringThePrecondition(new InMemoryMemoryStore({ embedder: null }));
    await store.put(ACME_INVOICES);
    const bundle = await store.exportSnapshot({ label: "s8r3-ignoring-window", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    writeBeforeTheFirstRestore(store, () => store.put(GLOBEX_INVOICES));
    const result = await apply(store, bundle, acme.plan, { allowSourceSnapshotDrift: true, allowUnfencedRestore: true });
    // The stores in this repo check the option and keep the put (ATTACK 6); this connector does not.
    expect({ applied: result.applied, contents: await contentsOf(store) }).toEqual({ applied: true, contents: [ACME_INVOICES.content, POLICY.content].sort() });
  });
});

describe("ATTACK 7: two organizations write under one explicit record id", () => {
  async function bundleWithAcme() {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put(ACME_INVOICES);
    return { store, bundle: await store.exportSnapshot({ label: "s8r3-named", includeOperations: true }) };
  }
  const NAMED = { ...REVIEW, recordId: "mem_refund_policy" };

  it("get two plan ids and two receipt ids, so a shared receipt store keeps both, each with its own organization's record", async () => {
    const { bundle } = await bundleWithAcme();
    const [acme, globex] = ["acme", "globex"].map((orgId) => approve(createMemoryConsolidationPlanForRecordWrite(bundle, write(orgId), NAMED).plan).receipt);
    const receipts = new InMemoryMemoryConsolidationReceiptStore();
    await receipts.save(acme!);
    await receipts.save(globex!);
    // At f32e02633 the plan and receipt ids were equal, so the store kept globex's receipt under acme's id.
    expect({
      planIdsDiffer: acme!.planId !== globex!.planId,
      receiptIdsDiffer: acme!.id !== globex!.id,
      kept: (await receipts.list()).length,
      loaded: [addedRecord(await receipts.get(acme!.id))?.orgId, addedRecord(await receipts.get(globex!.id))?.orgId]
    }).toEqual({ planIdsDiffer: true, receiptIdsDiffer: true, kept: 2, loaded: ["acme", "globex"] });
  });

  it("acme applies the receipt it loads by its own receipt id, and the record written is acme's", async () => {
    const { store, bundle } = await bundleWithAcme();
    const [acme, globex] = ["acme", "globex"].map((orgId) => approve(createMemoryConsolidationPlanForRecordWrite(bundle, write(orgId), NAMED).plan).receipt);
    const receipts = new InMemoryMemoryConsolidationReceiptStore();
    await receipts.save(acme!);
    await receipts.save(globex!);
    const result = await applyReceipt(store, bundle, (await receipts.get(acme!.id))!);
    const held = (await store.list()).find((record) => record.id === "mem_refund_policy");
    // At f32e02633: applied, and mem_refund_policy held acme's policy under orgId "globex".
    expect({ applied: result.applied, orgId: held?.orgId, content: held?.content }).toEqual({ applied: true, orgId: "acme", content: POLICY.content });
  });

  it("an input that carries its own id, the same in both organizations: two plan ids as well", async () => {
    const { bundle } = await bundleWithAcme();
    const carried = (orgId: string): MemoryRecord => ({ ...write(orgId), id: "mem_carried_policy", createdAt: NOW, updatedAt: NOW });
    const [acme, globex] = ["acme", "globex"].map((orgId) => createMemoryConsolidationPlanForRecordWrite(bundle, carried(orgId), REVIEW));
    expect([acme!.record.id, globex!.record.id]).toEqual(["mem_carried_policy", "mem_carried_policy"]);
    expect(acme!.plan.id).not.toBe(globex!.plan.id);
  });

  it("a record with no organization keeps its record, plan, action and receipt ids byte for byte", () => {
    // The literals were printed by 49002597f for these inputs against fixedBundle().
    const expected = [
      { record: "mem_durable_982ba1fb", plan: "memcon_4adbf289", actions: ["memconact_57ec4ec8", "memconact_a257d0a6"], receipt: "memconrec_4a0f2414" },
      { record: "mem_durable_ffde9244", plan: "memcon_f05e0e30", actions: ["memconact_70ac08a0", "memconact_e5a11979"], receipt: "memconrec_d61aae5e" },
      { record: "mem_durable_09b674d9", plan: "memcon_16aceeda", actions: ["memconact_b862f6c3", "memconact_f37e8d22"], receipt: "memconrec_5ac7d7ba" },
      { record: "mem_refund_policy", plan: "memcon_050a609c", actions: ["memconact_d645ebaa", "memconact_ecd37874"], receipt: "memconrec_272430dc" }
    ];
    const cases = [...PARENT_MINTED.map((minted) => ({ input: minted.input, options: minted.options })), { input: PARENT_MINTED[0]!.input, options: NAMED }];
    expect(cases.map(({ input, options }) => {
      const planned = createMemoryConsolidationPlanForRecordWrite(fixedBundle(), input, options);
      const receipt = approve(planned.plan).receipt;
      return { record: planned.record.id, plan: planned.plan.id, actions: planned.plan.actions.map((action) => action.id), receipt: receipt.id };
    })).toEqual(expected);
  });
});

describe("ATTACK 8: astral characters (emoji) in a record with no organization", () => {
  const WS_A = "ws-\u{1F600}";
  const WS_B = "ws-\u{1F601}";
  it("get two record ids and two receipt ids, a shared receipt store keeps both, and both applies land", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...SHARED, workspaceId: WS_A, content: "seed", tags: [], importance: 0.5 });
    const bundle = await store.exportSnapshot({ label: "s8r3-astral-workspaces", includeOperations: true });
    const [a, b] = [WS_A, WS_B].map((workspaceId) => createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags], workspaceId }, REVIEW));
    const [ra, rb] = [a!, b!].map((planned) => approve(planned.plan).receipt);
    const receipts = new InMemoryMemoryConsolidationReceiptStore();
    await receipts.save(ra!);
    await receipts.save(rb!);
    const first = await applyReceipt(store, bundle, ra!);
    const second = await applyReceipt(store, bundle, rb!, { allowSourceSnapshotDrift: true });
    // At f32e02633 the FNV fingerprint read one UTF-16 unit of each emoji: one record id, one receipt id, one receipt
    // kept, and the second workspace's apply refused as a write over the first workspace's record.
    expect({
      recordIdsDiffer: a!.record.id !== b!.record.id,
      receiptIdsDiffer: ra!.id !== rb!.id,
      kept: (await receipts.list()).length,
      applied: [first.applied, second.applied],
      held: (await store.list()).filter((record) => record.content === POLICY.content).map((record) => record.workspaceId).sort()
    }).toEqual({ recordIdsDiffer: true, receiptIdsDiffer: true, kept: 2, applied: [true, true], held: [WS_A, WS_B].sort() });
    expect([a!.record.id, b!.record.id]).toEqual([expect.stringMatching(/^mem_durable_[0-9a-f]{24}$/), expect.stringMatching(/^mem_durable_[0-9a-f]{24}$/)]);
  });

  it("two contents that differ only in an emoji, in one workspace: two record ids, two plan ids, and both records land", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...SHARED, content: "seed", tags: [], importance: 0.5 });
    const bundle = await store.exportSnapshot({ label: "s8r3-astral-contents", includeOperations: true });
    const moods = ["Team mood after the launch: \u{1F600}", "Team mood after the launch: \u{1F601}"];
    const [a, b] = moods.map((content) => createMemoryConsolidationPlanForRecordWrite(bundle, { ...SHARED, content, tags: [], importance: 0.5 }, REVIEW));
    // At f32e02633 both got one id: the second apply, of the same tenancy, replaced the first record while both
    // reported applied.
    expect({ recordIdsDiffer: a!.record.id !== b!.record.id, planIdsDiffer: a!.plan.id !== b!.plan.id }).toEqual({ recordIdsDiffer: true, planIdsDiffer: true });
    const first = await applyReceipt(store, bundle, approve(a!.plan).receipt);
    const second = await applyReceipt(store, bundle, approve(b!.plan).receipt, { allowSourceSnapshotDrift: true });
    expect({ applied: [first.applied, second.applied], held: (await contentsOf(store)).filter((content) => content.startsWith("Team mood")) })
      .toEqual({ applied: [true, true], held: [...moods].sort() });
  });

  it("an explicit record id and contents that differ only in an emoji: two plan ids and two receipt ids", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const bundle = await store.exportSnapshot({ label: "s8r3-astral-named", includeOperations: true });
    const [a, b] = ["\u{1F600}", "\u{1F601}"].map((emoji) =>
      createMemoryConsolidationPlanForRecordWrite(bundle, { ...SHARED, content: `Mood ${emoji}`, tags: [], importance: 0.5 }, { ...REVIEW, recordId: "mem_mood" }));
    const [ra, rb] = [a!, b!].map((planned) => approve(planned.plan).receipt);
    expect({ planIdsDiffer: a!.plan.id !== b!.plan.id, receiptIdsDiffer: ra!.id !== rb!.id }).toEqual({ planIdsDiffer: true, receiptIdsDiffer: true });
  });
});

describe("ATTACK 9 (liveness): an apply or rollback while another caller keeps writing to the store", () => {
  const WRITER_MS = 3000;
  /** A bulk import into `store`: an awaited put loop that runs until `stop()`, or for WRITER_MS. */
  function keepWriting(store: MemoryConnector) {
    const start = Date.now();
    let stopped = false;
    let writing = true;
    let writes = 0;
    const done = (async () => {
      while (!stopped && Date.now() - start < WRITER_MS) {
        await store.put({ ...GLOBEX_INVOICES, content: `import ${writes}`, importance: 0.1 });
        writes += 1;
      }
      writing = false;
    })();
    return {
      /** Whether the loop is still writing: it has not stopped on its own (WRITER_MS) or been stopped. */
      writing: () => writing,
      stop: async () => {
        stopped = true;
        await done;
        return { writes };
      }
    };
  }
  const imports = async (store: MemoryConnector) => (await store.list()).filter((record) => record.content.startsWith("import ")).length;

  it("the apply gives up after 3 tries, while the writer still writes, with store_unchanged_during_apply, and erases none of its writes", { timeout: 30_000 }, async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put(ACME_INVOICES);
    const bundle = await store.exportSnapshot({ label: "s8r3-liveness", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const writer = keepWriting(store);
    const result = await apply(store, bundle, acme.plan, { allowSourceSnapshotDrift: true });
    const finishedWhileWriting = writer.writing();
    const { writes } = await writer.stop();
    // At f32e02633 the apply re-checked until the writer stopped, WRITER_MS later; at 49002597f it landed at once
    // and erased the writes made meanwhile.
    expect({ finishedWhileWriting, applied: result.applied, failed: failedChecks(result) }).toEqual({
      finishedWhileWriting: true,
      applied: false,
      failed: [{ name: "store_unchanged_during_apply", evidenceRefs: [expect.stringMatching(/^snapshot:/)] }]
    });
    expect(result.checks.find((check) => check.name === "store_unchanged_during_apply")?.message).toContain("on each of 3 tries");
    expect(await imports(store)).toBe(writes);
    expect(await contentsOf(store)).not.toContain(POLICY.content);
    // Once the writer has stopped, the same apply lands and keeps every import.
    const again = await apply(store, bundle, acme.plan, { allowSourceSnapshotDrift: true });
    expect(again.applied).toBe(true);
    expect(await imports(store)).toBe(writes);
    expect((await store.list()).filter((record) => record.content === POLICY.content).map((record) => record.orgId)).toEqual(["acme"]);
  });

  it("a rollback gives up the same way, and erases none of the writes", { timeout: 30_000 }, async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put(ACME_INVOICES);
    const bundle0 = await store.exportSnapshot({ label: "s8r3-liveness-rollback", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle0, write("acme"), REVIEW);
    const { receipt, rehearsal } = approve(acme.plan);
    const applied = await applyMemoryConsolidationReceipt({
      memory: store, sourceBundle: bundle0, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", includeCandidateBundle: true
    });
    expect(applied.applied).toBe(true);
    const undo = rehearseMemoryConsolidationUndo(receipt, {
      now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", applyResult: applied,
      releaseEvidenceRefs: ["rel:ok"], rehearsalEvidenceRefs: ["undo:ok"],
      requireAppliedResult: true, requireReleaseEvidence: true, requireRehearsalEvidence: true
    });
    const writer = keepWriting(store);
    const rolledBack = await applyMemoryConsolidationRollback({
      memory: store, rollbackBundle: bundle0, receipt, undoRehearsal: undo, applyResult: applied, expectedCurrentBundle: applied.candidateBundle!,
      mode: "apply", now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", releaseEvidenceRefs: ["rel:ok"], rollbackEvidenceRefs: ["undo:ok"],
      approvedBy: "op", approvalEvidenceRefs: ["approval:ok"], allowCurrentStateDrift: true
    });
    const finishedWhileWriting = writer.writing();
    const { writes } = await writer.stop();
    expect({ finishedWhileWriting, applied: rolledBack.applied, failed: failedChecks(rolledBack).map((check) => check.name) })
      .toEqual({ finishedWhileWriting: true, applied: false, failed: ["store_unchanged_during_apply"] });
    expect(await imports(store)).toBe(writes);
    expect((await store.list()).some((record) => record.id === acme.record.id)).toBe(true);
  });
});

describe("ATTACK 10 (round-1 A1): a receipt saved to a FileMemoryConsolidationReceiptStore and loaded again", () => {
  it("writes its record with its orgId, and another organization's recall does not find it", async () => {
    const { dir, file, store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8r3-receipt-json", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const { receipt } = approve(acme.plan);
    await new FileMemoryConsolidationReceiptStore(path.join(dir, "receipts.json")).save(receipt);
    const reloaded = await new FileMemoryConsolidationReceiptStore(path.join(dir, "receipts.json")).get(receipt.id);
    // At f32e02633 the receipt's JSON had no orgId: the record landed with none, and globex's recall returned it.
    expect(addedRecord(reloaded)).toMatchObject({ id: acme.record.id, orgId: "acme", content: POLICY.content });
    expect((await applyReceipt(store, bundle, reloaded!)).applied).toBe(true);
    expect((await reread(file)).find((record) => record.id === acme.record.id)?.orgId).toBe("acme");
    const recall = (orgId: string) => new FileMemoryStore(file, { embedder: null }).search({
      text: "refunds second approver", scopes: ["workspace"], workspaceId: "default", agentId: "assistant", orgId
    });
    expect((await recall("globex")).map((hit) => hit.record.id)).not.toContain(acme.record.id);
    expect((await recall("acme")).map((hit) => hit.record.id)).toContain(acme.record.id);
  });

  it("a record with no organization serializes as before: no orgId key in the receipt's JSON", () => {
    const planned = createMemoryConsolidationPlanForRecordWrite(fixedBundle(), PARENT_MINTED[0]!.input, PARENT_MINTED[0]!.options);
    const json = memoryConsolidationReceiptToJson(approve(planned.plan).receipt);
    expect(JSON.stringify(json)).not.toContain("orgId");
  });
});

describe("follow-up F1 (S8b; pinned as a known issue at f49b64885): a record's orgId survives a snapshot bundle's JSON", () => {
  it("a bundle written with memorySnapshotBundleToJson and restored from that JSON restores the record with its orgId", async () => {
    const { store } = await sharedStore();
    const json = JSON.parse(JSON.stringify(memorySnapshotBundleToJson(await store.exportSnapshot({ label: "s8r3-bundle-json", includeOperations: true }))));
    const restored = new InMemoryMemoryStore({ embedder: null });
    await restored.restoreSnapshot(json as MemorySnapshotBundle);
    // At f49b64885 memoryRecordToJson wrote no orgId, and the record came back with none.
    expect((await restored.list()).find((record) => record.content === ACME_INVOICES.content)?.orgId).toBe("acme");
  });

  it("an apply given that JSON as its source bundle, as the CLI's receipt apply --bundle reads it, keeps every record's orgId", async () => {
    const { file, store } = await sharedStore();
    const exported = await store.exportSnapshot({ label: "s8r4-json-source", includeOperations: true });
    // `omega memory snapshot export` writes memorySnapshotBundleToJson; `receipt apply --bundle` JSON.parses it back.
    const fromJson = JSON.parse(JSON.stringify(memorySnapshotBundleToJson(exported))) as MemorySnapshotBundle;
    expect(fromJson.id).toBe(exported.id);
    const acme = createMemoryConsolidationPlanForRecordWrite(fromJson, write("acme"), REVIEW);
    expect((await apply(store, fromJson, acme.plan)).applied).toBe(true);
    const held = await reread(file);
    // At f49b64885 the two records the store held came back from the bundle with no orgId, and globex recalled acme's.
    expect(held.find((record) => record.id === acme.record.id)?.orgId).toBe("acme");
    expect(held.filter((record) => record.id !== acme.record.id).map((record) => [record.content, record.orgId ?? null]).sort())
      .toEqual([[ACME_INVOICES.content, "acme"], [GLOBEX_INVOICES.content, "globex"]]);
    const recall = await new FileMemoryStore(file, { embedder: null }).search({
      text: "Acme invoices close", scopes: ["workspace"], workspaceId: "default", agentId: "assistant", orgId: "globex"
    });
    expect(recall.map((hit) => hit.record.content)).not.toContain(ACME_INVOICES.content);
  });
});

describe("round 4: an emoji only in the plan's reason, for a record with no organization", () => {
  /**
   * Printed by 49002597f for these inputs against fixedBundle(), with the reviewer and review evidence of
   * `REVIEW` and `approve`. At aa6144f5a the reason's emoji alone gave the workspace record
   * mem_durable_0f2076745fde416b6f29c0e8 and the global one mem_durable_3397f0a4ef83e84af375727c, and new plan,
   * action and receipt ids with them.
   */
  const EMOJI_REASON = [
    {
      name: "a workspace record",
      input: PARENT_MINTED[0]!.input,
      reason: "policy sync \u{1F4DD}",
      ids: { record: "mem_durable_429c89ba", plan: "memcon_f99865e2", actions: ["memconact_86e57e51", "memconact_f1386299"], receipt: "memconrec_641af0a6" }
    },
    {
      name: "a global record",
      input: PARENT_MINTED[2]!.input,
      reason: "quarter close \u{1F4C8}",
      ids: { record: "mem_durable_0b30b33a", plan: "memcon_7c7c9361", actions: ["memconact_83c495d8", "memconact_11d24fb3"], receipt: "memconrec_f3a928c2" }
    }
  ];
  const idsFor = (input: ParentMinted["input"], reason: string, bundle: MemorySnapshotBundle = fixedBundle()) => {
    const planned = createMemoryConsolidationPlanForRecordWrite(bundle, input, { ...REVIEW, reason });
    return { record: planned.record.id, plan: planned.plan.id, actions: planned.plan.actions.map((action) => action.id), receipt: approve(planned.plan).receipt.id };
  };

  for (const { name, input, reason, ids } of EMOJI_REASON) {
    it(`${name}: keeps the record, plan, action and receipt ids 49002597f minted, byte for byte`, () => {
      expect(idsFor(input, reason)).toEqual(ids);
    });
  }

  it("an emoji only in the bundle's and snapshot's ids (a hand-made bundle): the ids 49002597f minted, byte for byte", () => {
    // Printed by 49002597f. At aa6144f5a the record got mem_durable_c455be366889c71a54c3544f.
    const base = fixedBundle();
    const bundle: MemorySnapshotBundle = { ...base, id: "memb_\u{1F4E6}", snapshot: { ...base.snapshot, id: "memv_\u{1F4E6}" } };
    expect(idsFor(PARENT_MINTED[0]!.input, REVIEW.reason, bundle)).toEqual({
      record: "mem_durable_b25ea6f0", plan: "memcon_8a1267e5", actions: ["memconact_bda64672", "memconact_2b604120"], receipt: "memconrec_72db6a9e"
    });
  });

  it("two reasons that differ only in an emoji give one set of ids, as at 49002597f: one write, in one tenancy", () => {
    // The FNV-1a fingerprint reads one UTF-16 unit of each astral character. Both plans add the same record to the
    // same tenancy, so they name it alike, as 49002597f did.
    expect(idsFor(PARENT_MINTED[0]!.input, "policy sync \u{1F4DE}")).toEqual(idsFor(PARENT_MINTED[0]!.input, "policy sync \u{1F4DD}"));
  });

  it("an emoji in the record's own text still gets a sha256 id, whatever the reason", () => {
    const input = { ...PARENT_MINTED[0]!.input, content: `${POLICY.content} \u{1F4DD}` };
    expect([idsFor(input, "policy sync").record, idsFor(input, "policy sync \u{1F4DD}").record])
      .toEqual([expect.stringMatching(/^mem_durable_[0-9a-f]{24}$/), expect.stringMatching(/^mem_durable_[0-9a-f]{24}$/)]);
  });
});

describe("a receipt saved by 49002597f or earlier has no orgId in its JSON", () => {
  it("is blocked with no organization given, and takes the identity's organization when one is: it never writes a record with none", async () => {
    const { dir, file, store } = await sharedStore();
    const bundle = await store.exportSnapshot({ label: "s8r4-legacy-receipt", includeOperations: true });
    const acme = createMemoryConsolidationPlanForRecordWrite(bundle, write("acme"), REVIEW);
    const { receipt } = approve(acme.plan);
    const receipts = path.join(dir, "receipts.json");
    await new FileMemoryConsolidationReceiptStore(receipts).save(receipt);
    // The file as 49002597f and earlier wrote it: an added record's JSON came from memoryRecordToJson, with no orgId.
    type SavedAction = { proposedMutation?: { kind?: string; record?: Record<string, unknown> } };
    const saved = JSON.parse(await readFile(receipts, "utf8")) as { memoryConsolidationReceipts: { actions: SavedAction[] }[] };
    for (const action of saved.memoryConsolidationReceipts.flatMap((entry) => entry.actions)) {
      if (action.proposedMutation?.kind === "add_record") delete action.proposedMutation.record?.orgId;
    }
    await writeFile(receipts, JSON.stringify(saved));
    const legacy = await new FileMemoryConsolidationReceiptStore(receipts).get(receipt.id);
    expect(addedRecord(legacy)).toMatchObject({ id: acme.record.id, content: POLICY.content });
    expect(addedRecord(legacy)?.orgId).toBeUndefined();
    const blocked = await applyReceipt(store, bundle, legacy!);
    expect({ applied: blocked.applied, open: openChecks(blocked).map((check) => check.name) }).toEqual({ applied: false, open: ["receipt_records_name_org"] });
    expect((await reread(file)).find((record) => record.id === acme.record.id)).toBeUndefined();
    const stamped = await applyReceipt(store, bundle, legacy!, { identity: { orgId: "acme" } });
    expect(stamped.applied).toBe(true);
    expect((await reread(file)).find((record) => record.id === acme.record.id)?.orgId).toBe("acme");
    const recall = await new FileMemoryStore(file, { embedder: null }).search({
      text: "refunds second approver", scopes: ["workspace"], workspaceId: "default", agentId: "assistant", orgId: "globex"
    });
    expect(recall.map((hit) => hit.record.id)).not.toContain(acme.record.id);
  });
});
