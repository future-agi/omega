// R02 durability barrier and crash cuts. A fault-injecting synchronous fs seam over real temp directories;
// this is injected-fault evidence, not physical power-loss qualification.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as A from "./deployment-authority.js";
import { createManagedRecord, installCredential, nodeDurableIo, renewBarrier, withDurableBarrier, type DurableIo } from "./deployment-transition.js";
import { decodeManagedRecord, withLocalLifecycle, type LegacySource } from "./local-record.js";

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

const SECRET_A = `revision-control-${"A".repeat(43)}`, SECRET_B = `revision-control-${"B".repeat(43)}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const mode = (file: string) => statSync(file).mode & 0o777;

describe("R02 record durability", () => {
  it("Fresh hierarchy: each parent fsync failure blocks create/start, even when operation lock created it first", async () => {
    for (const parent of [0, 1, 2, 3]) {
      // Fresh: the create itself makes each directory, and every parent fsync must succeed.
      const fresh = project();
      expect(() => createManagedRecord(fresh.root, "demo", EPOCH, faulty((op, f) => op === "fsync" && f === fresh.chain[parent]))).toThrow(/injected/);
      expect(nodeDurableIo.read(fresh.file), `fresh parent ${parent}`).toBeUndefined();
      // The operation lock already created the whole hierarchy: existence is not durability, so the same failure still blocks.
      const locked = project();
      await withLocalLifecycle(locked.root, "demo", "deploy", async () => {
        expect(readdirSync(locked.leaf)).toContain("lifecycle-lock.json");
        expect(() => createManagedRecord(locked.root, "demo", EPOCH, faulty((op, f) => op === "fsync" && f === locked.chain[parent]))).toThrow(/injected/);
        expect(nodeDurableIo.read(locked.file), `locked parent ${parent}`).toBeUndefined();
        // A later start renews the full chain: the same failing parent blocks it every time.
        const created = createManagedRecord(locked.root, "demo", EPOCH);
        let started = 0;
        await expect(withDurableBarrier(locked.root, "demo", created.authority, async () => { started += 1; },
          faulty((op, f) => op === "fsync" && f === locked.chain[parent]))).rejects.toThrow(/injected/);
        expect(started).toBe(0);
        await withDurableBarrier(locked.root, "demo", created.authority, async b => { started += 1; expect(b.synced).toEqual(["current-file", "leaf", "all-ancestors"]); });
        expect(started).toBe(1);
      });
    }
    // Every directory and the canonical root are fsynced on create, in order, after each mkdir.
    const t = project(), log: string[] = [];
    createManagedRecord(t.root, "demo", EPOCH, faulty(() => false, 0, log));
    const syncs = log.filter(l => l.startsWith("fsync:") && !l.endsWith(".tmp")).map(l => l.slice(6));
    for (const directory of t.chain) expect(syncs).toContain(directory);
    expect(log.indexOf(`fsync:${t.chain[0]}`)).toBeGreaterThan(log.indexOf(`mkdir:${t.chain[1]}`));
  });

  it("Visible rename plus repeated failed barrier never starts; successful renewal preserves bytes/H", async () => {
    const t = project();
    let armed = false;
    const leafAfterRename: DurableIo = faulty((op, f) => { if (op === "rename") armed = true; return armed && op === "fsync" && f === t.leaf; });
    expect(() => createManagedRecord(t.root, "demo", EPOCH, leafAfterRename)).toThrow(/injected/);
    // The renamed record is visible but its durability is unproven.
    const visible = t.bytes(), a = decodeManagedRecord(visible).authority;
    expect(a.h).toBe(0);
    expect(() => createManagedRecord(t.root, "demo", EPOCH)).toThrow(/already exists/);
    let started = 0;
    for (const failing of [t.file, t.leaf, t.leaf, t.chain[0]!]) {
      await expect(withDurableBarrier(t.root, "demo", a, async () => { started += 1; }, faulty((op, f) => op === "fsync" && f === failing, Infinity)))
        .rejects.toThrow(/injected/);
    }
    expect(started).toBe(0);
    expect(() => renewBarrier(t.root, "demo", { ...a, h: a.h + 1 })).toThrow(/Stale/);
    expect(() => renewBarrier(t.root, "demo", { ...a, fence: a.fence + 1 })).toThrow(/Stale/);
    expect(() => renewBarrier(t.root, "demo", { ...a, scope: "other" })).toThrow(/Stale/);
    const log: string[] = [];
    const barrier = renewBarrier(t.root, "demo", a, faulty(() => false, 0, log));
    expect(barrier).toEqual({ h: 0, fence: 0, scope: "demo", epoch: EPOCH, synced: ["current-file", "leaf", "all-ancestors"] });
    expect(log.filter(l => l.startsWith("fsync:")).map(l => l.slice(6))).toEqual(expect.arrayContaining([t.file, ...t.chain]));
    expect(log.some(l => l.startsWith("rename:") || l.startsWith("write:"))).toBe(false);
    expect(t.bytes()).toBe(visible);
    expect(decodeManagedRecord(t.bytes()).authority.h).toBe(0);
    await withDurableBarrier(t.root, "demo", a, async () => { started += 1; });
    expect(started).toBe(1);
    expect(t.bytes()).toBe(visible);
  });

  it("Record-file sync, unique temp/rename failure and atomic complete credential installation crash cuts", () => {
    // Record: every cut before the rename leaves no record and no temp; the file is fsynced before it can become visible.
    for (const [cut, match] of [["partial temp write", (op: Op) => op === "write"], ["record-file fsync", (op: Op, f: string) => op === "fsync" && f.endsWith(".tmp")],
      ["rename", (op: Op) => op === "rename"]] as const) {
      const t = project(), log: string[] = [];
      expect(() => createManagedRecord(t.root, "demo", EPOCH, faulty(match, 1, log)), cut).toThrow(/injected/);
      expect(nodeDurableIo.read(t.file), cut).toBeUndefined();
      expect(t.temps(), cut).toEqual([]);
    }
    const t = project(), log: string[] = [];
    createManagedRecord(t.root, "demo", EPOCH, faulty(() => false, 0, log));
    const temp = log.find(l => l.startsWith("open:") && l.endsWith(".tmp"))!.slice(5);
    expect(path.dirname(temp)).toBe(t.leaf);
    expect(log.indexOf(`fsync:${temp}`)).toBeGreaterThan(log.indexOf(`write:${temp}`));
    expect(log.indexOf(`rename:${t.file}`)).toBeGreaterThan(log.indexOf(`fsync:${temp}`));
    expect(log.lastIndexOf(`fsync:${t.leaf}`)).toBeGreaterThan(log.indexOf(`rename:${t.file}`));
    expect(mode(t.file)).toBe(0o600);
    // Temps are exclusive and unique per write.
    const other = project(), otherLog: string[] = [];
    createManagedRecord(other.root, "demo", EPOCH, faulty(() => false, 0, otherLog));
    expect(path.basename(otherLog.find(l => l.startsWith("open:") && l.endsWith(".tmp"))!)).not.toBe(path.basename(temp));
    const opens: string[] = [];
    const spy: DurableIo = { ...nodeDurableIo, open: (f, flags, m) => { opens.push(`${flags}:${m ?? ""}:${path.basename(f)}`); return nodeDurableIo.open(f, flags, m); } };
    installCredential(other.root, "demo", "control-1", SECRET_A, spy);
    expect(opens.filter(o => o.startsWith("wx:"))).toEqual([expect.stringMatching(/^wx:384:\.credential-control-1\.\d+\.[0-9a-f-]{36}\.tmp$/)]);

    // Credential: complete temp + fsync, atomic no-replace link, then directory durability.
    for (const [cut, match] of [["partial credential temp", (op: Op) => op === "write"], ["credential fsync", (op: Op, f: string) => op === "fsync" && f.endsWith(".tmp")],
      ["link", (op: Op) => op === "link"]] as const) {
      const c = project(), final = path.join(c.leaf, "credential-control-1");
      let error: unknown;
      try { installCredential(c.root, "demo", "control-1", SECRET_A, faulty(match)); } catch (e) { error = e; }
      expect(String(error), cut).toMatch(/injected/);
      expect(String(error), cut).not.toContain(SECRET_A);
      expect(nodeDurableIo.read(final), cut).toBeUndefined();
      expect(c.temps(), cut).toEqual([]);
    }
    // Crash after final installation, before directory durability: retry adopts the complete final, never overwrites it.
    const c = project(), final = path.join(c.leaf, "credential-control-1");
    let armed = false;
    expect(() => installCredential(c.root, "demo", "control-1", SECRET_A,
      faulty((op, f) => { if (op === "link") armed = true; return armed && op === "fsync" && f === c.leaf; }))).toThrow(/injected/);
    expect(readFileSync(final, "utf8")).toBe(SECRET_A);
    expect(mode(final)).toBe(0o600);
    expect(installCredential(c.root, "demo", "control-1", SECRET_B)).toEqual({ reference: "control-1", digest: sha(SECRET_A) });
    expect(readFileSync(final, "utf8")).toBe(SECRET_A);
    expect(c.temps()).toEqual([]);
    // An incomplete final (not produced by this protocol) is refused, never repaired or replaced.
    const torn = project(), tornFinal = path.join(torn.leaf, "credential-control-1");
    mkdirSync(torn.leaf, { recursive: true });
    writeFileSync(tornFinal, SECRET_A.slice(0, 20));
    let refusal: unknown;
    try { installCredential(torn.root, "demo", "control-1", SECRET_B); } catch (e) { refusal = e; }
    expect(String(refusal)).toMatch(/never overwritten/);
    expect(String(refusal)).not.toMatch(/revision-control-/);
    expect(readFileSync(tornFinal, "utf8")).toBe(SECRET_A.slice(0, 20));
    for (const [reference, credential] of [["../escape", SECRET_A], ["control-1", "not-a-credential"]]) {
      expect(() => installCredential(torn.root, "demo", reference, credential)).toThrow();
    }
  });
});
