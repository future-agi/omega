import { describe, expect, it } from "vitest";
import { createBiasGuard } from "./bias-guard.js";
import {
  OMEGA_COLLECTIVE_KNOWLEDGE_PROTOCOL,
  buildCitationGraph,
  createCollectiveKnowledgeLedger,
  defaultLexicalRetriever,
  isCollectiveLesson,
  lessonContentId,
  lessonSearchText,
  type CollectiveEvidenceGate,
  type CollectiveLessonInput,
  type CollectiveRetriever
} from "./collective-knowledge.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** An evidence gate that endorses everything (high-evidence). */
const ALWAYS_ENDORSE: CollectiveEvidenceGate = () => ({ endorse: true, reason: "test-endorse" });

/** A gate that only endorses lessons whose confidence clears a bar (the governance lever). */
const CONFIDENCE_GATE: CollectiveEvidenceGate = (input) => ({
  endorse: (input.confidence ?? 0) >= 0.8,
  reason: "confidence>=0.8"
});

function insight(
  claim: string,
  overrides: Partial<CollectiveLessonInput> = {}
): CollectiveLessonInput {
  return {
    kind: "insight",
    claim,
    provenance: {
      agentId: "agent-a",
      sourceExperience: "run-1",
      at: "2026-06-01T00:00:00.000Z"
    },
    confidence: 0.9,
    ...overrides
  };
}

function mistake(
  claim: string,
  overrides: Partial<CollectiveLessonInput> = {}
): CollectiveLessonInput {
  return {
    kind: "mistake",
    claim,
    mistake: {
      attempted: "ran the migration directly against prod",
      failure: "table lock held for 40 minutes, requests timed out",
      why: "the ALTER rewrote the whole table under an exclusive lock",
      correction: "use an online schema-change tool with a shadow table"
    },
    provenance: {
      agentId: "agent-b",
      sourceExperience: "incident-7",
      at: "2026-06-02T00:00:00.000Z"
    },
    confidence: 0.95,
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Protocol + governance defaults
// ---------------------------------------------------------------------------

describe("collective-knowledge protocol + governance", () => {
  it("exposes the versioned protocol constant", () => {
    expect(OMEGA_COLLECTIVE_KNOWLEDGE_PROTOCOL).toBe("omega-collective-knowledge/v0");
  });

  it("default-OFF: an UNGATED contribution stays a proposal (fail-closed)", () => {
    const ledger = createCollectiveKnowledgeLedger(); // no evidence gate injected
    const { lesson, created } = ledger.contribute(insight("prefer idempotent retries"));
    expect(created).toBe(true);
    expect(lesson.status).toBe("proposal");
  });

  it("a LOW-EVIDENCE contribution stays a proposal even with a gate present", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: CONFIDENCE_GATE });
    const weak = ledger.contribute(insight("guess: maybe cache it", { confidence: 0.3 }));
    expect(weak.lesson.status).toBe("proposal");

    const strong = ledger.contribute(insight("validated: cache the index", { confidence: 0.9 }));
    expect(strong.lesson.status).toBe("endorsed");
  });

  it("proposals are excluded from default retrieval (not handed to a new agent as truth)", () => {
    const ledger = createCollectiveKnowledgeLedger(); // ungated → proposal
    ledger.contribute(insight("use connection pooling for the database"));

    const defaultHits = ledger.learnFromShared("database connection");
    expect(defaultHits).toHaveLength(0);

    const withProposals = ledger.learnFromShared("database connection", { includeProposals: true });
    expect(withProposals).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// FALSIFIABLE: communicated mistake -> shared learning
// ---------------------------------------------------------------------------

describe("communicated mistake is retrievable by a later related query", () => {
  it("a contributed mistake-lesson is found by a new agent's related task query", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const { lesson } = ledger.contribute(
      mistake("never run a blocking ALTER on a large prod table", { scope: ["database", "migration"] })
    );
    expect(lesson.kind).toBe("mistake");
    expect(lesson.status).toBe("endorsed");

    // A LATER agent facing a related task retrieves the mistake — the ratchet stops a repeat.
    const hits = ledger.learnFromShared("how do I run a prod database migration safely");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.lesson.lessonId).toBe(lesson.lessonId);
    // The mistake payload (what failed + the correction) travels with it.
    expect(hits[0]!.lesson.mistake?.correction).toContain("online schema-change");
  });
});

// ---------------------------------------------------------------------------
// FALSIFIABLE: a lesson that CITES prior lessons increases citation depth (the ratchet)
// ---------------------------------------------------------------------------

describe("the ratchet: citation depth grows as lessons build on prior shared knowledge", () => {
  it("citing a prior lesson increases citationDepth and the graph's max depth", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });

    const root = ledger.contribute(insight("idempotency keys make retries safe", { scope: ["http"] }));
    expect(root.lesson.citationDepth).toBe(0); // novel root

    const second = ledger.contribute(
      insight("store the idempotency key with the request record", {
        scope: ["http"],
        citations: [root.lesson.lessonId]
      })
    );
    expect(second.lesson.citationDepth).toBe(1); // stands on the root

    const third = ledger.contribute(
      insight("expire stored idempotency keys after 24h", {
        scope: ["http"],
        citations: [second.lesson.lessonId]
      })
    );
    expect(third.lesson.citationDepth).toBe(2); // stands on the second (which stood on the root)

    const graph = ledger.citationGraph();
    expect(graph.ledgerSize).toBe(3);
    expect(graph.maxCitationDepth).toBe(2);
    expect(graph.edges).toContainEqual({ from: second.lesson.lessonId, to: root.lesson.lessonId });
    expect(graph.edges).toContainEqual({ from: third.lesson.lessonId, to: second.lesson.lessonId });
    // Compounding metric: average depth across {0,1,2} = 1.
    expect(graph.averageCitationDepth).toBeCloseTo(1);
  });

  it("a novel-root lesson with no citations has depth 0 and no outgoing edges", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const root = ledger.contribute(insight("a fresh idea nobody built on yet"));
    const graph = ledger.citationGraph();
    expect(root.lesson.citationDepth).toBe(0);
    expect(graph.maxCitationDepth).toBe(0);
    expect(graph.edges).toHaveLength(0);
  });

  it("dangling citations (to non-existent lessons) are dropped, never wired", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const { lesson } = ledger.contribute(
      insight("cites a ghost", { citations: ["lesson-does-not-exist"] })
    );
    expect(lesson.citations).toHaveLength(0);
    expect(lesson.citationDepth).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// FALSIFIABLE: retrieval ranks relevant over irrelevant
// ---------------------------------------------------------------------------

describe("retrieval ranks relevant lessons above irrelevant ones", () => {
  it("the on-topic lesson outranks an off-topic lesson for a topical query", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    ledger.contribute(insight("tune the kafka consumer batch size for throughput", { scope: ["kafka", "throughput"] }));
    ledger.contribute(insight("paint the bikeshed a calming blue", { scope: ["aesthetics"] }));

    const hits = ledger.learnFromShared("kafka consumer throughput tuning");
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]!.lesson.claim).toContain("kafka");
    // The off-topic bikeshed lesson does not score for this query.
    expect(hits.every((hit) => !hit.lesson.claim.includes("bikeshed"))).toBe(true);
  });

  it("respects the limit and honors an injected retriever override", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const a = ledger.contribute(insight("alpha topic lesson", { scope: ["alpha"] }));
    const b = ledger.contribute(insight("beta topic lesson", { scope: ["beta"] }));

    // An injected retriever that always prefers lesson B regardless of query text.
    const preferB: CollectiveRetriever = (_query, lesson) => (lesson.lessonId === b.lesson.lessonId ? 10 : 1);
    const hits = ledger.learnFromShared("anything", { retriever: preferB, limit: 1 });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.lesson.lessonId).toBe(b.lesson.lessonId);
    // a still exists; it was just out-ranked + trimmed by the limit.
    expect(ledger.get(a.lesson.lessonId)).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Dedup + provenance + reversibility
// ---------------------------------------------------------------------------

describe("dedup, provenance, reversibility", () => {
  it("re-contributing the same claim+scope is idempotent (content-addressed dedup)", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const first = ledger.contribute(insight("dedup me", { scope: ["x"] }));
    const second = ledger.contribute(insight("Dedup Me", { scope: ["x"] })); // case/space-normalized
    expect(second.created).toBe(false);
    expect(second.lesson.lessonId).toBe(first.lesson.lessonId);
    expect(ledger.list()).toHaveLength(1);
  });

  it("a lesson carries provenance (agentId, sourceExperience, at) and a rollback ref", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const { lesson } = ledger.contribute(insight("auditable lesson", { rollbackRef: "snapshot-42" }));
    expect(lesson.provenance.agentId).toBe("agent-a");
    expect(lesson.provenance.sourceExperience).toBe("run-1");
    expect(lesson.provenance.at).toBe("2026-06-01T00:00:00.000Z");
    expect(lesson.rollbackRef).toBe("snapshot-42");
    expect(isCollectiveLesson(lesson)).toBe(true);
  });

  it("rollbackRef defaults to the lesson's own id when unspecified (always reversible)", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const { lesson } = ledger.contribute(insight("no explicit rollback"));
    expect(lesson.rollbackRef).toBe(lesson.lessonId);
  });

  it("fail-closed tenant fence: a lesson is not retrieved across a tenant boundary", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    ledger.contribute(
      insight("tenant-a secret heuristic", {
        scope: ["secret"],
        provenance: { agentId: "agent-a", sourceExperience: "run-x", at: "2026-06-01T00:00:00.000Z", tenantId: "tenant-a" }
      })
    );
    expect(ledger.learnFromShared("secret heuristic", { tenantId: "tenant-b" })).toHaveLength(0);
    expect(ledger.learnFromShared("secret heuristic", { tenantId: "tenant-a" }).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// FALSIFIABLE: deterministic
// ---------------------------------------------------------------------------

describe("deterministic: identical contributions yield identical ledger, graph, and retrieval", () => {
  function buildLedger() {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const root = ledger.contribute(insight("root claim", { scope: ["topic"] }));
    ledger.contribute(insight("derived claim", { scope: ["topic"], citations: [root.lesson.lessonId] }));
    ledger.contribute(mistake("a mistake claim", { scope: ["topic"] }));
    return ledger;
  }

  it("two independent runs produce byte-identical graph fingerprints and ranking", () => {
    const a = buildLedger();
    const b = buildLedger();

    expect(a.citationGraph().fingerprint).toBe(b.citationGraph().fingerprint);
    expect(a.list().map((l) => l.lessonId)).toEqual(b.list().map((l) => l.lessonId));

    const ra = a.learnFromShared("topic claim").map((h) => [h.lesson.lessonId, h.score]);
    const rb = b.learnFromShared("topic claim").map((h) => [h.lesson.lessonId, h.score]);
    expect(ra).toEqual(rb);
  });

  it("buildCitationGraph is a pure function of the lesson list", () => {
    const ledger = buildLedger();
    const lessons = ledger.list();
    expect(buildCitationGraph(lessons).fingerprint).toBe(buildCitationGraph(lessons).fingerprint);
  });
});

// ---------------------------------------------------------------------------
// Pure helper unit coverage
// ---------------------------------------------------------------------------

describe("pure helpers", () => {
  it("lessonContentId normalizes case + whitespace + scope order", () => {
    expect(lessonContentId("Hello  World", ["b", "a"])).toBe(lessonContentId("hello world", ["a", "b"]));
  });

  it("lessonSearchText includes claim, rationale, scope, and mistake fields", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const { lesson } = ledger.contribute(
      mistake("blocking ALTER", { rationale: "exclusive lock", scope: ["database"] })
    );
    const text = lessonSearchText(lesson);
    expect(text).toContain("blocking ALTER");
    expect(text).toContain("exclusive lock");
    expect(text).toContain("database");
    expect(text).toContain("online schema-change");
  });

  it("defaultLexicalRetriever scores topical overlap and a scope bonus, zero for no overlap", () => {
    const ledger = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const { lesson } = ledger.contribute(insight("kafka throughput tuning", { scope: ["kafka"] }));
    expect(defaultLexicalRetriever("kafka tuning", lesson)).toBeGreaterThan(0);
    expect(defaultLexicalRetriever("unrelated gardening tips", lesson)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// FALSIFIABLE: bias-guard gates the shared lesson ledger (bias compounding prevention)
// ---------------------------------------------------------------------------

describe("bias-guard contribution gate", () => {
  /**
   * Control 1: a biased lesson is HELD as a proposal, never admitted to the shared ledger.
   * A confirmation-biased reasoning record (10 confirming, 0 disconfirming) with an endorse-all
   * evidence gate should still be HELD — the bias gate fires BEFORE the evidence gate.
   */
  it("a biased lesson (shouldHoldBack) is held as a proposal with bias flags recorded", () => {
    const guard = createBiasGuard({ holdBackThreshold: 0.3 });
    const ledger = createCollectiveKnowledgeLedger({
      evidenceGate: ALWAYS_ENDORSE,
      biasGuard: guard
    });

    // Construct a confirmation-biased reasoning record: 10 confirming, 0 disconfirming.
    const biasedReasoning = {
      conclusion: "this approach always works",
      confirmingEvidenceCount: 10,
      disconfirmingEvidenceCount: 0 // explicitly 0 — confirmation detector fires
    };

    const { lesson, created } = ledger.contribute(
      insight("always use approach X — it is proven", {
        biasReasoning: biasedReasoning
      })
    );

    // Must be created (new entry), but HELD as a proposal — not endorsed.
    expect(created).toBe(true);
    expect(lesson.status).toBe("proposal");

    // Bias flags must be recorded on the held lesson.
    expect(lesson.biasFlags).toBeDefined();
    expect(lesson.biasFlags!.length).toBeGreaterThan(0);
    const flagKinds = lesson.biasFlags!.map((f) => f.kind);
    expect(flagKinds).toContain("CONFIRMATION");

    // Must NOT surface in default retrieval (proposals are not handed to agents as truth).
    const hits = ledger.learnFromShared("approach X proven");
    expect(hits).toHaveLength(0);
  });

  /**
   * Control 2: a clean lesson (bias-guard does NOT shouldHoldBack) flows through normally —
   * the evidence gate can still endorse it.
   */
  it("a clean lesson (no shouldHoldBack) flows through the evidence gate and is endorsed", () => {
    const guard = createBiasGuard({ holdBackThreshold: 0.5 });
    const ledger = createCollectiveKnowledgeLedger({
      evidenceGate: ALWAYS_ENDORSE,
      biasGuard: guard
    });

    // Balanced evidence — confirmation ratio 1:1, well below any threshold.
    const cleanReasoning = {
      conclusion: "balanced conclusion from equal evidence",
      confirmingEvidenceCount: 3,
      disconfirmingEvidenceCount: 3 // ratio = 1.0, below threshold of 3 → no CONFIRMATION flag
    };

    const { lesson, created } = ledger.contribute(
      insight("balanced approach derived from equal evidence", {
        biasReasoning: cleanReasoning
      })
    );

    expect(created).toBe(true);
    // Bias-guard did not hold it back → evidence gate (ALWAYS_ENDORSE) runs → endorsed.
    expect(lesson.status).toBe("endorsed");
    // No bias flags recorded.
    expect(lesson.biasFlags).toBeUndefined();

    // Retrievable by default (endorsed lessons surface).
    const hits = ledger.learnFromShared("balanced approach equal evidence");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.lesson.lessonId).toBe(lesson.lessonId);
  });

  /**
   * Control 3 (default-OFF byte-identical): when NO biasReasoning is supplied, the bias gate
   * is completely inert. An existing ledger with no biasGuard configured behaves exactly as before.
   * This confirms every existing test above remains byte-identical.
   */
  it("no biasReasoning supplied → bias gate is inert, behavior is byte-identical to ungated", () => {
    // No biasGuard configured at all (default-OFF).
    const ledgerNoGuard = createCollectiveKnowledgeLedger({ evidenceGate: ALWAYS_ENDORSE });
    const r1 = ledgerNoGuard.contribute(insight("byte-identical lesson with no bias record"));

    // biasGuard configured but no biasReasoning in input — gate still inert.
    const guard = createBiasGuard();
    const ledgerWithGuard = createCollectiveKnowledgeLedger({
      evidenceGate: ALWAYS_ENDORSE,
      biasGuard: guard
    });
    const r2 = ledgerWithGuard.contribute(insight("byte-identical lesson with no bias record")); // no biasReasoning

    // Both should produce identical lesson shape.
    expect(r1.lesson.status).toBe("endorsed");
    expect(r2.lesson.status).toBe("endorsed");
    expect(r1.lesson.lessonId).toBe(r2.lesson.lessonId);
    expect(r1.lesson.biasFlags).toBeUndefined();
    expect(r2.lesson.biasFlags).toBeUndefined();
  });
});
