import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditChainAnchorPath,
  authorizeOmegaOperation,
  FileOmegaAuditLogStore,
  makeAuditChainAnchor,
  OMEGA_AUDIT_CHAIN_BREAK_NO_ENTRY,
  type OmegaAccessPolicy,
  type OmegaAuditLogEntry
} from "./index.js";

/**
 * GATE-CMP-001 — tail truncation.
 *
 * The hash chain already caught an EDITED field and a MIDDLE deletion. It could not catch the deletion
 * of the NEWEST entries: what is left links to itself perfectly, so the ledger verified `ok` with a
 * smaller length, and the next write re-linked onto the truncated tail. These tests drive the real
 * FileOmegaAuditLogStore over a real file and mutate that file exactly as an insider with fs-write
 * would, then ask the product's own verifier what it thinks.
 */

const KEY = Buffer.from("c0ffee".repeat(10) + "ab", "hex"); // 32-byte writer-held secret

const policy: OmegaAccessPolicy = {
  roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
  defaultDecision: "deny"
};

function allow(principalId = "admin-1", action = "promote") {
  return authorizeOmegaOperation({ id: principalId, roles: ["admin"] }, { action, resource: "release" }, policy);
}

async function newLedger(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-audit-anchor-"));
  return path.join(dir, "os-control-audit.json");
}

/** Record `count` entries through the product's own writer, exactly as the daemon does. */
async function seed(file: string, count: number): Promise<FileOmegaAuditLogStore> {
  const store = new FileOmegaAuditLogStore(file, KEY);
  for (let i = 0; i < count; i += 1) {
    await store.record(allow(`admin-${i}`), { recordedAt: `2026-09-11T00:00:0${i}.000Z` });
  }
  return store;
}

async function readEntries(file: string): Promise<OmegaAuditLogEntry[]> {
  const raw = JSON.parse(await readFile(file, "utf8")) as { entries: OmegaAuditLogEntry[] };
  return raw.entries;
}

async function writeEntries(file: string, entries: readonly OmegaAuditLogEntry[]): Promise<void> {
  await writeFile(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, "utf8");
}

describe("audit chain — the three mutations an insider can make to the ledger file", () => {
  it("EDIT one field is caught (hash_mismatch) — the chain already did this", async () => {
    const file = await newLedger();
    const store = await seed(file, 8);
    const entries = await readEntries(file);
    const edited = entries.map((entry, index) =>
      index === 3 ? { ...entry, authorization: { ...entry.authorization, decision: "deny" as const } } : entry
    );
    await writeEntries(file, edited);

    const result = await store.verifyChain();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.firstBreak.reason).toBe("hash_mismatch");
  });

  it("DELETE a MIDDLE entry is caught (previous_hash_mismatch) — the chain already did this", async () => {
    const file = await newLedger();
    const store = await seed(file, 8);
    const entries = await readEntries(file);
    await writeEntries(file, [...entries.slice(0, 3), ...entries.slice(4)]);

    const result = await store.verifyChain();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.firstBreak.reason).toBe("previous_hash_mismatch");
  });

  it("DELETE THE LAST ENTRIES is caught — the chain alone reported ok with a smaller length", async () => {
    const file = await newLedger();
    const store = await seed(file, 8);
    const entries = await readEntries(file);
    const survivingHead = entries[7]!;
    await writeEntries(file, entries.slice(0, 6)); // erase the two NEWEST entries

    const result = await store.verifyChain();
    expect(result.ok).toBe(false); // ← the defect: this was { ok: true, length: 6 }
    if (!result.ok) {
      expect(result.firstBreak.reason).toBe("length_anchor_mismatch");
      expect(result.firstBreak.index).toBe(6); // the first index that went missing
      expect(result.firstBreak.entryId).toBe(survivingHead.entryId); // names the entry that vanished
      expect(result.firstBreak.message).toContain("commits to 8");
    }
    expect(result.length).toBe(6);
  });

  it("RE-LINK: truncate, then let the daemon write again — the ledger is STILL reported broken", async () => {
    const file = await newLedger();
    await seed(file, 8);
    const entries = await readEntries(file);
    await writeEntries(file, entries.slice(0, 6));

    // A fresh writer on the same path is what a daemon does after the truncated file is picked up: it
    // loads 6, appends, and the chain links perfectly. This is the exact re-link the defect measured.
    const next = new FileOmegaAuditLogStore(file, KEY);
    await next.record(allow("admin-after-1"), { recordedAt: "2026-09-11T01:00:00.000Z" });
    await next.record(allow("admin-after-2"), { recordedAt: "2026-09-11T01:00:01.000Z" });

    const onDisk = await readEntries(file);
    expect(onDisk).toHaveLength(8); // same length as before the truncation, and internally consistent

    const result = await next.verifyChain();
    expect(result.ok).toBe(false); // ← the defect: this was { ok: true, length: 8 }
    if (!result.ok) {
      expect(result.firstBreak.reason).toBe("length_anchor_mismatch");
      // The ledger is back to the committed LENGTH, so only the committed HASH can catch it: this
      // assertion pins that the head comparison fired, not the cheaper length comparison.
      expect(result.firstBreak.message).toContain("not the anchored head");
      expect(result.firstBreak.index).toBe(7);
      expect(entries[7]!.entryId).toBe(result.firstBreak.entryId); // the erased head is named
    }

    // …and it stays broken however many further operations land: the writer refuses to re-bless it.
    for (let i = 0; i < 5; i += 1) await next.record(allow(`admin-more-${i}`));
    const later = await next.verifyChain();
    expect(later.ok).toBe(false);
  });

  it("DELETING the anchor sidecar is itself a break — anchored entries demand their anchor", async () => {
    const file = await newLedger();
    const store = await seed(file, 4);
    await rm(auditChainAnchorPath(file));

    const result = await store.verifyChain();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.firstBreak.reason).toBe("length_anchor_mismatch");
      expect(result.firstBreak.message).toContain("missing from disk");
    }
  });

  it("a FORGED anchor does not authenticate — the attacker cannot sign one", async () => {
    const file = await newLedger();
    const store = await seed(file, 8);
    const entries = await readEntries(file);
    // The attacker truncates and writes an anchor that matches, signed with a key they guessed.
    await writeEntries(file, entries.slice(0, 6));
    const forged = makeAuditChainAnchor(
      { length: 6, headHash: entries[5]!.hash ?? null, headEntryId: entries[5]!.entryId },
      Buffer.from("00".repeat(32), "hex")
    );
    await writeFile(auditChainAnchorPath(file), JSON.stringify(forged), "utf8");

    const result = await store.verifyChain();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.firstBreak.message).toContain("signature does not verify");
  });

  it("an untouched ledger verifies ok, and keeps verifying ok as it grows", async () => {
    const file = await newLedger();
    const store = await seed(file, 8);
    expect(await store.verifyChain()).toEqual({ ok: true, length: 8 });
    await store.record(allow("admin-9"));
    expect(await store.verifyChain()).toEqual({ ok: true, length: 9 });
    // A fresh reader on the same path (daemon restart) agrees.
    expect(await new FileOmegaAuditLogStore(file, KEY).verifyChain()).toEqual({ ok: true, length: 9 });
  });

  it("an anchor that LAGS the ledger by one entry (the crash window) is not a false break", async () => {
    const file = await newLedger();
    const store = await seed(file, 8);
    const entries = await readEntries(file);
    // Simulate a crash between the ledger fsync and the anchor fsync: the anchor still names entry 7 of 8.
    const lagging = makeAuditChainAnchor(
      { length: 7, headHash: entries[6]!.hash ?? null, headEntryId: entries[6]!.entryId },
      KEY
    );
    await writeFile(auditChainAnchorPath(file), JSON.stringify(lagging), "utf8");

    expect((await store.verifyChain()).ok).toBe(true);
  });

  it("a LEGACY ledger that never claimed an anchor still verifies ok (no retroactive break)", async () => {
    // An unkeyed store is how the ledger looked before the signing key existed: no marker, no anchor.
    const file = await newLedger();
    const legacy = new FileOmegaAuditLogStore(file);
    await legacy.record(allow(), { recordedAt: "2026-09-11T00:00:00.000Z" });
    await legacy.record(allow("admin-2"), { recordedAt: "2026-09-11T00:00:01.000Z" });

    expect(await legacy.verifyChain()).toEqual({ ok: true, length: 2 });
    expect(await new FileOmegaAuditLogStore(file).verifyChain()).toEqual({ ok: true, length: 2 });
  });

  it("a deliberate RE-ANCHOR is how a legitimate compaction is expressed", async () => {
    const file = await newLedger();
    const store = await seed(file, 8);
    const entries = await readEntries(file);
    // A compaction that dropped the oldest four entries WITHOUT re-anchoring is indistinguishable from
    // the attack, and is reported as one …
    const compacted = entries.slice(4);
    await writeEntries(file, compacted);
    expect((await store.verifyChain()).ok).toBe(false);

    // … and the operator's explicit re-anchor is what tells the verifier this height is intended.
    // (The compacted ledger's own linkage is re-established by the compactor; here we re-chain it.)
    await writeEntries(file, entries);
    await writeFile(
      auditChainAnchorPath(file),
      JSON.stringify(makeAuditChainAnchor({ length: 8, headHash: entries[7]!.hash ?? null, headEntryId: entries[7]!.entryId }, KEY)),
      "utf8"
    );
    expect((await store.verifyChain()).ok).toBe(true);
  });

  /**
   * GATE-CMP-017. A break is only worth detecting if it can REACH the operator who asked. Every
   * published consumer of this shape — the managed OpenAPI contract, the SDK validator, the console
   * parser — requires `entryId` to be a non-empty string, so emitting `""` turned the loudest tamper
   * there is into a schema-validation error at the client: silence, dressed as a client-side bug.
   *
   * The one trace that produced `""` is the maximal one: erase the WHOLE ledger and corrupt the anchor
   * beside it, so there is neither a tail entry nor a readable anchor left to name.
   */
  it("a break ALWAYS names something — erasing the whole ledger and corrupting its anchor still yields a serialisable entryId", async () => {
    const file = await newLedger();
    const store = await seed(file, 4);
    const anchor = JSON.parse(await readFile(auditChainAnchorPath(file), "utf8")) as Record<string, unknown>;

    await rm(file);
    await writeFile(auditChainAnchorPath(file), JSON.stringify({ ...anchor, length: 99 }), "utf8");

    const result = await store.verifyChain();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.firstBreak.reason).toBe("length_anchor_mismatch");
      // The actual assertion: non-empty, so the break survives serialisation to every published client.
      expect(result.firstBreak.entryId.length).toBeGreaterThan(0);
      expect(result.firstBreak.entryId).toBe(OMEGA_AUDIT_CHAIN_BREAK_NO_ENTRY);
      expect(result.firstBreak.message).toContain("did not authenticate");
    }
  });
});
