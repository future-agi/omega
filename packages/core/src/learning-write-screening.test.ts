/**
 * Write screening: the learning stores screen an item's content with the store write gate's default, and the memory
 * writes of `app.learnFromTrace` run the runtime's own `memoryWriteGate`. Synthetic fixtures only.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore, createMemoryWriteGate, type GuardDetector } from "@omega/memory";
import { agent, createOmega } from "./framework.js";
import { FileLearningStore, InMemoryLearningStore } from "./learning.js";
import { SqliteLearningStore } from "./sqlite.js";

const SECRET = "AKIAIOSFODNN7EXAMPLE";
let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-learning-screen-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

const item = (content: string) => ({ agentId: "a1", scope: "agent" as const, status: "candidate" as const, content, confidence: 0.7, evidenceCount: 1, tags: ["t"] });
const blocked = { code: "MEMORY_WRITE_BLOCKED" };

describe("learning stores screen capture and update", () => {
  it("InMemoryLearningStore refuses a secret, masks personal data, and writeGate: false stores as given", async () => {
    const store = new InMemoryLearningStore();
    await expect(store.capture(item(`key ${SECRET}`))).rejects.toMatchObject(blocked);
    expect(await store.list()).toEqual([]);
    expect((await store.capture(item("mail alice@example.com"))).content).toBe("mail [REDACTED:pii.email]");
    const kept = await store.capture(item("ok"));
    await expect(store.update({ ...kept, content: `key ${SECRET}` })).rejects.toMatchObject(blocked);
    expect((await new InMemoryLearningStore({ writeGate: false }).capture(item(`key ${SECRET}`))).content).toContain(SECRET);
  });
  it("FileLearningStore refuses a secret and leaves the file without it", async () => {
    const store = new FileLearningStore(path.join(tmp, "l.json"));
    await expect(store.capture(item(`key ${SECRET}`))).rejects.toMatchObject(blocked);
    expect(await store.list()).toEqual([]);
    expect((await new FileLearningStore(path.join(tmp, "o.json"), { writeGate: false }).capture(item(`key ${SECRET}`))).content).toContain(SECRET);
  });
  it("SqliteLearningStore refuses a secret", async () => {
    const store = await SqliteLearningStore.open(path.join(tmp, "l.db"));
    await expect(store.capture(item(`key ${SECRET}`))).rejects.toMatchObject(blocked);
    expect(await store.list()).toEqual([]);
    store.close();
  });
});

describe("app.learnFromTrace writes memory through the runtime's memoryWriteGate", () => {
  it("a runtime gate that blocks a marker keeps the promotion out of a store that does not screen", async () => {
    const marker: GuardDetector = {
      id: "secret.test-marker", class: "secret",
      scan: (text) => [...text.matchAll(/PROJECT-ORCHID/g)].map((m) => ({ detector: "secret.test-marker", class: "secret" as const, span: { start: m.index!, end: m.index! + m[0].length }, redactedPreview: "PROJ…" }))
    };
    const learner = agent({ id: "learner", name: "Learner", instructions: "Answer.", model: "echo", learning: { mode: "automatic" }, memory: false });
    const memory = new InMemoryMemoryStore({ writeGate: false });
    const app = createOmega({ agents: [learner], memory, memoryWriteGate: createMemoryWriteGate({ extraDetectors: [marker] }) });
    const event = { id: "evt-1", traceId: "trace-1", runId: "run-1", kind: "eval.case.finished" as const, timestamp: "2026-10-23T00:00:00.000Z", data: { passed: true, caseId: "deploy-PROJECT-ORCHID" } };
    const feedback = await app.learnFromTrace([event], { includePassedCases: true });
    expect(feedback.items).toHaveLength(1);
    expect(await memory.list()).toEqual([]);
  });
});

describe("a lesson the learning store refuses never fails the run or the capture", () => {
  it("app.learnFromTrace skips a lesson that holds a secret, and the default learning store holds none", async () => {
    const learner = agent({ id: "learner", name: "Learner", instructions: "Answer.", model: "echo", learning: { mode: "automatic" }, memory: false });
    const app = createOmega({ agents: [learner] });
    const event = { id: "evt-1", traceId: "trace-1", runId: "run-1", kind: "eval.case.finished" as const, timestamp: "2026-10-23T00:00:00.000Z", data: { passed: true, caseId: `deploy-${SECRET}` } };
    const feedback = await app.learnFromTrace([event], { includePassedCases: true });
    expect(feedback.items).toEqual([]);
    expect(JSON.stringify(await app.runtime.learning.list("learner"))).not.toContain(SECRET);
    expect(await app.runtime.memory.list()).toEqual([]);
  });
});
