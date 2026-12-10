import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import { buildBarMemEntityHubs } from "./entity-hub.js";
import { resolveBarMemMultiHop } from "./multihop-bridge.js";
import { buildBarMemPostingIndex, expandEntityAliases } from "./posting-index.js";
import { runBarMemReconstructiveRetrieval } from "./reconstructive-loop.js";
import { buildParticipantProfileSchema } from "./user-profile.js";

function makeRecord(input: {
  id: string;
  content: string;
  ingestSeq: number;
  sessionId?: string;
  timestamp?: string;
  speaker?: string;
  role?: "user" | "assistant";
  sourceChunkId?: string;
  statementIndex?: number;
}): MemoryRecord {
  const ts = input.timestamp ?? `2025-01-${String(Math.min(28, 1 + input.ingestSeq)).padStart(2, "0")}T10:00:00.000Z`;
  return {
    id: input.id,
    scope: "session",
    ownerId: "owner-test",
    agentId: "agent-test",
    sessionId: "thread-test",
    content: input.content,
    tags: ["conversation"],
    importance: 0.5,
    createdAt: ts,
    updatedAt: ts,
    metadata: {
      ingestSeq: input.ingestSeq,
      turnRole: input.role ?? "user",
      source: {
        sessionId: input.sessionId ?? "sess-01",
        speaker: input.speaker ?? "User",
        role: input.role ?? "user",
        timestamp: ts,
        index: input.ingestSeq
      },
      ...(input.sourceChunkId !== undefined
        ? { atomic: { sourceChunkId: input.sourceChunkId, statementIndex: input.statementIndex ?? 0 } }
        : {})
    }
  };
}

describe("BAR-Mem v3 — Alias Expansion, Entity Hubs, Iterative 3-Hop Bridge & Contradiction-Aware Synthesis", () => {
  it("expands clean entity aliases and ranks exact > alias > all-token strictly ingestSeq DESC", () => {
    const aliases = expandEntityAliases("Dr. Helena Brooks (Boston)");
    expect(aliases).toContain("dr. helena brooks (boston)");
    expect(aliases).toContain("helena brooks");
    expect(aliases).toContain("boston");

    const corpAliases = expandEntityAliases("Kestrel Robotics, Inc.");
    expect(corpAliases).toContain("kestrel robotics");

    const records: MemoryRecord[] = [
      makeRecord({ id: "r1", ingestSeq: 10, content: "Helena Brooks worked at SolarWave in 2022." }),
      makeRecord({ id: "r2", ingestSeq: 20, content: "Dr. Helena Brooks joined Orion Labs in 2024." }),
      makeRecord({ id: "r3", ingestSeq: 30, content: "Helena Brooks relocated to Zurich." })
    ];
    const index = buildBarMemPostingIndex(records);
    const hits = index.lookupEntityRecordsWithAliases!("Dr. Helena Brooks", { maxRecords: 10 });
    expect(hits.length).toBe(3);
    // Exact match r2 comes first, then alias matches newest-first (r3 before r1).
    expect(hits[0]!.record.id).toBe("r2");
    expect(hits[0]!.matchTier).toBe("exact");
    expect(hits[1]!.record.id).toBe("r3");
    expect(hits[1]!.matchTier).toBe("alias");
    expect(hits[2]!.record.id).toBe("r1");
  });

  it("builds deterministic Compiled-Timeline Entity Hubs with chronological progression and bridge neighbors", () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "r1", ingestSeq: 1, sessionId: "s1", timestamp: "2025-02-01T10:00:00Z", content: "Nadia founded Orion Labs in Denver." }),
      makeRecord({ id: "r2", ingestSeq: 2, sessionId: "s2", timestamp: "2025-03-10T10:00:00Z", content: "Orion Labs moved its headquarters to Lisbon." }),
      makeRecord({ id: "r3", ingestSeq: 3, sessionId: "s3", timestamp: "2025-04-05T10:00:00Z", content: "Orion Labs acquired Helios Studio for $40M." }),
      makeRecord({ id: "r4", ingestSeq: 4, sessionId: "s4", timestamp: "2025-05-01T10:00:00Z", content: "Helios Studio is led by director Tarek Mansour." })
    ];
    const index = buildBarMemPostingIndex(records);
    const hubs = buildBarMemEntityHubs(index);

    const orion = hubs.resolveHub("Orion Labs");
    expect(orion).toBeDefined();
    expect(orion!.mentionCount).toBe(3);
    expect(orion!.hasMultipleStates).toBe(true);
    expect(orion!.mentions[0]!.isLatestForEntity).toBe(false);
    expect(orion!.mentions[2]!.isLatestForEntity).toBe(true);

    const bridges = hubs.findBridgeNeighbors("Orion Labs", ["director", "led"]);
    expect(bridges.length).toBeGreaterThan(0);
    expect(bridges[0]!.hub.displayName).toContain("Helios Studio");

    const rendered = hubs.renderTimelines(["Orion Labs", "Helios Studio"]);
    expect(rendered).toBeDefined();
    expect(rendered!).toContain("[Entity Hub: Orion Labs");
    expect(rendered!).toContain("[EARLIER |");
    expect(rendered!).toContain("[LATEST |");

    // Erasure safety: erased records must never leak into Entity Hubs.
    const erasedIndex = buildBarMemPostingIndex(records, { erasedRecordIds: new Set(["r3"]) });
    const erasedHubs = buildBarMemEntityHubs(erasedIndex);
    expect(erasedHubs.resolveHub("Orion Labs")!.mentionCount).toBe(2);
  });

  it("resolves a 3-hop entity-bridge chain with superseded intermediate updates via resolveBarMemMultiHop", async () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "r1", ingestSeq: 10, content: "Valeria Park previously worked at Redstone Press." }),
      makeRecord({ id: "r2", ingestSeq: 50, content: "Valeria Park now works at Vega Instruments." }),
      makeRecord({ id: "r3", ingestSeq: 80, content: "Vega Instruments was acquired by Meridian Group in 2023." }),
      makeRecord({ id: "r4", ingestSeq: 120, content: "Vega Instruments was later acquired by Solstice Holdings in 2025." }),
      makeRecord({ id: "r5", ingestSeq: 150, content: "The headquarters of Solstice Holdings is located in Reykjavik." })
    ];

    const calls: string[] = [];
    const mockComplete = async (prompt: string): Promise<string> => {
      calls.push(prompt);
      if (calls.length === 1) {
        return JSON.stringify({
          isMultiHop: true,
          estimatedHops: 3,
          seedEntities: ["Valeria Park"],
          hops: [
            { hop: 1, targetRelation: "current employer", expectedEntityType: "company" },
            { hop: 2, targetRelation: "acquiring parent company", expectedEntityType: "company" },
            { hop: 3, targetRelation: "headquarters city", expectedEntityType: "city" }
          ],
          searchKeywords: ["employer", "acquired", "headquarters"],
          temporalOrUpdate: true
        });
      }
      if (calls.length === 2) {
        expect(prompt).toContain("seq=50");
        return JSON.stringify({
          resolvedValue: "Vega Instruments",
          winningSeq: 50,
          supersededValues: [{ value: "Redstone Press", seq: 10 }],
          needsNextHop: true,
          nextEntity: "Vega Instruments",
          nextEntityAliases: [],
          nextRelation: "acquiring parent company",
          confidence: "high"
        });
      }
      if (calls.length === 3) {
        expect(prompt).toContain("seq=120");
        return JSON.stringify({
          resolvedValue: "Solstice Holdings",
          winningSeq: 120,
          supersededValues: [{ value: "Meridian Group", seq: 80 }],
          needsNextHop: true,
          nextEntity: "Solstice Holdings",
          nextEntityAliases: [],
          nextRelation: "headquarters city",
          confidence: "high"
        });
      }
      expect(prompt).toContain("seq=150");
      return JSON.stringify({
        resolvedValue: "Reykjavik",
        winningSeq: 150,
        supersededValues: [],
        needsNextHop: false,
        nextEntity: null,
        nextEntityAliases: [],
        nextRelation: null,
        confidence: "high"
      });
    };

    const res = await resolveBarMemMultiHop({
      query: "Where is the headquarters of the company that acquired Valeria Park's current employer?",
      admittedRecords: records,
      options: { complete: mockComplete, maxHops: 3 }
    });

    expect(res.finalAnswerCandidate).toBe("Reykjavik");
    expect(res.hops.length).toBe(3);
    expect(res.diagnostics.hopsResolved).toBe(3);
    expect(res.diagnostics.supersededCount).toBe(2);
    expect(res.diagnostics.stopReason).toBe("resolved");
    expect(res.contextText).toContain("SUPERSEDED earlier: \"Redstone Press\" (seq=#10)");
    expect(res.contextText).toContain("SUPERSEDED earlier: \"Meridian Group\" (seq=#80)");
    expect(res.contextText).toContain("Step 3 [FINAL | CURRENT @ seq=#150");
    expect(res.contextText).toContain("Reykjavik");
  });

  it("supports up to 3-hop bridge follow-up, Entity Hubs, and contradiction/attribution alerts in runBarMemReconstructiveRetrieval", async () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "t1", ingestSeq: 1, sessionId: "s1", timestamp: "2025-01-05T10:00:00Z", speaker: "Nadia", content: "I switched my studio monitor brand from Apex to NordSound." }),
      makeRecord({ id: "t2", ingestSeq: 2, sessionId: "s2", timestamp: "2025-02-14T10:00:00Z", speaker: "Tarek", content: "NordSound is manufactured in Gothenburg by Kestrel Acoustics." }),
      makeRecord({ id: "t3", ingestSeq: 3, sessionId: "s3", timestamp: "2025-03-20T10:00:00Z", speaker: "Nadia", content: "Update: I actually replaced NordSound with PulseAudio Pro last week." })
    ];

    let verifierCalls = 0;
    const buffer = await runBarMemReconstructiveRetrieval({
      query: "What studio monitor brand does Nadia currently use, and where was her previous brand manufactured?",
      admittedRecords: records,
      tokenBudget: 8000,
      options: {
        enabled: true,
        verifyEvidence: true,
        maxFollowUpHops: 3,
        enableEntityHubs: true,
        compactVerifiedContext: true,
        currentDate: "2025-04-01",
        verifierComplete: async (prompt) => {
          verifierCalls += 1;
          if (verifierCalls === 1) {
            return JSON.stringify({
              sufficient: false,
              followUpSearchTerms: ["manufactured", "Kestrel Acoustics"],
              bridgeEntities: ["NordSound"],
              evidenceStatus: "partial",
              attributionCheck: "confirmed",
              evidenceItems: [
                { date: "2025-01-05", speaker: "Nadia", status: "superseded", supersededBy: "2025-03-20", fact: "Nadia used NordSound monitors.", quote: "switched my studio monitor brand from Apex to NordSound" }
              ],
              datedEvents: [],
              updateChain: [
                { entity: "Nadia", attribute: "studio monitor brand", earlierDate: "2025-01-05", earlierValue: "NordSound", latestDate: "2025-03-20", latestValue: "PulseAudio Pro", superseded: true, contradiction: false }
              ],
              notes: "Need manufacturing location of NordSound."
            });
          }
          expect(prompt).toContain("Gothenburg");
          return JSON.stringify({
            sufficient: true,
            followUpSearchTerms: [],
            bridgeEntities: [],
            evidenceStatus: "found",
            attributionCheck: "confirmed",
            evidenceItems: [
              { date: "2025-03-20", validDate: "2025-03-13", speaker: "Nadia", status: "current", fact: "Nadia currently uses PulseAudio Pro monitors.", quote: "replaced NordSound with PulseAudio Pro" },
              { date: "2025-02-14", speaker: "Tarek", status: "current", fact: "NordSound is manufactured in Gothenburg.", quote: "NordSound is manufactured in Gothenburg" }
            ],
            datedEvents: [{ label: "Replaced NordSound with PulseAudio Pro", validDate: "2025-03-13", txDate: "2025-03-20" }],
            updateChain: [
              { entity: "Nadia", attribute: "studio monitor brand", earlierDate: "2025-01-05", earlierValue: "NordSound", latestDate: "2025-03-20", latestValue: "PulseAudio Pro", superseded: true, contradiction: false }
            ]
          });
        }
      }
    });

    expect(buffer).toBeDefined();
    expect(verifierCalls).toBe(2);
    expect(buffer!.diagnostics.followUpTriggered).toBe(true);
    expect(buffer!.text).toContain("[SUPERSEDED 2025-01-05: NordSound] -> [CURRENT 2025-03-20: PulseAudio Pro]");
    expect(buffer!.text).toContain("Gothenburg");
  });

  it("emits strict ABSENT/MISMATCH alert banner when Verifier detects speaker swap", async () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "t1", ingestSeq: 1, sessionId: "s1", timestamp: "2025-05-01T10:00:00Z", speaker: "Tarek", content: "I ran my first marathon in Prague." })
    ];
    const buffer = await runBarMemReconstructiveRetrieval({
      query: "Where did Nadia run her first marathon?",
      admittedRecords: records,
      tokenBudget: 4000,
      options: {
        enabled: true,
        verifyEvidence: true,
        maxFollowUpHops: 0,
        verifierComplete: async () =>
          JSON.stringify({
            sufficient: true,
            followUpSearchTerms: [],
            bridgeEntities: [],
            evidenceStatus: "absent",
            attributionCheck: "mismatch",
            evidenceItems: [],
            datedEvents: [],
            updateChain: [],
            notes: "Tarek ran the marathon in Prague, not Nadia."
          })
      }
    });
    expect(buffer).toBeDefined();
    expect(buffer!.gate.mode).toBe("factual-cautious");
    expect(buffer!.text).toContain("Verification alert [ABSENT/MISMATCH]");
    expect(buffer!.gate.policyAddendum).toContain("STRICT ABSTENTION & ATTRIBUTION ALERT");
  });

  it("deterministically overrides a stale LLM resolvedValue using argmax(seq) over grounded claims", async () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "r1", ingestSeq: 12, content: "Helios Studio is headquartered in Lyon." }),
      makeRecord({ id: "r2", ingestSeq: 95, content: "Helios Studio moved its headquarters to Basel." })
    ];
    let step = 0;
    const res = await resolveBarMemMultiHop({
      query: "Where is Helios Studio headquartered?",
      admittedRecords: records,
      options: {
        complete: async () => {
          step += 1;
          if (step === 1) {
            return JSON.stringify({
              isMultiHop: false,
              estimatedHops: 1,
              seedEntities: ["Helios Studio"],
              hops: [{ hop: 1, targetRelation: "headquarters" }],
              searchKeywords: ["headquarters"],
              temporalOrUpdate: true
            });
          }
          // Simulate a small LLM mistakenly choosing the stale seq=12 as resolvedValue while listing seq=95 in claims!
          return JSON.stringify({
            claims: [
              { value: "Lyon", seq: 12 },
              { value: "Basel", seq: 95 }
            ],
            resolvedValue: "Lyon",
            winningSeq: 12,
            supersededValues: [],
            needsNextHop: false,
            confidence: "high"
          });
        }
      }
    });
    expect(res.finalAnswerCandidate).toBe("Basel");
    expect(res.hops[0]!.winningSeq).toBe(95);
    expect(res.hops[0]!.supersededValues[0]!.value).toBe("Lyon");
    expect(res.hops[0]!.supersededValues[0]!.seq).toBe(12);
  });

  it("retains relation-relevant entity postings for high-frequency entities despite 80+ newer unrelated records", async () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "r_old", ingestSeq: 5, content: "Meridian Harbor was founded by Architect Solis." }),
      makeRecord({ id: "r_new", ingestSeq: 12, content: "Meridian Harbor was actually founded by Engineer Kael." }),
      ...Array.from({ length: 85 }, (_, i) =>
        makeRecord({
          id: `noise_${i}`,
          ingestSeq: 20 + i,
          content: `Meridian Harbor logged routine cargo manifest #${i + 100}.`
        })
      )
    ];
    let seenPrompt = "";
    let step = 0;
    const res = await resolveBarMemMultiHop({
      query: "Who founded Meridian Harbor?",
      admittedRecords: records,
      options: {
        maxCandidatesPerHop: 24,
        complete: async (prompt) => {
          step += 1;
          if (step === 1) {
            return JSON.stringify({
              isMultiHop: false,
              estimatedHops: 1,
              seedEntities: ["Meridian Harbor"],
              hops: [{ hop: 1, targetRelation: "founder" }],
              searchKeywords: ["founded", "founder"],
              temporalOrUpdate: true
            });
          }
          seenPrompt = prompt;
          return JSON.stringify({
            claims: [
              { value: "Architect Solis", seq: 5 },
              { value: "Engineer Kael", seq: 12 }
            ],
            resolvedValue: "Engineer Kael",
            winningSeq: 12,
            supersededValues: [{ value: "Architect Solis", seq: 5 }],
            needsNextHop: false,
            confidence: "high"
          });
        }
      }
    });
    expect(seenPrompt).toContain("Architect Solis");
    expect(seenPrompt).toContain("Engineer Kael");
    expect(res.finalAnswerCandidate).toBe("Engineer Kael");
    expect(res.hops[0]!.winningSeq).toBe(12);
    expect(res.hops[0]!.supersededValues[0]!.value).toBe("Architect Solis");
  });

  it("preserves fine-grained L0 user preferences and constraints alongside digests and inside Entity Hubs (BAR-Mem v3.1)", () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "u1", ingestSeq: 1, sessionId: "s1", timestamp: "2025-01-03T10:00:00Z", content: "I prefer light-roast pour-over coffee from Kestrel Roasters and I am lactose intolerant." }),
      ...Array.from({ length: 8 }, (_, i) =>
        makeRecord({
          id: `n_${i}`,
          ingestSeq: 2 + i,
          sessionId: `s${i + 2}`,
          timestamp: `2025-01-${String(5 + i).padStart(2, "0")}T10:00:00Z`,
          content: `Kestrel Roasters posted opening hours update #${i + 1}.`
        })
      ),
      {
        id: "d1",
        scope: "session",
        ownerId: "owner-test",
        agentId: "agent-test",
        sessionId: "thread-test",
        content: "User talked about morning drinks.",
        tags: ["session-digest"],
        importance: 0.7,
        createdAt: "2025-01-03T11:00:00.000Z",
        updatedAt: "2025-01-03T11:00:00.000Z",
        metadata: {
          sessionDigest: {
            version: "session-digest/v1",
            sessionId: "s1",
            startedAt: "2025-01-03T10:00:00.000Z",
            endedAt: "2025-01-03T10:05:00.000Z",
            turnCount: 1,
            sentences: [{ text: "User mentioned stopping by Kestrel Roasters.", sourceId: "u1" }]
          }
        }
      }
    ];

    const index = buildBarMemPostingIndex(records);
    // Even though a compressed digest exists that omitted lactose intolerance & light-roast preference,
    // BAR-Mem v3.1 preserves the lossless L0 preference & constraint clauses in Participant Profile Schema!
    const profile = buildParticipantProfileSchema(index, { query: "Can you recommend a cafe drink for me?" });
    expect(profile).toBeDefined();
    expect(profile!.text).toContain("lactose intolerant");
    expect(profile!.text).toContain("light-roast pour-over coffee");

    // Entity Hub retains the preference assertion even when 8 newer neutral mentions push u1 out of the 4-mention window!
    const hubs = buildBarMemEntityHubs(index);
    const kestrel = hubs.resolveHub("Kestrel Roasters");
    expect(kestrel).toBeDefined();
    expect(kestrel!.preferenceAssertions?.length).toBeGreaterThanOrEqual(1);
    const timeline = hubs.renderTimelines(["Kestrel Roasters"], { maxMentionsPerHub: 3 });
    expect(timeline).toBeDefined();
    expect(timeline!).toContain("lactose intolerant");

    // Erasure safety: erasing u1 removes it from both profile and Entity Hub preference assertions.
    const erasedIdx = buildBarMemPostingIndex(records, { erasedRecordIds: new Set(["u1"]) });
    const erasedProfile = buildParticipantProfileSchema(erasedIdx, { query: "cafe drink" });
    expect(erasedProfile?.text ?? "").not.toContain("lactose intolerant");
    const erasedHub = buildBarMemEntityHubs(erasedIdx).resolveHub("Kestrel Roasters");
    expect(erasedHub?.preferenceAssertions ?? []).toEqual([]);
  });

  it("allocates zoomed turns round-robin across all matching sessions for multi-session aggregation (BAR-Mem v3.1)", async () => {
    const records: MemoryRecord[] = [];
    let seq = 1;
    for (let s = 1; s <= 16; s += 1) {
      const sid = `sess-${String(s).padStart(2, "0")}`;
      const ts = `2025-02-${String(s).padStart(2, "0")}T10:00:00.000Z`;
      records.push(makeRecord({ id: `s${s}_pre`, ingestSeq: seq++, sessionId: sid, timestamp: ts, content: `Opening chatter for session ${s}.` }));
      records.push(makeRecord({ id: `s${s}_hit`, ingestSeq: seq++, sessionId: sid, timestamp: ts, content: `I completed watercolor painting #${s} called Horizon ${s}.` }));
      records.push(makeRecord({ id: `s${s}_post`, ingestSeq: seq++, sessionId: sid, timestamp: ts, role: "assistant", speaker: "Assistant", content: `Nice job on watercolor painting #${s}!` }));
    }

    const buffer = await runBarMemReconstructiveRetrieval({
      query: "How many watercolor paintings did I complete in total across all sessions?",
      admittedRecords: records,
      tokenBudget: 16000,
      options: {
        enabled: true,
        maxZoomSessions: 16,
        maxZoomTurns: 20, // Intentionally tighter than 16*3=48 to prove round-robin guarantees ALL 16 sessions first!
        zoomNeighborRadius: 1
      }
    });

    expect(buffer).toBeDefined();
    expect(buffer!.diagnostics.intent).toBe("aggregate");
    expect(buffer!.clusters.length).toBe(16);
    for (let s = 1; s <= 16; s += 1) {
      expect(buffer!.text).toContain(`Horizon ${s}`);
    }
  });

  it("audits cross-session completeness via Unzoomed Session Hints and dereferences missingRefs on follow-up hop (BAR-Mem v3.1)", async () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "t1", ingestSeq: 1, sessionId: "s1", timestamp: "2025-03-01T10:00:00Z", content: "I attended a ceramic glazing workshop in Kyoto." }),
      makeRecord({ id: "t2", ingestSeq: 2, sessionId: "s2", timestamp: "2025-03-10T10:00:00Z", content: "I attended a woodblock printmaking workshop in Osaka." }),
      {
        id: "d1",
        scope: "session",
        ownerId: "owner-test",
        agentId: "agent-test",
        sessionId: "thread-test",
        content: "Session 1 digest",
        tags: ["session-digest"],
        importance: 0.7,
        createdAt: "2025-03-01T11:00:00.000Z",
        updatedAt: "2025-03-01T11:00:00.000Z",
        metadata: {
          sessionDigest: {
            version: "session-digest/v1",
            sessionId: "s1",
            startedAt: "2025-03-01T10:00:00.000Z",
            endedAt: "2025-03-01T10:05:00.000Z",
            turnCount: 1,
            sentences: [{ text: "User attended a ceramic glazing workshop in Kyoto.", sourceId: "t1" }]
          }
        }
      },
      {
        id: "d2",
        scope: "session",
        ownerId: "owner-test",
        agentId: "agent-test",
        sessionId: "thread-test",
        content: "Session 2 digest",
        tags: ["session-digest"],
        importance: 0.7,
        createdAt: "2025-03-10T11:00:00.000Z",
        updatedAt: "2025-03-10T11:00:00.000Z",
        metadata: {
          sessionDigest: {
            version: "session-digest/v1",
            sessionId: "s2",
            startedAt: "2025-03-10T10:00:00.000Z",
            endedAt: "2025-03-10T10:05:00.000Z",
            turnCount: 1,
            sentences: [{ text: "User attended a woodblock printmaking workshop in Osaka.", sourceId: "t2" }]
          }
        }
      }
    ];

    let verifierCalls = 0;
    const buffer = await runBarMemReconstructiveRetrieval({
      query: "How many workshops did I attend in total?",
      admittedRecords: records,
      tokenBudget: 8000,
      options: {
        enabled: true,
        verifyEvidence: true,
        maxFollowUpHops: 2,
        scoutComplete: async () =>
          JSON.stringify({
            intent: "aggregate",
            evidenceStatus: "found",
            candidateRefs: [1], // Intentionally misses ref 2 on initial scout!
            searchTerms: ["ceramic"],
            entities: []
          }),
        verifierComplete: async (prompt) => {
          verifierCalls += 1;
          if (verifierCalls === 1) {
            expect(prompt).toContain("Unzoomed Session Hints");
            expect(prompt).toContain("ref=2");
            return JSON.stringify({
              sufficient: false,
              missingRefs: [2],
              followUpSearchTerms: [],
              bridgeEntities: [],
              evidenceStatus: "partial",
              attributionCheck: "confirmed",
              evidenceItems: [
                { date: "2025-03-01", speaker: "User", status: "current", fact: "Attended ceramic glazing workshop in Kyoto.", quote: "ceramic glazing workshop in Kyoto" }
              ],
              datedEvents: [],
              updateChain: []
            });
          }
          expect(prompt).toContain("woodblock printmaking workshop in Osaka");
          return JSON.stringify({
            sufficient: true,
            missingRefs: [],
            followUpSearchTerms: [],
            bridgeEntities: [],
            evidenceStatus: "found",
            attributionCheck: "confirmed",
            evidenceItems: [
              { date: "2025-03-01", speaker: "User", status: "current", fact: "Attended ceramic glazing workshop in Kyoto.", quote: "ceramic glazing workshop in Kyoto" },
              { date: "2025-03-10", speaker: "User", status: "current", fact: "Attended woodblock printmaking workshop in Osaka.", quote: "woodblock printmaking workshop in Osaka" }
            ],
            datedEvents: [],
            updateChain: []
          });
        }
      }
    });

    expect(buffer).toBeDefined();
    expect(verifierCalls).toBe(2);
    expect(buffer!.diagnostics.followUpTriggered).toBe(true);
    expect(buffer!.diagnostics.verifiedEvidenceCount).toBe(2);
    expect(buffer!.text).toContain("woodblock printmaking workshop in Osaka");
  });

  it("frames attribution mismatch items distinctly so mismatched-speaker facts never appear as affirmative evidence (BAR-Mem v3.1)", async () => {
    const records: MemoryRecord[] = [
      makeRecord({ id: "t1", ingestSeq: 1, sessionId: "s1", timestamp: "2025-05-01T10:00:00Z", speaker: "Tarek", content: "I hiked the Dolomites trail last summer." })
    ];
    const buffer = await runBarMemReconstructiveRetrieval({
      query: "Which trail did Nadia hike last summer?",
      admittedRecords: records,
      tokenBudget: 4000,
      options: {
        enabled: true,
        verifyEvidence: true,
        maxFollowUpHops: 0,
        verifierComplete: async () =>
          JSON.stringify({
            sufficient: true,
            missingRefs: [],
            followUpSearchTerms: [],
            bridgeEntities: [],
            evidenceStatus: "absent",
            attributionCheck: "mismatch",
            evidenceItems: [
              { date: "2025-05-01", speaker: "Tarek", status: "current", fact: "Tarek hiked the Dolomites trail.", quote: "hiked the Dolomites trail" }
            ],
            datedEvents: [],
            updateChain: [],
            notes: "Tarek hiked the Dolomites trail, not Nadia."
          })
      }
    });
    expect(buffer).toBeDefined();
    expect(buffer!.text).toContain("Verification alert [ABSENT/MISMATCH]");
    expect(buffer!.text).toContain("Mismatched-subject records");
    expect(buffer!.text).not.toContain("Verified verbatim evidence summary");
  });
});
