import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  InMemoryLearningStore,
  type LearningEngineOptions
} from "./learning.js";
import type { AgentSpec, LearningItem, MemoryRecord } from "./types.js";

const agent: AgentSpec = {
  id: "promotion-retry-agent",
  name: "Promotion retry",
  instructions: "Use synthetic lessons.",
  model: "echo",
  learning: { mode: "candidate", scopes: ["agent"] }
};
type Write = Parameters<LearningEngineOptions["writeMemory"]>[0];

function persisted(input: Write, index: number): MemoryRecord {
  return { ...input, id: `memory-${index}`, createdAt: "2026-11-09T00:00:00.000Z", updatedAt: "2026-11-09T00:00:00.000Z" };
}

async function capture(engine: ContinualLearningEngine, content = "A synthetic lesson"): Promise<LearningItem> {
  const item = await engine.captureSignal(agent, { kind: "fact", content, confidence: 0.9 });
  if (item === undefined) throw new Error("Expected a captured candidate");
  return item;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("W4-A08-3 promotion retries", () => {
  it("writes one memory when the original captured candidate is promoted twice", async () => {
    const store = new InMemoryLearningStore();
    const writes: Write[] = [];
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: async (input) => { writes.push(input); return persisted(input, writes.length); }
    });
    const candidate = await capture(engine);
    const promoted = await engine.promote(agent, candidate);
    expect(candidate.status).toBe("candidate");
    const retried = await engine.promote(agent, candidate);
    expect(writes).toHaveLength(1);
    expect(retried).toEqual(promoted);
    expect(await store.list(agent.id)).toEqual([promoted]);
    expect(retried.evidenceCount).toBe(candidate.evidenceCount + 1);
  });

  it.each([false, true])("coalesces overlapping original-item retries (second engine: %s)", async (secondEngine) => {
    const store = new InMemoryLearningStore();
    const writes: Write[] = [];
    const entered = deferred();
    const release = deferred();
    const writeMemory: LearningEngineOptions["writeMemory"] = async (input) => {
      writes.push(input);
      const index = writes.length;
      if (index === 1) {
        entered.resolve();
        await release.promise;
      }
      return persisted(input, index);
    };
    const engine = new ContinualLearningEngine({ store, writeMemory });
    const retryEngine = secondEngine ? new ContinualLearningEngine({ store, writeMemory }) : engine;
    const candidate = await capture(engine);
    const first = engine.promote(agent, candidate);
    let second: Promise<LearningItem> | undefined;
    try {
      await Promise.race([
        entered.promise,
        first.then(() => { throw new Error("Promotion did not reach the controlled memory write"); })
      ]);
      // Start the retry while the first memory write is still pending, without sleeps or timers.
      second = retryEngine.promote(agent, candidate);
      release.resolve();
      const [promoted, retried] = await Promise.all([first, second]);
      expect(writes).toHaveLength(1);
      expect(retried).toEqual(promoted);
      expect(await store.list(agent.id)).toEqual([promoted]);
    } finally {
      release.resolve();
      await Promise.allSettled([first, second]);
    }
  });

  it("a fresh engine sharing the store recognizes a completed promotion", async () => {
    const store = new InMemoryLearningStore();
    const writes: Write[] = [];
    const writeMemory: LearningEngineOptions["writeMemory"] = async (input) => {
      writes.push(input);
      return persisted(input, writes.length);
    };
    const firstEngine = new ContinualLearningEngine({ store, writeMemory });
    const candidate = await capture(firstEngine);
    const promoted = await firstEngine.promote(agent, candidate);
    const restarted = new ContinualLearningEngine({ store, writeMemory });
    expect(await restarted.promote(agent, candidate)).toEqual(promoted);
    expect(writes).toHaveLength(1);
  });

  it.each(["skip", "blocked", "error"] as const)("allows a retry after a %s memory write", async (outcome) => {
    const store = new InMemoryLearningStore();
    const writes: Write[] = [];
    let attempts = 0;
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: async (input) => {
        attempts += 1;
        if (attempts === 1) {
          if (outcome === "skip") return undefined;
          if (outcome === "blocked") throw Object.assign(new Error("screen refused"), { code: "MEMORY_WRITE_BLOCKED" });
          throw new Error("write failed");
        }
        writes.push(input);
        return persisted(input, writes.length);
      }
    });
    const candidate = await capture(engine);
    if (outcome === "error") {
      await expect(engine.promote(agent, candidate)).rejects.toThrow("write failed");
    } else {
      expect((await engine.promote(agent, candidate)).status).toBe("candidate");
    }
    expect((await store.list(agent.id))[0]!.status).toBe("candidate");
    const promoted = await engine.promote(agent, candidate);
    expect(promoted.status).toBe("promoted");
    expect(await engine.promote(agent, candidate)).toEqual(promoted);
    expect(attempts).toBe(2);
    expect(writes).toHaveLength(1);
  });

  it("does not hold an unrelated item behind a pending promotion", async () => {
    const store = new InMemoryLearningStore();
    const entered = deferred();
    const release = deferred();
    const writes: Write[] = [];
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: async (input) => {
        writes.push(input);
        const index = writes.length;
        if (input.content === "held lesson") {
          entered.resolve();
          await release.promise;
        }
        return persisted(input, index);
      }
    });
    const held = await capture(engine, "held lesson");
    const other = await capture(engine, "independent lesson");
    const pending = engine.promote(agent, held);
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => { throw new Error("Promotion did not reach the controlled memory write"); })
      ]);
      expect((await engine.promote(agent, other)).status).toBe("promoted");
      expect((await store.list(agent.id)).find((item) => item.id === held.id)!.status).toBe("candidate");
    } finally {
      release.resolve();
      await pending;
    }
    expect(writes).toHaveLength(2);
  });
});
