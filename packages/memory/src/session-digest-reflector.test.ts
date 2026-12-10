// Hierarchical Session Digest Reflector tests (Mastra-parity epoch consolidation).
// Synthetic fixtures only, zero benchmark names.
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  consolidateSessionDigests,
  createModelSessionDigester,
  reflectSessionDigests,
  renderSessionDigestSection,
  sessionDigestOf,
  writeSessionDigests,
  type MemoryRecord
} from "./index.js";

async function seedSessions(store: InMemoryMemoryStore, count: number): Promise<{ digests: MemoryRecord[]; turnIdsBySession: Map<string, string[]> }> {
  const digests: MemoryRecord[] = [];
  const turnIdsBySession = new Map<string, string[]>();
  const baseMs = Date.parse("2025-01-01T10:00:00.000Z");
  for (let s = 1; s <= count; s += 1) {
    const sessionId = `sess-${String(s).padStart(3, "0")}`;
    const at = new Date(baseMs + (s - 1) * 3 * 24 * 60 * 60 * 1000).toISOString();
    const t1 = await store.put({
      scope: "user",
      ownerId: "u1",
      kind: "episodic",
      content: `We decided milestone M${s} for Vaelor Observatory at Harbor Sector ${s} on schedule.`,
      tags: ["conversation"],
      importance: 0.4,
      metadata: { source: { conversationId: sessionId, sessionId, turnIndex: 0, timestamp: at, speaker: "u1" } }
    });
    const t2 = await store.put({
      scope: "user",
      ownerId: "u1",
      kind: "episodic",
      content: `Crew lead Talis Venn updated the Brava Institute supply ledger for batch ${s}.`,
      tags: ["conversation"],
      importance: 0.4,
      metadata: { source: { conversationId: sessionId, sessionId, turnIndex: 1, timestamp: at, speaker: "u1" } }
    });
    turnIdsBySession.set(sessionId, [t1.id, t2.id]);
    const written = await writeSessionDigests(store, { sessionId, identity: { ownerId: "u1" } });
    digests.push(...written);
  }
  return { digests, turnIdsBySession };
}

describe("consolidateSessionDigests and renderSessionDigestSection hierarchical reflector", () => {
  it("leaves digests below cap/budget unreflected and keeps off-mode renderSessionDigestSection byte-identical", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const { digests } = await seedSessions(store, 4);

    const consolidated = consolidateSessionDigests(digests, { maxDigests: 12 });
    expect(consolidated.reflected).toBe(false);
    expect(consolidated.totalSessions).toBe(4);
    expect(consolidated.entries).toHaveLength(4);
    expect(consolidated.entries.every((e) => e.kind === "session")).toBe(true);

    const baseRender = renderSessionDigestSection(digests, 1000);
    expect(renderSessionDigestSection(digests, 1000, { reflector: false })).toEqual(baseRender);
    const getter = vi.fn(() => true);
    const accOpts = Object.defineProperty({}, "reflector", { enumerable: true, get: getter });
    expect(renderSessionDigestSection(digests, 1000, accOpts as { reflector?: boolean })).toEqual(baseRender);
    expect(getter).not.toHaveBeenCalled();
  });

  it("folds oldest digests beyond maxDigests across 48 sessions into chronological epochs preserving date spans, entities, and union sourceRecordIds", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const { digests, turnIdsBySession } = await seedSessions(store, 48);

    const result = consolidateSessionDigests(digests, { maxDigests: 12, epochSize: 6, maxSentencesPerEpoch: 4 });
    expect(result.reflected).toBe(true);
    expect(result.totalSessions).toBe(48);

    const epochs = result.entries.filter((e) => e.kind === "epoch");
    const sessions = result.entries.filter((e) => e.kind === "session");
    expect(epochs).toHaveLength(6); // 36 older sessions / 6 per epoch
    expect(sessions).toHaveLength(12); // 12 newest individual sessions

    // Chronological span from earliest session (2025-01-01) through latest session.
    expect(epochs[0]!.earliestDate).toBe("2025-01-01");
    expect(epochs[0]!.latestDate).toBe("2025-01-16");
    expect(epochs[0]!.sessionCount).toBe(6);
    expect(epochs[0]!.entities).toContain("Vaelor Observatory");
    expect(epochs[0]!.sentences.length).toBeGreaterThan(0);
    expect(epochs[0]!.sentences.length).toBeLessThanOrEqual(4);

    // Anti-laundering & erasure-safe union of EVERY sourceRecordId across folded sessions.
    const expectedEpoch1Ids = new Set<string>();
    for (let s = 1; s <= 6; s += 1) {
      for (const id of turnIdsBySession.get(`sess-${String(s).padStart(3, "0")}`)!) expectedEpoch1Ids.add(id);
    }
    expect(new Set(epochs[0]!.sourceRecordIds)).toEqual(expectedEpoch1Ids);

    const allExpectedIds = new Set<string>();
    for (const ids of turnIdsBySession.values()) for (const id of ids) allExpectedIds.add(id);
    expect(new Set(result.allSourceRecordIds)).toEqual(allExpectedIds);

    // Tight bounded budget still shows Epoch 1 (2025-01-01) through newest sessions within tokenBudget.
    const rendered = renderSessionDigestSection(digests, 400, { reflector: true })!;
    expect(rendered).toBeDefined();
    expect(Math.ceil((rendered.text.length + 1) / 4)).toBeLessThanOrEqual(400);
    expect(rendered.text).toContain("Epoch 1 (2025-01-01..");
    expect(rendered.text).toContain("Session ");

    // Compare against non-reflected rendering on the same tight budget: non-reflected loses 2025-01-01 completely.
    const nonReflected = renderSessionDigestSection(digests, 400)!;
    expect(nonReflected.text).not.toContain("2025-01-01");
  });

  it("enforces erasure safety by stripping sentences citing erased sourceRecordIds before folding", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const { digests, turnIdsBySession } = await seedSessions(store, 20);
    const erased = new Set<string>(turnIdsBySession.get("sess-001")!);

    const result = consolidateSessionDigests(digests, { maxDigests: 6, epochSize: 5, erasedRecordIds: erased });
    expect(result.reflected).toBe(true);
    for (const id of erased) {
      expect(result.allSourceRecordIds).not.toContain(id);
    }
    const rendered = renderSessionDigestSection(digests, 600, { reflector: true, erasedRecordIds: erased })!;
    expect(rendered.text).not.toContain("milestone M1 ");
    expect(rendered.text).not.toContain("batch 1.");
  });

  it("createModelSessionDigester grounds sourceIds strictly, honors maxSentences up to 24, and fails open to extractive fallback", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const t1 = await store.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "I moved my studio to Lisbon on 2025-03-10 and adopted a greyhound named Kestrel.",
      tags: ["conversation"], importance: 0.4,
      metadata: { source: { sessionId: "sess-model", turnIndex: 0, timestamp: "2025-03-10T09:00:00.000Z", role: "user" } }
    });
    const t2 = await store.put({
      scope: "user", ownerId: "u1", kind: "episodic",
      content: "Always summarize schedules in 24-hour time and note my pottery class on Thursdays.",
      tags: ["conversation"], importance: 0.4,
      metadata: { source: { sessionId: "sess-model", turnIndex: 1, timestamp: "2025-03-10T09:05:00.000Z", role: "user" } }
    });

    const digester = createModelSessionDigester({
      complete: () => JSON.stringify({
        observations: [
          { sourceId: t2.id, text: "User prefers 24-hour time for schedules." },
          { sourceId: "fabricated-turn-id", text: "Hallucinated claim that must be dropped." },
          { sourceId: t1.id, text: "User moved studio to Lisbon on 2025-03-10." },
          { sourceId: t1.id, text: "User adopted a greyhound named Kestrel." },
          { sourceId: t2.id, text: "User attends pottery class on Thursdays." },
          { sourceId: t1.id, text: "Studio move occurred on 2025-03-10." },
          { sourceId: t2.id, text: "Standing rule: use 24-hour time format." }
        ]
      })
    });

    const written = await writeSessionDigests(store, {
      sessionId: "sess-model",
      identity: { ownerId: "u1" },
      digester,
      maxSentences: 16
    });
    expect(written).toHaveLength(1);
    const parsed = sessionDigestOf(written[0]!)!;
    expect(parsed.sentences).toHaveLength(6); // fabricated-turn-id dropped; >5 kept because maxSentences=16
    expect(parsed.sentences.map((s) => s.text).join(" ")).not.toContain("Hallucinated");
    // Preserves turn chronological order (t1 observations before t2 observations).
    expect(parsed.sentences[0]!.sourceId).toBe(t1.id);
    expect(parsed.sentences[parsed.sentences.length - 1]!.sourceId).toBe(t2.id);

    // Fail-open fallback when model throws.
    const failingDigester = createModelSessionDigester({
      complete: () => { throw new Error("upstream unavailable"); }
    });
    const fallbackWritten = await writeSessionDigests(store, {
      sessionId: "sess-model",
      identity: { ownerId: "u1" },
      digester: failingDigester
    });
    expect(fallbackWritten).toHaveLength(1);
    expect(sessionDigestOf(fallbackWritten[0]!)!.sentences.length).toBeGreaterThan(0);
  });

  it("prioritizes query-relevant dated bullets across folded epochs while preserving chronological order and weekday prompts", async () => {
    const store = new InMemoryMemoryStore();
    const digests: MemoryRecord[] = [];
    for (let i = 0; i < 48; i += 1) {
      const date = new Date(Date.UTC(2024, 0, 1 + i * 3)).toISOString();
      const t1 = await store.put({
        scope: "session", ownerId: "u1", agentId: "a1", sessionId: "t1",
        content: `Routine session ${i} note about everyday logistics, budget review, and scheduling updates.`,
        tags: ["conversation"], importance: 0.4,
        metadata: { source: { sessionId: `s-${i}`, turnIndex: 0, timestamp: date, role: "user" } }
      });
      const t2 = await store.put({
        scope: "session", ownerId: "u1", agentId: "a1", sessionId: "t1",
        content: i === 7
          ? "Adopted a rare rescue tortoise named Barnaby after visiting the botanical conservatory."
          : `Follow-up note ${i} confirming standard weekly milestones and team checkpoints.`,
        tags: ["conversation"], importance: 0.4,
        metadata: { source: { sessionId: `s-${i}`, turnIndex: 1, timestamp: date, role: "user" } }
      });
      const written = await writeSessionDigests(store, {
        sessionId: `s-${i}`,
        identity: { ownerId: "u1", agentId: "a1", sessionId: "t1" },
        digester: {
          digest: () => [
            { text: `Routine session ${i} decided to update weekly budget review and scheduling milestones.`, sourceId: t1.id },
            {
              text: i === 7
                ? "Adopted a rare rescue tortoise named Barnaby after visiting the botanical conservatory."
                : `Confirmed standard weekly checkpoint ${i} for project delivery.`,
              sourceId: t2.id
            }
          ]
        }
      });
      digests.push(...written);
    }

    const rendered = renderSessionDigestSection(digests, 1800, {
      reflector: true,
      maxDigests: 6,
      epochSize: 6,
      maxSentencesPerEpoch: 6,
      query: "When did the user adopt Barnaby the tortoise?"
    });
    expect(rendered).toBeDefined();
    expect(rendered!.text).toContain("Barnaby");
    expect(rendered!.text).toContain("[2024-01-22]");

    // Verify weekday-anchored prompt header in createModelSessionDigester.
    let capturedPrompt = "";
    const weekdayTurn = await store.put({
      scope: "session", ownerId: "u1", agentId: "a1", sessionId: "t1",
      content: "Met my advisor last Tuesday to review the thesis outline.",
      tags: ["conversation"], importance: 0.5,
      metadata: { source: { sessionId: "s-weekday", turnIndex: 0, timestamp: "2024-03-14T10:00:00.000Z", role: "user" } }
    });
    const probeDigester = createModelSessionDigester({
      complete: (prompt) => {
        capturedPrompt = prompt;
        return JSON.stringify({ observations: [{ ref: 1, text: "Met advisor on 2024-03-12 to review thesis outline." }] });
      }
    });
    const weekdayWritten = await writeSessionDigests(store, {
      sessionId: "s-weekday",
      identity: { ownerId: "u1", agentId: "a1", sessionId: "t1" },
      digester: probeDigester
    });
    expect(weekdayWritten).toHaveLength(1);
    expect(capturedPrompt).toContain("=== Date: 2024-03-14 (Thu) ===");
    expect(sessionDigestOf(weekdayWritten[0]!)!.sentences[0]!.sourceId).toBe(weekdayTurn.id);
  });

  it("reflectSessionDigests losslessly consolidates oversized timelines, preserves exact turn sourceIds, and fails open", async () => {
    const store = new InMemoryMemoryStore();
    const { turnIdsBySession } = await seedSessions(store, 12);
    const validTurnIds = new Set([...turnIdsBySession.values()].flat());

    // Below targetTokens: no-op, 0 calls.
    const noopComplete = vi.fn(() => "{}");
    const noop = await reflectSessionDigests(store, {
      identity: { ownerId: "u1" },
      targetTokens: 50000,
      complete: noopComplete
    });
    expect(noop.reflected).toBe(false);
    expect(noopComplete).not.toHaveBeenCalled();

    // Above targetTokens: consolidates into grounded epoch digests preserving original turn sourceIds.
    const res = await reflectSessionDigests(store, {
      identity: { ownerId: "u1" },
      targetTokens: 120,
      maxBatchChars: 4500,
      complete: () => [
        "[1] Consolidated milestone summary with explicit date.",
        "[9999] Ungrounded hallucination that must be dropped.",
        "[2] Preserved budget and update history."
      ].join("\n")
    });
    expect(res.reflected).toBe(true);
    expect(res.epochsWritten).toBeGreaterThan(0);
    expect(res.afterTokens).toBeLessThan(res.beforeTokens);

    const remaining = (await store.list(undefined, { identity: { ownerId: "u1" } }))
      .filter((r) => sessionDigestOf(r) !== undefined);
    expect(remaining.length).toBe(res.epochsWritten);
    for (const rec of remaining) {
      const parsed = sessionDigestOf(rec)!;
      expect(parsed.sentences.map((s) => s.text).join(" ")).not.toContain("Ungrounded");
      for (const s of parsed.sentences) {
        expect(validTurnIds.has(s.sourceId)).toBe(true);
      }
    }
  });

  it("reflectSessionDigests preserves >64 bullets per epoch without truncating the late timeline", async () => {
    const store = new InMemoryMemoryStore();
    const { turnIdsBySession } = await seedSessions(store, 24);
    const validTurnIds = new Set([...turnIdsBySession.values()].flat());
    // Replace digests with 5 bullets each (24 * 5 = 120 bullets total).
    const existing = await store.list(undefined, { identity: { ownerId: "u1" } });
    for (const rec of existing) {
      if (sessionDigestOf(rec) !== undefined) {
        await store.delete(rec.id, { identity: { ownerId: "u1" } });
      }
    }
    let idx = 0;
    for (const [sid, turnIds] of turnIdsBySession.entries()) {
      idx += 1;
      const sentences = Array.from({ length: 5 }, (_, k) => ({
        text: `Session ${idx} milestone ${k + 1} with specific detail number ${idx * 10 + k}.`,
        sourceId: turnIds[0]!
      }));
      const date = `2026-01-${String(Math.min(28, idx)).padStart(2, "0")}T10:00:00.000Z`;
      await store.put({
        ownerId: "u1",
        scope: "user",
        kind: "episodic",
        content: sentences.map((s) => s.text).join("\n"),
        tags: ["session-digest"],
        importance: 0.5,
        metadata: {
          sessionDigest: { version: "session-digest/v1", sessionId: sid, startedAt: date, turnCount: 2, sentences },
          source: { timestamp: date }
        }
      });
    }

    const res = await reflectSessionDigests(store, {
      identity: { ownerId: "u1" },
      targetTokens: 1200,
      maxBatchChars: 14000,
      complete: (prompt) => {
        // Echo 90 distinct grounded observations across the full batch span (>64!).
        const matches = [...prompt.matchAll(/^\[(\d+)\|([^\]]+)\]\s+(.+)$/gm)];
        return matches.slice(0, 90).map((m) => `[${m[1]}] [${m[2]}] ${m[3]}`).join("\n");
      }
    });
    expect(res.reflected).toBe(true);
    const remaining = (await store.list(undefined, { identity: { ownerId: "u1" } }))
      .filter((r) => sessionDigestOf(r) !== undefined);
    const totalSentences = remaining.reduce((sum, r) => sum + sessionDigestOf(r)!.sentences.length, 0);
    expect(totalSentences).toBeGreaterThan(64);
    for (const rec of remaining) {
      for (const s of sessionDigestOf(rec)!.sentences) {
        expect(validTurnIds.has(s.sourceId)).toBe(true);
      }
    }
  });

  it("renderSessionDigestSection proportionally trims reflected epochs instead of collapsing them into coarse deterministic epochs", async () => {
    const store = new InMemoryMemoryStore();
    const { turnIdsBySession } = await seedSessions(store, 6);
    const turnIds = [...turnIdsBySession.values()].flat();
    const epochs = Array.from({ length: 4 }, (_, idx) => {
      const date = `2026-0${idx + 1}-15T10:00:00.000Z`;
      const sentences = Array.from({ length: 20 }, (__, k) => ({
        text: `[2026-0${idx + 1}-${String(k + 1).padStart(2, "0")}] Epoch ${idx + 1} concrete milestone ${k + 1} for project Orion.`,
        sourceId: turnIds[idx % turnIds.length]!
      }));
      return {
        id: `epoch-${idx + 1}`,
        ownerId: "u1",
        scope: "user" as const,
        kind: "episodic" as const,
        content: sentences.map((s) => s.text).join("\n"),
        tags: ["session-digest"],
        importance: 0.5,
        createdAt: date,
        updatedAt: date,
        metadata: {
          sessionDigest: {
            version: "session-digest/v1",
            sessionId: `reflected-epoch-${String(idx + 1).padStart(3, "0")}`,
            startedAt: date,
            turnCount: 10,
            sentences
          }
        }
      };
    });

    // Budget slightly below total raw size (~1600 tok -> budget 1100 tok): should keep all 4 epochs proportionally without "Epoch 1 (...)" collapse.
    const rendered = renderSessionDigestSection(epochs, 1100, {
      reflector: true,
      maxDigests: 99,
      epochSize: 4,
      maxSentencesPerEpoch: 14,
      query: "project Orion milestone"
    });
    expect(rendered).toBeDefined();
    expect(rendered!.records.length).toBe(4);
    expect(rendered!.text).toContain("Session 1 - 2026-01-15");
    expect(rendered!.text).toContain("Session 4 - 2026-04-15");
    expect(rendered!.text).not.toContain("Epoch 1 (");
    const bulletCount = rendered!.text.split("\n").filter((l) => l.startsWith("- ")).length;
    expect(bulletCount).toBeGreaterThan(35);
  });

  it("createModelSessionDigester allocates quota evenly across multi-chunk sessions and anchors multi-day turn dates", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    const turns: MemoryRecord[] = [];
    // Create 12 turns spanning two calendar days large enough to force 3 chunks under maxInputChars: 2000.
    for (let i = 0; i < 12; i += 1) {
      const day = i < 6 ? "2026-04-01" : "2026-04-05";
      const rec = await store.put({
        scope: "user",
        ownerId: "u1",
        kind: "episodic",
        content: `Turn ${i + 1} detailed engineering log for subsystem S${i + 1}: ${"alpha beta gamma delta ".repeat(22)}`,
        tags: ["conversation"],
        importance: 0.4,
        metadata: { source: { sessionId: "sess-multichunk", turnIndex: i, timestamp: `${day}T10:${String(i).padStart(2, "0")}:00.000Z`, role: "user" } }
      });
      turns.push(rec);
    }

    let chunkCounter = 0;
    const digester = createModelSessionDigester({
      maxInputChars: 2000,
      complete: (prompt) => {
        chunkCounter += 1;
        // Emit 6 observations per chunk (18+ total > maxSentences=10) citing valid local refs.
        const refs = [...prompt.matchAll(/^\[(\d+)\|u\]/gm)].map((m) => Number(m[1]));
        const lines: string[] = [];
        for (let k = 0; k < 6; k += 1) {
          const ref = refs[k % refs.length]!;
          lines.push(`[${ref}] Chunk ${chunkCounter} obs ${k + 1} recorded detail.`);
        }
        return lines.join("\n");
      }
    });

    const written = await writeSessionDigests(store, {
      sessionId: "sess-multichunk",
      identity: { ownerId: "u1" },
      digester,
      maxSentences: 10
    });
    expect(chunkCounter).toBeGreaterThanOrEqual(3);
    expect(written).toHaveLength(1);
    const parsed = sessionDigestOf(written[0]!)!;
    expect(parsed.sentences).toHaveLength(10);
    // Tail chunk MUST be represented (no head-only tail amputation) and multi-day dates anchored inline.
    const joined = parsed.sentences.map((s) => s.text).join("\n");
    expect(joined).toContain("Chunk 1 obs");
    expect(joined).toContain(`Chunk ${chunkCounter} obs`);
    expect(joined).toContain("[2026-04-01]");
    expect(joined).toContain("[2026-04-05]");
  });
});
