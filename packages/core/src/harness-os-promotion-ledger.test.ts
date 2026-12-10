// Promotion ledger hash chain (Phase 2E.2/2E.4) - evidence-grade tamper detection.
//
// These tests EXECUTE the real ledger against real temp files: real JSONL
// appends, real reloads across "restarts" (new ledger on the same path), and
// real on-disk edits for the tamper cases. Nothing on the path under test is
// mocked.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { createPromotionDecision, type PromotionDecision } from "./harness-os-contracts.js";
import {
  PROMOTION_LEDGER_GENESIS_HASH,
  createPromotionLedger,
  verifyPromotionChain,
  type PromotionLedgerEntry
} from "./harness-os/runtime/promotion-ledger.js";
import { createPromotionLedgerSqliteStore } from "./harness-os/runtime/promotion-ledger-sqlite-store.js";

// --- fixtures --------------------------------------------------------------

const require = createRequire(import.meta.url);

interface TestSqliteDatabase {
  prepare(sql: string): { get(): unknown; run(...params: unknown[]): unknown };
  close(): void;
}

interface TestSqliteModule {
  readonly DatabaseSync: new (databasePath: string) => TestSqliteDatabase;
}

function ledgerFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-promotion-ledger-")), "promotion", "decisions.jsonl");
}

function ledgerDb(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-promotion-ledger-")), "promotion", "decisions.sqlite");
}

/** Deterministic injected clock: strictly increasing ISO timestamps. */
function fakeClock(): () => string {
  let tick = 0;
  return () => new Date(1_700_000_000_000 + (tick += 1000)).toISOString();
}

/** A refusal decision - refusals are first-class chain entries. */
function refusal(n: number): PromotionDecision {
  return createPromotionDecision({
    decision: "reject",
    subject: { kind: "tool", id: `tool-${n}` },
    reason: `refused-${n}: evidence insufficient`
  });
}

function readLines(filePath: string): string[] {
  return readFileSync(filePath, "utf8").split("\n").filter((line) => line.trim().length > 0);
}

function sqliteCount(databasePath: string, table: string): number {
  const { DatabaseSync } = require("node:sqlite") as TestSqliteModule;
  const db = new DatabaseSync(databasePath);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { readonly n: number };
    return row.n;
  } finally {
    db.close();
  }
}

// --- tests -----------------------------------------------------------------

describe("promotion ledger hash chain (Phase 2E.2/2E.4)", () => {
  it("(a) records N decisions into a valid chain with monotonic seq from genesis", () => {
    const filePath = ledgerFile();
    const ledger = createPromotionLedger(fakeClock(), { filePath });
    for (let n = 0; n < 5; n += 1) {
      const decision = refusal(n);
      expect(ledger.record(decision)).toBe(decision); // record() return shape unchanged
    }
    expect(ledger.size()).toBe(5);

    const entries = ledger.list();
    expect(entries[0]?.prevHash).toBe(PROMOTION_LEDGER_GENESIS_HASH);
    entries.forEach((entry, index) => {
      expect(entry.v).toBe(2);
      expect(entry.seq).toBe(index); // monotonic, contiguous
      expect(typeof entry.hash).toBe("string");
      if (index > 0) {
        expect(entry.prevHash).toBe(entries[index - 1]?.hash); // real linkage
      }
    });

    const verification = ledger.verifyChain();
    expect(verification).toEqual({ valid: true, checkedEntries: 5, legacyPrefix: 0 });
  });

  it("(b) restart on the same file continues the chain across the boundary", () => {
    const filePath = ledgerFile();
    const first = createPromotionLedger(fakeClock(), { filePath });
    first.record(refusal(0));
    first.record(refusal(1));

    // "Restart": a brand-new ledger rehydrated from the same file.
    const second = createPromotionLedger(fakeClock(), { filePath });
    expect(second.size()).toBe(2);
    second.record(refusal(2));
    second.record(refusal(3));

    const entries = second.list();
    expect(entries.map((entry) => entry.seq)).toEqual([0, 1, 2, 3]);
    expect(entries[2]?.prevHash).toBe(entries[1]?.hash); // links across the restart boundary
    expect(second.verifyChain()).toEqual({ valid: true, checkedEntries: 4, legacyPrefix: 0 });

    // A third, read-only boot verifies the whole span too.
    const third = createPromotionLedger(fakeClock(), { filePath });
    expect(third.verifyChain()).toEqual({ valid: true, checkedEntries: 4, legacyPrefix: 0 });
  });

  it("(b2) restart on the same SQLite ledger continues the chain with no JSONL sidecar", () => {
    const databasePath = ledgerDb();
    const jsonlPath = join(dirname(databasePath), "decisions.jsonl");

    const first = createPromotionLedger(fakeClock(), {
      entryStore: createPromotionLedgerSqliteStore({ databasePath })
    });
    first.record(refusal(0));
    first.record(refusal(1));
    first.close?.();

    expect(existsSync(databasePath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(sqliteCount(databasePath, "omega_promotion_ledger_entries")).toBe(2);

    const second = createPromotionLedger(fakeClock(), {
      entryStore: createPromotionLedgerSqliteStore({ databasePath })
    });
    expect(second.size()).toBe(2);
    second.record(refusal(2));
    const entries = second.list();
    expect(entries.map((entry) => entry.seq)).toEqual([0, 1, 2]);
    expect(entries[2]?.prevHash).toBe(entries[1]?.hash);
    expect(second.verifyChain()).toEqual({ valid: true, checkedEntries: 3, legacyPrefix: 0 });
    second.close?.();

    const third = createPromotionLedger(fakeClock(), {
      entryStore: createPromotionLedgerSqliteStore({ databasePath })
    });
    expect(third.verifyChain()).toEqual({ valid: true, checkedEntries: 3, legacyPrefix: 0 });
    expect(sqliteCount(databasePath, "omega_promotion_ledger_entries")).toBe(3);
    expect(existsSync(jsonlPath)).toBe(false);
    third.close?.();
  });

  it("(c) tampering with one line's decision on disk is detected at the right seq", () => {
    const filePath = ledgerFile();
    const ledger = createPromotionLedger(fakeClock(), { filePath });
    for (let n = 0; n < 4; n += 1) {
      ledger.record(refusal(n));
    }

    // Edit seq=1's decision on disk: flip the refusal reason (hash NOT recomputed).
    const lines = readLines(filePath);
    const tampered = JSON.parse(lines[1] ?? "") as { decision: { reason: string } };
    tampered.decision.reason = "totally legitimate promotion, nothing to see";
    lines[1] = JSON.stringify(tampered);
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    const reloaded = createPromotionLedger(fakeClock(), { filePath });
    expect(reloaded.size()).toBe(4); // entries still load...
    const verification = reloaded.verifyChain();
    expect(verification.valid).toBe(false); // ...but the chain refuses them as evidence
    expect(verification.brokenAtSeq).toBe(1);
    expect(verification.reason).toBe("content_hash_mismatch");
    expect(verification.checkedEntries).toBe(1); // seq 0 verified before the break
  });

  it("(c2) deleting an interior line is detected as a non-contiguous seq", () => {
    const filePath = ledgerFile();
    const ledger = createPromotionLedger(fakeClock(), { filePath });
    for (let n = 0; n < 4; n += 1) {
      ledger.record(refusal(n));
    }
    const lines = readLines(filePath);
    lines.splice(2, 1); // excise seq=2
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    const verification = createPromotionLedger(fakeClock(), { filePath }).verifyChain();
    expect(verification.valid).toBe(false);
    expect(verification.brokenAtSeq).toBe(3);
    expect(verification.reason).toBe("non_contiguous_seq");
  });

  it("(d) legacy v1 lines reload as an honest prefix and new entries chain from genesis", () => {
    const filePath = ledgerFile();
    // Seed a pre-chain file by hand: v1 entries have only { decision, recordedAt }.
    const legacyLines = [0, 1].map((n) =>
      JSON.stringify({ decision: refusal(n), recordedAt: new Date(1_600_000_000_000 + n).toISOString() })
    );
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${legacyLines.join("\n")}\n`, "utf8");

    const ledger = createPromotionLedger(fakeClock(), { filePath });
    expect(ledger.size()).toBe(2); // legacy entries accepted, never dropped
    const legacyEntries = ledger.list();
    expect(legacyEntries.every((entry) => entry.hash === undefined)).toBe(true); // never fabricated

    ledger.record(refusal(2));
    ledger.record(refusal(3));
    const entries = ledger.list();
    expect(entries[2]?.seq).toBe(0); // chain starts fresh after the prefix
    expect(entries[2]?.prevHash).toBe(PROMOTION_LEDGER_GENESIS_HASH);
    expect(entries[3]?.prevHash).toBe(entries[2]?.hash);

    const verification = ledger.verifyChain();
    expect(verification).toEqual({ valid: true, checkedEntries: 2, legacyPrefix: 2 });

    // And the mixed file survives another restart with the same honest report.
    const reloaded = createPromotionLedger(fakeClock(), { filePath });
    expect(reloaded.verifyChain()).toEqual({ valid: true, checkedEntries: 2, legacyPrefix: 2 });
  });

  it("(d2) a hash-stripped line AFTER the chain started is tampering, not legacy", () => {
    const filePath = ledgerFile();
    const ledger = createPromotionLedger(fakeClock(), { filePath });
    for (let n = 0; n < 3; n += 1) {
      ledger.record(refusal(n));
    }
    const lines = readLines(filePath);
    const stripped = JSON.parse(lines[2] ?? "") as Record<string, unknown>;
    delete stripped.v;
    delete stripped.seq;
    delete stripped.prevHash;
    delete stripped.hash;
    lines[2] = JSON.stringify(stripped); // now shaped exactly like a v1 line
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    const verification = createPromotionLedger(fakeClock(), { filePath }).verifyChain();
    expect(verification.valid).toBe(false);
    expect(verification.reason).toBe("legacy_after_chain_start");
    expect(verification.brokenAtSeq).toBe(2);
    expect(verification.checkedEntries).toBe(2);
  });

  it("(d3) partially stripped chain fields are a malformed entry, fail closed", () => {
    const filePath = ledgerFile();
    const ledger = createPromotionLedger(fakeClock(), { filePath });
    ledger.record(refusal(0));
    ledger.record(refusal(1));
    const lines = readLines(filePath);
    const partial = JSON.parse(lines[1] ?? "") as Record<string, unknown>;
    delete partial.hash; // keeps v/seq/prevHash - a half-stripped v2 line
    lines[1] = JSON.stringify(partial);
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    const verification = createPromotionLedger(fakeClock(), { filePath }).verifyChain();
    expect(verification.valid).toBe(false);
    expect(verification.reason).toBe("malformed_entry");
    expect(verification.brokenAtSeq).toBe(1);
  });

  it("(e) a torn last line is tolerated on reload and the chain stays valid", () => {
    const filePath = ledgerFile();
    const ledger = createPromotionLedger(fakeClock(), { filePath });
    for (let n = 0; n < 3; n += 1) {
      ledger.record(refusal(n));
    }
    // Simulate a hard kill mid-append: a torn, unparseable final fragment.
    appendFileSync(filePath, '{"decision":{"decision":"promote","tor', "utf8");

    const reloaded = createPromotionLedger(fakeClock(), { filePath });
    expect(reloaded.size()).toBe(3); // torn fragment skipped, committed entries intact
    expect(reloaded.verifyChain()).toEqual({ valid: true, checkedEntries: 3, legacyPrefix: 0 });
  });

  it("keeps the in-memory (no filePath) ledger chained and verifiable too", () => {
    const ledger = createPromotionLedger(fakeClock(), {});
    ledger.record(refusal(0));
    ledger.record(refusal(1));
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 2, legacyPrefix: 0 });
  });

  it("verifyPromotionChain is usable standalone over raw reloaded entries", () => {
    const entries: PromotionLedgerEntry[] = [];
    const ledger = createPromotionLedger(fakeClock(), {});
    ledger.record(refusal(0));
    entries.push(...ledger.list());
    expect(verifyPromotionChain(entries).valid).toBe(true);
    expect(verifyPromotionChain([]).valid).toBe(true); // empty ledger is trivially intact
  });
});

describe("verifyChain() on a LIVE durable ledger reads the durable copy (W-039)", () => {
  // The instance keeps an in-memory copy of what it appended. Verifying that copy proved only that the
  // process had not edited its own array; an on-disk edit made while the runtime was up read as intact
  // until the next reload. The audit ledger (`FileOmegaAuditLogStore.verifyChain`) re-reads its file.
  it("detects a JSONL line edited on disk after recording, without a reload", () => {
    const filePath = ledgerFile();
    const ledger = createPromotionLedger(fakeClock(), { filePath });
    for (let n = 0; n < 4; n += 1) {
      ledger.record(refusal(n));
    }
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 4, legacyPrefix: 0 });

    const lines = readLines(filePath);
    const tampered = JSON.parse(lines[2] ?? "") as { decision: { reason: string } };
    tampered.decision.reason = "approved after all";
    lines[2] = JSON.stringify(tampered);
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    expect(ledger.verifyChain()).toEqual({
      valid: false,
      checkedEntries: 2,
      legacyPrefix: 0,
      brokenAtSeq: 2,
      reason: "content_hash_mismatch"
    });
  });

  it("detects a SQLite row edited after recording, without a reload", () => {
    const databasePath = ledgerDb();
    const ledger = createPromotionLedger(fakeClock(), {
      entryStore: createPromotionLedgerSqliteStore({ databasePath })
    });
    try {
      for (let n = 0; n < 3; n += 1) {
        ledger.record(refusal(n));
      }
      expect(ledger.verifyChain().valid).toBe(true);

      const { DatabaseSync } = require("node:sqlite") as TestSqliteModule;
      const db = new DatabaseSync(databasePath);
      try {
        const row = db
          .prepare("SELECT payload_json FROM omega_promotion_ledger_entries WHERE chain_seq = 1")
          .get() as { readonly payload_json: string };
        const payload = JSON.parse(row.payload_json) as { decision: { reason: string } };
        payload.decision.reason = "approved after all";
        db.prepare("UPDATE omega_promotion_ledger_entries SET payload_json = ? WHERE chain_seq = 1").run(JSON.stringify(payload));
      } finally {
        db.close();
      }

      expect(ledger.verifyChain()).toMatchObject({ valid: false, brokenAtSeq: 1, reason: "content_hash_mismatch" });
    } finally {
      ledger.close?.();
    }
  });

  it("still verifies an in-memory ledger from its entries", () => {
    const ledger = createPromotionLedger(fakeClock(), {});
    ledger.record(refusal(0));
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 1, legacyPrefix: 0 });
  });
});
