import { describe, expect, it } from "vitest";
import {
  OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL,
  compactOmegaInteractiveWorkerSession,
  createOmegaInteractiveWorkerTranscriptCompaction,
  isOmegaInteractiveWorkerTranscriptCompaction,
  parseOmegaInteractiveWorkerTranscriptCompaction,
  summarizeOmegaInteractiveWorkerTranscriptCompaction,
  type OmegaInteractiveWorkerSession,
  type OmegaTranscriptTurnInput
} from "./index.js";

function turn(seq: number, over: Partial<OmegaTranscriptTurnInput> = {}): OmegaTranscriptTurnInput {
  return {
    sequence: seq,
    at: `2026-06-02T00:00:${String(seq).padStart(2, "0")}.000Z`,
    direction: "worker_to_supervisor",
    kind: "answer",
    intent: "response",
    status: "delivered",
    contentSummary: `turn ${seq} did work`,
    evidenceRefs: [],
    artifactRefs: [],
    ...over
  };
}

describe("createOmegaInteractiveWorkerTranscriptCompaction", () => {
  it("keeps the most recent turns verbatim and rolls up the rest (counts add up)", () => {
    const turns = Array.from({ length: 20 }, (_, i) => turn(i + 1));
    const c = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns, keepRecent: 5 });

    expect(c.protocol).toBe(OMEGA_INTERACTIVE_WORKER_TRANSCRIPT_COMPACTION_PROTOCOL);
    expect(c.totalTurns).toBe(20);
    expect(c.retainedTurnCount).toBe(5);
    expect(c.compactedTurnCount).toBe(15);
    expect(c.retainedTurnCount + c.compactedTurnCount).toBe(c.totalTurns);
    // retained are the LAST 5 by sequence.
    expect(c.retained.map((t) => t.sequence)).toEqual([16, 17, 18, 19, 20]);
    expect(c.rollup?.fromSequence).toBe(1);
    expect(c.rollup?.toSequence).toBe(15);
    expect(c.rollup?.byDirection.worker_to_supervisor).toBe(15);
  });

  it("NEVER drops evidence or artifact refs from compacted turns (handoff safety)", () => {
    const turns = [
      turn(1, { evidenceRefs: ["ev-a"], artifactRefs: ["art-1"] }),
      turn(2, { evidenceRefs: ["ev-b"] }),
      turn(3, { artifactRefs: ["art-2", "art-1"] }),
      turn(4),
      turn(5),
      turn(6),
      turn(7)
    ];
    const c = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns, keepRecent: 2 });
    // turns 1..5 compacted; their refs must all survive in the rollup (deduped, sorted).
    expect(c.rollup?.preservedEvidenceRefs).toEqual(["ev-a", "ev-b"]);
    expect(c.rollup?.preservedArtifactRefs).toEqual(["art-1", "art-2"]);
  });

  it("preserves failed/blocked/artifact-carrying compacted turns as key events", () => {
    const turns = [
      turn(1, { status: "failed", contentSummary: "tests failed" }),
      turn(2, { status: "blocked", contentSummary: "awaiting approval" }),
      turn(3, { artifactRefs: ["patch-1"] }),
      turn(4),
      turn(5, { status: "delivered" }),
      turn(6),
      turn(7)
    ];
    const c = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns, keepRecent: 2 });
    const reasons = (c.rollup?.keyEvents ?? []).map((e) => `${e.sequence}:${e.reason}`);
    expect(reasons).toEqual(["1:failed", "2:blocked", "3:carried_artifacts"]);
  });

  it("does not compact when the transcript fits in keepRecent (ratio 1, no rollup)", () => {
    const turns = [turn(1), turn(2), turn(3)];
    const c = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns, keepRecent: 8 });
    expect(c.compactedTurnCount).toBe(0);
    expect(c.rollup).toBeUndefined();
    expect(c.stats.compressionRatio).toBe(1);
    expect(c.retainedTurnCount).toBe(3);
  });

  it("truncates retained contentSummary to maxSummaryBytes and flags it", () => {
    const long = "x".repeat(500);
    const turns = [turn(1, { contentSummary: long })];
    const c = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns, keepRecent: 8, maxSummaryBytes: 50 });
    expect(c.retained[0]?.contentSummary.length).toBe(50);
    expect(c.retained[0]?.contentTruncated).toBe(true);
  });

  it("is deterministic and order-independent (same id/fingerprint regardless of input order)", () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, { artifactRefs: i % 3 === 0 ? [`art-${i}`] : [] }));
    const a = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns, keepRecent: 4 });
    const b = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns: [...turns].reverse(), keepRecent: 4 });
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.compactionId).toBe(a.compactionId);
    expect(a.compactionId.startsWith("worker-transcript-")).toBe(true);
  });

  it("reports a compression ratio <= 1 and a stable summary; guard + parse round-trip", () => {
    const turns = Array.from({ length: 30 }, (_, i) => turn(i + 1, { contentSummary: `command ${i} output `.repeat(10) }));
    const c = createOmegaInteractiveWorkerTranscriptCompaction({ sessionId: "s1", turns, keepRecent: 5 });
    expect(c.stats.compressionRatio).toBeLessThan(1);
    expect(c.stats.compressionRatio).toBeGreaterThan(0);
    expect(isOmegaInteractiveWorkerTranscriptCompaction(c)).toBe(true);
    expect(parseOmegaInteractiveWorkerTranscriptCompaction(c)).toBe(c);
    expect(summarizeOmegaInteractiveWorkerTranscriptCompaction(c)).toMatchObject({
      sessionId: "s1",
      totalTurns: 30,
      retainedTurnCount: 5,
      compactedTurnCount: 25
    });
  });

  it("rejects non-artifacts in parse", () => {
    expect(() => parseOmegaInteractiveWorkerTranscriptCompaction({ protocol: "nope" })).toThrow();
    expect(isOmegaInteractiveWorkerTranscriptCompaction({})).toBe(false);
  });

  it("compacts a real interactive-worker-session directly (consumes the session primitive)", () => {
    const sessionTurns = Array.from({ length: 12 }, (_, i) =>
      turn(i + 1, i === 0 ? { evidenceRefs: ["ev-x"], artifactRefs: ["art-x"] } : {})
    );
    // Minimal real-shaped session: the bridge reads only sessionId + turns.
    const session = { sessionId: "iws-1", turns: sessionTurns } as unknown as OmegaInteractiveWorkerSession;
    const c = compactOmegaInteractiveWorkerSession(session, { keepRecent: 4 });
    expect(c.sessionId).toBe("iws-1");
    expect(c.totalTurns).toBe(12);
    expect(c.retainedTurnCount).toBe(4);
    expect(c.compactedTurnCount).toBe(8);
    // refs from the compacted (oldest) turn survive in the rollup — handoff safety on real sessions.
    expect(c.rollup?.preservedEvidenceRefs).toContain("ev-x");
    expect(c.rollup?.preservedArtifactRefs).toContain("art-x");
  });
});
