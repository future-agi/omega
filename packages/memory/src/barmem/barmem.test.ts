import { describe, expect, it } from "vitest";
import {
  annotateBitemporalText,
  buildBarMemPostingIndex,
  buildBitemporalChronologyTable,
  buildParticipantProfileSchema,
  classifyBarMemIntentDeterministic,
  createModelFactResolveExtractor,
  createModelSessionDigester,
  evaluateBarMemEntailmentGate,
  exactDaysBetween,
  formatCalendarDelta,
  InMemoryMemoryStore,
  resolveDeterministicValidDates,
  resolveExtractedFactClaims,
  resolveMultiHopFacts,
  runBarMemReconstructiveRetrieval,
  writeSessionDigests,
  type MemoryRecord
} from "../index.js";

function makeTurn(overrides: Partial<MemoryRecord> & { id: string; content: string; seq?: number; sessionId?: string; txIso?: string; speaker?: string; role?: string }): MemoryRecord {
  const txIso = overrides.txIso ?? "2026-03-10T10:00:00.000Z";
  const sess = overrides.sessionId ?? "sess-1";
  const speaker = overrides.speaker ?? "owner-1";
  const role = overrides.role ?? "user";
  return {
    id: overrides.id,
    scope: overrides.scope ?? "session",
    ownerId: overrides.ownerId ?? "owner-1",
    agentId: overrides.agentId ?? "agent-1",
    sessionId: "thread-1",
    kind: overrides.kind ?? "episodic",
    content: overrides.content,
    tags: overrides.tags ?? ["conversation"],
    importance: overrides.importance ?? 0.3,
    createdAt: txIso,
    updatedAt: txIso,
    metadata: {
      turnRole: role,
      ...(overrides.seq !== undefined ? { ingestSeq: overrides.seq } : {}),
      source: {
        sessionId: sess,
        speaker,
        role,
        timestamp: txIso,
        index: overrides.seq ?? 1
      },
      ...(overrides.metadata ?? {})
    }
  };
}

describe("BAR-Mem Pillar 1 & 2: LSM Exhaustive Posting Index & Hippocampal Zoom-In", () => {
  it("retrieves 100% of entity mentions strictly newest ingestSeq DESC beyond 256 records with word-boundary safety", () => {
    const records: MemoryRecord[] = [];
    for (let i = 1; i <= 310; i += 1) {
      records.push(
        makeTurn({
          id: `rec-${i}`,
          content: `Update #${i}: Cobalt Labs operates from Sector ${i}.`,
          seq: i,
          sessionId: `s-${Math.ceil(i / 10)}`
        })
      );
    }
    records.push(
      makeTurn({
        id: "rec-annual",
        content: "The annual review covered budget planning.",
        seq: 311,
        sessionId: "s-32"
      })
    );
    records.push(
      makeTurn({
        id: "rec-ann",
        content: "Ann finished the quarterly design milestone.",
        seq: 312,
        sessionId: "s-32"
      })
    );

    const index = buildBarMemPostingIndex(records);
    const cobaltHits = index.lookupEntityRecords("Cobalt Labs");
    expect(cobaltHits.length).toBe(310);
    expect(cobaltHits[0]!.id).toBe("rec-310");
    expect(cobaltHits[309]!.id).toBe("rec-1");

    // Word-boundary check: "Ann" matches "Ann finished..." and NEVER "annual".
    const annHits = index.lookupEntityRecords("Ann");
    expect(annHits.map((r) => r.id)).toEqual(["rec-ann"]);
  });

  it("stratifies cross-session searches across all matching sessions and zooms [t-1..t+1] dialogue neighbors", () => {
    const records: MemoryRecord[] = [];
    let seq = 0;
    for (let s = 1; s <= 12; s += 1) {
      const sid = `sess-${s}`;
      records.push(makeTurn({ id: `${sid}-t0`, content: `Session ${s} opening hello`, seq: ++seq, sessionId: sid }));
      records.push(makeTurn({ id: `${sid}-t1`, content: `I attended Concert ${s} at Venue ${s} and bought a poster.`, seq: ++seq, sessionId: sid }));
      records.push(makeTurn({ id: `${sid}-t2`, content: `That sounds wonderful! Venue ${s} has great acoustics.`, seq: ++seq, sessionId: sid, role: "assistant", speaker: "agent-1" }));
    }

    const index = buildBarMemPostingIndex(records);
    const hits = index.searchRawTurns(["concert venue"], { maxSessions: 12, maxPerSession: 1, maxTotal: 12 });
    const distinctSessions = new Set(hits.map((h) => (h.record.metadata as Record<string, Record<string, string>>).source!.sessionId));
    expect(distinctSessions.size).toBe(12);

    const zoomed = index.zoomHippocampalTurn("sess-5-t1", 1);
    expect(zoomed.map((r) => r.id)).toEqual(["sess-5-t0", "sess-5-t1", "sess-5-t2"]);
  });
});

describe("BAR-Mem Pillar 3: Deterministic Bitemporal Calendar Arithmetic", () => {
  it("resolves unambiguous relative dates including weekdays and leaves vague phrases unannotated", () => {
    // 2026-03-18 is a Wednesday.
    const hits = resolveDeterministicValidDates("I visited yesterday and signed the lease last Monday, plus a few weeks ago I toured.", "2026-03-18");
    const byIso = new Map(hits.map((h) => [h.iso, h]));
    expect(byIso.has("2026-03-17")).toBe(true);
    expect(byIso.has("2026-03-16")).toBe(true);
    expect(hits.some((h) => h.phrase.toLowerCase().includes("few"))).toBe(false);

    const annotated = annotateBitemporalText("We launched next Friday.", "2026-03-18");
    expect(annotated).toContain("2026-03-20 (Fri)");
  });

  it("orders events strictly by valid_time distinct from tx_time and computes exact calendar deltas", () => {
    expect(exactDaysBetween("2024-02-25", "2024-03-03")).toBe(7); // 2024 is leap year!
    const delta = formatCalendarDelta("2023-03-14", "2023-05-02");
    expect(delta?.days).toBe(49);
    expect(delta?.label).toContain("49 days");
    expect(delta?.label).toContain("7 weeks");

    const table = buildBitemporalChronologyTable({
      currentDate: "2023-05-20",
      entries: [
        { text: "Started painting class on 2023-05-02.", txDate: "2023-05-03", sessionId: "s2", sourceId: "r2", ingestSeq: 2 },
        { text: "Finished marathon on 2023-03-14 (mentioned later).", txDate: "2023-05-10", sessionId: "s3", sourceId: "r3", ingestSeq: 3 }
      ]
    });
    expect(table).toBeDefined();
    expect(table!.events[0]!.validDate).toBe("2023-03-14");
    expect(table!.events[1]!.validDate).toBe("2023-05-02");
    expect(table!.text).toContain("49 days / 7 weeks");
    expect(table!.text).toContain("18 days / 2 weeks 4 days before Current Date");
  });
});

describe("BAR-Mem Pillar 4 & 5: Profile Schema, Reconstructive Loop & Entailment Gate", () => {
  it("builds erasure-safe participant profiles and dereferences Scout backpointers into verbatim turns", async () => {
    const store = new InMemoryMemoryStore({ ingestSeq: true, lexicalWhenUnembedded: true });
    const identity = { ownerId: "owner-1", agentId: "agent-1", sessionId: "thread-1" };
    const r1 = await store.put({
      scope: "session",
      ownerId: "owner-1",
      agentId: "agent-1",
      sessionId: "thread-1",
      kind: "episodic",
      content: "I am strictly vegan and I love pour-over Ethiopian coffee every morning.",
      tags: ["conversation"],
      importance: 0.4,
      metadata: { turnRole: "user", source: { sessionId: "s1", speaker: "owner-1", role: "user", timestamp: "2026-01-10T08:00:00.000Z", index: 1 } }
    });
    const r2 = await store.put({
      scope: "session",
      ownerId: "owner-1",
      agentId: "agent-1",
      sessionId: "thread-1",
      kind: "episodic",
      content: "Great, noted! Pour-over single-origin beans pair well with oat milk.",
      tags: ["conversation"],
      importance: 0.3,
      metadata: { turnRole: "assistant", source: { sessionId: "s1", speaker: "agent-1", role: "assistant", timestamp: "2026-01-10T08:01:00.000Z", index: 2 } }
    });
    const r3 = await store.put({
      scope: "session",
      ownerId: "owner-1",
      agentId: "agent-1",
      sessionId: "thread-1",
      kind: "episodic",
      content: "Yesterday I bought a ceramic V60 dripper for $32.",
      tags: ["conversation"],
      importance: 0.4,
      metadata: { turnRole: "user", source: { sessionId: "s2", speaker: "owner-1", role: "user", timestamp: "2026-02-14T09:00:00.000Z", index: 3 } }
    });

    const digester = createModelSessionDigester({
      complete: (prompt) => {
        if (prompt.includes("vegan")) return "[1] User is strictly vegan and loves pour-over Ethiopian coffee every morning.";
        return "[1] Yesterday user bought a ceramic V60 dripper for $32.";
      }
    });
    await writeSessionDigests(store, { sessionId: "s1", identity, digester });
    await writeSessionDigests(store, { sessionId: "s2", identity, digester });

    const listed = await store.list(undefined, { identity });
    // Verify deterministic valid-time annotation ran on the digest observation for "Yesterday" -> 2026-02-13.
    const s2Digest = listed.find((r) => r.tags.includes("session-digest") && r.content.includes("V60"));
    expect(s2Digest?.content).toContain("2026-02-13");

    // Verify erasure-safety of profile schema when r1 is erased.
    const erasedIndex = buildBarMemPostingIndex(listed, { erasedRecordIds: new Set([r1.id]) });
    const erasedProfile = buildParticipantProfileSchema(erasedIndex);
    expect(erasedProfile?.entries.some((e) => e.sourceId === r1.id)).toBe(false);

    // Run full 2-stage reconstructive retrieval with a zero-lexical-overlap personalization prompt.
    const buf = await runBarMemReconstructiveRetrieval({
      query: "Can you plan a Saturday morning breakfast menu for me?",
      admittedRecords: listed,
      tokenBudget: 8000,
      options: {
        enabled: true,
        currentDate: "2026-03-01",
        scoutComplete: () => JSON.stringify({
          intent: "preference",
          candidateRefs: [1, 2],
          searchTerms: ["vegan breakfast", "coffee dripper"],
          entities: []
        })
      }
    });
    expect(buf).toBeDefined();
    expect(buf!.gate.mode).toBe("preference");
    expect(buf!.profile?.text).toContain("vegan");
    expect(buf!.zoomedRecordIds).toContain(r1.id);
    expect(buf!.zoomedRecordIds).toContain(r2.id); // Neighbor [t+1] zoomed!
    expect(buf!.zoomedRecordIds).toContain(r3.id);
    expect(buf!.text).toContain("Consolidated participant profile");
    expect(buf!.text).toContain("Reconstructed verbatim evidence");
  });

  it("flags cautious abstention when adversarial query entity/predicate does not co-occur in zoomed verbatim turns", () => {
    expect(classifyBarMemIntentDeterministic("Would Elena likely enjoy a documentary on urban architecture?")).toBe("open-inference");
    const gate = evaluateBarMemEntailmentGate({
      query: "What violin concerto did Marcus perform in Vienna?",
      intent: "fact",
      clusters: [
        {
          sessionId: "s1",
          txDate: "2026-01-12",
          earliestTimeMs: Date.parse("2026-01-12T00:00:00Z"),
          matchedRefs: [],
          turns: [
            {
              record: makeTurn({ id: "t1", content: "Marcus visited Berlin for a software conference." }),
              sessionId: "s1",
              txDate: "2026-01-12",
              turnIndex: 1,
              speaker: "Marcus",
              role: "user",
              ingestSeq: 1,
              isPrimary: true,
              annotatedContent: "Marcus visited Berlin for a software conference."
            }
          ]
        }
      ]
    });
    expect(gate.mode).toBe("factual-cautious");
    expect(gate.policyAddendum).toContain("STRICT ABSTENTION");
  });
});

describe("BAR-Mem LSM Canonical Multi-Hop Upgrade", () => {
  it("unifies synonym attribute labels on single-hop resolution and resolves newest ingestSeq over stale literal attr match", async () => {
    const store = new InMemoryMemoryStore({ ingestSeq: true, lexicalWhenUnembedded: true });
    // Older record uses literal word "employer"
    await store.put({
      scope: "session",
      ownerId: "u1",
      agentId: "a1",
      sessionId: "t1",
      kind: "episodic",
      content: "Nadia's employer is Helios Labs.",
      tags: ["conversation"],
      importance: 0.5,
      metadata: { source: { timestamp: "2025-01-01T00:00:00.000Z" } }
    });
    await store.put({
      scope: "session",
      ownerId: "u1",
      agentId: "a1",
      sessionId: "t1",
      kind: "episodic",
      content: "Helios Labs is headquartered in Zurich.",
      tags: ["conversation"],
      importance: 0.5,
      metadata: { source: { timestamp: "2025-01-02T00:00:00.000Z" } }
    });
    // Newer update uses synonym wording without the word "employer"
    await store.put({
      scope: "session",
      ownerId: "u1",
      agentId: "a1",
      sessionId: "t1",
      kind: "episodic",
      content: "Nadia joined Polaris Robotics.",
      tags: ["conversation"],
      importance: 0.5,
      metadata: { source: { timestamp: "2025-06-01T00:00:00.000Z" } }
    });
    await store.put({
      scope: "session",
      ownerId: "u1",
      agentId: "a1",
      sessionId: "t1",
      kind: "episodic",
      content: "Polaris Robotics is headquartered in Osaka.",
      tags: ["conversation"],
      importance: 0.5,
      metadata: { source: { timestamp: "2025-06-02T00:00:00.000Z" } }
    });

    // Direct unit check on unifySubjectAttribute
    const all = await store.list(undefined, { identity: { ownerId: "u1", agentId: "a1", sessionId: "t1" } });
    const recOld = all.find((r) => r.content.includes("Helios Labs."))!;
    const recNew = all.find((r) => r.content.includes("Polaris Robotics."))!;
    const unified = resolveExtractedFactClaims({
      query: "What is the current employer of Nadia?",
      records: [recOld, recNew],
      unifySubjectAttribute: { subject: "Nadia", attribute: "employer" },
      claims: [
        { recordId: recOld.id, subject: "Nadia", attribute: "employer", value: "Helios Labs" },
        { recordId: recNew.id, subject: "Nadia", attribute: "company", value: "Polaris Robotics" }
      ]
    });
    expect(unified?.groups.length).toBe(1);
    expect(unified?.groups[0]?.current?.value).toBe("Polaris Robotics");
    expect(unified?.groups[0]?.superseded[0]?.value).toBe("Helios Labs");

    // Full end-to-end multi-hop check using planned decomposition + LSM entity posting scan
    const extractor = createModelFactResolveExtractor({
      complete: (prompt) => {
        if (prompt.includes("Decompose QUESTION")) {
          return JSON.stringify({
            hops: [
              { subject: "Nadia", attribute: "employer", question: "What is the current employer of Nadia?" },
              { attribute: "headquarters", question: "Where is {{PREV}} headquartered?" }
            ]
          });
        }
        const jsonStart = prompt.lastIndexOf('{"question":');
        const payload = JSON.parse(prompt.slice(jsonStart)) as { question: string; records: { ref?: number; recordId?: string; content: string }[] };
        const claims: { ref?: number; recordId?: string; subject: string; attribute: string; value: string; cardinality: string }[] = [];
        if (payload.question.startsWith("What is the current employer of Nadia")) {
          for (const r of payload.records) {
            if (r.content.includes("Helios Labs.")) claims.push({ ...(r.ref !== undefined ? { ref: r.ref } : { recordId: r.recordId! }), subject: "Nadia", attribute: "employer", value: "Helios Labs", cardinality: "single" });
            if (r.content.includes("Polaris Robotics.")) claims.push({ ...(r.ref !== undefined ? { ref: r.ref } : { recordId: r.recordId! }), subject: "Nadia", attribute: "workplace", value: "Polaris Robotics", cardinality: "single" });
          }
          return JSON.stringify({ claims });
        }
        for (const r of payload.records) {
          if (r.content.includes("Osaka")) claims.push({ ...(r.ref !== undefined ? { ref: r.ref } : { recordId: r.recordId! }), subject: "Polaris Robotics", attribute: "headquarters", value: "Osaka", cardinality: "single" });
        }
        return JSON.stringify({ claims });
      }
    });

    const mh = await resolveMultiHopFacts({
      store,
      query: { text: "Where is Nadia's current employer headquartered?", scopes: ["session"], ownerId: "u1", agentId: "a1", sessionId: "t1" },
      extractor,
      maxHops: 2,
      verifyBridge: true
    });
    expect(mh.steps.length).toBe(2);
    expect(mh.resolved?.text).toContain("Polaris Robotics");
    expect(mh.resolved?.text).toContain("Osaka");
  });

  it("Stage-3 Verifier performs 1-hop iterative gap recovery and computes exact deterministic UTC calendar deltas", async () => {
    const store = new InMemoryMemoryStore({ ingestSeq: true, lexicalWhenUnembedded: true });
    await store.put({
      scope: "session", ownerId: "u2", agentId: "a2", sessionId: "t2",
      content: "I bought my gravel bicycle on March 14, 2023 and registered for the Pacific Gran Fondo.",
      tags: ["conversation"], importance: 0.3,
      metadata: { turnRole: "user", source: { sessionId: "s1", timestamp: "2023-03-14T10:00:00.000Z", speaker: "owner-u2", role: "user", index: 1 } }
    });
    await store.put({
      scope: "session", ownerId: "u2", agentId: "a2", sessionId: "t2",
      content: "Yesterday I crossed the finish line of the Pacific Gran Fondo with a personal best.",
      tags: ["conversation"], importance: 0.3,
      metadata: { turnRole: "user", source: { sessionId: "s2", timestamp: "2023-05-03T10:00:00.000Z", speaker: "owner-u2", role: "user", index: 2 } }
    });
    const rawTurns = await store.list(undefined, { identity: { ownerId: "u2", agentId: "a2", sessionId: "t2" } });
    const s1Rec = rawTurns.find((r) => r.content.includes("gravel bicycle"))!;
    await store.put({
      scope: "session", ownerId: "u2", agentId: "a2", sessionId: "t2",
      content: "Session digest s1",
      tags: ["session-digest"], importance: 0.5,
      metadata: {
        sessionDigest: {
          version: "session-digest/v1",
          sessionId: "s1",
          startedAt: "2023-03-14T10:00:00.000Z",
          turnCount: 1,
          sentences: [{ text: "User bought a gravel bicycle and registered for the Pacific Gran Fondo.", sourceId: s1Rec.id }]
        }
      }
    });
    const admitted = await store.list(undefined, { identity: { ownerId: "u2", agentId: "a2", sessionId: "t2" } });

    let verifierCalls = 0;
    const buf = await runBarMemReconstructiveRetrieval({
      query: "How many days elapsed between buying the gravel bicycle and finishing my target endurance event?",
      admittedRecords: admitted,
      tokenBudget: 8000,
      options: {
        enabled: true,
        verifyEvidence: true,
        maxFollowUpHops: 1,
        currentDate: "2023-05-20",
        scoutComplete: () => JSON.stringify({
          intent: "temporal",
          evidenceStatus: "partial",
          candidateRefs: [1],
          searchTerms: ["bicycle"],
          entities: []
        }),
        verifierComplete: (prompt) => {
          verifierCalls += 1;
          if (verifierCalls === 1) {
            expect(prompt).toContain("Pacific Gran Fondo");
            return JSON.stringify({
              sufficient: false,
              followUpSearchTerms: ["Pacific Gran Fondo finish"],
              evidenceStatus: "partial",
              attributionCheck: "confirmed",
              evidenceItems: [{ date: "2023-03-14", speaker: "User", fact: "Bought gravel bicycle", quote: "bought my gravel bicycle on March 14, 2023" }],
              datedEvents: [{ label: "Bought gravel bicycle", validDate: "2023-03-14", txDate: "2023-03-14" }],
              updateChain: []
            });
          }
          expect(prompt).toContain("crossed the finish line");
          return JSON.stringify({
            sufficient: true,
            followUpSearchTerms: [],
            evidenceStatus: "found",
            attributionCheck: "confirmed",
            evidenceItems: [
              { date: "2023-03-14", speaker: "User", fact: "Bought gravel bicycle", quote: "bought my gravel bicycle on March 14, 2023" },
              { date: "2023-05-02", speaker: "User", fact: "Finished Pacific Gran Fondo", quote: "Yesterday I crossed the finish line of the Pacific Gran Fondo" }
            ],
            datedEvents: [
              { label: "Bought gravel bicycle", validDate: "2023-03-14", txDate: "2023-03-14" },
              { label: "Finished Pacific Gran Fondo", validDate: "2023-05-02", txDate: "2023-05-03" }
            ],
            updateChain: []
          });
        }
      }
    });

    expect(buf).toBeDefined();
    expect(verifierCalls).toBe(2);
    expect(buf?.diagnostics.verifierCalled).toBe(true);
    expect(buf?.diagnostics.followUpTriggered).toBe(true);
    expect(buf?.diagnostics.gateMode).toBe("factual-verified");
    // Exact deterministic UTC delta between 2023-03-14 and 2023-05-02 is 49 days / 7 weeks!
    expect(buf?.text).toContain("49 days / 7 weeks");
    expect(buf?.text).toContain("18 days / 2 weeks 4 days before Current Date");
  });

  it("zooms same-chunk atomic statement neighbors to resolve pronoun-split multi-hop updates", async () => {
    const store = new InMemoryMemoryStore({ ingestSeq: true, lexicalWhenUnembedded: true });
    // Chunk 1: older 1-sentence employer
    await store.put({
      scope: "session", ownerId: "u3", agentId: "a3", sessionId: "t3",
      content: "Eleanor Vance worked at OldHarbor Corp.",
      tags: ["conversation"], importance: 0.5,
      metadata: { atomic: { version: "atomic-record/v1", sourceChunkId: "c1", statementIndex: 0, statementCount: 1, charStart: 0, charEnd: 39 } }
    });
    // Chunk 2: newer 2-sentence update where sentence 1 names Eleanor Vance and sentence 2 updates via pronoun "She"!
    await store.put({
      scope: "session", ownerId: "u3", agentId: "a3", sessionId: "t3",
      content: "Eleanor Vance announced a major career move this spring.",
      tags: ["conversation"], importance: 0.5,
      metadata: { atomic: { version: "atomic-record/v1", sourceChunkId: "c2", statementIndex: 0, statementCount: 2, charStart: 0, charEnd: 56 } }
    });
    await store.put({
      scope: "session", ownerId: "u3", agentId: "a3", sessionId: "t3",
      content: "She is now lead architect at Veridian Studio.",
      tags: ["conversation"], importance: 0.5,
      metadata: { atomic: { version: "atomic-record/v1", sourceChunkId: "c2", statementIndex: 1, statementCount: 2, charStart: 57, charEnd: 102 } }
    });
    // Chunk 3: Veridian Studio HQ also pronoun-split across 2 sentences!
    await store.put({
      scope: "session", ownerId: "u3", agentId: "a3", sessionId: "t3",
      content: "Veridian Studio expanded rapidly across Europe.",
      tags: ["conversation"], importance: 0.5,
      metadata: { atomic: { version: "atomic-record/v1", sourceChunkId: "c3", statementIndex: 0, statementCount: 2, charStart: 0, charEnd: 47 } }
    });
    await store.put({
      scope: "session", ownerId: "u3", agentId: "a3", sessionId: "t3",
      content: "Its headquarters moved permanently to Zurich.",
      tags: ["conversation"], importance: 0.5,
      metadata: { atomic: { version: "atomic-record/v1", sourceChunkId: "c3", statementIndex: 1, statementCount: 2, charStart: 48, charEnd: 93 } }
    });

    const extractor = createModelFactResolveExtractor({
      complete: (prompt) => {
        if (prompt.includes("Decompose QUESTION")) {
          return JSON.stringify({
            hops: [
              { subject: "Eleanor Vance", attribute: "employer", question: "What is Eleanor Vance's current employer?" },
              { attribute: "headquarters", question: "Where is {{PREV}} headquartered?" }
            ]
          });
        }
        const jsonStart = prompt.lastIndexOf('{"question":');
        const payload = JSON.parse(prompt.slice(jsonStart)) as { question: string; records: { ref?: number; content: string }[] };
        const claims: { ref?: number; subject: string; attribute: string; value: string; cardinality: string }[] = [];
        if (payload.question.startsWith("What is Eleanor Vance")) {
          for (const r of payload.records) {
            if (r.content.includes("OldHarbor Corp")) claims.push({ ref: r.ref!, subject: "Eleanor Vance", attribute: "employer", value: "OldHarbor Corp", cardinality: "single" });
            if (r.content.includes("Veridian Studio")) claims.push({ ref: r.ref!, subject: "Eleanor Vance", attribute: "employer", value: "Veridian Studio", cardinality: "single" });
          }
          return JSON.stringify({ claims });
        }
        for (const r of payload.records) {
          if (r.content.includes("Zurich")) claims.push({ ref: r.ref!, subject: "Veridian Studio", attribute: "headquarters", value: "Zurich", cardinality: "single" });
        }
        return JSON.stringify({ claims });
      }
    });

    const mh = await resolveMultiHopFacts({
      store,
      query: { text: "Where is Eleanor Vance's current employer headquartered?", scopes: ["session"], ownerId: "u3", agentId: "a3", sessionId: "t3" },
      extractor,
      maxHops: 2,
      verifyBridge: true
    });
    expect(mh.steps.length).toBe(2);
    expect(mh.resolved?.text).toContain("Veridian Studio");
    expect(mh.resolved?.text).toContain("Zurich");
  });
});
