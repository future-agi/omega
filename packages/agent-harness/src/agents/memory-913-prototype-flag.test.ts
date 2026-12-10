/**
 * 913 FIX7 (LENS-HEAD-r6 F2): a resolved OFF memory (option omitted or false) ignores answer and per-intent
 * flags that only an inherited Object.prototype carries, through the real scope-store search.
 */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { createOmegaAgentMemoryGate, MemoryScopeStore, resolveMemoryOptions } from "./memory.js";
import { recallResultsFor } from "./memory-options.js";

installNetworkGuard();
const dirs: string[] = [];
const KEYS = ["answerFromRecalledEvidence", "perIntentRecall"] as const;
const saved = KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
function restorePrototype(): void {
  for (const [key, descriptor] of saved) {
    if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, descriptor);
  }
}
afterEach(async () => {
  restorePrototype();
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const COUNT = "How many different doctors did I visit?";
const NOTES = ["alder", "birch", "cedar", "dogwood", "elm", "fir", "ginkgo", "hazel"].map((place) => `Visit note: the doctors at the ${place} clinic were kind.`);

describe("RESOLVED_HARNESS_OFF_IGNORES_PROTOTYPE_FLAG", () => {
  it.each([{}, { answerFromRecalledEvidence: false }])("a resolved %j memory keeps its window and search policy under inherited flags", async (option) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-913-proto-")));
    dirs.push(root);
    const gate = createOmegaAgentMemoryGate([{ scope: "project", sessionId: "alpha", rights: ["read", "write"] }]);
    const memory = resolveMemoryOptions({ scope: "project", gate, ...option })!;
    const store = await MemoryScopeStore.open(root, memory, "alpha");
    for (const note of NOTES) await store.remember(note, [], "alpha", undefined);
    const clean = await store.recall(COUNT, recallResultsFor(memory, COUNT), 100_000);
    const queries: unknown[] = [];
    const search = InMemoryMemoryStore.prototype.search;
    vi.spyOn(InMemoryMemoryStore.prototype, "search").mockImplementation(function (this: InMemoryMemoryStore, ...args) {
      queries.push(args[0]);
      return search.apply(this, args);
    });
    let window: number;
    let polluted: Awaited<ReturnType<MemoryScopeStore["recall"]>>;
    try {
      for (const key of KEYS) Object.defineProperty(Object.prototype, key, { value: true, configurable: true, writable: true });
      window = recallResultsFor(memory, COUNT);
      polluted = await store.recall(COUNT, window, 100_000);
    } finally {
      restorePrototype();
    }
    expect(window).toBe(memory.maxRecallResults);
    expect(polluted.map((row) => row.id)).toEqual(clean.map((row) => row.id));
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(Object.hasOwn(query as object, "retrieval")).toBe(false);
    }
  });

  it("control: an own true opts the same store into the evidence search policy", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-913-proto-")));
    dirs.push(root);
    const gate = createOmegaAgentMemoryGate([{ scope: "project", sessionId: "alpha", rights: ["read", "write"] }]);
    const memory = resolveMemoryOptions({ scope: "project", gate, answerFromRecalledEvidence: true })!;
    const store = await MemoryScopeStore.open(root, memory, "alpha");
    for (const note of NOTES) await store.remember(note, [], "alpha", undefined);
    const queries: Array<{ retrieval?: { answerFromRecalledEvidence?: boolean } }> = [];
    const search = InMemoryMemoryStore.prototype.search;
    vi.spyOn(InMemoryMemoryStore.prototype, "search").mockImplementation(function (this: InMemoryMemoryStore, ...args) {
      queries.push(args[0] as never);
      return search.apply(this, args);
    });
    await store.recall(COUNT, recallResultsFor(memory, COUNT), 100_000);
    expect(queries.some((query) => query.retrieval?.answerFromRecalledEvidence === true)).toBe(true);
    expect(recallResultsFor(memory, COUNT)).toBeGreaterThan(memory.maxRecallResults);
  });
});

describe("913 R10-F3: resolveMemoryOptions never reads an inherited `value` on an accessor descriptor", () => {
  it("an own accessor with Object.prototype.value = true resolves OFF", () => {
    const gate = createOmegaAgentMemoryGate([{ scope: "project", sessionId: "alpha", rights: ["read", "write"] }]);
    const input = Object.defineProperty({ scope: "project", gate, auto: true }, "answerFromRecalledEvidence", { get: () => false, enumerable: false });
    const saved = Object.getOwnPropertyDescriptor(Object.prototype, "value");
    Object.defineProperty(Object.prototype, "value", { value: true, configurable: true, writable: true });
    let memory: ReturnType<typeof resolveMemoryOptions>;
    try {
      memory = resolveMemoryOptions(input as never);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(Object.prototype, "value"); else Object.defineProperty(Object.prototype, "value", saved);
    }
    expect(Object.hasOwn(memory!, "answerFromRecalledEvidence")).toBe(false);
    expect(Object.hasOwn(memory!, "perIntentRecall")).toBe(false);
  });
});
