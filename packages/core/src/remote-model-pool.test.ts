import { describe, expect, it } from "vitest";
import { createEvolutionaryModelPool } from "./model-evolution.js";
import {
  modelPoolHandlerToFetch,
  OmegaRemoteModelPool,
} from "./remote-model-pool.js";
import { createModelPoolHttpHandler } from "./remote-handlers-single-tenant.testkit.js";

const token = "fleet-pool-token";

function wired() {
  const central = createEvolutionaryModelPool(["gemini-3.1-pro", "grok-4.20", "qwen3.7-max"], { learningRate: 0.5 });
  const fetchImpl = modelPoolHandlerToFetch(createModelPoolHttpHandler(central, { token }));
  const nodeA = new OmegaRemoteModelPool({ baseUrl: "http://models.local", fetch: fetchImpl, token });
  const nodeB = new OmegaRemoteModelPool({ baseUrl: "http://models.local", fetch: fetchImpl, token });
  return { central, nodeA, nodeB };
}

describe("OmegaRemoteModelPool (shared collective model evolution)", () => {
  it("node A's outcomes update the pool node B reads (collective fitness)", async () => {
    const { nodeA, nodeB } = wired();
    for (let i = 0; i < 6; i += 1) {
      await nodeA.recordOutcome("gemini-3.1-pro", 1);
      await nodeA.recordOutcome("grok-4.20", 0);
    }
    const ranks = await nodeB.rankings();
    expect(ranks[0]?.id).toBe("gemini-3.1-pro");
    expect(ranks.find((r) => r.id === "gemini-3.1-pro")!.fitness)
      .toBeGreaterThan(ranks.find((r) => r.id === "grok-4.20")!.fitness);
  });

  it("select returns a model id from the shared pool", async () => {
    const { nodeA } = wired();
    const id = await nodeA.select();
    expect(["gemini-3.1-pro", "grok-4.20", "qwen3.7-max"]).toContain(id);
  });

  it("models() lets a client SEE the full roster", async () => {
    const { nodeB } = wired();
    const roster = await nodeB.models();
    expect(roster.sort()).toEqual(["gemini-3.1-pro", "grok-4.20", "qwen3.7-max"]);
  });

  it("fail-soft: unreachable server → undefined/empty, never throws", async () => {
    const broken = new OmegaRemoteModelPool({
      baseUrl: "http://models.local",
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    });
    await expect(broken.select()).resolves.toBeUndefined();
    await expect(broken.rankings()).resolves.toEqual([]);
    await expect(broken.recordOutcome("x", 1)).resolves.toBeUndefined();
  });
});
