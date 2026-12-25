import { describe, expect, it } from "vitest";
import {
  getSocietyDeliberationTelemetry,
  withSocietyDeliberation,
} from "./society-deliberation.js";
import {
  createMockDecompositionProvider,
  runSocietyTree,
  type Charter,
  type RunSocietyTreeOptions,
  type SocietyCandidate,
} from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

function makeCharter(): Charter {
  return {
    goal: "Design and verify a resilient cache invalidation strategy",
    successCriteria: ["design", "verify"],
    budget: { steps: 5, depthRemaining: 1 },
    authorityScope: ["code", "test"],
  };
}

function makeOptions(): RunSocietyTreeOptions {
  let tick = 1_700_000_000_000;
  let seq = 0;
  return {
    clock: () => {
      tick += 10;
      return tick;
    },
    nowIso: () => new Date(tick).toISOString(),
    idGen: () => `auto-delib-${++seq}`,
    spanOfControl: 5,
    maxDepth: 4,
    runtimeOptions: {
      placeholderWorkers: true,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        {
          id: "subtask-1",
          objective: "design strategy",
          role: "researcher",
          dependsOn: [],
          successCriterion: "design complete",
        },
        {
          id: "subtask-2",
          objective: "verify invariants",
          role: "implementer",
          dependsOn: [],
          successCriterion: "verify complete",
        },
      ]),
    },
  };
}

describe("society-tree automatic multi-model deliberation activation", () => {
  it("auto-activates deliberation and emits trace events + WeakMap telemetry when >= 2 distinct models are present", async () => {
    const multiModelCandidates: readonly SocietyCandidate[] = [
      {
        id: "agent-opus",
        name: "Architect",
        capabilities: "research plan coordinate",
        metadata: { model: "claude-opus-5-5" },
      },
      {
        id: "agent-gpt",
        name: "Implementer",
        capabilities: "implement execute build",
        metadata: { model: "gpt-6.3-astra" },
      },
      {
        id: "agent-gemini",
        name: "Auditor",
        capabilities: "review test verify",
        metadata: { model: "gemini-3.1-pro" },
      },
    ];

    const result = await runSocietyTree(makeCharter(), multiModelCandidates, {}, makeOptions());
    const telemetry = getSocietyDeliberationTelemetry(result);

    expect(telemetry).toBeDefined();
    expect(telemetry?.enabled).toBe(true);
    expect(telemetry?.autoActivated).toBe(true);
    expect(telemetry?.trigger).toBe("auto_multimodel");
    expect(telemetry?.memberCount).toBe(3);
    expect(telemetry?.distinctModels).toEqual([
      "claude-opus-5-5",
      "gpt-6.3-astra",
      "gemini-3.1-pro",
    ]);
    expect(telemetry?.distinctFamilies).toEqual(["anthropic", "openai", "google"]);
    expect(telemetry?.eventsEmitted).toBe(2);

    const delibEvents = result.events.filter(
      (e) =>
        e.kind === "agent.task.progress" &&
        typeof e.metadata?.subtype === "string" &&
        e.metadata.subtype.startsWith("society.deliberation."),
    );
    expect(delibEvents.map((e) => e.metadata?.subtype)).toEqual([
      "society.deliberation.started",
      result.rootResult.succeeded
        ? "society.deliberation.quorum"
        : "society.deliberation.synthesized",
    ]);
  });

  it("stays zero-overhead with zero deliberation events on single-model societies", async () => {
    const singleModelCandidates: readonly SocietyCandidate[] = [
      {
        id: "agent-1",
        name: "Alpha",
        capabilities: "research plan coordinate",
        metadata: { model: "gpt-6.3-astra" },
      },
      {
        id: "agent-2",
        name: "Beta",
        capabilities: "implement execute build",
        metadata: { model: "gpt-6.3-astra" },
      },
    ];

    const result = await runSocietyTree(makeCharter(), singleModelCandidates, {}, makeOptions());
    expect(getSocietyDeliberationTelemetry(result)).toBeUndefined();

    const delibEvents = result.events.filter(
      (e) =>
        e.kind === "agent.task.progress" &&
        typeof e.metadata?.subtype === "string" &&
        e.metadata.subtype.startsWith("society.deliberation."),
    );
    expect(delibEvents).toHaveLength(0);
  });

  it("respects explicit WeakMap opt-out (enabled: false) and explicit opt-in (enabled: true)", async () => {
    const multiModelCandidates: readonly SocietyCandidate[] = [
      { id: "a", name: "A", capabilities: "research", metadata: { model: "claude-opus-5-5" } },
      { id: "b", name: "B", capabilities: "implement", metadata: { model: "gpt-6.3-astra" } },
    ];

    const optedOut = await runSocietyTree(
      makeCharter(),
      multiModelCandidates,
      {},
      withSocietyDeliberation(makeOptions(), { enabled: false }),
    );
    expect(getSocietyDeliberationTelemetry(optedOut)).toBeUndefined();

    const singleModelCandidates: readonly SocietyCandidate[] = [
      { id: "a", name: "A", capabilities: "research", metadata: { model: "gpt-6.3-astra" } },
      { id: "b", name: "B", capabilities: "implement", metadata: { model: "gpt-6.3-astra" } },
    ];
    const optedIn = await runSocietyTree(
      makeCharter(),
      singleModelCandidates,
      {},
      withSocietyDeliberation(makeOptions(), {
        enabled: true,
        trigger: "explicit",
        mode: "answer",
      }),
    );
    const tel = getSocietyDeliberationTelemetry(optedIn);
    expect(tel?.enabled).toBe(true);
    expect(tel?.autoActivated).toBe(false);
    expect(tel?.trigger).toBe("explicit");
    expect(tel?.mode).toBe("answer");
  });
});
