// R02 record codec: every authority field the reducer relies on survives disk exactly, nothing else is accepted.
// Deterministic fixtures and injected filesystem faults only.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as A from "./deployment-authority.js";
import { importLegacyRecord, nodeDurableIo, renewBarrier, transition, type DurableIo } from "./deployment-transition.js";
import { decodeManagedRecord, encodeManagedRecord, type LegacySource, type ManagedRecordFile } from "./local-record.js";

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
const SECRET = /revision-control-[A-Za-z0-9_-]{43}/;
function boot(p: A.Plan, id: string, incarnation = "i1"): A.Boot { return { plan: p, id, runtime: `runtime-${id.slice(0, 4)}`, incarnation }; }
function blank(): A.RecordState {
  return { h: 0, fence: 0, scope: "demo", phase: "none", mode: "managed", epoch: EPOCH, admission: { generation: 0, owner: null }, active: null, launch: null,
    request: null, requests: [], receipts: [], slots: [], purpose: null, history: [], usedKeys: [], legacy: null, seal: null, certificate: null, last: null };
}
/** Allocation provenance recorded before any store marker exists. */
const provenance = { kind: "allocation", epoch: EPOCH, origin: { allocation: EPOCH, before: "exclusive-negative", result: "original-create" }, marker: null };
function bootstrap(): A.RecordState {
  const r = blank(), q = plan(r, "q", 1, 4317);
  return { ...r, h: 3, fence: 2, phase: "candidate-reserved", launch: { plan: q, id: null, predecessor: null, ticket: "ticket-1" }, usedKeys: ["q"],
    history: [provenance, { kind: "bootstrap-ticket", ticket: "ticket-1", plan: q, expected: { generation: 0, owner: null } }] };
}
function normal(): A.RecordState {
  const r = blank(), p = boot(plan(r, "p", 1, 4317), P), q = plan(r, "q", 2, 4317);
  const previous: A.Request = { operation: "elect-p", expected: { generation: 8, owner: null }, target: p, ticket: null };
  return { ...r, h: 12, fence: 5, phase: "candidate-bound", admission: { generation: 9, owner: p }, active: p,
    launch: { plan: q, id: Q, predecessor: p, ticket: null }, receipts: [{ request: previous, phase: "active", generation: 9 }], requests: [previous],
    usedKeys: ["p", "q"], history: [provenance, { kind: "dead-attempt", disposition: "settled-no-commit", request: { ...previous, operation: "elect-x" } }] };
}
function sealed(): A.RecordState {
  const r = normal(), p = r.active!, request: A.Request = { operation: "elect-q", expected: r.admission, target: boot(r.launch!.plan, Q), ticket: null };
  const slots: A.Slot[] = [{ plan: p.plan, id: P, role: "original" }, { plan: r.launch!.plan, id: null, role: "blocker" }];
  const capture = { kind: "capture", purpose: "full", epoch: EPOCH, cursor: 3, launch: r.launch, request, inventory: null };
  const seal = { operation: "delete/nonce1/7", epoch: EPOCH, fence: 7, admission: r.admission, preimage: { kind: "present", inspect: "positive-original-incarnation" },
    disposition: { kind: "election-noncommit", absent: [request] }, requests: [request], closure: { kind: "cold-cut" }, discharge: { users: [] } };
  return { ...r, h: 15, fence: 7, phase: "retiring", purpose: "delete", active: null, launch: null, request: null, requests: [...r.requests, request], slots,
    history: [...r.history, { kind: "closed-ingress", issued: ["S1/n1", "S1/n2"], scope: "demo", epoch: EPOCH }, capture], seal };
}
function certified(): A.RecordState {
  const r = sealed(), certificate = { kind: "full", epoch: EPOCH, admission: r.admission, operation: r.seal!.operation, seal: r.seal, deletion: { result: "authoritative-not-found" } };
  return { ...r, h: 16, phase: "none", purpose: null, slots: [], seal: null, certificate,
    history: [...r.history, { kind: "retirement-complete", purpose: "delete", epoch: EPOCH, certificate }] };
}
const file = (authority: A.RecordState, ordinary: A.Fact | null = null): ManagedRecordFile => ({ schema: "omega-local-deployment/3", authority, ordinary });

describe("R02 managed recovery record", () => {
  it("Persist canonical retirement-only slots, exact predecessor/digest, host A, bootstrap-only ticket, H/E, immutable captured elections/settled dispositions, pre-marker allocation provenance and off-volume T-seal. Round-trip pre-/post-CAS fault cases; no raw credentials. Scope transcript is not a host authority.", () => {
    for (const [name, authority] of [["bootstrap", bootstrap()], ["normal", normal()], ["sealed", sealed()], ["certified", certified()]] as const) {
      const bytes = encodeManagedRecord(file(authority)), decoded = decodeManagedRecord(bytes);
      expect(decoded.authority, name).toEqual(authority);
      expect(encodeManagedRecord(decoded), name).toBe(bytes);
      expect(bytes, name).not.toMatch(SECRET);
      // On disk the same bytes are read back by the barrier and untouched by an unknown observation.
      const t = project();
      mkdirSync(t.leaf, { recursive: true });
      writeFileSync(t.file, bytes);
      expect(renewBarrier(t.root, "demo", authority), name).toMatchObject({ h: authority.h, fence: authority.fence, epoch: EPOCH });
      expect(transition(t.root, "demo", envelope(authority, "receipt-unknown")).status, name).toBe("UNCHANGED");
      expect(t.bytes(), name).toBe(bytes);
    }
    const b = decodeManagedRecord(encodeManagedRecord(file(bootstrap()))).authority;
    expect([b.launch?.ticket, b.launch?.predecessor, b.history[0]]).toEqual(["ticket-1", null, provenance]);
    const n = decodeManagedRecord(encodeManagedRecord(file(normal()))).authority;
    expect(n.launch?.predecessor).toEqual(normal().active);
    expect([n.launch?.plan.imageDigest, n.launch?.plan.credentialDigest, n.launch?.plan.credential]).toEqual(["a".repeat(64), "b".repeat(64), "credential-ref-q"]);
    const s = decodeManagedRecord(encodeManagedRecord(file(sealed()))).authority;
    expect([s.h, s.fence, s.epoch, s.seal]).toEqual([15, 7, EPOCH, sealed().seal]);
    expect(s.slots.map(x => [x.plan.key, x.id, x.role])).toEqual([["p", P, "original"], ["q", null, "blocker"]]);
    expect(s.history.filter(x => x.kind === "capture" || x.kind === "dead-attempt")).toEqual(sealed().history.filter(x => x.kind === "capture" || x.kind === "dead-attempt"));
    expect(decodeManagedRecord(encodeManagedRecord(file(certified()))).authority.certificate).toEqual(certified().certificate);

    // Canonical form only: slot order, key order, whitespace, extra/missing fields and secrets are all refused.
    const good = encodeManagedRecord(file(sealed())), parsed = JSON.parse(good) as { authority: Record<string, unknown> };
    expect(() => encodeManagedRecord(file({ ...sealed(), slots: [...sealed().slots].reverse() }))).toThrow(/Invalid managed/);
    expect(() => decodeManagedRecord(good.replace("\n", "\n "))).toThrow(/Non-canonical/);
    expect(() => decodeManagedRecord(`${JSON.stringify({ ordinary: null, ...JSON.parse(good) }, null, 2)}\n`)).toThrow(/Non-canonical/);
    // Supervision S/n is ingress evidence, never host authority: it has no place in the record.
    for (const extra of [{ scopeSerial: 12 }, { supervision: { scope: "S1", serial: 3 } }]) {
      expect(() => decodeManagedRecord(`${JSON.stringify({ ...parsed, authority: { ...parsed.authority, ...extra } }, null, 2)}\n`)).toThrow(/Invalid managed/);
    }
    expect(() => decodeManagedRecord(`${JSON.stringify({ ...parsed, supervision: { serial: 3 } }, null, 2)}\n`)).toThrow(/Invalid managed/);
    const { seal: _seal, ...missing } = parsed.authority;
    expect(() => decodeManagedRecord(`${JSON.stringify({ ...parsed, authority: missing }, null, 2)}\n`)).toThrow(/Invalid managed/);
    expect(() => decodeManagedRecord(good.replace('"kind": "capture"', '"__proto__": {"x":1}, "kind": "capture"'))).toThrow();
    const raw = `revision-control-${"Z".repeat(43)}`, n0 = normal();
    expect(() => encodeManagedRecord(file({ ...n0, launch: { ...n0.launch!, plan: { ...n0.launch!.plan, credential: raw } } }))).toThrow(/Invalid managed/);
    expect(() => encodeManagedRecord(file(n0, { note: `token ${raw}` }))).toThrow(/Invalid managed/);
    expect(() => encodeManagedRecord(file({ ...n0, receipts: [{ ...n0.receipts[0]!, generation: 11 }] }))).toThrow(/Invalid managed/);
    expect(() => decodeManagedRecord(JSON.stringify({ schema: "omega-local-deployment/1" }))).toThrow(/gated import/);

    // Pre-CAS cut: the prior bytes stand. Post-CAS cut: exactly the reducer's record is visible; neither forges progress.
    const reference = project(), refBytes = writeLegacy(reference.leaf, legacyRecord("with-id"));
    const input = (bytes: Uint8Array) => ({ sourceDigest: sha(bytes), epoch: EPOCH, pass: "p", evidence: (seed: A.RecordState, src: LegacySource) => legacyEvidence(seed, src) });
    const imported = importLegacyRecord(reference.root, "demo", input(refBytes)).record;
    const floor = envelope(imported, "legacy-import", legacyFinal(imported, 9, false)), stepped = transition(reference.root, "demo", floor).record;
    const expected = reference.bytes();
    for (const [cut, post] of [["rename", false], ["temp fsync", false], ["leaf fsync", true], ["ancestor fsync", true]] as const) {
      const t = project(), bytes = writeLegacy(t.leaf, legacyRecord("with-id"));
      importLegacyRecord(t.root, "demo", input(bytes));
      const before = t.bytes();
      let armed = false;
      const io: DurableIo = faulty((op, f) => {
        if (op === "open" && f.endsWith(".tmp")) armed = true;
        if (!armed) return false;
        return cut === "rename" ? op === "rename" : cut === "temp fsync" ? op === "fsync" && f.endsWith(".tmp") :
          cut === "leaf fsync" ? op === "fsync" && f === t.leaf : op === "fsync" && f === t.chain[0];
      });
      expect(() => transition(t.root, "demo", floor, io), cut).toThrow(/injected/);
      expect(t.temps(), cut).toEqual([]);
      if (!post) {
        expect(t.bytes(), cut).toBe(before);
        expect(transition(t.root, "demo", floor).status, cut).toBe("ACCEPT");
      } else {
        expect(decodeManagedRecord(t.bytes()).authority, cut).toEqual(stepped);
        // The earlier envelope is now stale; durability is re-established only by the barrier.
        expect(transition(t.root, "demo", floor).status, cut).toBe("REJECT");
        expect(renewBarrier(t.root, "demo", stepped).h, cut).toBe(stepped.h);
      }
      expect(t.bytes(), cut).toBe(expected);
    }
  });
});
