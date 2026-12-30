import { describe, expect, it } from "vitest";
import { HierarchicalEpisodeMemory } from "../hierarchical-episode-memory.js";

describe("HierarchicalEpisodeMemory", () => {
  it("distills multi-step trajectories into compact state nodes, operational learnings, and verbatim raw excerpts", async () => {
    const mem = new HierarchicalEpisodeMemory();
    const res = await mem.ingestEpisode("session-1", [
      { step: 1, entity: "cache-service", action: "restart_cache", observation: "timeout error on shard_04", outcome: "failure", stateDelta: { status: "down" } },
      { step: 2, entity: "cache-service", action: "flush_and_start --port=6379", observation: "cache healthy pid=48219", outcome: "success", stateDelta: { status: "up", port: 6379 } },
      { step: 3, entity: "worker-pool", action: "scale_workers", observation: "scaled to 4", outcome: "success", stateDelta: { workers: 4 } },
    ]);

    expect(res.stateNodes).toHaveLength(2);
    expect(res.learnings).toHaveLength(1);
    expect(res.compressionRatio).toBeGreaterThan(1);

    const ctx = mem.retrieveCompactContext({ query: "pid=48219 cache-service recovery", maxChars: 1200, topK: 5 });
    expect(ctx.charCount).toBeLessThanOrEqual(1200);
    expect(ctx.stateNodes.length).toBeGreaterThan(0);
    expect(ctx.learnings.length).toBe(1);
    expect(ctx.rawExcerpts.length).toBeGreaterThan(0);
    expect(ctx.context).toContain("pid=48219");
  });
});
