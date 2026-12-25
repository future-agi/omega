import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { detectPlainLanguageContradictions } from "../memory-plain-contradictions.js";
import { DreamingEngine } from "./engine.js";

/**
 * How long the scan may hold the program: a person who types must not feel it. It pauses after 10 ms of work, and its
 * longest hold was 53 ms with 10,000 records on a very busy machine. The rest is for a slower one.
 */
const MAX_HOLD_MS = 250;

/** The result of `run`, and the longest time, in ms, in which it let the program do nothing else. */
async function withLongestHold<T>(run: () => Promise<T>): Promise<{ result: T; holdMs: number }> {
  let last = performance.now();
  let holdMs = 0;
  const look = (): void => {
    const now = performance.now();
    holdMs = Math.max(holdMs, now - last);
    last = now;
  };
  const timer = setInterval(look, 5);
  try {
    const result = await run();
    look(); // the timer has not seen a hold that lasts until the end
    return { result, holdMs };
  } finally {
    clearInterval(timer);
  }
}

describe("DreamingEngine & plain-language contradiction scale (K=5,000)", () => {
  it("completes dry-run dream cycle on 5,000 same-key records under 5s, <500MB heap delta, and <250ms event-loop block", async () => {
    const store = new InMemoryMemoryStore();
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    const K = 5_000;
    for (let i = 0; i < K; i += 1) {
      await store.put({
        scope: "workspace",
        workspaceId: "ws-society",
        kind: "fact",
        tags: [],
        importance: 0.5,
        content: `Build status is state-${i}`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
        updatedAt: new Date(baseMs + i * 1000).toISOString(),
        metadata: { fact: { subject: "build", relation: "status", object: `state-${i}` } }
      });
    }

    const engine = new DreamingEngine({ store });
    const heapBefore = process.memoryUsage().heapUsed;
    const start = performance.now();
    const { result, holdMs } = await withLongestHold(() => engine.runDreamCycle({ dryRun: true }));
    const elapsedMs = performance.now() - start;
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

    expect(result.status).toBe("dry_run");
    expect(elapsedMs).toBeLessThan(5_000);
    expect(heapDeltaMb).toBeLessThan(500);
    expect(holdMs).toBeLessThan(MAX_HOLD_MS);
  }, 30_000);

  it("handles 5,000 negation-phrased records in linear time without O(K^2) blowup", async () => {
    const store = new InMemoryMemoryStore();
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    const K = 5_000;
    const records = [];
    for (let i = 0; i < K; i += 1) {
      const rec = await store.put({
        scope: "workspace",
        workspaceId: "ws-neg",
        kind: "fact",
        tags: [],
        importance: 0.5,
        content: i % 2 === 0 ? `alice uses widget${i}` : `alice no longer uses widget${i - 1}`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
        updatedAt: new Date(baseMs + i * 1000).toISOString()
      });
      records.push(rec);
    }

    const start = performance.now();
    const findings = detectPlainLanguageContradictions(records);
    const elapsedMs = performance.now() - start;
    expect(findings.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(2_000);
  }, 15_000);
});

describe("DreamingEngine over 10,000 turns of chats", () => {
  it("lets the program do other things while it groups them, and applies the result", async () => {
    const store = new InMemoryMemoryStore();
    let seed = 1;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647);
    for (let i = 0; i < 10_000; i += 1) {
      const topic = `topic-${i % 1_000}`;
      const content = Array.from({ length: 30 }, (_, j) => (j % 3 === 0 ? `${topic}-${j}` : `word${random() % 4_999}`));
      await store.put({
        scope: "workspace",
        workspaceId: "ws-chats",
        sessionId: `session-${i % 200}`,
        kind: "episodic",
        tags: [topic],
        importance: 0.5,
        content: content.join(" "),
        metadata: { turnRole: i % 2 === 0 ? "user" : "assistant" }
      });
    }
    const engine = new DreamingEngine({ store });
    const { result, holdMs } = await withLongestHold(() => engine.runDreamCycle());
    expect(result.status).toBe("applied");
    expect(result.metrics.abstractionsCreated).toBeGreaterThan(50);
    expect(holdMs).toBeLessThan(MAX_HOLD_MS);
  }, 120_000);

  it("keeps nothing of a memory that is erased while it runs, also not in the receipt it returns", async () => {
    const store = new InMemoryMemoryStore();
    const put = async (content: string, sessionId: string, object?: string) =>
      (
        await store.put({
          scope: "workspace",
          workspaceId: "ws-erase",
          sessionId,
          kind: "semantic",
          tags: object === undefined ? ["style"] : [],
          importance: 0.5,
          content,
          metadata: object === undefined ? {} : { fact: { subject: "build", relation: "status", object } }
        })
      ).id;
    const older = await put("The build is red, says canary-4711", "one", "red");
    await new Promise((resolve) => setTimeout(resolve, 20)); // the store writes the time, in ms, and the newer one wins
    await put("The build is green", "two", "green");
    await put("Short answers, please", "one");
    await put("Friendly answers, please", "two");
    let erased = false;
    const receipt = await new DreamingEngine({ store }).runDreamCycle({
      synthesizer: {
        synthesizeLesson: async ({ defaultLesson }) => {
          erased = (await store.delete(older, { redactContent: true })) || erased;
          return { content: defaultLesson };
        }
      }
    });
    expect(erased).toBe(true);
    expect(receipt.resolvedConflicts.map((conflict) => conflict.supersededId)).toEqual([older]);
    expect(JSON.stringify(receipt)).not.toContain("canary-4711");
  });
});

describe("DreamingEngine Phase 2 scale regression", () => {
  it("completes a 5,000 same-key contradiction scan in linear time with bounded memory and event-loop latency", async () => {
    const store = new InMemoryMemoryStore();
    const K = 5_000;
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

    for (let i = 0; i < K; i += 1) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      await store.put({
        id: `rec_${String(i).padStart(5, "0")}`,
        scope: "workspace",
        workspaceId: "ws-society",
        kind: "semantic",
        content: `build status is state-${i}`,
        tags: ["build", "status"],
        importance: 0.6,
        createdAt: ts,
        updatedAt: ts,
        metadata: {
          fact: {
            subject: "build",
            relation: "status",
            object: `state-${i}`
          }
        }
      });
    }

    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    const engine = new DreamingEngine({ store });
    const { result: receipt, holdMs } = await withLongestHold(() =>
      engine.runDreamCycle({ dryRun: true })
    );
    const elapsedMs = performance.now() - started;

    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

    expect(receipt).toBeDefined();
    expect(elapsedMs).toBeLessThan(5_000);
    expect(heapDeltaMb).toBeLessThan(500);
    expect(holdMs).toBeLessThan(MAX_HOLD_MS);
  }, 15_000);
});
