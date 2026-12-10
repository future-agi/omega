// R02 transition boundary: R01 dispatch is the only writer of managed authority. Deterministic fs + reducer evidence.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as A from "./deployment-authority.js";
import { createManagedRecord, importLegacyRecord, nodeDurableIo, transition, writeOrdinaryMetadata, type DurableIo } from "./deployment-transition.js";
import { decodeManagedRecord, encodeManagedRecord, removeLocalRecord, reservePendingCutover, retireManagedBoots, writeLocalRecord,
  type LegacySource, type LocalDeploymentRecord } from "./local-record.js";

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
const withoutH = (a: A.RecordState) => { const { h: _h, ...rest } = a; return JSON.stringify(rest); };

describe("R02 managed transition", () => {
  it("Only dispatch may change managed authority; ordinary metadata writer preserves tombstone", () => {
    const t = project(), created = createManagedRecord(t.root, "demo", EPOCH), seed = created.authority, initial = t.bytes();
    expect(() => createManagedRecord(t.root, "demo", EPOCH)).toThrow(/already exists/);
    expect(() => createManagedRecord(project().root, "demo", { ...EPOCH, deployment: "other" })).toThrow(/another deployment/);
    // Legacy writers refuse the managed record outright.
    const legacy = legacyRecord(false) as unknown as LocalDeploymentRecord;
    expect(() => writeLocalRecord(t.root, legacy, 0)).toThrow();
    expect(() => retireManagedBoots(t.root, "demo", 0)).toThrow();
    expect(() => reservePendingCutover(t.root, "demo", 0, {} as never, P, "http://127.0.0.1:1")).toThrow();
    // Initial L only through the gated importer, never as an ordinary dispatch with caller-supplied source.
    const forged = { schema: 1, digest: "e".repeat(64), epoch: EPOCH, recordRevision: 1, checkpointGeneration: 7, ids: [P] } as unknown as LegacySource;
    expect(transition(t.root, "demo", envelope(seed, "legacy-import", legacyEvidence(seed, forged))).status).toBe("REJECT");
    // A proxy cannot show the guard one kind and the reducer another: an initial import is judged by its effect.
    const real = envelope(seed, "legacy-import", legacyEvidence(seed, forged));
    const proxy = new Proxy(real, { get: (target, key, receiver) => key === "kind" ? "reserve" : Reflect.get(target, key, receiver) });
    expect(transition(t.root, "demo", proxy).status).toBe("REJECT");
    // X cells, stale envelopes and U never write.
    expect(transition(t.root, "demo", envelope(seed, "bound", {})).status).toBe("REJECT");
    expect(transition(t.root, "demo", { ...envelope(seed, "receipt-unknown"), h: seed.h + 1 }).status).toBe("REJECT");
    expect(transition(t.root, "demo", { ...envelope(seed, "receipt-unknown"), scope: "elsewhere" }).status).toBe("REJECT");
    expect(transition(t.root, "demo", envelope(seed, "receipt-unknown")).status).toBe("UNCHANGED");
    expect(t.bytes()).toBe(initial);
    // The ordinary writer cannot touch managed-mode authority.
    expect(() => writeOrdinaryMetadata(t.root, "demo", seed.h, { port: 8080 })).toThrow(/settled ordinary mode/);
    expect(t.bytes()).toBe(initial);

    // An accepted dispatch persists exactly the reducer's record, incrementing H once.
    const m = project(), bytes = writeLegacy(m.leaf, legacyRecord("with-id"));
    const imported = importLegacyRecord(m.root, "demo", { sourceDigest: sha(bytes), epoch: EPOCH, pass: "p", evidence: (s, src) => legacyEvidence(s, src) }).record;
    const raised = transition(m.root, "demo", envelope(imported, "legacy-import", legacyFinal(imported, 9, false)));
    expect(raised.status).toBe("ACCEPT");
    expect(decodeManagedRecord(m.bytes()).authority).toEqual(raised.record);
    expect([raised.record.h, raised.record.admission.generation]).toEqual([imported.h + 1, 9]);
    // The same evidence replayed at the old H is stale; at the new H it is an exact duplicate and does not write.
    const after = m.bytes();
    expect(transition(m.root, "demo", envelope(imported, "legacy-import", legacyFinal(imported, 9, false))).status).toBe("REJECT");
    expect(transition(m.root, "demo", { ...envelope(raised.record, "legacy-import"), evidence: raised.record.last!.evidence }).status).toBe("UNCHANGED");
    expect(m.bytes()).toBe(after);

    // Settled ordinary handoff: managed history, G, legacy facts and the certificate are the tombstone.
    const o = project(), tomb: A.RecordState = { ...raised.record, phase: "none", mode: "ordinary", purpose: null, slots: [], last: null,
      history: [...raised.record.history, { kind: "retirement-complete", purpose: "handoff", epoch: EPOCH }],
      certificate: { kind: "full", epoch: EPOCH, operation: "delete/nonce1/4" } };
    mkdirSync(o.leaf, { recursive: true });
    writeFileSync(o.file, encodeManagedRecord({ schema: "omega-local-deployment/3", authority: tomb, ordinary: null }));
    const metadata = { name: "demo", port: 8080, current: 3, revisions: [{ revision: 3, status: "live" }] };
    const first = writeOrdinaryMetadata(o.root, "demo", tomb.h, metadata);
    expect(first.authority.h).toBe(tomb.h + 1);
    expect(withoutH(decodeManagedRecord(o.bytes()).authority)).toBe(withoutH(tomb));
    expect(decodeManagedRecord(o.bytes()).ordinary).toEqual(metadata);
    // Stale H and unchanged metadata never write; a secret never enters the record.
    const stable = o.bytes();
    expect(() => writeOrdinaryMetadata(o.root, "demo", tomb.h, { ...metadata, port: 9090 })).toThrow(/current revision/);
    expect(writeOrdinaryMetadata(o.root, "demo", tomb.h + 1, metadata).authority.h).toBe(tomb.h + 1);
    expect(() => writeOrdinaryMetadata(o.root, "demo", tomb.h + 1, { token: `revision-control-${"x".repeat(43)}` })).toThrow(/Invalid managed/);
    expect(o.bytes()).toBe(stable);
    const second = writeOrdinaryMetadata(o.root, "demo", tomb.h + 1, { ...metadata, current: 4 });
    expect(withoutH(second.authority)).toBe(withoutH(tomb));
    expect(second.authority.h).toBe(tomb.h + 2);
    // Neither an ordinary nor a legacy remover drops the tombstone.
    expect(() => removeLocalRecord(o.root, "demo")).toThrow(/cannot delete/);
    expect(readdirSync(o.leaf)).toContain("deployment.json");
  });
});
