import { expect, it } from "vitest";
import { createMockDecompositionProvider, defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type ModelProvider, type ToolResult } from "@omega/core";
import { createToolCapableSocietyMemberRunner } from "./tool-member-runner.js";
import { createTurnToolCallBudget } from "../chat/turn-tool-call-budget.js";
import { runSociety } from "./run-society.js";
import type { SocietyEvent } from "./contract.js";

it("counts fixed-member executions in the live and returned tree while retaining skipped receipts", async () => {
  let finalTurns = 0;
  const provider: ModelProvider = {
    id: "tool-count-fixture", supports: ["text"],
    async generate(request) {
      if (request.toolChoice === "none") {
        if (++finalTurns === 1) return { content: "", toolCalls: [{ id: "final-denied", name: "probe", arguments: {} }] };
        return { content: "The fixture evidence is complete." };
      }
      return { content: "Inspecting evidence", toolCalls: [1, 2, 3].map((i) => ({ id: `probe-${i}`, name: "probe", arguments: {} })) };
    },
  };
  let bodies = 0;
  const probe = defineTool({ name: "probe", description: "Read fixture", inputSchema: { type: "object" },
    // A read tool defined in code: a member takes its read-only claim; a bare claim would not count.
    annotations: { readOnly: true, provenance: { kind: "local", source: "society-tool-count.test" } }, execute: () => { bodies++; return { evidence: "read" }; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(probe) });
  const receipts: ToolResult[] = [];
  const workerExecutor = createToolCapableSocietyMemberRunner({ runtime,
    baseAgent: { id: "parent", name: "Parent", model: provider.id, instructions: "Inspect fixture", tools: [probe.name] },
    tools: [probe], sessionId: "counter", workspaceId: "fixture", toolCallBudget: createTurnToolCallBudget(1),
    onToolResult: ({ result }) => { receipts.push(result); },
  });
  const events: SocietyEvent[] = [];
  const result = await runSociety({ text: "Inspect the fixture" }, {
    provider, depth: 0, workerExecutor,
    decompositionProvider: createMockDecompositionProvider([
      { id: "read", objective: "Read fixture", role: "researcher", dependsOn: [], successCriterion: "Fixture read" },
    ]),
  }, (event) => {
    events.push(event);
    if (event.kind === "agent.tool") throw new Error("broken optional display observer");
  });
  expect(bodies).toBe(1);
  for (const receipt of receipts) {
    const observation = receipt.metadata?.["societyMemberObservation"] as { plannedAtMs: number; settledAtMs: number };
    expect(observation.plannedAtMs).toBeGreaterThan(0);
    expect(observation.settledAtMs).toBeGreaterThanOrEqual(observation.plannedAtMs);
  }
  expect(receipts.length).toBeGreaterThan(bodies);
  expect(receipts.filter((receipt) => receipt.metadata?.["runtimeToolCallBudgetDenied"] === true).length).toBeGreaterThanOrEqual(2);
  expect(receipts.filter((receipt) => receipt.metadata?.["runtimeFinalizationToolCallDenied"] === true)).toHaveLength(1);
  expect(result.tree.totalTools).toBe(bodies);
  const toolEvents = events.filter((event) => event.kind === "agent.tool");
  expect(toolEvents).toHaveLength(receipts.length);
  expect(toolEvents.filter((event) => event.executed !== false)).toHaveLength(bodies);
});

it("does not count a member call the runtime did not run, on a declined or cut turn, as executed", async () => {
  const provider: ModelProvider = {
    id: "not-run-count-fixture", supports: ["text"],
    async generate() { return { content: "The fixture evidence is complete." }; },
  };
  const notRun: ToolResult[] = [
    { id: "declined", name: "probe", ok: false, content: null, error: "not run: the provider declined this turn",
      metadata: { runtimeNotRun: "provider_declined", providerReason: "refusal" } },
    { id: "cut", name: "probe", ok: false, content: null, error: "not run: the provider stopped this turn at its output limit (length)",
      metadata: { runtimeNotRun: "output_limit_stop", providerStopReason: "length" } },
  ];
  const ran: ToolResult = { id: "ran", name: "probe", ok: true, content: { evidence: "read" } };
  const events: SocietyEvent[] = [];
  let memberRuns = 0;
  const result = await runSociety({ text: "Inspect the fixture" }, {
    provider, depth: 0,
    workerExecutor: async (input) => {
      memberRuns += 1;
      for (const toolResult of [...notRun, ran]) await input.onToolResult?.(toolResult);
      return "The fixture evidence is complete.";
    },
    decompositionProvider: createMockDecompositionProvider([
      { id: "read", objective: "Read fixture", role: "researcher", dependsOn: [], successCriterion: "Fixture read" },
    ]),
  }, (event) => { events.push(event); });
  const toolEvents = events.filter((event) => event.kind === "agent.tool");
  // Each member run reports two calls that did not run and one that ran.
  expect(memberRuns).toBeGreaterThan(0);
  expect(toolEvents.map((event) => event.executed)).toEqual(Array.from({ length: memberRuns }, () => [false, false, true]).flat());
  expect(result.tree.totalTools).toBe(memberRuns);
});
