import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "../types.js";
import { withCallBudget } from "./call-budget.js";

const request: ModelRequest = {
  agent: { id: "a", name: "a", instructions: "", model: "fixture" },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"]
};
const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
const completed: ModelStreamEvent = {
  kind: "model.stream.completed", response: { content: "hello", usage }
};
const failed: ModelStreamEvent = { kind: "model.stream.failed", error: "provider failed" };
const dirs: string[] = [];
const spendFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-call-budget-stream-once-"));
  dirs.push(dir);
  return join(dir, "spend.jsonl");
};
const readRows = (file: string) => readFileSync(file, "utf8").trim().split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);
const providerFor = (stream: NonNullable<ModelProvider["stream"]>): ModelProvider => ({
  id: "fixture",
  supports: ["text"],
  generate: async () => { throw new Error("generate must not be called"); },
  stream
});
async function collect(stream: AsyncIterable<ModelStreamEvent>, seen: ModelStreamEvent[] = []) {
  for await (const event of stream) seen.push(event);
  return seen;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("call budget logs each streamed call once", () => {
  const thrown = new Error("stream transport failed");
  const cases: {
    name: string;
    events: ModelStreamEvent[];
    thrown: Error | null;
    error: string | null;
    expectedUsage: typeof usage | null;
  }[] = [
    { name: "failure event then end", events: [failed], thrown: null, error: "provider failed", expectedUsage: null },
    { name: "failure event then throw", events: [failed], thrown, error: "stream transport failed", expectedUsage: null },
    { name: "repeated failure events then end", events: [failed, failed], thrown: null, error: "provider failed", expectedUsage: null },
    { name: "repeated failure events then throw", events: [failed, failed], thrown, error: "stream transport failed", expectedUsage: null },
    { name: "failure without a message", events: [{ kind: "model.stream.failed" }], thrown: null, error: "stream failed", expectedUsage: null },
    { name: "throw without a failure event", events: [], thrown, error: "stream transport failed", expectedUsage: null },
    { name: "successful completion", events: [completed], thrown: null, error: null, expectedUsage: usage },
    { name: "empty stream", events: [], thrown: null, error: null, expectedUsage: null },
    { name: "completion then failure", events: [completed, failed], thrown: null, error: "provider failed", expectedUsage: null },
    { name: "completion then throw", events: [completed], thrown, error: "stream transport failed", expectedUsage: null }
  ];

  for (const scenario of cases) {
    it(scenario.name, async () => {
      const file = spendFile();
      let physicalCalls = 0;
      const provider = providerFor(async function* () {
        physicalCalls += 1;
        yield* scenario.events;
        if (scenario.thrown !== null) throw scenario.thrown;
      });
      const budgeted = withCallBudget(provider, { maxCalls: 1, label: "once", spendLog: file, stream: true });
      const seen: ModelStreamEvent[] = [];
      const result = collect(budgeted.stream!(request), seen);
      if (scenario.thrown !== null) await expect(result).rejects.toBe(scenario.thrown);
      else await expect(result).resolves.toEqual(scenario.events);
      expect(seen).toEqual(scenario.events);
      for (const [index, event] of seen.entries()) expect(event).toBe(scenario.events[index]);
      expect(physicalCalls).toBe(1);
      expect(budgeted.calls).toBe(1);
      expect(budgeted.usage).toEqual(scenario.expectedUsage ?? zeroUsage);
      const rows = readRows(file);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ label: "once", model: "fixture", calls: 1, usage: scenario.expectedUsage });
      if (scenario.error !== null) expect(rows[0]).toHaveProperty("error", scenario.error);
      else expect(rows[0]).not.toHaveProperty("error");
      await expect(collect(budgeted.stream!(request))).rejects.toThrow("refusing call 2");
      expect(physicalCalls).toBe(1);
      expect(budgeted.calls).toBe(1);
      expect(readRows(file)).toEqual(rows);
    });
  }

  for (const event of [failed, { kind: "model.stream.delta", content: "partial" } as const, completed]) {
    it(`logs exactly once when the consumer breaks at ${event.kind}`, async () => {
      const file = spendFile();
      let closed = false;
      const provider = providerFor(async function* () {
        try {
          yield event;
          throw new Error("consumer should have stopped");
        } finally {
          closed = true;
        }
      });
      const budgeted = withCallBudget(provider, { label: "break", spendLog: file, stream: true });
      for await (const received of budgeted.stream!(request)) {
        expect(received).toBe(event);
        break;
      }
      expect(closed).toBe(true);
      expect(budgeted.calls).toBe(1);
      const rows = readRows(file);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ calls: 1, usage: event.kind === "model.stream.completed" ? usage : null });
      if (event.kind === "model.stream.failed") expect(rows[0]).toHaveProperty("error", "provider failed");
      else expect(rows[0]).not.toHaveProperty("error");
      expect(budgeted.usage).toEqual(event.kind === "model.stream.completed" ? usage : zeroUsage);
    });
  }

  it("logs a synchronous stream factory failure once without replacing the error", async () => {
    const file = spendFile();
    const error = new Error("stream factory failed");
    const budgeted = withCallBudget(providerFor(() => { throw error; }), { spendLog: file, stream: true });
    await expect(collect(budgeted.stream!(request))).rejects.toBe(error);
    expect(budgeted.calls).toBe(1);
    expect(readRows(file)).toHaveLength(1);
    expect(readRows(file)[0]).toMatchObject({ calls: 1, usage: null, error: "stream factory failed" });
  });

  it("does not log or count an unstarted stream", async () => {
    const file = spendFile();
    let physicalCalls = 0;
    const budgeted = withCallBudget(providerFor(async function* () {
      physicalCalls += 1;
      yield completed;
    }), { spendLog: file, stream: true });
    budgeted.stream!(request);
    expect(physicalCalls).toBe(0);
    expect(budgeted.calls).toBe(0);
    expect(() => readFileSync(file, "utf8")).toThrow(/ENOENT/);
  });

  it("resets finalization for each physical call", async () => {
    const file = spendFile();
    let physicalCalls = 0;
    const budgeted = withCallBudget(providerFor(async function* () {
      physicalCalls += 1;
      yield physicalCalls === 1 ? failed : completed;
    }), { maxCalls: 2, spendLog: file, stream: true });
    await collect(budgeted.stream!(request));
    await collect(budgeted.stream!(request));
    expect(physicalCalls).toBe(2);
    expect(budgeted.calls).toBe(2);
    expect(budgeted.usage).toEqual(usage);
    const rows = readRows(file);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ calls: 1, usage: null, error: "provider failed" });
    expect(rows[1]).toMatchObject({ calls: 2, usage });
    expect(rows[1]).not.toHaveProperty("error");
  });
});
