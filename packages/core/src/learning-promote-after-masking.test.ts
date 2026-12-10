/**
 * promoteAfter counts a repeated lesson whose content the store's write gate masks: the repeat finds the stored
 * (masked) item instead of capturing a new one. Synthetic fixtures only.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContinualLearningEngine, FileLearningStore, InMemoryLearningStore, type LearningStore } from "./learning.js";
import { SqliteLearningStore } from "./sqlite.js";
import type { AgentSpec, LearningSignal, MemoryRecord } from "./types.js";

let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-learning-mask-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

const agent = { id: "a1", name: "a1", instructions: "x", model: "echo:t", learning: { mode: "automatic", promoteAfter: 3, reviewRequiredFor: [] } } as AgentSpec;
const signal = (content: string): LearningSignal => ({ kind: "fact", content, confidence: 0.9 });

async function sightings(store: LearningStore, content: string) {
  const writes: unknown[] = [];
  const engine = new ContinualLearningEngine({
    store,
    writeMemory: async (write) => {
      writes.push(write);
      return { ...write, id: `m${writes.length}`, createdAt: "t", updatedAt: "t" } as MemoryRecord;
    }
  });
  const seen: Array<[string, number]> = [];
  for (let i = 0; i < 3; i += 1) {
    const item = (await engine.captureSignal(agent, signal(content)))!;
    seen.push([item.status, item.evidenceCount]);
  }
  return { seen, writes, items: await store.list("a1") };
}

const EXPECTED: Array<[string, number]> = [["approved", 1], ["approved", 2], ["promoted", 4]]; // the promotion itself adds one sighting
const MASKED = "Send weekly reports to ops@example.com";

describe("promoteAfter with a masking write gate", () => {
  it("InMemoryLearningStore counts the repeats of a lesson that holds an email address", async () => {
    const { seen, writes, items } = await sightings(new InMemoryLearningStore(), MASKED);
    expect(seen).toEqual(EXPECTED);
    expect(items).toHaveLength(1);
    expect(items[0]!.content).toBe("Send weekly reports to [REDACTED:pii.email]");
    expect(writes).toHaveLength(1);
  });
  it("FileLearningStore counts them too", async () => {
    const { seen, items } = await sightings(new FileLearningStore(path.join(tmp, "l.json")), MASKED);
    expect(seen).toEqual(EXPECTED);
    expect(items).toHaveLength(1);
  });
  it("SqliteLearningStore counts them too", async () => {
    const store = await SqliteLearningStore.open(path.join(tmp, "l.db"));
    const { seen, items } = await sightings(store, MASKED);
    store.close();
    expect(seen).toEqual(EXPECTED);
    expect(items).toHaveLength(1);
  });
  it("a store that keeps personal data as written still counts them", async () => {
    const { seen, items } = await sightings(new InMemoryLearningStore({ writeGate: false }), MASKED);
    expect(seen).toEqual(EXPECTED);
    expect(items[0]!.content).toBe(MASKED);
  });
  it("a lesson with no personal data is counted as before", async () => {
    const { seen } = await sightings(new InMemoryLearningStore(), "Prefer short answers");
    expect(seen).toEqual(EXPECTED);
  });
  it("a store that cannot say what it keeps is still counted when it stores content as given", async () => {
    const inner = new InMemoryLearningStore({ writeGate: false });
    const plain: LearningStore = { capture: (i) => inner.capture(i), update: (i) => inner.update(i), list: (a) => inner.list(a), delete: (id) => inner.delete(id) };
    const { seen } = await sightings(plain, MASKED);
    expect(seen).toEqual(EXPECTED);
  });
});
