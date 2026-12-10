import { describe, expect, it } from "vitest";
import {
  defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type ModelProvider, type ModelRequest, type ToolResult,
} from "@omega/core";
import { runSociety } from "./run-society.js";
import { createToolCapableSocietyMemberRunner } from "./tool-member-runner.js";
import { createTurnToolCallBudget } from "../chat/turn-tool-call-budget.js";
import { delegatedToolCallBudget } from "../chat/delegated-tool-call-budget.js";

const topics = ["alpha", "beta", "gamma"];
const observations = new Map(topics.map((topic, index) => [topic, `measured-${topic}-${index + 41}`]));
const allObserved = (text: string) => [...observations.values()].every((value) => text.includes(value));
const promptText = (request: ModelRequest) => request.messages.map((message) => typeof message.content === "string"
  ? message.content : JSON.stringify(message.content)).join("\n");

describe("same-execution child handoff through the actual fixed member runtime", () => {
  it.each([10, 13])("retains %i original criteria and consumes exactly three seeded children without invented overflow", async (criterionCount) => {
    const criteria = Array.from({ length: criterionCount }, (_, index) => `acceptance condition ${index + 1}`);
    const goal = `Integrate the three independent catalogs. Required criteria: ${criteria.join("; ")}`;
    const parentPlans: string[] = [];
    const parentMembers: string[] = [];
    const calls: string[] = [];
    const results: ToolResult[] = [];
    let currentVersion = 1;

    const decomposition: ModelProvider = {
      id: "handoff-decomposer", supports: ["text"],
      async generate(request) {
        const text = promptText(request);
        const root = text.includes(`Society goal: ${goal}`);
        const topic = topics.find((candidate) => text.includes(`catalog ${candidate}`));
        const subject = topic ?? "all";
        if (root) {
          parentPlans.push(text);
          // Real state can change between a child observation and parent synthesis.
          currentVersion = 2;
        }
        return { content: JSON.stringify({ mode: "society", rationale: "Acquire missing evidence then integrate it", chainReason: "The summary is made from the inspected observations, so it waits for them.", subtasks: [
          { id: "inspect", objective: `${root ? "Parent" : "Child"} inspect catalog ${subject}`,
            role: "explore", dependsOn: [], successCriterion: "Use sourced catalog observations and current version" },
          { id: "synthesize", objective: `Summarize catalog ${subject}`, role: "package", dependsOn: ["inspect"],
            successCriterion: "Preserve the supplied observations and unresolved conditions" },
        ] }) };
      },
    };
    const provider: ModelProvider = {
      id: "handoff-member", supports: ["text"],
      async generate(request) {
        const text = promptText(request);
        if (request.messages.some((message) => message.role === "tool") || request.toolChoice === "none") {
          return { content: text.split("\n").filter((line) => line.includes("measured-") || line.includes("currentVersion")).join("\n") || "Evidence unavailable" };
        }
        const parent = text.includes("Assigned society subtask:\nParent inspect");
        const summarize = text.includes("Assigned society subtask:\nSummarize");
        if (summarize) return { content: text.split("Dependency evidence:\n")[1]?.split("Use member-safe")[0] ?? "Missing dependency" };
        if (parent) parentMembers.push(text);
        const selected = topics.find((topic) => text.includes(`inspect catalog ${topic}`));
        const needed = (selected ? [selected] : topics).filter((topic) => !text.includes(observations.get(topic)!));
        return { content: "Acquire only missing observations; refresh mutable state", toolCalls: [
          ...needed.map((topic) => ({ id: `catalog-${topic}`, name: "read_catalog", arguments: { topic } })),
          { id: "version", name: "read_version", arguments: {} },
        ] };
      },
    };
    const catalog = defineTool({ name: "read_catalog", description: "Read one catalog", inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] }, annotations: { readOnly: true, provenance: { kind: "local", source: "society-child-handoff.test" } },
      execute: (input) => { const topic = String(input["topic"]); const observation = observations.get(topic);
        if (observation === undefined) throw new Error("Unknown catalog");
        calls.push(topic); return { observation }; } });
    const version = defineTool({ name: "read_version", description: "Read mutable catalog version", inputSchema: { type: "object" }, annotations: { readOnly: true, provenance: { kind: "local", source: "society-child-handoff.test" } },
      execute: () => { calls.push(`version:${currentVersion}`); return { currentVersion }; } });
    const tools = [catalog, version];
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(catalog).register(version) });
    const ledger = createTurnToolCallBudget(32);
    ledger.claim(2);
    const runner = createToolCapableSocietyMemberRunner({ runtime,
      baseAgent: { id: "catalog", name: "Catalog", model: provider.id, instructions: "Inspect assigned catalog only.", tools: tools.map((tool) => tool.name) },
      tools, sessionId: "handoff", workspaceId: "generic-catalog", toolCallBudget: delegatedToolCallBudget(ledger)!,
      onToolResult: ({ result }) => { results.push(result); },
    });
    const run = await runSociety({ text: goal, successCriteria: criteria }, { provider, decompositionProvider: decomposition,
      parallelTeams: topics.map((topic) => `catalog ${topic}`), workerExecutor: runner }, () => {});

    expect(run.stoppedEarly).toBeUndefined();
    expect(parentPlans).toHaveLength(1);
    expect.soft(allObserved(parentPlans[0]!)).toBe(true);
    expect(parentMembers.length).toBeGreaterThan(0);
    expect.soft(parentMembers.every(allObserved)).toBe(true);
    expect(criteria.every((criterion) => parentPlans[0]!.includes(criterion))).toBe(true);
    const criteriaPrefix = "Assigned society success criteria (all required): ";
    const criteriaLine = parentPlans[0]!.split("\n").find((line) => line.startsWith(criteriaPrefix));
    expect(criteriaLine).toBeDefined();
    expect(JSON.parse(criteriaLine!.slice(criteriaPrefix.length))).toEqual(criteria);
    const nodes = [...run.tree.nodes.values()];
    expect(nodes.filter((node) => node.title.startsWith("Parallel team "))).toHaveLength(3);
    expect(nodes.filter((node) => node.title.startsWith("Overflow sub-group for:"))).toHaveLength(0);
    expect(nodes).toHaveLength(4);
    expect(topics.map((topic) => calls.filter((call) => call === topic).length)).toEqual([1, 1, 1]);
    const handoffLine = parentPlans[0]!.split("\n").find((line) => line.startsWith('{"protocol":"omega-society-child-handoff/v1"'));
    expect(handoffLine).toBeDefined();
    const handoff = JSON.parse(handoffLine!) as { children: Array<{ runId: { text: string }; nodeId: { text: string }; goal: { text: string }; artifact: { text: string } }> };
    expect(handoff.children).toHaveLength(3);
    expect(new Set(handoff.children.map((child) => child.nodeId.text)).size).toBe(3);
    expect(new Set(handoff.children.map((child) => child.runId.text)).size).toBe(1);
    for (const topic of topics) {
      const child = handoff.children.find((entry) => entry.goal.text.startsWith("Parallel team ") && entry.goal.text.split("\n")[0]!.endsWith(`catalog ${topic}`));
      // The canonical child handoff bounds its goal excerpt; full criteria still
      // reach the parent in its own goal and were asserted above.
      expect(child?.goal.text).toContain("Parent task context:");
      expect(child?.artifact.text).toContain(observations.get(topic)!);
    }
    expect(calls).toContain("version:1");
    expect(calls).toContain("version:2");
    expect(results.every((result) => result.ok)).toBe(true);
    expect(ledger.snapshot()).toMatchObject({ limit: 32, remaining: 23, deniedResultCount: 0 });
  });
});
