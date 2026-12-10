// R02 legacy migration boundary. Deterministic filesystem and reducer evidence; no Docker or Studio store is touched.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as A from "./deployment-authority.js";
import { importLegacyRecord, nodeDurableIo, renewBarrier, transition, type DurableIo, type LegacyImport } from "./deployment-transition.js";
import { consumePendingBootstrap, decodeLegacyRecord, decodeManagedRecord, readLocalRecord, removeLocalRecord, writeLocalRecord,
  type LegacySource, type LocalDeploymentRecord } from "./local-record.js";

// Deterministic fixtures: a temp project root, a fault-injecting filesystem seam and R01-shaped legacy evidence.
const EPOCH: A.Epoch = { deployment: "demo", daemon: "engine1", root: "data1", volume: "omega-deploy-demo-data", nonce: "nonce1", epoch: 1, floor: 0 };
const P = "a1".repeat(32), Q = "b2".repeat(32);
function project() {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-r02-")), leaf = path.join(root, ".omega", "deploy", "local", "demo");
  const chain = [root, path.join(root, ".omega"), path.join(root, ".omega", "deploy"), path.join(root, ".omega", "deploy", "local"), leaf];
  return { root, leaf, chain, file: path.join(leaf, "deployment.json"), bytes: () => readFileSync(path.join(leaf, "deployment.json"), "utf8"),
    temps: () => readdirSync(leaf).filter(f => f.endsWith(".tmp")) };
}
type Op = "mkdir" | "open" | "write" | "fsync" | "rename" | "link";
/** Fails the first `times` calls matching (op, path); a failing write first writes half of its buffer. */
function faulty(match: (op: Op, target: string) => boolean, times = 1, log: string[] = []): DurableIo {
  let left = times; const fds = new Map<number, string>();
  const fail = (op: Op, target: string) => {
    log.push(`${op}:${target}`);
    if (left > 0 && match(op, target)) { left -= 1; throw Object.assign(new Error(`injected ${op} failure`), { code: "EIO" }); }
  };
  return { ...nodeDurableIo,
    mkdir: d => { fail("mkdir", d); nodeDurableIo.mkdir(d); },
    open: (f, flags, mode) => { fail("open", f); const fd = nodeDurableIo.open(f, flags, mode); fds.set(fd, f); return fd; },
    write: (fd, data) => {
      try { fail("write", fds.get(fd)!); } catch (error) { nodeDurableIo.write(fd, data.subarray(0, data.length >> 1)); throw error; }
      return nodeDurableIo.write(fd, data);
    },
    fsync: fd => { fail("fsync", fds.get(fd)!); nodeDurableIo.fsync(fd); },
    close: fd => { fds.delete(fd); nodeDurableIo.close(fd); },
    rename: (a, b) => { fail("rename", b); nodeDurableIo.rename(a, b); },
    link: (a, b) => { fail("link", b); nodeDurableIo.link(a, b); } };
}
function legacyRecord(pending: false | "with-id" | "without-id", extra: Record<string, unknown> = {}) {
  const receipt = { runtime: { deploymentId: "demo", revision: 1, runtimeId: "runtime-p", incarnation: "i1" }, operationId: "bootstrap-i1",
    expectedAdmissionGeneration: 6, committedAdmissionGeneration: 7, phase: "active" };
  return { schema: "omega-local-deployment/1", name: "demo", prefix: "omega-deploy", port: 8080, volume: "omega-deploy-demo-data", studio: false,
    current: 1, generation: 99, managed: { containerId: P, controlUrl: "http://127.0.0.1:4317", receipt },
    ...(pending ? { pendingBootstrap: { revision: 2, expectedAdmissionGeneration: 7, controlPort: 4318, ...(pending === "with-id" ? { candidateContainerId: Q } : {}) } } : {}),
    revisions: [{ revision: 1, image: "omega-deploy-demo:r1", container: "omega-deploy-demo-r1", createdAt: "2026-01-01T00:00:00.000Z", status: "live", bundleSha256: "c".repeat(64), contentSha256: "d".repeat(64) }],
    ...extra };
}
function writeLegacy(leaf: string, record: unknown): Buffer {
  mkdirSync(leaf, { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(path.join(leaf, "deployment.json"), bytes);
  return bytes;
}
function subject(r: A.RecordState) { return { h: r.h, fence: r.fence, scope: r.scope, epoch: r.epoch }; }
function plan(r: A.RecordState, key: string, revision: number, port: number): A.Plan {
  return { key, epoch: r.epoch, image: `image-${key}`, imageDigest: "a".repeat(64), network: "backend", restartPolicy: "no",
    credentialDigest: "b".repeat(64), port, credential: `credential-ref-${key}`, revision, control: `control-${key}` };
}
function closure(r: A.RecordState) {
  const binding = subject(r);
  return { ...binding, kind: "cold-cut", issued: [] as string[], terminal: [] as string[], allocation: r.epoch,
    inventory: { ...binding, source: "post-reconciliation", ambiguities: [],
      captured: { launch: r.launch, slots: r.slots, requests: r.requests, active: r.active, deleteOperation: r.seal?.operation ?? null } },
    cut: { profile: "enrolled-exclusive-local-no-replay", gate: "all-prior-ingress-permanently-revoked", oldBoot: "boot-1", newBoot: "boot-2",
      host: r.epoch.daemon, root: r.epoch.root, kernel: "cold-boot", recovered: "same-storage-no-restore", workers: "startup-complete" } };
}
function holders(r: A.RecordState, source: LegacySource): A.Slot[] {
  const rows: A.Slot[] = [{ plan: plan(r, "old-p", 1, 4317), id: P, role: "original" }];
  if (source.pendingBootstrap) rows.push({ plan: plan(r, "old-q", 2, 4318), id: source.pendingBootstrap.candidateContainerId ?? Q, role: "original" });
  return rows;
}
/** Gate, cold cut, post-cut inventory and observation for the initial L; the source is the decoded one. */
function legacyEvidence(seed: A.RecordState, source: LegacySource, generation = 7): A.Fact {
  const slots = holders(seed, source);
  return { source, gate: { ...subject(seed), sourceDigest: source.digest, boundary: "external-persistent-predecode", access: "old-entrypoints-and-writers-revoked" },
    closure: closure(seed), inventory: { ...subject(seed), source: "complete-post-closure-inventory", unknown: [],
      holders: slots.map(slot => ({ slot, daemon: seed.epoch.daemon, mount: seed.epoch, attribution: "exclusive-allocation-inspection" })) },
    observation: { ...subject(seed), read: "coherent-exact-volume", writers: "gated-legacy-issuers",
      admission: { generation, owner: { plan: slots[0]!.plan, id: P, runtime: "runtime-p", incarnation: "i1" } } } };
}
/** Final quiescent L (no discharge) or F (with discharge) on an imported record. */
function legacyFinal(r: A.RecordState, generation: number, discharge: boolean): A.Fact {
  const owner = r.admission.owner;
  return { closure: closure(r), observation: { ...subject(r), read: "coherent-exact-volume", writers: "all-legacy-writers-quiesced", admission: { generation, owner } },
    digest: (r.legacy as { digest: string }).digest,
    ...(discharge ? { discharge: { ...subject(r), source: "settled-post-cut-inspection", users: [], creators: "excluded-no-recreate",
      outcomes: r.slots.map(slot => ({ slot, state: slot.id ? "removed-exact-id" : "allocation-excluded", restart: "excluded" })) } } : {}) };
}
function envelope(r: A.RecordState, kind: A.Kind, evidence: A.Fact = {}): A.Envelope {
  return { h: r.h, fence: r.fence, scope: r.scope, pass: `pass-${r.h}`, kind, evidence };
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
function gated(bytes: Uint8Array, generation = 7): LegacyImport {
  return { sourceDigest: sha(bytes), epoch: EPOCH, pass: "import-pass", evidence: (seed, source) => legacyEvidence(seed, source, generation) };
}

describe("R02 legacy record import", () => {
  it("Map legacy committed to retiring; never migrate H into admission G; reject old writer downgrade", () => {
    const t = project(), legacy = legacyRecord(false), bytes = writeLegacy(t.leaf, legacy);
    const out = importLegacyRecord(t.root, "demo", gated(bytes));
    expect(out.status).toBe("ACCEPT");
    const a = decodeManagedRecord(t.bytes()).authority;
    expect(a).toEqual(out.record);
    expect([a.phase, a.purpose, a.mode]).toEqual(["retiring", "import", "managed"]);
    // Legacy `generation: 99` is the host revision; admission G is the receipt's committed 7 and nothing else.
    expect(a.admission.generation).toBe(7);
    expect(a.h).toBe(1);
    expect(a.legacy).toMatchObject({ schema: 1, recordRevision: 99, checkpointGeneration: 7, ids: [P] });
    expect(a.receipts).toEqual([]); expect(a.requests).toEqual([]);
    // A larger observed owner raises the tagged floor; the legacy H never does.
    const high = project(), highBytes = writeLegacy(high.leaf, legacyRecord(false, { generation: 3 }));
    expect(decodeManagedRecord((importLegacyRecord(high.root, "demo", gated(highBytes, 9)), high.bytes())).authority.admission.generation).toBe(9);
    const migrated = t.bytes();
    expect(() => readLocalRecord(t.root, "demo")).toThrow(/legacy path cannot change it/);
    expect(() => writeLocalRecord(t.root, legacy as LocalDeploymentRecord, 99)).toThrow();
    expect(() => writeLocalRecord(t.root, { ...legacy, generation: 1 } as LocalDeploymentRecord, 1)).toThrow();
    expect(() => consumePendingBootstrap(t.root, "demo", 99, undefined, undefined, true)).toThrow();
    expect(t.bytes()).toBe(migrated);
    expect(t.temps()).toEqual([]);
  });

  it("Import schema1 settled and pending records preserving only typed fields actually present; no historic receipt/operation from revision, G or port. Old paused remover must already be fenced.", () => {
    const settled = Buffer.from(JSON.stringify(legacyRecord(false)));
    const s = decodeLegacyRecord(settled, EPOCH);
    expect(s).toEqual({ schema: 1, digest: sha(settled), epoch: EPOCH, recordRevision: 99, checkpointGeneration: 7, ids: [P] });
    expect(Object.hasOwn(s, "pendingBootstrap")).toBe(false);
    for (const [kind, expected] of [["without-id", { revision: 2, expectedAdmissionGeneration: 7, controlPort: 4318 }],
      ["with-id", { revision: 2, expectedAdmissionGeneration: 7, controlPort: 4318, candidateContainerId: Q }]] as const) {
      const record = legacyRecord(kind);
      // Untyped extras in the old reservation are not facts and are dropped, never reinterpreted.
      (record.pendingBootstrap as Record<string, unknown>).operationId = "fabricated";
      const source = decodeLegacyRecord(Buffer.from(JSON.stringify(record)), EPOCH);
      expect(source.pendingBootstrap).toEqual(expected);
      const t = project(), bytes = writeLegacy(t.leaf, record);
      const out = importLegacyRecord(t.root, "demo", gated(bytes));
      expect(out.status).toBe("ACCEPT");
      const a = decodeManagedRecord(t.bytes()).authority;
      expect(a.legacy?.pendingBootstrap).toEqual(expected);
      expect(a.receipts).toEqual([]); expect(a.requests).toEqual([]); expect(a.request).toBeNull(); expect(a.launch).toBeNull();
      // No operation, receipt or request is reconstructed from the old revision, G or port.
      expect(JSON.stringify(a.legacy)).not.toMatch(/operation|receipt|bootstrap-|restart-/);
    }
    // Absent optional fields stay absent: a record with no receipt has only the zero lower bound.
    const bare = decodeLegacyRecord(Buffer.from(JSON.stringify({ schema: "omega-local-deployment/1", name: "demo", current: null, revisions: [] })), EPOCH);
    expect(bare).toMatchObject({ recordRevision: 0, checkpointGeneration: 0, ids: [] });
    expect(Object.hasOwn(bare, "pendingBootstrap")).toBe(false);
    expect(() => decodeLegacyRecord(Buffer.from(JSON.stringify(legacyRecord(false, { managed: { containerId: "p" } }))), EPOCH)).toThrow();

    // The gate binds the bytes the old writer last left: a writer that ran after the gate is not fenced, so import refuses.
    const t = project(), gatedBytes = writeLegacy(t.leaf, legacyRecord(false)), gate = gated(gatedBytes);
    const changed = writeLegacy(t.leaf, legacyRecord(false, { generation: 100 }));
    expect(() => importLegacyRecord(t.root, "demo", gate)).toThrow(/changed after the migration gate/);
    expect(t.bytes()).toBe(changed.toString("utf8"));
    // An old remover paused after decode resumes after import: it cannot delete managed history.
    expect(importLegacyRecord(t.root, "demo", gated(changed)).status).toBe("ACCEPT");
    const imported = t.bytes();
    expect(() => removeLocalRecord(t.root, "demo")).toThrow(/legacy remover cannot delete/);
    expect(t.bytes()).toBe(imported);
    // The anchor must name this deployment and the record's own data volume; the callback cannot rewrite the decoded facts.
    const anchor = project(), anchorBytes = writeLegacy(anchor.leaf, legacyRecord(false));
    for (const epoch of [{ ...EPOCH, deployment: "other" }, { ...EPOCH, volume: "v-unrelated" }]) {
      expect(() => importLegacyRecord(anchor.root, "demo", { ...gated(anchorBytes), epoch })).toThrow(/another deployment|does not match/);
    }
    const mutating: LegacyImport = { ...gated(anchorBytes), evidence: (seed, source) => {
      (source as { checkpointGeneration: number }).checkpointGeneration = 0; (source.ids as string[]).push(Q);
      return legacyEvidence(seed, source);
    } };
    expect(importLegacyRecord(anchor.root, "demo", mutating).status).toBe("REJECT");
    expect(anchor.bytes()).toBe(anchorBytes.toString("utf8"));
    // If the old deletion already completed, no positive authority survives and import refuses.
    const gone = project(), goneBytes = writeLegacy(gone.leaf, legacyRecord(false));
    removeLocalRecord(gone.root, "demo");
    expect(() => importLegacyRecord(gone.root, "demo", gated(goneBytes))).toThrow(/No legacy deployment record/);
    expect(existsSync(gone.file)).toBe(false);
  });

  it("Import a schema-1 record carrying a retired boot only with that container in the inventoried holders; reject it when the inventory misses it", () => {
    const R = "c3".repeat(32), base = legacyRecord(false);
    const legacy = { ...base, current: 2, retiring: { revision: 1, containerId: R },
      managed: { ...base.managed, receipt: { ...base.managed.receipt, runtime: { ...base.managed.receipt.runtime, revision: 2 } } } };
    const withRetired = (bytes: Buffer): LegacyImport => ({ ...gated(bytes), evidence: (seed, source) => {
      const fact = legacyEvidence(seed, source) as { inventory: { holders: unknown[] } };
      const slot: A.Slot = { plan: plan(seed, "old-r", 1, 4319), id: R, role: "original" };
      fact.inventory.holders.push({ slot, daemon: seed.epoch.daemon, mount: seed.epoch, attribution: "exclusive-allocation-inspection" });
      return fact as A.Fact;
    } });
    const t = project(), bytes = writeLegacy(t.leaf, legacy);
    expect(decodeLegacyRecord(bytes, EPOCH).ids).toEqual([P, R]);
    expect(importLegacyRecord(t.root, "demo", withRetired(bytes)).status).toBe("ACCEPT");
    const a = decodeManagedRecord(t.bytes()).authority;
    expect(a.legacy).toMatchObject({ ids: [P, R] });
    expect(a.slots.map(slot => slot.id)).toContain(R);
    // The same bytes with an inventory that never saw the retired boot: the decoded id has no holder, so import refuses.
    const missing = project(), missingBytes = writeLegacy(missing.leaf, legacy);
    expect(importLegacyRecord(missing.root, "demo", gated(missingBytes)).status).toBe("REJECT");
    expect(missing.bytes()).toBe(missingBytes.toString("utf8"));
  });

  it("Import interruption/retry is idempotent; old writer cannot downgrade/drop tombstone; no fabricated historical receipts", () => {
    const reference = project(), referenceBytes = writeLegacy(reference.leaf, legacyRecord("with-id"));
    expect(importLegacyRecord(reference.root, "demo", gated(referenceBytes)).status).toBe("ACCEPT");
    const expected = reference.bytes();
    const cuts: [string, (op: Op, target: string) => boolean, boolean][] = [
      ["partial temp write", op => op === "write", false],
      ["temp fsync", (op, f) => op === "fsync" && f.endsWith(".tmp"), false],
      ["rename", op => op === "rename", false],
      ["leaf fsync after rename", (op, f) => op === "fsync" && f.endsWith("/local/demo"), true],
      ["ancestor fsync after leaf", (op, f) => op === "fsync" && f.endsWith("/deploy/local"), true]];
    for (const [cut, match, visible] of cuts) {
      const t = project(), bytes = writeLegacy(t.leaf, legacyRecord("with-id")), log: string[] = [];
      // Hierarchy setup fsyncs the same directories first; fail only after the record write has begun.
      let armed = false;
      const io = faulty((op, f) => { if (op === "open" && f.endsWith(".tmp")) armed = true; return armed && match(op, f); }, 1, log);
      expect(() => importLegacyRecord(t.root, "demo", gated(bytes), io), cut).toThrow(/injected/);
      expect(t.temps(), cut).toEqual([]);
      if (visible) expect(decodeManagedRecord(t.bytes()).authority.h, cut).toBe(1);
      else expect(t.bytes(), cut).toBe(bytes.toString("utf8"));
      const retry = importLegacyRecord(t.root, "demo", gated(bytes));
      expect(retry.status, cut).toBe(visible ? "UNCHANGED" : "ACCEPT");
      expect(t.bytes(), cut).toBe(expected);
      expect(importLegacyRecord(t.root, "demo", gated(bytes)).status, cut).toBe("UNCHANGED");
      expect(t.bytes(), cut).toBe(expected);
      const a = decodeManagedRecord(t.bytes()).authority;
      expect(renewBarrier(t.root, "demo", a)).toMatchObject({ h: 1, fence: a.fence, synced: ["current-file", "leaf", "all-ancestors"] });
      expect(a.receipts).toEqual([]); expect(a.requests).toEqual([]);
    }
    // A second, different legacy source never re-imports over managed history; neither does a direct L dispatch.
    const t = project(), bytes = writeLegacy(t.leaf, legacyRecord(false));
    importLegacyRecord(t.root, "demo", gated(bytes));
    const tomb = t.bytes(), a = decodeManagedRecord(tomb).authority;
    expect(() => importLegacyRecord(t.root, "demo", gated(Buffer.from("other")))).toThrow(/other authority/);
    expect(transition(t.root, "demo", envelope(a, "legacy-import", legacyEvidence(a, a.legacy as unknown as LegacySource))).status).toBe("REJECT");
    // Old writers and removers cannot downgrade the record or drop its tombstone.
    expect(() => writeLocalRecord(t.root, legacyRecord(false) as unknown as LocalDeploymentRecord, 99)).toThrow();
    expect(() => removeLocalRecord(t.root, "demo")).toThrow();
    expect(t.bytes()).toBe(tomb);
    // The final quiescent floor and F retain the imported facts without inventing a receipt.
    const floor = transition(t.root, "demo", envelope(a, "legacy-import", legacyFinal(a, 9, false)));
    expect(floor.status).toBe("ACCEPT");
    const done = transition(t.root, "demo", envelope(floor.record, "old-retired", legacyFinal(floor.record, 9, true)));
    expect(done.status).toBe("ACCEPT");
    const final = decodeManagedRecord(t.bytes()).authority;
    expect([final.phase, final.admission.generation, final.receipts, final.requests]).toEqual(["none", 9, [], []]);
    expect(final.legacy).toEqual(a.legacy);
    expect(() => removeLocalRecord(t.root, "demo")).toThrow();
  });
});
