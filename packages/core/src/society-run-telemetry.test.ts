// A society run's spend telemetry (`SocietyRunResult.telemetry`): tokens and US dollars per member, for the integrator
// and in total, from the usage the model replies report. Deterministic providers only; no network.
import { describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyRuntimeOptions } from "./society-runtime.js";
import { OMEGA_KNOWN_MODEL_PRICES, priceTokensUsd } from "./spend-budget.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelUsage, TraceEvent, TraceSink } from "./types.js";

const candidates = [
  { id: "alpha", name: "Alpha", capabilities: "research planning" },
  { id: "beta", name: "Beta", capabilities: "implement code" },
  { id: "gamma", name: "Gamma", capabilities: "test review" },
];
const parts = [
  { id: "p1", objective: "Write the parser", role: "implement", dependsOn: [], successCriterion: "parser ready" },
  { id: "p2", objective: "Write the formatter", role: "implement", dependsOn: [], successCriterion: "formatter ready" },
  { id: "p3", objective: "Review both", role: "review", dependsOn: ["p1", "p2"], successCriterion: "review ready" },
];
const REPORTED: ModelUsage = { inputTokens: 100, outputTokens: 20, costUsd: 0.01 };

/** `provider`, with every reply carrying `usage` (none when it is undefined). */
function reporting(provider: ModelProvider, usage: ModelUsage | undefined, id = provider.id): ModelProvider {
  return {
    id, supports: ["text"], billing: "free",
    async generate(request) {
      const reply = await provider.generate(request);
      return usage === undefined ? { content: reply.content } : { ...reply, usage };
    },
  };
}
/** A member and integrator model that answers "done", with `usage` on every reply. */
function worker(usage: ModelUsage | undefined, id = "telemetry-fake"): ModelProvider {
  return { id, supports: ["text"], billing: "free", async generate() { return usage === undefined ? { content: "done" } : { content: "done", usage }; } };
}
function options(workerProvider: ModelProvider | undefined, extra: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: [
      { name: "researcher", description: "research planning", required: true },
      { name: "implementer", description: "implement code", required: true },
      { name: "critic", description: "test review", required: true },
    ],
    // The society's own calls report usage too, so its coordination is known.
    emergenceProvider: reporting(createMockEmergenceProvider(), REPORTED),
    decompositionProvider: reporting(createMockDecompositionProvider(parts), REPORTED),
    checkQuotedCriteria: false, checkExecutionClaims: false, maxConcurrentSubtasks: 2,
    // The model integrator's own calls are what the integrator's figures are checked against: the rewrite path.
    ...(workerProvider !== undefined ? { workerProvider, integrate: true as const, integratorMode: "rewrite" as const } : {}),
    termination: { maxRounds: 10, maxSubtaskRuns: 20, maxMessages: 200, maxWallClockMs: 60_000, perSubtaskMs: 15_000 },
    ...extra,
  };
}

describe("society run telemetry: tokens and cost per member, for the integrator and in total", () => {
  it("records what each member run, the integrator and the society's own calls reported, and their total", async () => {
    const result = await runSociety("PRIVATE GOAL", candidates, { societyId: "reported" }, options(worker(REPORTED)));
    expect(result.status).toBe("completed");
    const telemetry = result.telemetry!;
    expect(telemetry.members.map((member) => member.partId).sort()).toEqual(["p1", "p2", "p3"]);
    for (const member of telemetry.members) {
      const calls = member.modelCalls;
      expect(calls).toBeGreaterThan(0);
      expect(typeof member.memberId).toBe("string");
      expect(member.runs).toBeGreaterThan(0);
      expect(member.tokens).toEqual({ input: 100 * calls, output: 20 * calls, total: 120 * calls });
      expect(member.costUsd).toBeCloseTo(0.01 * calls, 10);
      expect(member.costSource).toBe("reported");
      // The same tallies as the part's existing spend row.
      const row = result.subtaskExecution?.find((entry) => entry.subtaskId === member.partId);
      expect(row?.spend?.inputTokens).toBe(member.tokens.input);
    }
    const integrator = telemetry.integrator!;
    expect(integrator.by).toBe("model");
    expect(integrator.runs).toBe(1);
    expect(integrator.modelCalls).toBeGreaterThan(0);
    expect(integrator.tokens).toEqual({ input: 100 * integrator.modelCalls, output: 20 * integrator.modelCalls, total: 120 * integrator.modelCalls });
    expect(integrator.costUsd).toBeCloseTo(0.01 * integrator.modelCalls, 10);
    expect(telemetry.coordination.modelCalls).toBeGreaterThan(0);
    expect(telemetry.coordination.tokens.input).toBe(100 * telemetry.coordination.modelCalls);
    const calls = telemetry.members.reduce((sum, member) => sum + member.modelCalls, 0) + integrator.modelCalls + telemetry.coordination.modelCalls;
    expect(telemetry.totals.modelCalls).toBe(calls);
    expect(telemetry.totals.tokens).toEqual({ input: 100 * calls, output: 20 * calls, total: 120 * calls });
    expect(telemetry.totals.costUsd).toBeCloseTo(0.01 * calls, 10);
    expect(telemetry.totals.costSource).toBe("reported");
    expect(telemetry).not.toHaveProperty("verifier");
    expect(JSON.stringify(telemetry)).not.toContain("PRIVATE GOAL");
  });

  it("records unknown, never 0, for members and the integrator when the model reports no usage", async () => {
    const result = await runSociety("goal", candidates, { societyId: "silent" }, options(worker(undefined)));
    const telemetry = result.telemetry!;
    expect(telemetry.members).toHaveLength(3);
    for (const spend of [...telemetry.members, telemetry.integrator!, telemetry.totals]) {
      expect(spend.tokens).toEqual({ input: "unknown", output: "unknown", total: "unknown" });
      expect(spend.costUsd).toBe("unknown");
      expect(spend.costUsd).not.toBe(0);
      expect(spend).not.toHaveProperty("costSource");
    }
    // The society's own calls did report, so they stay known; one unknown part makes the total unknown.
    expect(typeof telemetry.coordination.costUsd).toBe("number");
  });

  it("keeps a figure no call reported unknown while the reported ones stay known", async () => {
    const result = await runSociety("goal", candidates, { societyId: "input-only" }, options(worker({ inputTokens: 100 }, "telemetry-unpriced")));
    const member = result.telemetry!.members[0]!;
    expect(member.tokens).toEqual({ input: 100 * member.modelCalls, output: "unknown", total: "unknown" });
    expect(member.costUsd).toBe("unknown");
  });

  it("prices reported tokens with the built-in price table when a reply gives no cost, and says so", async () => {
    const pricedId = Object.keys(OMEGA_KNOWN_MODEL_PRICES)[0]!;
    const perCall = priceTokensUsd(1_000, 200, pricedId)!;
    expect(perCall).toBeGreaterThan(0);
    const result = await runSociety("goal", candidates, { societyId: "priced" }, options(worker({ inputTokens: 1_000, outputTokens: 200 }, pricedId)));
    for (const member of result.telemetry!.members) {
      expect(member.costUsd).toBeCloseTo(perCall * member.modelCalls, 10);
      expect(member.costSource).toBe("estimated");
    }
    expect(result.telemetry!.totals.costSource).toBe("estimated");
    // An unpriced model that reports tokens and no cost: tokens known, cost unknown.
    const unpriced = await runSociety("goal", candidates, { societyId: "unpriced" }, options(worker({ inputTokens: 1_000, outputTokens: 200 }, "telemetry-unpriced")));
    const member = unpriced.telemetry!.members[0]!;
    expect(member.tokens.input).toBe(1_000 * member.modelCalls);
    expect(member.costUsd).toBe("unknown");
    expect(unpriced.telemetry!.totals.costUsd).toBe("unknown");
  });

  it("records a host workerExecutor's members as unknown, since its calls do not go through the society's providers", async () => {
    const result = await runSociety("goal", candidates, { societyId: "executor" }, options(undefined, { workerExecutor: async () => "done" }));
    expect(result.status).toBe("completed");
    const telemetry = result.telemetry!;
    expect(telemetry.members).toHaveLength(3);
    for (const member of telemetry.members) {
      expect(member.tokens.input).toBe("unknown");
      expect(member.costUsd).toBe("unknown");
    }
    expect(telemetry).not.toHaveProperty("integrator");
    expect(telemetry.totals.costUsd).toBe("unknown");
  });

  it("records the same telemetry to phaseTrace once, as a society.spend event with numbers and ids only", async () => {
    const events: TraceEvent[] = [];
    const sink: TraceSink = { record: vi.fn((event: TraceEvent) => { events.push(event); }) };
    const result = await runSociety("PRIVATE GOAL", candidates, { societyId: "traced" }, options(worker(REPORTED), { phaseTrace: { sink, runId: "spend-run" } }));
    const spend = events.filter((event) => event.data.type === "society.spend");
    expect(spend).toHaveLength(1);
    expect(spend[0]!.runId).toBe("spend-run");
    expect(spend[0]!.kind).toBe("agent.society.decision");
    expect(spend[0]!.data.societyId).toBe("traced");
    expect(spend[0]!.data.members).toEqual(JSON.parse(JSON.stringify(result.telemetry!.members)));
    expect(spend[0]!.data.totals).toEqual(JSON.parse(JSON.stringify(result.telemetry!.totals)));
    expect(JSON.stringify(spend)).not.toContain("PRIVATE GOAL");
    expect(JSON.stringify(spend)).not.toContain("done");
  });
});
