import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  authorizeOmegaOperation,
  FileOmegaAuditLogStore,
  InMemoryOmegaAuditLogStore,
  makeEntry,
  type OmegaAccessPolicy,
  type OmegaAuditLogEntry,
  verifyOmegaAuditLogChain
} from "./index.js";

const policy: OmegaAccessPolicy = {
  roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
  defaultDecision: "deny"
};

function allow(principalId = "admin-1", action = "promote", resource = "release") {
  return authorizeOmegaOperation({ id: principalId, roles: ["admin"] }, { action, resource }, policy);
}
function deny(principalId = "viewer-1", action = "promote", resource = "release") {
  return authorizeOmegaOperation({ id: principalId, roles: ["viewer"] }, { action, resource }, policy);
}

describe("OmegaAuditLogStore", () => {
  it("rejects a recordedAt that is not an ISO 8601 time and stores a valid one exactly as given", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    await expect(store.record(allow(), { recordedAt: "yesterday" })).rejects.toThrow(TypeError);
    await expect(store.record(allow(), { recordedAt: "2026-13-45T00:00:00Z" })).rejects.toThrow(/recordedAt/);
    await expect(store.record(allow(), { recordedAt: "Sep 25 2026" })).rejects.toThrow(/ISO 8601/);
    expect(await store.list()).toEqual([]);
    const offset = await store.record(allow(), { recordedAt: "2026-09-25T10:00:00+02:00" });
    expect(offset.recordedAt).toBe("2026-09-25T10:00:00+02:00");
    // 08:00Z (offset entry) is earlier than 09:00Z, so list() orders by instant, not by text.
    const later = await store.record(allow(), { recordedAt: "2026-09-25T09:00:00.000Z" });
    expect((await store.list()).map((e) => e.entryId)).toEqual([later.entryId, offset.entryId]);
    expect(() => makeEntry(allow(), 0, { recordedAt: "not a time" })).toThrow(TypeError);
  });

  it("records allow and deny decisions and returns them most-recent first; get resolves by entryId", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    const first = await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    const second = await store.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });

    const all = await store.list();
    expect(all.map((e) => e.entryId)).toEqual([second.entryId, first.entryId]); // most-recent first
    expect(all[0].authorization.decision).toBe("deny");
    expect((await store.get(first.entryId))?.authorization.decision).toBe("allow");
    expect(await store.get("nope")).toBeUndefined();
  });

  it("is append-only: identical decisions at different times are distinct entries (no fingerprint dedup)", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    const a = await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    const b = await store.record(allow(), { recordedAt: "2026-06-02T00:00:02.000Z" });
    expect(a.entryId).not.toBe(b.entryId);
    // same underlying decision fingerprint, two ledger entries
    expect(a.authorization.fingerprint).toBe(b.authorization.fingerprint);
    expect((await store.list()).length).toBe(2);
  });

  it("filters by decision and principalId, and caps with limit", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    await store.record(allow("admin-1"), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await store.record(deny("viewer-1"), { recordedAt: "2026-06-02T00:00:01.000Z" });
    await store.record(deny("viewer-2"), { recordedAt: "2026-06-02T00:00:02.000Z" });

    expect((await store.list({ decision: "deny" })).length).toBe(2);
    expect((await store.list({ principalId: "admin-1" })).length).toBe(1);
    expect((await store.list({ decision: "deny", limit: 1 })).length).toBe(1);
  });

  it("FileOmegaAuditLogStore persists across instances on the same path", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-"));
    const file = path.join(dir, "audit.json");
    const writer = new FileOmegaAuditLogStore(file);
    await writer.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await writer.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });

    const reader = new FileOmegaAuditLogStore(file);
    const reloaded = await reader.list();
    expect(reloaded.length).toBe(2);
    expect(reloaded.map((e) => e.authorization.decision)).toEqual(["deny", "allow"]); // recent first
    expect(reloaded[0].authorization.reasons.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Hash-chain (tamper-evident provenance ledger) tests
// ---------------------------------------------------------------------------

describe("verifyOmegaAuditLogChain", () => {
  it("empty chain is valid", () => {
    const result = verifyOmegaAuditLogChain([]);
    expect(result.ok).toBe(true);
    expect(result.length).toBe(0);
  });

  it("valid chain of one entry verifies ok", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    // list returns most-recent first; reverse to get append order for verify
    const entries = (await store.list()).slice().reverse();
    const result = verifyOmegaAuditLogChain(entries);
    expect(result.ok).toBe(true);
  });

  it("valid chain of multiple entries verifies ok", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await store.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });
    await store.record(allow("admin-2"), { recordedAt: "2026-06-02T00:00:02.000Z" });
    const entries = (await store.list()).slice().reverse();
    const result = verifyOmegaAuditLogChain(entries);
    expect(result.ok).toBe(true);
    expect(result.length).toBe(3);
  });

  it("entries have hash and previousHash fields set", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    const first = await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    const second = await store.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });
    expect(typeof first.hash).toBe("string");
    expect(first.hash.length).toBe(64); // sha256 hex
    expect(first.previousHash).toBeNull();
    expect(second.previousHash).toBe(first.hash);
    expect(typeof second.hash).toBe("string");
    expect(second.hash.length).toBe(64);
  });

  it("chain is deterministic: same inputs produce the same hashes", async () => {
    const storeA = new InMemoryOmegaAuditLogStore();
    const storeB = new InMemoryOmegaAuditLogStore();
    const opts = { recordedAt: "2026-06-02T00:00:00.000Z" };
    const authorization = allow("admin-1");

    const a1 = await storeA.record(authorization, opts);
    const b1 = await storeB.record(authorization, opts);
    // Same inputs → same hash (deterministic, stable-JSON)
    expect(a1.hash).toBe(b1.hash);
    expect(a1.previousHash).toBe(b1.previousHash);
  });

  it("tampering an entry's content breaks verification at that index", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await store.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });
    await store.record(allow("admin-2"), { recordedAt: "2026-06-02T00:00:02.000Z" });
    const entries = (await store.list()).slice().reverse(); // append order

    // Tamper the middle entry (index 1): change its recordedAt
    const tampered: OmegaAuditLogEntry[] = entries.map((entry, i) =>
      i === 1
        ? { ...entry, recordedAt: "2026-01-01T00:00:00.000Z" } // content changed, hash still old
        : entry
    );

    const result = verifyOmegaAuditLogChain(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.firstBreak.index).toBe(1);
      expect(result.firstBreak.reason).toBe("hash_mismatch");
    }
  });

  it("deleting an entry breaks the chain at the first entry after the gap", async () => {
    const store = new InMemoryOmegaAuditLogStore();
    await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await store.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });
    await store.record(allow("admin-2"), { recordedAt: "2026-06-02T00:00:02.000Z" });
    const entries = (await store.list()).slice().reverse(); // append order

    // Remove the middle entry (index 1): now entry[1] is the old index-2 entry
    // whose previousHash points to old entry[1]'s hash, not entry[0]'s hash.
    const withGap = [entries[0]!, entries[2]!];

    const result = verifyOmegaAuditLogChain(withGap);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.firstBreak.index).toBe(1);
      expect(result.firstBreak.reason).toBe("previous_hash_mismatch");
    }
  });

  it("FileOmegaAuditLogStore chain survives a reload and verifies ok", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-chain-"));
    const file = path.join(dir, "audit-chain.json");

    const writer = new FileOmegaAuditLogStore(file);
    await writer.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await writer.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });

    // Reload from file
    const reader = new FileOmegaAuditLogStore(file);
    const reloaded = (await reader.list()).slice().reverse(); // append order
    const result = verifyOmegaAuditLogChain(reloaded);
    expect(result.ok).toBe(true);
    expect(result.length).toBe(2);
  });

  it("legacy entries (missing hash) are detected as chain breaks", async () => {
    // Simulate a file written before hash-chain was added (no hash/previousHash fields).
    const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-legacy-"));
    const file = path.join(dir, "audit-legacy.json");
    const legacyPayload = JSON.stringify({
      version: 1,
      entries: [
        {
          entryId: "audit-000000000000-abc123",
          recordedAt: "2026-06-01T00:00:00.000Z",
          authorization: {
            principalId: "admin-1",
            roles: ["admin"],
            action: "promote",
            resource: "release",
            decision: "allow",
            matchedRole: "admin",
            matchedGrant: { resource: "*", actions: ["*"] },
            reasons: ["matched role admin"],
            fingerprint: "abc123abc123"
          }
          // NOTE: no hash or previousHash
        }
      ]
    });
    await writeFile(file, legacyPayload, "utf8");

    const store = new FileOmegaAuditLogStore(file);
    const entries = (await store.list()).slice().reverse();
    // The loaded entry has no hash — verifyOmegaAuditLogChain must report a break
    const result = verifyOmegaAuditLogChain(entries);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.firstBreak.index).toBe(0);
      expect(result.firstBreak.reason).toBe("hash_mismatch");
    }
  });

  it("makeEntry is deterministic given same inputs", () => {
    const auth = allow();
    const opts = { recordedAt: "2026-06-02T00:00:00.000Z" };
    const e1 = makeEntry(auth, 0, opts, null);
    const e2 = makeEntry(auth, 0, opts, null);
    expect(e1.hash).toBe(e2.hash);
    expect(e1.previousHash).toBe(e2.previousHash);
    expect(e1.entryId).toBe(e2.entryId);
  });
});

describe("keyed (HMAC) chain — insider tamper-evidence", () => {
  const KEY = Buffer.from("a".repeat(64), "hex"); // 32-byte writer-held secret

  it("an insider who forges an UNKEYED chain passes verification (the OLD weakness)", () => {
    // Attacker recomputes the public sha256 after flipping deny→allow, and relinks. Legacy chain accepts it.
    const genuine = [makeEntry(deny(), 0), makeEntry(allow(), 1, undefined, null)];
    // rebuild a self-consistent forged chain the attacker could produce with the PUBLIC algorithm
    const forged = [makeEntry(allow("viewer-1"), 0)]; // deny → allow, recomputed unkeyed
    expect(verifyOmegaAuditLogChain(forged).ok).toBe(true); // ← the vulnerability: unkeyed = forgeable
    void genuine;
  });

  it("the SAME forgery FAILS on a keyed chain — the attacker cannot compute a valid HMAC", () => {
    const e0 = makeEntry(deny(), 0, undefined, null, KEY);
    const e1 = makeEntry(allow(), 1, undefined, e0.hash!, KEY);
    // genuine keyed chain verifies WITH the key
    expect(verifyOmegaAuditLogChain([e0, e1], { key: KEY }).ok).toBe(true);

    // Attacker (no key) flips e1's decision + recomputes with the PUBLIC sha256 (best they can do):
    const forgedE1 = makeEntry(deny(), 1, undefined, e0.hash!); // unkeyed forge
    const v = verifyOmegaAuditLogChain([e0, forgedE1], { key: KEY });
    expect(v.ok).toBe(false); // ← FIXED: downgrade/forgery detected
  });

  it("rejects a keyed chain verified WITHOUT the key (unverifiable, not silent pass)", () => {
    const e0 = makeEntry(allow(), 0, undefined, null, KEY);
    expect(verifyOmegaAuditLogChain([e0]).ok).toBe(false); // no key → cannot trust → break
  });

  it("rejects a chain verified with the WRONG key", () => {
    const e0 = makeEntry(allow(), 0, undefined, null, KEY);
    const wrong = Buffer.from("b".repeat(64), "hex");
    expect(verifyOmegaAuditLogChain([e0], { key: wrong }).ok).toBe(false);
  });

  it("a genuine keyed chain from the store round-trips and verifies with the key", async () => {
    const store = new InMemoryOmegaAuditLogStore(KEY);
    await store.record(allow());
    await store.record(deny());
    const entries = (await store.list()).slice().reverse(); // list is recent-first; chain is append order
    expect(entries.every((e) => e.alg === "hmac-sha256")).toBe(true);
    expect(verifyOmegaAuditLogChain(entries, { key: KEY }).ok).toBe(true);
  });
});
