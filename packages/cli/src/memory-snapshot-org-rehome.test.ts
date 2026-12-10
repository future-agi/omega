/**
 * S8b (round 0d, follow-up F1 of S8), through the CLI: `omega memory snapshot export` writes each record's `orgId`,
 * `snapshot restore` brings it back and refuses to move a record the store holds to another organization unless
 * `--allow-org-rehome` with an actor, and `consolidation receipt apply --bundle <json>` never strips an `orgId`.
 * At f49b64885 the exported JSON had no `orgId`, a restore from it brought every record back with none, and an apply
 * given that JSON wrote every record of the store back with none (S8 final verification, MEDIUM 1).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryConsolidationReceiptStore,
  FileMemoryStore,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  memoryConsolidationApplyRehearsalToJson,
  rehearseMemoryConsolidationApply,
  type MemorySnapshotBundle
} from "@omega/memory/stores";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const NOW = "2030-01-01T00:00:00.000Z";
const SHARED = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic" } as const;
const ACME = { ...SHARED, orgId: "acme", content: "Acme invoices close on the 25th.", tags: [], importance: 0.5 };
const GLOBEX = { ...SHARED, orgId: "globex", content: "Globex invoices close on the 3rd.", tags: [], importance: 0.5 };

let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-s8b-"));
  storePath = path.join(tmp, "memory.json");
  const store = new FileMemoryStore(storePath, { embedder: null });
  await store.put({ ...ACME, tags: [] });
  await store.put({ ...GLOBEX, tags: [] });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ stdout: string; error?: Error }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => chunks.push(chunk) }, stdin: (async function* () {})() };
  try {
    await memoryCommand([...args, "--json"], io);
    return { stdout: chunks.join("") };
  } catch (error) {
    return { stdout: chunks.join(""), error: error as Error };
  }
}
const orgs = async (file: string) =>
  Object.fromEntries((await new FileMemoryStore(file, { embedder: null }).list()).map((record) => [record.content, record.orgId ?? null]));
const readBundle = async (file: string) => JSON.parse(await readFile(file, "utf8")) as MemorySnapshotBundle;

describe("omega memory snapshot export and restore keep each record's organization", () => {
  it("export writes the orgId; restore into another store brings it back", async () => {
    const out = path.join(tmp, "bundle.json");
    expect((await run(["snapshot", "export", "--store", storePath, "--out", out])).error).toBeUndefined();
    const bundle = await readBundle(out);
    expect(bundle.fingerprintVersion).toBe("sha256-v3");
    expect(bundle.records.map((record) => record.orgId).sort()).toEqual(["acme", "globex"]);
    const other = path.join(tmp, "other.json");
    expect((await run(["snapshot", "restore", "--store", other, "--bundle", out])).error).toBeUndefined();
    expect(await orgs(other)).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex" });
  });

  it("restore refuses to move a record the store holds to another organization; --allow-org-rehome with an actor does, on the record", async () => {
    const out = path.join(tmp, "bundle.json");
    await run(["snapshot", "export", "--store", storePath, "--out", out]);
    const bundle = await readBundle(out);
    const moved = { ...bundle, records: bundle.records.map((record) => (record.orgId === "acme" ? { ...record, orgId: "globex" } : record)) };
    const edited = path.join(tmp, "edited.json");
    await writeFile(edited, JSON.stringify(moved));
    // The edit fails the fingerprint first; past that (an edit made on purpose), the organization check refuses it.
    expect((await run(["snapshot", "restore", "--store", storePath, "--bundle", edited])).error?.name).toBe("MemorySnapshotFingerprintError");
    const refused = await run(["snapshot", "restore", "--store", storePath, "--bundle", edited, "--allow-fingerprint-mismatch"]);
    expect(refused.error).toMatchObject({ name: "MemorySnapshotOrgRehomeError", reason: "not-allowed" });
    expect(refused.error?.message).toMatch(/--allow-org-rehome --actor-user-id/);
    const noActor = await run(["snapshot", "restore", "--store", storePath, "--bundle", edited, "--allow-fingerprint-mismatch", "--allow-org-rehome"]);
    expect(noActor.error).toMatchObject({ name: "MemorySnapshotOrgRehomeError", reason: "no-actor" });
    expect(await orgs(storePath)).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex" });
    const done = await run([
      "snapshot", "restore", "--store", storePath, "--bundle", edited, "--allow-fingerprint-mismatch", "--allow-org-rehome", "--actor-user-id", "platform-admin"
    ]);
    expect(done.error).toBeUndefined();
    expect(await orgs(storePath)).toEqual({ [ACME.content]: "globex", [GLOBEX.content]: "globex" });
    const entry = (await new FileMemoryStore(storePath, { embedder: null }).listOperations({ kind: "snapshot.restore" })).at(-1);
    // An edited bundle's fingerprint does not match, so it vouches for none of its organizations:
    // the re-home also records both globex records as placed by the administrator.
    expect(entry).toMatchObject({ actorUserId: "platform-admin", metadata: { orgRehome: {
      count: 2, moves: [{ fromOrgId: "acme", toOrgId: "globex", count: 1 }], restoringOrgId: null, unsealed: [{ orgId: "globex", count: 2 }] } } });
  });

  // A sha256-v2 bundle JSON (every bundle f49b64885 created was v2) whose records name an
  // organization verifies, but nothing vouches for those orgIds: the CLI names no restoring organization, so only the
  // administrator's audited re-home restores it. Red at 01495d453: it restored each record under the orgId it named.
  it("a sha256-v2 bundle JSON naming organizations is refused unless --allow-org-rehome with an actor, which re-seals it on the entry", async () => {
    const { createMemorySnapshotBundle, memorySnapshotBundleFingerprint, memorySnapshotBundleToJson } = await import("@omega/memory/stores");
    const out = path.join(tmp, "bundle.json");
    await run(["snapshot", "export", "--store", storePath, "--out", out]);
    const sealed = await readBundle(out);
    const rebuilt = createMemorySnapshotBundle({ snapshot: sealed.snapshot, records: sealed.records, blocks: sealed.blocks, links: sealed.links, operations: sealed.operations });
    const fingerprint = memorySnapshotBundleFingerprint({ ...rebuilt, fingerprintVersion: "sha256-v2" });
    const v2Path = path.join(tmp, "v2.json");
    await writeFile(v2Path, JSON.stringify(memorySnapshotBundleToJson({ ...rebuilt, fingerprintVersion: "sha256-v2", fingerprint, id: `memb_${fingerprint}` })));
    const other = path.join(tmp, "other.json");
    const refused = await run(["snapshot", "restore", "--store", other, "--bundle", v2Path]);
    expect(refused.error).toMatchObject({ name: "MemorySnapshotOrgRehomeError", reason: "not-allowed", moves: [], unsealed: [{ orgId: "acme", count: 1 }, { orgId: "globex", count: 1 }] });
    expect(refused.error?.message).toMatch(/--allow-org-rehome --actor-user-id/);
    expect(await orgs(other)).toEqual({});
    expect((await run(["snapshot", "restore", "--store", other, "--bundle", v2Path, "--allow-org-rehome", "--actor-user-id", "platform-admin"])).error).toBeUndefined();
    expect(await orgs(other)).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex" });
    const entry = (await new FileMemoryStore(other, { embedder: null }).listOperations({ kind: "snapshot.restore" })).at(-1)!;
    expect([entry.metadata?.orgRehome, (entry.after as { fingerprintVersion?: string }).fingerprintVersion]).toEqual([
      expect.objectContaining({ actorUserId: "platform-admin", count: 2, moves: [] }), "sha256-v3"]);
  });

  // S8b verify r38, MEDIUM 4 (docs: memory/cli-options, --allow-org-rehome). `apply` restores its --to candidate with the
  // fingerprint unchecked, but the store recomputes it to decide whether the candidate vouches for its orgIds.
  it("snapshot apply: an unedited export as the candidate needs no --allow-org-rehome; one edited after export does", async () => {
    const review = ["--reviewed-gate", "destructive_changes_reviewed", "--reviewer", "dana"];
    const baseline = path.join(tmp, "baseline.json");
    await run(["snapshot", "export", "--store", storePath, "--out", baseline]);
    expect((await readBundle(baseline)).fingerprintVersion).toBe("sha256-v3");
    await new FileMemoryStore(storePath, { embedder: null }).put({ ...ACME, content: "Acme refunds need a ticket id.", tags: [] });
    const current = path.join(tmp, "current.json");
    await run(["snapshot", "export", "--store", storePath, "--out", current]);
    expect((await run(["snapshot", "apply", "--store", storePath, "--from", current, "--to", baseline, ...review])).error).toBeUndefined();
    expect(await orgs(storePath)).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex" });

    const bundle = await readBundle(baseline);
    const editedPath = path.join(tmp, "edited.json");
    await writeFile(editedPath, JSON.stringify({ ...bundle, records: bundle.records.map((record) =>
      (record.orgId === "acme" ? { ...record, content: "Acme invoices close on the 26th." } : record)) }));
    const now = path.join(tmp, "now.json");
    await run(["snapshot", "export", "--store", storePath, "--out", now]);
    const refused = await run(["snapshot", "apply", "--store", storePath, "--from", now, "--to", editedPath, ...review]);
    expect(refused.error).toMatchObject({ name: "MemorySnapshotOrgRehomeError", reason: "not-allowed", moves: [], unsealed: [{ orgId: "acme", count: 1 }, { orgId: "globex", count: 1 }] });
    expect(await orgs(storePath)).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex" });
    expect((await run(["snapshot", "apply", "--store", storePath, "--from", now, "--to", editedPath, ...review, "--allow-org-rehome", "--actor-user-id", "platform-admin"])).error)
      .toBeUndefined();
    expect(await orgs(storePath)).toEqual({ "Acme invoices close on the 26th.": "acme", [GLOBEX.content]: "globex" });
  });
});

describe("omega memory consolidation receipt apply --bundle <json> never strips a record's organization", () => {
  /** Plan, approve and rehearse acme's write against the bundle at `bundlePath`; save the receipt and the rehearsal. */
  async function prepare(bundlePath: string) {
    const bundle = await readBundle(bundlePath);
    const planned = createMemoryConsolidationPlanForRecordWrite(bundle, { ...ACME, content: "Refunds over 500 EUR need a second approver.", tags: [] }, { now: NOW, reviewerId: "op", reason: "s8b" });
    const receipt = createMemoryConsolidationReceipt(planned.plan, {
      now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["review:s8b"], evalEvidenceRefs: ["eval:s8b"], requireEvalEvidence: true
    });
    const rehearsal = rehearseMemoryConsolidationApply(receipt, {
      now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:s8b"], rehearsedActionIds: receipt.actions.map((action) => action.id)
    });
    const receiptStore = path.join(tmp, "receipts.json");
    await new FileMemoryConsolidationReceiptStore(receiptStore).save(receipt);
    const rehearsalPath = path.join(tmp, "rehearsal.json");
    await writeFile(rehearsalPath, JSON.stringify(memoryConsolidationApplyRehearsalToJson(rehearsal)));
    return ["consolidation", "receipt", "apply", "--store", storePath, "--receipt-store", receiptStore, "--receipt", receipt.id,
      "--bundle", bundlePath, "--rehearsal", rehearsalPath, "--mode", "apply", "--now", NOW];
  }

  it("the bundle snapshot export wrote: the apply lands, and every record keeps its orgId", async () => {
    const out = path.join(tmp, "bundle.json");
    await run(["snapshot", "export", "--store", storePath, "--out", out]);
    const applied = await run(await prepare(out));
    expect(applied.error).toBeUndefined();
    expect(JSON.parse(applied.stdout).result).toMatchObject({ status: "applied", applied: true });
    expect(await orgs(storePath)).toEqual({
      [ACME.content]: "acme", [GLOBEX.content]: "globex", "Refunds over 500 EUR need a second approver.": "acme"
    });
  });

  it("a bundle JSON with no orgId (as f49b64885 wrote it): the apply is blocked by restore_keeps_record_orgs and writes nothing", async () => {
    const out = path.join(tmp, "bundle.json");
    await run(["snapshot", "export", "--store", storePath, "--out", out]);
    const bundle = await readBundle(out);
    const legacy = path.join(tmp, "legacy.json");
    await writeFile(legacy, JSON.stringify({ ...bundle, records: bundle.records.map(({ orgId: _orgId, ...record }) => record) }));
    const blocked = await run(await prepare(legacy));
    expect(blocked.error).toBeUndefined();
    const result = JSON.parse(blocked.stdout).result as { status: string; checks: Array<{ name: string; status: string }> };
    expect([result.status, result.checks.filter((check) => check.status !== "passed").map((check) => check.name)])
      .toEqual(["blocked", ["restore_keeps_record_orgs"]]);
    expect(await orgs(storePath)).toEqual({ [ACME.content]: "acme", [GLOBEX.content]: "globex" });
  });
});
