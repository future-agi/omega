import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OMEGA_MODEL_LIST_PRICES } from "../model-list-prices.js";
import { StepwiseToolResultPruner } from "../omega-apex-organs.js";
import { RuntimeContextManager } from "../runtime-context-manager.js";
import type { Message, ModelProvider } from "../types.js";
import { cacheRatesOf, pruneGate } from "./cache-economics.js";
import {
  decideCompaction,
  evictionBreakEvenRequests,
  expectedRemainingRequests,
  renderStateCapsule,
  safeInputBudget,
  stateCapsuleOf,
} from "./compaction-controller.js";

const folder = mkdtempSync(path.join(tmpdir(), "omega-compaction-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** Any listed route whose cache writes cost more than its cache reads. */
const PRICED = OMEGA_MODEL_LIST_PRICES.find(
  ({ price }) =>
    (price.cacheWritePerMillionUsd ?? 0) >
    (price.cacheReadPerMillionUsd ?? Number.POSITIVE_INFINITY),
)!.ids[0]!;

const FIVE_MINUTES = { read: 0.2, write: 5 };
const ONE_HOUR = { read: 0.2, write: 8 };

describe("the price of an eviction", () => {
  it("is (write - read) / read for each token written again per token dropped", () => {
    const even = { rewrittenTokens: 1_000, droppedTokens: 1_000 };
    expect(evictionBreakEvenRequests({ ...even, rates: FIVE_MINUTES })).toBeCloseTo(24);
    expect(evictionBreakEvenRequests({ ...even, rates: ONE_HOUR })).toBeCloseTo(39);
    const deep = { rewrittenTokens: 1_000, droppedTokens: 4_000, rates: FIVE_MINUTES };
    expect(evictionBreakEvenRequests(deep)).toBeCloseTo(6);
  });

  it("is nothing on a route without a cache price, and never paid back when nothing is dropped", () => {
    const flat = { read: 1, write: 1 };
    const cut = { rewrittenTokens: 9, droppedTokens: 1 };
    expect(evictionBreakEvenRequests({ ...cut, rates: flat })).toBe(0);
    expect(evictionBreakEvenRequests({ ...cut, droppedTokens: 0, rates: flat })).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});

describe("safeInputBudget", () => {
  it("leaves room for the reply and for the error of the estimate", () => {
    const options = { windowTokens: 262_144, replyTokens: 32_768, safetyTokens: 4_096 };
    expect(safeInputBudget(options)).toBe(262_144 - 32_768 - 4_096);
  });

  it("does not let a large declared reply limit take more than a quarter of the window", () => {
    const options = { windowTokens: 262_144, replyTokens: 262_144, safetyTokens: 0 };
    expect(safeInputBudget(options)).toBe(196_608);
  });
});

describe("decideCompaction", () => {
  const eviction = { rewrittenTokens: 60_000, droppedTokens: 60_000, rates: FIVE_MINUTES };
  const wide = { windowTokens: 1_000_000, replyTokens: 64_000, usedTokens: 200_000, eviction };

  it("refuses a cut at 200,000 of 1,000,000 tokens that the run will not pay back", () => {
    const decision = decideCompaction({ ...wide, expectedRequests: 20 });
    expect(decision).toMatchObject({ action: "wait", reason: "not_paid_back" });
  });

  it("makes the same cut when enough requests are to come", () => {
    const decision = decideCompaction({ ...wide, expectedRequests: 25 });
    expect(decision).toMatchObject({ action: "compact", reason: "pays_back" });
  });

  it.each([
    [0.74, "wait"],
    [0.76, "compact"],
    [0.87, "compact"],
    [0.89, "force"],
  ])("at %s of the safe budget of a small window: %s", (share, action) => {
    const window = { windowTokens: 262_144, replyTokens: 32_768 };
    const usedTokens = Math.ceil(safeInputBudget(window) * share);
    expect(decideCompaction({ ...window, usedTokens, expectedRequests: 0 }).action).toBe(action);
  });
});

describe("expectedRemainingRequests", () => {
  it("expects as many as there were, within the turns that are left", () => {
    expect(expectedRemainingRequests(12)).toBe(12);
    expect(expectedRemainingRequests(12, 3)).toBe(3);
  });
});

describe("the stepwise pruner behind its gate", () => {
  const conversation = (results: number): Message[] => [
    { role: "user", content: "Go." },
    ...Array.from({ length: results }, (_, at): Message[] => [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: `c${at}`, name: "shell", arguments: { command: `step ${at}` } }],
      },
      { role: "tool", name: "shell", toolCallId: `c${at}`, content: "x".repeat(40_000) },
    ]).flat(),
  ];
  const pruner = () => new StepwiseToolResultPruner({ atTokens: 120_000, outputDir: folder });
  const priced = (id: string): ModelProvider =>
    ({
      id,
      supports: ["text"],
      cacheWriteTtl: "5m",
      generate: async () => ({ content: "" }),
    }) as ModelProvider;

  it("keeps the cached prefix while the cut would lose money, and prunes once it pays", () => {
    const provider = priced(PRICED);
    const rates = cacheRatesOf(provider)!;
    expect(rates.write).toBeGreaterThan(rates.read);
    const messages = conversation(16);
    const one = pruner();
    const early = one.prune(messages, pruneGate(provider, 5, undefined));
    expect(early.stepped).toBe(false);
    expect(early.messages).toEqual(messages);
    expect(one.prune(messages, pruneGate(provider, 400, undefined)).stepped).toBe(true);
  });

  it("finds the price by the route when the id names no vendor", () => {
    const [providerId, ...model] = PRICED.split(":");
    const route = { providerId, modelId: model.join(":") } as unknown as ModelProvider["route"];
    const provider = { ...priced("my-model"), route } as ModelProvider;
    expect(cacheRatesOf(provider)).toEqual(cacheRatesOf(priced(PRICED)));
    expect(cacheRatesOf(priced("my-model"))).toBeUndefined();
  });

  it("keeps its own threshold on a route whose price is unknown, and without a gate", () => {
    const messages = conversation(16);
    expect(pruner().prune(messages, pruneGate(priced("no-such-model"), 1, 1)).stepped).toBe(true);
    expect(pruner().prune(messages).stepped).toBe(true);
  });
});

describe("the state that outlives a compaction", () => {
  const step = (id: string, name: string, args: Record<string, string>, result: object) =>
    [
      { role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] },
      { role: "tool", name, toolCallId: id, content: JSON.stringify(result) },
    ] as Message[];
  const messages: Message[] = [
    { role: "user", content: "Fix the parser." },
    ...step("1", "edit_file", { path: "src/a.ts" }, { ok: false, error: "oldString not found" }),
    ...step("2", "edit_file", { path: "src/a.ts" }, { ok: true }),
    ...step("3", "shell", { command: "npm test" }, { exitCode: 1 }),
    ...step("4", "file_read", { path: "gone.ts" }, { ok: false, error: "no such file" }),
    { role: "assistant", content: "Next I fix the failing test." },
  ];

  it("names changed files, checks, errors that still stand and the next action", () => {
    expect(stateCapsuleOf("Fix the parser.", messages)).toEqual({
      goal: "Fix the parser.",
      filesChanged: ["src/a.ts"],
      checksRun: ["npm test (exit code 1)"],
      unresolvedErrors: ["shell npm test: exit code 1", "file_read gone.ts: no such file"],
      nextAction: "Next I fix the failing test.",
    });
  });

  it("stays bounded, and says how many entries it left out", () => {
    const filesChanged = Array.from({ length: 50 }, (_, at) => `f${at}`);
    const text = renderStateCapsule({
      goal: "g".repeat(9_000),
      filesChanged,
      checksRun: [],
      unresolvedErrors: [],
    });
    expect(text.length).toBeLessThan(3_000);
    expect(text).toContain("(30 earlier not listed)");
    expect(text).toContain("- f49");
    expect(text).not.toContain("Checks run");
  });

  const review = (used: number, windowBudget: boolean) =>
    new RuntimeContextManager({
      thresholds: {
        compactAtTokenFraction: 0.99,
        consolidateAtEpisodicPressure: 99,
        stuckRepeatCount: 99,
        stallTurns: 99,
        maxFreshStarts: 0,
      },
      windowMax: 10_000,
      compactionKeepRecent: 2,
      windowBudget,
    }).reviewTurn({
      turn: 9,
      anchor: { systemPrompt: "You are helpful.", goal: "Fix the parser.", constraints: [] },
      messages: [
        { role: "system", content: "You are helpful." },
        ...messages,
        ...step("5", "shell", { command: "cat log" }, { stdout: "y".repeat(30_000) }),
        { role: "assistant", content: "Read it." },
        { role: "user", content: "Go on." },
      ],
      estTokens: used,
      rotSignals: [],
      repeatCount: 0,
      turnsSinceCoreProgress: 0,
      sandboxId: "s",
    });

  it("replaces the older turns near the end of the budget, without any summarizer", async () => {
    const forced = await review(9_000, true);
    expect(forced.decision.action).toBe("compact");
    const kept = JSON.stringify(forced.compactedMessages);
    expect(kept).toContain("Fix the parser.");
    expect(kept).toContain("src/a.ts");
    expect(kept.length).toBeLessThan(10_000);
  });

  it("changes nothing below that, or without the option", async () => {
    expect((await review(5_000, true)).compactedMessages).toBeUndefined();
    expect((await review(9_000, false)).compactedMessages).toBeUndefined();
  });
});
