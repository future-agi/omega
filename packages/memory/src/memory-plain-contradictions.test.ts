import { describe, expect, it } from "vitest";
import { createMemoryConflictReview, InMemoryMemoryStore } from "./stores/memory.js";
import { runDreamCycle } from "./dreaming/engine.js";
import { detectContradictions } from "./guards/contradiction.js";

describe("Memory deduplication, plain-language supersession, and dream zero-model accounting (OME-1584)", () => {
  it("deduplicates exact and whitespace/case-normalized duplicates when put with deduplicate: true", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const first = await store.put(
      {
        scope: "workspace",
        workspaceId: "ws1",
        content: "Alice moved to Berlin last month; she no longer lives in Paris.",
        tags: ["location"],
        importance: 0.7
      },
      { deduplicate: true }
    );
    const second = await store.put(
      {
        scope: "workspace",
        workspaceId: "ws1",
        content: "  alice moved to berlin last month; she no longer lives in paris.  ",
        tags: ["verified"],
        importance: 0.8
      },
      { deduplicate: true }
    );

    expect(second.id).toBe(first.id);
    expect(second.importance).toBe(0.8);
    expect(second.tags).toEqual(["location", "verified"]);
    expect(await store.list()).toHaveLength(1);
  });

  it("detects plain-language supersession in conflicts and resolves it in dreaming with 0 model cost", async () => {
    let tick = 0;
    const now = () => new Date(Date.parse("2026-06-01T10:00:00.000Z") + tick++ * 60_000).toISOString();
    const store = new InMemoryMemoryStore({ embedder: null, now });

    const paris = await store.put({
      scope: "workspace",
      workspaceId: "ws1",
      content: "Alice lives in Paris.",
      tags: [],
      importance: 0.7
    });
    const berlin1 = await store.put({
      scope: "workspace",
      workspaceId: "ws1",
      content: "Alice moved to Berlin last month; she no longer lives in Paris.",
      tags: [],
      importance: 0.7
    });
    // Also insert a raw duplicate bypassing put-time dedup to verify dream Phase 4 prunes duplicates
    const berlin2 = await store.put({
      scope: "workspace",
      workspaceId: "ws1",
      content: "Alice moved to Berlin last month; she no longer lives in Paris.",
      tags: [],
      importance: 0.7
    });
    expect(berlin2.id).not.toBe(berlin1.id);

    // Conflict review surfaces the plain-language supersession without manual links
    const review = createMemoryConflictReview({
      records: await store.list(),
      blocks: [],
      links: [],
      options: { workspaceId: "ws1" }
    });
    expect(review.stats.total).toBeGreaterThanOrEqual(1);
    expect(review.conflicts.some((c) => c.target.id === paris.id && c.kind === "supersession")).toBe(true);

    // Pre-dream retrieval ranks the newer Berlin fact strictly above superseded Paris (OME-1584 AC2)
    const preDreamResults = await store.search({
      text: "Where does Alice live?",
      scopes: ["workspace"],
      workspaceId: "ws1"
    });
    expect(preDreamResults[0]?.record.content).toContain("Berlin");
    const preDreamParis = preDreamResults.find((r) => r.record.id === paris.id);
    expect(preDreamParis).toBeDefined();
    expect(preDreamResults[0]!.score).toBeGreaterThan(preDreamParis!.score);

    // Dreaming resolves the plain-language supersession, prunes the duplicate, and charges $0 without a model
    const receipt = await runDreamCycle(store, {
      now: () => "2026-06-02T03:00:00.000Z",
      decayEviction: false
    });
    expect(receipt.metrics.conflictsDetected).toBeGreaterThanOrEqual(1);
    expect(receipt.metrics.conflictsResolved).toBeGreaterThanOrEqual(1);
    expect(receipt.metrics.duplicatesPruned).toBe(1);
    expect(receipt.metrics.tokensUsed).toBe(0);
    expect(receipt.metrics.costUsd).toBe(0);
    expect(receipt.metrics.estimatedTokens).toBeGreaterThan(0);

    // After dreaming, search ranks Berlin first and suppresses superseded Paris
    const results = await store.search({
      text: "Where does Alice live?",
      scopes: ["workspace"],
      workspaceId: "ws1"
    });
    expect(results[0]?.record.content).toContain("Berlin");
    expect(results.some((r) => r.record.id === paris.id)).toBe(false);
    expect(await store.list()).toHaveLength(2);
  });

  it("reports non-zero tokensUsed and costUsd only when a model synthesizer actually executes", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, now: () => "2026-06-01T10:00:00.000Z" });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_synth",
      kind: "episodic",
      content: "Deploy canary passed health checks on region us-east",
      tags: ["deploy", "canary"],
      importance: 0.6
    });
    await store.put({
      scope: "workspace",
      workspaceId: "ws_synth",
      kind: "episodic",
      content: "Deploy canary passed latency checks on region us-east",
      tags: ["deploy", "canary"],
      importance: 0.6
    });

    const receipt = await runDreamCycle(store, {
      now: () => "2026-06-02T03:00:00.000Z",
      decayEviction: false,
      synthesizer: {
        async synthesizeAbstraction({ defaultSummary }) {
          return { content: defaultSummary, tokensUsed: 120, costUsd: 0.0012 };
        }
      }
    });
    expect(receipt.metrics.tokensUsed).toBe(120);
    expect(receipt.metrics.costUsd).toBe(0.0012);
  });

  it("catches plain-language contradictions in event-log detectContradictions", () => {
    const scope = { kind: "workspace" as const, id: "ws1" };
    const prior = [
      {
        id: "ev_1",
        seq: 1,
        kind: "append" as const,
        at: "2026-06-01T10:00:00.000Z",
        scope,
        source: { kind: "user" as const, actorId: "u1" },
        content: { text: "Alice lives in Paris." },
        prevHash: "0".repeat(64),
        hash: "a".repeat(64)
      }
    ];
    const detected = detectContradictions(
      { scope, content: { text: "Alice moved to Berlin last month; she no longer lives in Paris." } },
      prior
    );
    expect(detected).toHaveLength(1);
    expect(detected[0]?.existingEventId).toBe("ev_1");
  });
});
