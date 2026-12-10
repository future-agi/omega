// Omega Agent Harness OS - VERIFIED memory promotion (Phase 2D.2) tests.
//
// promoteMemoryVerified is the first-class verb that makes a memory event durable ONLY through
// fresh reality verification + the one promotion kernel: fresh execution NOW under a contract that
// always demands a QUORUM, refusals ledger-recorded and thrown typed, and the `promote` event
// appended to the REAL hash-chained memory log. These tests drive the REAL flow (real command
// execution via the pre-registered command oracle, real file-backed memory log, real ledger,
// real restart rehydration) — no mocks of the path under test.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createHarnessOs, readJsonlSync, type HarnessOs } from "./harness-os-runtime.js";
import { createMemoryEventLog, type MemoryEvent } from "./harness-os-memory-event-log.js";
import { createMemoryScopeRef } from "./harness-os-contracts.js";
import { OMEGA_REALITY_HARNESS_PROTOCOL } from "./harness-os-reality-harness.js";
import {
  MemoryPromotionRefusedError,
  createVerifiedMemoryPromotion,
  type PromoteMemoryVerified
} from "./harness-os/runtime/verified-memory-promotion.js";
import { HarnessOsError } from "./harness-os/runtime/types.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-verified-mem-promo-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PASSING_CMD = [process.execPath, "-e", "process.exit(0)"] as const;
const FAILING_CMD = [process.execPath, "-e", "console.error('memory refuted'); process.exit(3)"] as const;

/** Wire the verb against a REAL runtime (real command oracle, real ledger, real memory log). */
function verbFor(os: HarnessOs): PromoteMemoryVerified {
  return createVerifiedMemoryPromotion({
    reality: os.reality,
    ledger: os.promotion.ledger,
    memory: os.memory,
    nowIso: () => new Date().toISOString()
  });
}

/** Append a real unverified observation to the runtime's memory log. */
function observe(os: HarnessOs, text: string): MemoryEvent {
  const scope = createMemoryScopeRef({
    id: "scope-verified-mem",
    scope: "session",
    sessionId: "sess-1",
    agentId: "ag_writer"
  });
  return os.memory.append({
    kind: "observe",
    scope,
    producer: { id: "ag_writer", source: "runtime", agentId: "ag_writer" },
    content: { text }
  });
}

describe("promoteMemoryVerified - fresh reality verification under a demanded quorum", () => {
  it("(a) promotes an observe to durable when the FRESH check passes: quorum-mode strong receipt, ledgered decision", async () => {
    const root = scratchDir();
    const os = createHarnessOs({ rootDir: root });
    const promoteMemoryVerified = verbFor(os);
    const observed = observe(os, "the build passes on main");
    expect(os.memory.effectiveTier(observed.id)).toBe("unverified");

    const result = await promoteMemoryVerified({
      eventId: observed.id,
      producer: { id: "ag_promoter", kind: "agent" },
      verifyCommand: [...PASSING_CMD],
      reason: "fresh check green"
    });

    // Tier flips ONLY through the promotion: derived by the log, returned by the verb.
    expect(result.tier).toBe("durable");
    expect(os.memory.effectiveTier(observed.id)).toBe("durable");

    // The appended promote event names the target and carries the SAME ledgered decision.
    expect(result.event.kind).toBe("promote");
    expect(result.event.targetEventId).toBe(observed.id);
    expect(result.event.promotionDecision?.id).toBe(result.decision.id);
    expect(result.event.groundTruthReceiptRef).toBe(result.receipt.id);

    // The fresh receipt is QUORUM-mode strong, minted by the reality harness command oracle.
    expect(result.receipt.metadata?.mode).toBe("quorum");
    expect(result.receipt.metadata?.harness).toBe(OMEGA_REALITY_HARNESS_PROTOCOL);
    expect(result.receipt.status).toBe("passed");
    expect(result.receipt.verifier.trustTier).toBe("strong");
    expect(result.receipt.subject.id).toBe(observed.id);

    // The ledger holds the promote decision, durably on disk (Article XI audit history).
    const entries = os.promotion.ledger.list();
    expect(entries.length).toBe(1);
    expect(entries[0]!.decision.decision).toBe("promote");
    expect(entries[0]!.decision.subject.kind).toBe("memory");
    expect(entries[0]!.decision.subject.id).toBe(observed.id);
    const onDisk = readJsonlSync(path.join(root, "promotion", "decisions.jsonl"));
    expect(onDisk.records.length).toBe(1);
  });

  it("(b) REFUSES when the fresh check fails: typed throw, tier stays unverified, refusal durable in the ledger", async () => {
    const root = scratchDir();
    const os = createHarnessOs({ rootDir: root });
    const promoteMemoryVerified = verbFor(os);
    const observed = observe(os, "a confident-wrong claim reality refutes");

    await expect(
      promoteMemoryVerified({ eventId: observed.id, producer: { id: "ag_promoter" }, verifyCommand: [...FAILING_CMD] })
    ).rejects.toThrowError(MemoryPromotionRefusedError);

    // Fail-closed: no promote event appended, tier unchanged.
    expect(os.memory.effectiveTier(observed.id)).toBe("unverified");
    expect(os.memory.list().filter((event) => event.kind === "promote").length).toBe(0);

    // The refusal is ledger-recorded AND durable on disk, with the failed fresh receipt attached.
    const entries = os.promotion.ledger.list();
    expect(entries.length).toBe(1);
    expect(entries[0]!.decision.decision).not.toBe("promote");
    expect(entries[0]!.decision.groundTruthReceipts.some((receipt) => receipt.status === "failed")).toBe(true);
    const onDisk = readJsonlSync(path.join(root, "promotion", "decisions.jsonl"));
    expect(onDisk.records.length).toBe(1);

    // The thrown error carries the refusing decision for programmatic handling.
    const thrown = await promoteMemoryVerified({
      eventId: observed.id,
      producer: { id: "ag_promoter" },
      verifyCommand: [...FAILING_CMD]
    }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(MemoryPromotionRefusedError);
    expect((thrown as MemoryPromotionRefusedError).code).toBe("memory_promotion_refused");
    expect((thrown as MemoryPromotionRefusedError).eventId).toBe(observed.id);
    expect((thrown as MemoryPromotionRefusedError).decision.decision).not.toBe("promote");
  });

  it("(c) fails fast on an unknown eventId: typed HarnessOsError, nothing executed, ledger untouched", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    const promoteMemoryVerified = verbFor(os);

    const thrown = await promoteMemoryVerified({
      eventId: "mev_does_not_exist",
      producer: { id: "ag_promoter" },
      verifyCommand: [...PASSING_CMD]
    }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(HarnessOsError);
    expect((thrown as HarnessOsError).code).toBe("invalid_options");
    expect(os.promotion.ledger.size()).toBe(0);
    expect(os.memory.list().length).toBe(0);
  });

  it("(d) restart durability: the promoted tier survives rebuilding the log from the same file", async () => {
    const root = scratchDir();
    const os = createHarnessOs({ rootDir: root });
    const promoteMemoryVerified = verbFor(os);
    const observed = observe(os, "durable across restarts");
    await promoteMemoryVerified({ eventId: observed.id, producer: { id: "ag_promoter" }, verifyCommand: [...PASSING_CMD] });

    // Rebuild the REAL log from the same JSONL: tier is re-derived from the persisted promote event.
    const reloaded = createMemoryEventLog({ filePath: path.join(root, "memory", "events.jsonl") });
    expect(reloaded.effectiveTier(observed.id)).toBe("durable");
    expect(reloaded.verifyChain().ok).toBe(true);
    expect(reloaded.getEvent(observed.id)).toBeDefined();
  });

  it("demotes rolled-back durable memory immediately and keeps it demoted after restart", async () => {
    const root = scratchDir();
    const os = createHarnessOs({ rootDir: root });
    const observed = observe(os, "a learned claim later disproven in production");
    const promoted = await os.promoteMemoryVerified({
      eventId: observed.id,
      producer: { id: "ag_promoter" },
      verifyCommand: [...PASSING_CMD],
      reason: "initial held-out check passed"
    });
    expect(os.memory.effectiveTier(observed.id)).toBe("durable");

    const rollback = os.promotion.rollback(promoted.decision.id, {
      reason: "production evidence contradicted the promoted claim",
      actor: "operator:memory-review"
    });
    expect(rollback.rollbackRef).toBe(promoted.decision.id);
    expect(os.memory.effectiveTier(observed.id)).toBe("unverified");
    expect(await os.osStateSources.memory()).toMatchObject({ summary: { durable: 0 } });
    os.close();

    const restarted = createHarnessOs({ rootDir: root });
    expect(restarted.promotion.ledger.size()).toBe(2);
    expect(restarted.memory.effectiveTier(observed.id)).toBe("unverified");
    expect(await restarted.osStateSources.memory()).toMatchObject({ summary: { durable: 0 } });
    restarted.close();
  });

  it("rejects a non-content promotion target fail-fast (a promote cannot be promoted)", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    const promoteMemoryVerified = verbFor(os);
    const observed = observe(os, "content");
    const result = await promoteMemoryVerified({
      eventId: observed.id,
      producer: { id: "ag_promoter" },
      verifyCommand: [...PASSING_CMD]
    });
    const ledgerSize = os.promotion.ledger.size();

    const thrown = await promoteMemoryVerified({
      eventId: result.event.id, // the promote event itself
      producer: { id: "ag_promoter" },
      verifyCommand: [...PASSING_CMD]
    }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(HarnessOsError);
    expect((thrown as HarnessOsError).code).toBe("invalid_options");
    expect(os.promotion.ledger.size()).toBe(ledgerSize);
  });

  it("rejects an invalid verifyCommand eagerly (invalid_options), without touching the ledger", async () => {
    const os = createHarnessOs();
    const promoteMemoryVerified = verbFor(os);
    const observed = observe(os, "content");
    await expect(
      promoteMemoryVerified({ eventId: observed.id, producer: { id: "ag_promoter" }, verifyCommand: [] })
    ).rejects.toThrowError(/verifyCommand/);
    expect(os.promotion.ledger.size()).toBe(0);
  });

  it("honors a strengthened quorum: demanding a refuter no default oracle can satisfy ⇒ refuse (fail-closed)", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    const promoteMemoryVerified = verbFor(os);
    const observed = observe(os, "needs adversarial confirmation");
    // The runtime has only the command oracle (a verifier). requireRefutation demands an adversary;
    // none is registered, so the quorum cannot be met and the promotion must refuse - never pass.
    await expect(
      promoteMemoryVerified({
        eventId: observed.id,
        producer: { id: "ag_promoter" },
        verifyCommand: [...PASSING_CMD],
        quorum: { minDecisiveOracles: 1, requireRefutation: true }
      })
    ).rejects.toThrowError(MemoryPromotionRefusedError);
    expect(os.memory.effectiveTier(observed.id)).toBe("unverified");
  });
});
