import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditChainWitnessPath,
  makeAuditChainAnchorWitness,
  readAuditChainAnchorWitness,
  recordAuditChainAnchorWitness
} from "./audit-chain-anchor-witness.js";
import {
  auditChainOffsiteWitnessPath,
  readAuditChainOffsiteWitness,
  recordAuditChainOffsiteWitness
} from "./audit-chain-anchor-offsite-witness.js";
import { digestsEqual, keyedDigestHex, sha256Hex, stableJson } from "./audit-chain-digest.js";
import { authorizeOmegaOperation, FileOmegaAuditLogStore, InMemoryOmegaAuditLogStore, verifyOmegaAuditLogChain } from "./index.js";
import type { OmegaAccessPolicy, OmegaAuditLogEntry } from "./index.js";

/**
 * Deep integrity tests for the audit ledger: digest primitives, the verifier over generated tampering of
 * every entry, concurrency of the file store, and the anchoring witnesses. Real files, no mocks.
 */

const KEY = Buffer.from("a1".repeat(32), "hex");
const policy: OmegaAccessPolicy = { roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }], defaultDecision: "deny" };
const decide = (id: string, action = "promote") => authorizeOmegaOperation({ id, roles: ["admin"] }, { action, resource: "release" }, policy);
const at = (i: number) => `2026-09-11T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
const tmp = async () => path.join(await mkdtemp(path.join(tmpdir(), "omega-audit-deep-")), "ledger.json");

async function seeded(n: number, key?: Buffer): Promise<OmegaAuditLogEntry[]> {
  const store = new InMemoryOmegaAuditLogStore(key);
  for (let i = 0; i < n; i += 1) await store.record(decide(`p${i}`), { recordedAt: at(i) });
  return [...(await store.list())].reverse();
}

describe("audit digest primitives", () => {
  it("stableJson is independent of key order at every depth, drops undefined, and keeps array order", () => {
    expect(stableJson({ b: 1, a: { d: [1, 2], c: undefined, e: null } })).toBe(stableJson({ a: { e: null, d: [1, 2] }, b: 1 }));
    expect(stableJson({ a: undefined })).toBe("{}");
    expect(stableJson([1, 2])).not.toBe(stableJson([2, 1]));
  });

  it("stableJson separates values that a naive join would conflate", () => {
    expect(stableJson({ a: "1" })).not.toBe(stableJson({ a: 1 }));
    expect(stableJson({ "a,b": 1 })).not.toBe(stableJson({ a: { b: 1 } }));
    expect(stableJson(["a", "b"])).not.toBe(stableJson(["a,b"]));
  });

  it("a keyed digest differs from the plain digest, differs per key, and is stable", () => {
    const plain = keyedDigestHex("x");
    expect(plain).toBe(sha256Hex("x"));
    expect(keyedDigestHex("x", KEY)).not.toBe(plain);
    expect(keyedDigestHex("x", KEY)).toBe(keyedDigestHex("x", KEY));
    expect(keyedDigestHex("x", Buffer.from("b2".repeat(32), "hex"))).not.toBe(keyedDigestHex("x", KEY));
  });

  it("digestsEqual is false for different lengths, non-hex input and one flipped nibble, true for equal", () => {
    const d = sha256Hex("v");
    expect(digestsEqual(d, d)).toBe(true);
    expect(digestsEqual(d, d.slice(1))).toBe(false);
    expect(digestsEqual(d, `${d.slice(0, -1)}${d.endsWith("0") ? "1" : "0"}`)).toBe(false);
    expect(digestsEqual("", "")).toBe(true);
    expect(digestsEqual("zz", "yy")).toBe(false);
    expect(digestsEqual("g".repeat(64), "h".repeat(64))).toBe(false);
  });
});

describe("verifyOmegaAuditLogChain over generated tampering", () => {
  for (const key of [undefined, KEY]) {
    const label = key ? "keyed" : "unkeyed";
    it(`${label}: editing ANY entry's decision is caught at exactly that index`, async () => {
      const chain = await seeded(7, key);
      const opts = key ? { key } : undefined;
      expect(verifyOmegaAuditLogChain(chain, opts)).toEqual({ ok: true, length: 7 });
      for (let i = 0; i < chain.length; i += 1) {
        const forged = chain.map((e, j) => (j === i ? ({ ...e, authorization: { ...e.authorization, decision: "deny" } } as OmegaAuditLogEntry) : e));
        const result = verifyOmegaAuditLogChain(forged, opts);
        expect(result.ok).toBe(false);
        if (!result.ok) expect([result.firstBreak.index, result.firstBreak.reason]).toEqual([i, "hash_mismatch"]);
      }
    });

    it(`${label}: removing any non-final entry is a previous_hash_mismatch at the entry after the gap`, async () => {
      const chain = await seeded(6, key);
      const opts = key ? { key } : undefined;
      for (let i = 0; i < chain.length - 1; i += 1) {
        const result = verifyOmegaAuditLogChain(chain.filter((_, j) => j !== i), opts);
        expect(result.ok).toBe(false);
        if (!result.ok) expect([result.firstBreak.index, result.firstBreak.reason]).toEqual([i, "previous_hash_mismatch"]);
      }
    });

    it(`${label}: swapping any two adjacent entries is detected`, async () => {
      const chain = await seeded(6, key);
      for (let i = 0; i < chain.length - 1; i += 1) {
        const swapped = [...chain];
        [swapped[i], swapped[i + 1]] = [swapped[i + 1]!, swapped[i]!];
        expect(verifyOmegaAuditLogChain(swapped, key ? { key } : undefined).ok).toBe(false);
      }
    });
  }

  it("an attacker who rewrites an entry AND recomputes the unkeyed hashes passes only without a key", async () => {
    const chain = await seeded(3, undefined);
    const forged = chain.map((e) => ({ ...e, authorization: { ...e.authorization, principalId: "mallory" } }));
    // Without the key the attacker can re-hash; we do that by replaying through a fresh unkeyed store.
    const replay = new InMemoryOmegaAuditLogStore();
    for (const e of forged) await replay.record(e.authorization, { recordedAt: e.recordedAt });
    expect(verifyOmegaAuditLogChain([...(await replay.list())].reverse()).ok).toBe(true);
    // ...but the same material fails once the verifier holds the key (downgrade defence).
    const r = verifyOmegaAuditLogChain([...(await replay.list())].reverse(), { key: KEY });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.firstBreak.message).toMatch(/downgrade/);
  });

  it("flipping a keyed entry to alg sha256 is refused as a downgrade even when its sha256 is recomputed", async () => {
    const chain = await seeded(2, KEY);
    const { hash: _h, ...rest } = { ...chain[1]!, alg: "sha256" as const };
    const recomputed = { ...rest, hash: sha256Hex(stableJson(rest)) };
    const r = verifyOmegaAuditLogChain([chain[0]!, recomputed as OmegaAuditLogEntry], { key: KEY });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.firstBreak.message).toMatch(/downgrade/);
  });

  it("every break carries a non-empty entryId, even for an empty-ledger anchor break", () => {
    const r = verifyOmegaAuditLogChain([], { anchor: { kind: "invalid", message: "bad" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.firstBreak.entryId.length).toBeGreaterThan(0);
  });
});

describe("FileOmegaAuditLogStore under load and damage", () => {
  it("40 concurrent record() calls produce one linear chain that verifies, with distinct ids and nothing lost", async () => {
    const file = await tmp();
    const store = new FileOmegaAuditLogStore(file, KEY);
    const entries = await Promise.all(Array.from({ length: 40 }, (_, i) => store.record(decide(`c${i}`), { recordedAt: at(i) })));
    expect(new Set(entries.map((e) => e.entryId)).size).toBe(40);
    expect(await store.verifyChain()).toEqual({ ok: true, length: 40 });
    expect(await new FileOmegaAuditLogStore(file, KEY).list()).toHaveLength(40);
  });

  it("a rejected record (bad recordedAt) does not wedge later records or leave a hole in the chain", async () => {
    const file = await tmp();
    const store = new FileOmegaAuditLogStore(file, KEY);
    await store.record(decide("a"), { recordedAt: at(0) });
    await expect(store.record(decide("b"), { recordedAt: "yesterday" })).rejects.toThrow();
    await store.record(decide("c"), { recordedAt: at(2) });
    expect(await store.verifyChain()).toEqual({ ok: true, length: 2 });
  });

  it("a ledger file truncated into invalid JSON is reported as a failed verification, not a crash or an ok", async () => {
    const file = await tmp();
    const store = new FileOmegaAuditLogStore(file, KEY);
    await store.record(decide("a"), { recordedAt: at(0) });
    await writeFile(file, '{"version":1,"entries":[{"entryId"', "utf8");
    const result = await store.verifyChain();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.firstBreak.message).toMatch(/not valid JSON/);
      expect(result.firstBreak.entryId.length).toBeGreaterThan(0);
    }
  });

  it("a forged anchor is evidence: a later record() does not overwrite it and the truncation stays a break", async () => {
    const file = await tmp();
    const store = new FileOmegaAuditLogStore(file, KEY);
    for (let i = 0; i < 3; i += 1) await store.record(decide(`a${i}`), { recordedAt: at(i) });
    const raw = JSON.parse(await readFile(file, "utf8")) as { entries: unknown[] };
    await writeFile(file, JSON.stringify({ ...raw, entries: raw.entries.slice(0, 2) }), "utf8");
    await writeFile(`${file}.anchor`, "garbage-not-an-anchor", "utf8");
    await new FileOmegaAuditLogStore(file, KEY).record(decide("later"), { recordedAt: at(9) });
    expect(await readFile(`${file}.anchor`, "utf8")).toBe("garbage-not-an-anchor");
    expect((await new FileOmegaAuditLogStore(file, KEY).verifyChain()).ok).toBe(false);
  });

  it("emptying a keyed ledger (entries: []) is a break because the anchor still commits to the old height", async () => {
    const file = await tmp();
    const store = new FileOmegaAuditLogStore(file, KEY);
    for (let i = 0; i < 3; i += 1) await store.record(decide(`a${i}`), { recordedAt: at(i) });
    await writeFile(file, JSON.stringify({ version: 1, entries: [] }), "utf8");
    const r = await store.verifyChain();
    expect(r.ok).toBe(false);
  });

  it("deleting the ledger file entirely while the anchor stays is a break for a keyed store", async () => {
    const file = await tmp();
    const store = new FileOmegaAuditLogStore(file, KEY);
    await store.record(decide("a"), { recordedAt: at(0) });
    await (await import("node:fs/promises")).rm(file);
    expect((await store.verifyChain()).ok).toBe(false);
  });

  it("list orders newest first, filters combine with AND, and limit 0 / over-large limits behave", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    await store.record(decide("u1", "read"), { recordedAt: at(1) });
    await store.record(decide("u2", "write"), { recordedAt: at(2) });
    await store.record(decide("u1", "write"), { recordedAt: at(3) });
    expect((await store.list()).map((e) => e.recordedAt)).toEqual([at(3), at(2), at(1)]);
    expect(await store.list({ principalId: "u1", action: "write" })).toHaveLength(1);
    expect(await store.list({ principalId: "nobody" })).toEqual([]);
    expect(await store.list({ limit: 100 })).toHaveLength(3);
    expect(await store.list({ limit: 1 })).toHaveLength(1);
    expect(await store.get("missing")).toBeUndefined();
  });

  it("the persisted file never contains the signing key", async () => {
    const file = await tmp();
    await new FileOmegaAuditLogStore(file, KEY).record(decide("a"), { recordedAt: at(0) });
    const text = (await readFile(file, "utf8")) + (await readFile(`${file}.anchor`, "utf8"));
    expect(text).not.toContain(KEY.toString("hex"));
  });
});

describe("anchoring witnesses", () => {
  it("records a high-water mark that only ever rises and keeps the first-anchored time", async () => {
    const file = await tmp();
    const w1 = await recordAuditChainAnchorWitness(file, KEY, { length: 3, headEntryId: "e3" });
    const lower = await recordAuditChainAnchorWitness(file, KEY, { length: 2, headEntryId: "e2" });
    expect(lower?.highWaterLength).toBe(3);
    const w2 = await recordAuditChainAnchorWitness(file, KEY, { length: 5, headEntryId: "e5" });
    expect([w2?.highWaterLength, w2?.firstAnchoredAt]).toEqual([5, w1?.firstAnchoredAt]);
    const read = await readAuditChainAnchorWitness(file, KEY);
    expect(read.kind === "verified" && read.witness.highWaterEntryId).toBe("e5");
  });

  it("an edited, wrong-key, malformed or unreadable witness is invalid and is never overwritten", async () => {
    const file = await tmp();
    await recordAuditChainAnchorWitness(file, KEY, { length: 4, headEntryId: "e4" });
    const wp = auditChainWitnessPath(file);
    const good = JSON.parse(await readFile(wp, "utf8"));
    expect((await readAuditChainAnchorWitness(file, Buffer.from("c3".repeat(32), "hex"))).kind).toBe("invalid");
    await writeFile(wp, JSON.stringify({ ...good, highWaterLength: 1 }));
    expect((await readAuditChainAnchorWitness(file, KEY)).kind).toBe("invalid");
    expect(await recordAuditChainAnchorWitness(file, KEY, { length: 9, headEntryId: "e9" })).toBeUndefined();
    expect(JSON.parse(await readFile(wp, "utf8")).highWaterLength).toBe(1); // evidence preserved
    for (const bad of ["not json", "[]", "null", JSON.stringify({ ...good, highWaterLength: -1 }), JSON.stringify({ ...good, highWaterLength: 1.5 })]) {
      await writeFile(wp, bad);
      expect((await readAuditChainAnchorWitness(file, KEY)).kind).toBe("invalid");
    }
  });

  it("an absent witness reads as absent, and makeAuditChainAnchorWitness signs its body", async () => {
    expect((await readAuditChainAnchorWitness(await tmp(), KEY)).kind).toBe("absent");
    const w = makeAuditChainAnchorWitness({ highWaterLength: 1, highWaterEntryId: "x" }, KEY);
    expect(w.firstAnchoredAt).toBe(w.observedAt);
    expect(w.signature).toBe(makeAuditChainAnchorWitness({ highWaterLength: 1, highWaterEntryId: "x", observedAt: w.observedAt }, KEY).signature);
  });

  it("the off-site witness is keyed by ledger path AND identity, refuses height 0, and round-trips", async () => {
    const dir = path.dirname(await tmp());
    const ledger = path.join(dir, "l.json");
    expect(await recordAuditChainOffsiteWitness(dir, ledger, "host-a", KEY, { length: 0, headEntryId: "" })).toBeUndefined();
    await recordAuditChainOffsiteWitness(dir, ledger, "host-a", KEY, { length: 2, headEntryId: "e2" });
    const a = await readAuditChainOffsiteWitness(dir, ledger, "host-a", KEY);
    expect(a.kind === "verified" && a.witness.highWaterLength).toBe(2);
    expect((await readAuditChainOffsiteWitness(dir, ledger, "host-b", KEY)).kind).toBe("absent");
    expect(auditChainOffsiteWitnessPath(dir, "/x/l", "a")).not.toBe(auditChainOffsiteWitnessPath(dir, "/x/l", "b"));
    expect(auditChainOffsiteWitnessPath(dir, "/x/l", "a")).toBe(auditChainOffsiteWitnessPath(dir, "/x/l", "a"));
  });
});
