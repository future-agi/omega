import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import {
  computeTaskPlanWaves,
  createTaskTreePlannerTool,
  orchestrationForTaskPlan,
  planChatTaskTree,
  type ChatTaskPlanTree,
} from "./task-tree-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";

function fakeModel(responseText: string, calls: ModelRequest[] = []): ModelProvider {
  return {
    id: "fake-planner",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      calls.push(request);
      return { content: responseText };
    },
  };
}

function throwingModel(): ModelProvider {
  return {
    id: "throwing-planner",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      throw new Error("planner unavailable");
    },
  };
}

const TREE_RESPONSE = JSON.stringify({
  mode: "tree",
  rationale: "The task needs exploration, implementation, testing, and integration.",
  nodes: [
    {
      id: "step-1",
      title: "Explore",
      objective: "Inspect the existing chat, memory, society, and tool seams.",
      role: "researcher",
      dependsOn: [],
      successCriteria: ["Relevant reusable seams are identified."],
      expectedEvidence: ["file references and component names"],
    },
    {
      id: "step-2",
      title: "Implement",
      objective: "Wire the reusable components through the chat runtime.",
      role: "coder",
      dependsOn: ["step-1"],
      successCriteria: ["The runtime exposes the new bridge."],
      expectedEvidence: ["tests and diff"],
    },
    {
      id: "step-3",
      title: "Review",
      objective: "Review safety, verification claims, and task distribution guidance.",
      role: "reviewer",
      dependsOn: ["step-2"],
      successCriteria: ["No execution or verification is claimed without receipts."],
      expectedEvidence: ["passing test output"],
    },
  ],
});

describe("task-tree planner tool", () => {
  it("plans a generic dependency tree and summarizes an orchestration plan without executing it", async () => {
    const calls: ModelRequest[] = [];
    const tool = createTaskTreePlannerTool(fakeModel(TREE_RESPONSE, calls));

    const out = await tool.execute({
      task: "Wire memory, society, and tools into the chat layer.",
      complexitySignals: ["multi-component", "implementation", "review"],
    }, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-task-plan/v0",
      mode: "tree",
      executes: false,
      verified: false,
    });
    expect(out["waves"]).toEqual([["step-1"], ["step-2"], ["step-3"]]);
    expect(out["orchestration"]).toMatchObject({
      summary: expect.objectContaining({
        protocol: "omega-agent-orchestration-plan/v0",
        workItems: 3,
        mergeStrategy: "owner_integrates",
      }),
      workItemIds: ["step-1", "step-2", "step-3"],
    });
    expect(JSON.stringify(out)).toContain("start_background_task");
    expect(calls[0]?.agent.id).toBe("omega-chat-task-planner");
    expect(calls[0]?.tools).toEqual([]);
    const plannerPrompt = String(calls[0]?.messages[0]?.content);
    expect(plannerPrompt).toContain("generic Omega work primitives");
    expect(plannerPrompt).toContain("Planner workflow rubric");
    expect(plannerPrompt).toContain("Use mode \"single\" for simple factual/conversational turns");
    expect(plannerPrompt).toContain("Use mode \"tree\" only when the task crosses two or more organism signals");
    expect(plannerPrompt).toContain("prefer researcher/coder background lanes");
    expect(plannerPrompt).toContain("Lane is optional");
    expect(plannerPrompt).toContain("dependency graph must be acyclic");
  });

  it("preserves planner lane hints including direct coordinator nodes", async () => {
    const directLaneResponse = JSON.stringify({
      mode: "tree",
      rationale: "Inspect first, then make a receipt-visible direct decision.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect context",
          objective: "Inspect the current chat and runtime context.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
          successCriteria: ["Context is identified."],
          expectedEvidence: ["file references"],
        },
        {
          id: "decide",
          title: "Decide answer",
          objective: "Make the user-facing coordinator decision from inspected evidence.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
          successCriteria: ["The decision is grounded in the inspection evidence."],
          expectedEvidence: ["final decision"],
        },
        {
          id: "integrate",
          title: "Integrate result",
          objective: "Integrate the decision into a final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["decide"],
          successCriteria: ["The final answer cites the prior node evidence."],
          expectedEvidence: ["receipt-grounded response"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Inspect context and then answer through a direct coordinator decision.",
      provider: fakeModel(directLaneResponse),
      complexitySignals: ["multi-component", "review"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["decide", "owner", "direct", ["inspect"]],
      ["integrate", "integrator", "society", ["decide"]],
    ]);
  });

  it("gives dependency-less executable work on a direct node its role's executing lane", async () => {
    // Measured: the planner made step-1 ("run the test, find the bug") a direct node with no
    // dependencies. Direct nodes are synthesis-only with no tools, so the coordinator reported
    // blocked and the drive failed with coordinator_blocked while real work was still possible.
    // A dependency-less owner DECISION (a direct-first answer) stays direct.
    const response = JSON.stringify({
      mode: "tree",
      rationale: "Reproduce, fix, then decide.",
      nodes: [
        { id: "step-1", objective: "Run the failing test and find the bug.", role: "coder", lane: "direct", dependsOn: [] },
        { id: "step-2", objective: "Survey related call sites.", role: "researcher", lane: "direct", dependsOn: [] },
        { id: "step-3", objective: "Decide the release posture up front.", role: "owner", lane: "direct", dependsOn: [] },
        { id: "step-4", objective: "Decide whether the fix is complete.", role: "reviewer", lane: "direct", dependsOn: ["step-1", "step-2"] },
        // A review with nothing to wait on reads code; it must not gain edit capability after approval.
        { id: "step-5", objective: "Review the current diff for regressions.", role: "reviewer", lane: "direct", dependsOn: [] },
      ],
    });
    const calls: ModelRequest[] = [];
    const plan = await planChatTaskTree({
      task: "the test in this repo fails. run it, find the bug, fix it, and rerun the test",
      provider: fakeModel(response, calls),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.lane, node.dependsOn]) : []).toEqual([
      ["step-1", "coder", []],
      ["step-2", "researcher", []],
      ["step-3", "direct", []],
      ["step-4", "direct", ["step-1", "step-2"]],
      ["step-5", "researcher", []],
    ]);
    expect(String(calls[0]?.messages[0]?.content)).toContain("never put executable work");
  });

  it("fails closed to single mode when the model returns invalid dependencies", async () => {
    const invalid = JSON.stringify({
      mode: "tree",
      nodes: [
        { id: "step-1", objective: "Explore", role: "researcher", dependsOn: ["missing-step"] },
        { id: "step-2", objective: "Implement", role: "coder", dependsOn: ["step-1"] },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Build a complex feature and review it.",
      provider: fakeModel(invalid),
    });

    expect(plan).toMatchObject({
      mode: "single",
      rationale: expect.stringContaining("unknown dependency"),
    });
  });

  it("fails closed to single mode when the model returns cyclic dependencies", async () => {
    const cyclic = JSON.stringify({
      mode: "tree",
      nodes: [
        { id: "step-1", objective: "Explore", role: "researcher", dependsOn: ["step-2"] },
        { id: "step-2", objective: "Implement", role: "coder", dependsOn: ["step-1"] },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Build a complex feature and review it.",
      provider: fakeModel(cyclic),
    });

    expect(plan).toMatchObject({
      mode: "single",
      rationale: expect.stringContaining("cyclic dependencies"),
    });
  });

  it("recovers deterministic organism entry from an over-conservative single planner reply", async () => {
    const calls: ModelRequest[] = [];
    const plan = await planChatTaskTree({
      task: "Explore all local Omega chat features and produce an integration map.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One summary should be enough." }), calls),
      planningIntent: "organism_entry",
      complexitySignals: ["local feature/component inventory"],
    });

    expect(plan).toMatchObject({
      mode: "tree",
      rationale: expect.stringContaining("Workflow routing selected organism entry"),
    });
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["integrate", "integrator", "society", ["capabilities"]],
    ]);
    const plannerPrompt = String(calls[0]?.messages[0]?.content);
    expect(plannerPrompt).toContain("Planning intent: deterministic organism entry.");
    expect(plannerPrompt).toContain("explicit organism-entry routing is already the escalation decision");
    expect(plannerPrompt).toContain("preserve the full organism lane mix");
    expect(plannerPrompt).toContain("include the concrete implementation lane before review and final synthesis");
    expect(plannerPrompt).toContain("a roadmap-workstream node and a benchmark-workstream node for run/status evidence");
    expect(plannerPrompt).toContain("dedicated roadmap/component, memory, and runtime workstream nodes");
  });

  it("keeps ordinary planner provider failures on the direct path", async () => {
    const plan = await planChatTaskTree({
      task: "Say hello.",
      provider: throwingModel(),
    });

    expect(plan).toMatchObject({
      mode: "single",
      rationale: expect.stringContaining("Planner model failed"),
    });
  });

  it("recovers deterministic organism entry when the planner provider fails", async () => {
    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS using all components, society, task distribution, memory, realtime, and framework organs.",
      provider: throwingModel(),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan).toMatchObject({
      mode: "tree",
      rationale: expect.stringContaining("Planner model failed"),
    });
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["implement", "coder", "coder", ["runtime-organs"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("maps pure local feature inventory through runtime-organ evidence when the snapshot exposes organs", async () => {
    const plan = await planChatTaskTree({
      task: "we built a lot of things in Omega and it works. can you just explore. i added a lot of features",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One inventory pass should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["local feature/component inventory"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["integrate", "integrator", "society", ["runtime-organs"]],
    ]);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.id === "external-research") : true).toBe(false);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.lane === "coder") : true).toBe(false);
  });

  it("keeps ordinary planner single replies direct when no organism-entry intent is present", async () => {
    const plan = await planChatTaskTree({
      task: "Say hello.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One direct answer is enough." })),
      complexitySignals: ["local feature/component inventory"],
    });

    expect(plan).toMatchObject({
      mode: "single",
      rationale: "One direct answer is enough.",
    });
  });

  it("adds review and direct coordination to structural refactor organism-entry fallback", async () => {
    const plan = await planChatTaskTree({
      task: "Explore the chat command and split it into reusable files.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One edit should be enough." })),
      planningIntent: "organism_entry",
      complexitySignals: [
        "multi-file or cross-component implementation",
        "research plus coding",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", []],
      ["implement", "coder", ["inspect"]],
      ["review", "coder", ["implement"]],
      ["coordinate", "direct", ["review"]],
      ["integrate", "society", ["coordinate"]],
    ]);
  });

  it("maps chat-command structural refactors through local capability, runtime, review, and direct lanes", async () => {
    const plan = await planChatTaskTree({
      task: "The chat-command is becoming really big. Can we have a folder and split the code into multiple files?",
      // The owner's own prompt, as the routed turn hands it to the planner in Omega's repository: it names one of
      // the repository's modules, so the routing gives the run Omega's workstream contract (SURF-01).
      workstreamContract: organismEntryWorkstreamContract(),
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One refactor pass should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "multi-file or cross-component implementation",
        "parallel/backgroundable lanes",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["implement", "coder", "coder", ["runtime-organs"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.id === "external-research") : true).toBe(false);
  });

  it("uses organism-entry environment snapshots to preserve a capability lane after single planner replies", async () => {
    const plan = await planChatTaskTree({
      task: "Use the Omega capability stack to solve this request.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One answer should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["integrate", "integrator", "society", ["capabilities"]],
    ]);
  });

  it("threads connector app-tool evidence into single-reply organism fallback capability maps", async () => {
    const plan = await planChatTaskTree({
      task: "Map Omega's connected Slack and Gmail tools, then summarize customer context.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One answer should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: gmail (gmail_search); slack (slack_post_message).",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["integrate", "integrator", "society", ["capabilities"]],
    ]);
    const capabilityNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "capabilities")
      : undefined;
    expect(capabilityNode?.objective).toContain("connector app-tool mapping");
    expect(capabilityNode?.objective).toContain("gmail (gmail_search); slack (slack_post_message)");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Visible app-specific connector tools");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("connector app-tool map");
  });

  it("threads latest workflow organism evidence into organism fallback capability maps", async () => {
    const plan = await planChatTaskTree({
      task: "Continue improving Omega without redoing proven organism coverage.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One answer should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; routes partial; connector apps mapped 1; full organism evidence no.",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["integrate", "integrator", "society", ["capabilities"]],
    ]);
    const capabilityNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "capabilities")
      : undefined;
    expect(capabilityNode?.objective).toContain("Reuse latest workflow organism evidence");
    expect(capabilityNode?.objective).toContain("Map latest workflow route-capability gap");
    expect(capabilityNode?.objective).toContain("connector apps mapped 1");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Latest workflow organism evidence is reused");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("at least one society execution route");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("latest workflow organism evidence reuse summary");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("execution-route capability map");
  });

  it("adds missing capability and final synthesis coverage to thin trees when connector app tools are visible", async () => {
    const thinTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect the request first.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the connected app request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Use the connected app context.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Use connected GitHub and Drive tools to triage Omega's project context.",
      provider: fakeModel(thinTree),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: github (github-mcp_search_repos); google-drive (google_drive_search).",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("connector app-tool planning evidence");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect", "capabilities"]],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const capabilityNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "capabilities")
      : undefined;
    expect(capabilityNode?.objective).toContain("github (github-mcp_search_repos); google-drive (google_drive_search)");
    const coordinateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "coordinate")
      : undefined;
    const integrateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "integrate")
      : undefined;
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("github (github-mcp_search_repos); google-drive (google_drive_search)");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis preserves connector app-tool evidence");
      expect(node?.expectedEvidence.join(" ")).toContain("final response connector app-tool evidence summary");
    }
  });

  it("adds final synthesis coverage beyond the planner cap for capped parsed trees", async () => {
    const cappedTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, fan out, review, and publish.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the connected capability stack.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "research-a",
          title: "Research A",
          objective: "Gather local project context.",
          role: "researcher",
          lane: "researcher",
          dependsOn: ["capabilities"],
        },
        {
          id: "research-b",
          title: "Research B",
          objective: "Gather connected app context.",
          role: "researcher",
          lane: "researcher",
          dependsOn: ["capabilities"],
        },
        {
          id: "implement-a",
          title: "Implement A",
          objective: "Implement the local wiring.",
          role: "coder",
          lane: "coder",
          dependsOn: ["research-a"],
        },
        {
          id: "implement-b",
          title: "Implement B",
          objective: "Implement the connected app wiring.",
          role: "coder",
          lane: "coder",
          dependsOn: ["research-b"],
        },
        {
          id: "review",
          title: "Review",
          objective: "Review implementation evidence.",
          role: "reviewer",
          lane: "coder",
          dependsOn: ["implement-a", "implement-b"],
        },
        {
          id: "publish",
          title: "Publish",
          objective: "Prepare the final user-visible result.",
          role: "coder",
          lane: "coder",
          dependsOn: ["review"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Use connected GitHub and Drive tools with the full Omega work breakdown.",
      provider: fakeModel(cappedTree),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: github (github-mcp_search_repos); google-drive (google_drive_search).",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => node.id) : []).toEqual([
      "inspect",
      "capabilities",
      "research-a",
      "research-b",
      "implement-a",
      "implement-b",
      "review",
      "publish",
      "coordinate",
      "integrate",
    ]);
    const coordinateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "coordinate")
      : undefined;
    const integrateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "integrate")
      : undefined;
    expect(coordinateNode?.dependsOn).toEqual(["publish"]);
    expect(integrateNode?.dependsOn).toEqual(["coordinate"]);
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("github (github-mcp_search_repos); google-drive (google_drive_search)");
      expect(node?.expectedEvidence.join(" ")).toContain("final response connector app-tool evidence summary");
    }
  });

  it("augments existing capability-map nodes with environment evidence", async () => {
    const treeWithCapabilityNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect context, map capabilities, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the evidence.",
          role: "integrator",
          lane: "society",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Continue Omega using the current organism evidence.",
      provider: fakeModel(treeWithCapabilityNode),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: github (github-mcp_search_repos).",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence yes.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- status organs ready: no; missing: safety_status.",
        "- three-lane tools ready: unknown.",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => node.id) : []).toEqual([
      "inspect",
      "capabilities",
      "coordinate",
      "integrate",
    ]);
    const coordinateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "coordinate")
      : undefined;
    const integrateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "integrate")
      : undefined;
    expect(coordinateNode?.dependsOn).toEqual(["capabilities"]);
    expect(integrateNode?.dependsOn).toEqual(["coordinate"]);
    const capabilityNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "capabilities")
      : undefined;
    expect(capabilityNode?.objective).toContain("connector app-tool mapping");
    expect(capabilityNode?.objective).toContain("github (github-mcp_search_repos)");
    expect(capabilityNode?.objective).toContain("Reuse latest workflow organism evidence");
    expect(capabilityNode?.objective).toContain("connector apps mapped 1");
    expect(capabilityNode?.objective).toContain("organism_status preflight audit constraints");
    expect(capabilityNode?.objective).toContain("status organs ready: no; missing: safety_status");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Visible app-specific connector tools");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Latest workflow organism evidence is reused");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("False, unknown, or missing organism_status preflight fields");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("connector app-tool map");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("latest workflow organism evidence reuse summary");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("organism_status preflight audit constraints");
  });

  it("augments capability-map nodes with concrete orchestration lane evidence", async () => {
    const treeWithCapabilityNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect context, map capabilities, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the evidence.",
          role: "integrator",
          lane: "society",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Use all Omega lanes, memory, task-tree, and society synthesis for this chat task.",
      provider: fakeModel(treeWithCapabilityNode),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree, task_tree_receipts.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task, inspect_background_tasks.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic, delegate_to_society.",
        "- memory: recall and write durable context. Tools: recall, remember, forget.",
      ].join("\n"),
    });

    const capabilityNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "capabilities")
      : undefined;
    expect(capabilityNode?.objective).toContain("organism control-plane evidence");
    expect(capabilityNode?.objective).toContain("organism_status");
    expect(capabilityNode?.objective).toContain("task-tree orchestration evidence");
    expect(capabilityNode?.objective).toContain("run_task_tree, drive_task_tree, task_tree_receipts");
    expect(capabilityNode?.objective).toContain("background-lane evidence");
    expect(capabilityNode?.objective).toContain("start_background_task, inspect_background_tasks");
    expect(capabilityNode?.objective).toContain("society/direct synthesis evidence");
    expect(capabilityNode?.objective).toContain("run_task_tree_elastic, delegate_to_society");
    expect(capabilityNode?.objective).toContain("memory evidence");
    expect(capabilityNode?.objective).toContain("recall, remember, forget");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Visible task-tree orchestration tools");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Visible background-lane tools");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Visible society/direct synthesis tools");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("Visible memory tools");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("task-tree orchestration map");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("background-lane distribution map");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("society/direct synthesis map");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("memory capability map");
  });

  it("augments final coordinator and integrator nodes with organism readiness evidence", async () => {
    const treeWithFinalNodes = JSON.stringify({
      mode: "tree",
      rationale: "Inspect context, map capabilities, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final direct decision.",
          role: "owner",
          lane: "direct",
          dependsOn: ["capabilities"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Finalize the Omega chat organism answer without overclaiming readiness.",
      provider: fakeModel(treeWithFinalNodes),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
        "- workspace evidence: inspect files, search code, run commands, and gather local proof before editing or claiming progress. Tools: file_search, read_file, terminal_exec.",
        "- tool discovery and MCP/platform: discover available tools and use connected MCP/platform surfaces. Tools: tooling_status, tool_search, mcp_list.",
        "- browser driver: open pages, inspect DOM/text/screenshots, and perform governed click/type/navigation workflows. Tools: browser_open, browser_screenshot.",
        "- task-tree orchestration: run_task_tree, run_task_tree_plan, task_tree_status, task_tree_receipts, drive_task_tree.",
        "- background lanes: start_background_task, inspect_background_task, merge_background_task for researcher/coder team distribution.",
        "- society/direct synthesis: elastic fork-join and delegated society lanes. Tools: run_task_tree_elastic, delegate_to_society.",
        "- memory: durable context, recall, write, and forget controls. Tools: recall, remember, forget.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
        "- component/release audit: inspect local component wiring and release proof. Tools: component_status.",
        "- scheduling and safety: continuation, approval, and sandbox checks. Tools: safety_status, schedule_task.",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence yes.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- status organs ready: no; missing: safety_status.",
        "- three-lane tools ready: unknown.",
      ].join("\n"),
    });

    const nodes = plan.mode === "tree" ? plan.nodes : [];
    const coordinate = nodes.find((node) => node.id === "coordinate");
    const integrate = nodes.find((node) => node.id === "integrate");
    for (const node of [coordinate, integrate]) {
      expect(node?.objective).toContain("Carry latest workflow organism evidence into final synthesis");
      expect(node?.objective).toContain("connector apps mapped 1");
      expect(node?.objective).toContain("Carry organism_status preflight constraints into final synthesis");
      expect(node?.objective).toContain("status organs ready: no; missing: safety_status");
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("slack (slack_post_message)");
      expect(node?.objective).toContain("Carry workspace evidence into final synthesis");
      expect(node?.objective).toContain("file_search, read_file, terminal_exec");
      expect(node?.objective).toContain("Carry tool-discovery/MCP evidence into final synthesis");
      expect(node?.objective).toContain("tooling_status, tool_search, mcp_list");
      expect(node?.objective).toContain("Carry browser-driver evidence into final synthesis");
      expect(node?.objective).toContain("browser_open, browser_screenshot");
      expect(node?.objective).toContain("Carry task-tree orchestration evidence into final synthesis");
      expect(node?.objective).toContain("run_task_tree, run_task_tree_plan");
      expect(node?.objective).toContain("Carry background-lane distribution evidence into final synthesis");
      expect(node?.objective).toContain("start_background_task");
      expect(node?.objective).toContain("Carry society/direct synthesis evidence into final synthesis");
      expect(node?.objective).toContain("run_task_tree_elastic, delegate_to_society");
      expect(node?.objective).toContain("Carry memory evidence into final synthesis");
      expect(node?.objective).toContain("recall, remember, forget");
      expect(node?.objective).toContain("Carry framework/tool-forge evidence into final synthesis");
      expect(node?.objective).toContain("framework_status, forge_tool");
      expect(node?.objective).toContain("Carry realtime/session-continuity evidence into final synthesis");
      expect(node?.objective).toContain("realtime_status");
      expect(node?.objective).toContain("Carry component/release-audit evidence into final synthesis");
      expect(node?.objective).toContain("component_status");
      expect(node?.objective).toContain("Carry scheduling/safety evidence into final synthesis");
      expect(node?.objective).toContain("safety_status, schedule_task");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis reuses latest workflow organism evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names unresolved preflight constraints");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis preserves connector app-tool evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names workspace inspection evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names tool-discovery/MCP evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names browser-driver evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names task-tree planning");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names background-lane evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names society/direct synthesis evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names memory recall");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names framework/tool-forge evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names realtime/session-continuity evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names component/release-audit evidence");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names scheduling/safety evidence");
      expect(node?.expectedEvidence.join(" ")).toContain("final response organism-evidence summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response preflight constraint summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response connector app-tool evidence summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response workspace evidence summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response tool-discovery/MCP summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response browser-driver summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response task-tree orchestration summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response background-lane distribution summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response society/direct synthesis summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response memory evidence summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response framework/tool-forge summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response realtime/session-continuity summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response component/release-audit summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response scheduling/safety summary");
    }
  });

  it("adds missing society integration when parsed trees only have direct final synthesis", async () => {
    const directOnlyFinalTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, then coordinate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the connected capability stack.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final direct decision.",
          role: "owner",
          lane: "direct",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Use connected Slack tools and finish with full Omega synthesis.",
      provider: fakeModel(directOnlyFinalTree),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["coordinate", "owner", "direct", ["capabilities"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const coordinate = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "coordinate")
      : undefined;
    const integrate = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "integrate")
      : undefined;
    for (const node of [coordinate, integrate]) {
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("slack (slack_post_message)");
      expect(node?.expectedEvidence.join(" ")).toContain("final response connector app-tool evidence summary");
    }
  });

  it("augments review nodes with concrete readiness and safety guardrails", async () => {
    const treeWithReviewNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, review, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the required runtime change.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "review",
          title: "Review",
          objective: "Review verification evidence.",
          role: "reviewer",
          lane: "coder",
          dependsOn: ["implement"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["review"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Review Omega readiness before claiming the chat organism is complete.",
      provider: fakeModel(treeWithReviewNode),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes partial; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence no.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- status organs ready: no; missing: safety_status.",
      ].join("\n"),
    });

    const reviewNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "review")
      : undefined;
    expect(reviewNode?.objective).toContain("Check latest workflow organism evidence");
    expect(reviewNode?.objective).toContain("full organism evidence no");
    expect(reviewNode?.objective).toContain("Check organism_status preflight constraints");
    expect(reviewNode?.objective).toContain("status organs ready: no; missing: safety_status");
    expect(reviewNode?.objective).toContain("Check connector app-tool evidence");
    expect(reviewNode?.objective).toContain("slack (slack_post_message)");
    expect(reviewNode?.objective).toContain("Check scheduling/safety evidence");
    expect(reviewNode?.objective).toContain("schedule_task, safety_status");
    expect(reviewNode?.objective).toContain("Check component/release audit evidence");
    expect(reviewNode?.objective).toContain("component_status");
    expect(reviewNode?.successCriteria.join(" ")).toContain("Review compares completion claims");
    expect(reviewNode?.successCriteria.join(" ")).toContain("Review blocks full-readiness claims");
    expect(reviewNode?.successCriteria.join(" ")).toContain("Review confirms scheduling");
    expect(reviewNode?.expectedEvidence.join(" ")).toContain("review organism-evidence comparison");
    expect(reviewNode?.expectedEvidence.join(" ")).toContain("review preflight-constraint finding");
    expect(reviewNode?.expectedEvidence.join(" ")).toContain("review component/release audit finding");
  });

  it("augments existing inspect nodes with concrete inspection evidence", async () => {
    const treeWithInspectNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect the request, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect context",
          objective: "Inspect the current Omega chat context.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed chat runtime change.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Audit the full Omega chat setup before claiming it can do any task.",
      provider: fakeModel(treeWithInspectNode),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- workspace evidence: inspect files, search code, run commands, and gather local proof before editing or claiming progress. Tools: file_search, read_file, terminal_exec.",
        "- tool discovery and MCP/platform: discover available tools and use connected MCP/platform surfaces when current external context is needed. Tools: tooling_status, tool_search, mcp_list.",
        "- browser driver: open pages, inspect DOM/text/screenshots, and perform governed click/type/navigation workflows. Tools: browser_open, browser_screenshot.",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => node.id) : []).toEqual(expect.arrayContaining([
      "inspect",
      "implement",
    ]));
    const inspectNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "inspect")
      : undefined;
    expect(inspectNode?.objective).toContain("workspace evidence");
    expect(inspectNode?.objective).toContain("file_search, read_file, terminal_exec");
    expect(inspectNode?.objective).toContain("tool-discovery/MCP evidence");
    expect(inspectNode?.objective).toContain("tooling_status, tool_search, mcp_list");
    expect(inspectNode?.objective).toContain("browser-driver evidence");
    expect(inspectNode?.objective).toContain("browser_open, browser_screenshot");
    expect(inspectNode?.objective).toContain("component/release-audit evidence");
    expect(inspectNode?.objective).toContain("component_status");
    expect(inspectNode?.objective).toContain("scheduling/safety evidence");
    expect(inspectNode?.objective).toContain("schedule_task, safety_status");
    expect(inspectNode?.successCriteria.join(" ")).toContain("Visible workspace inspection tools");
    expect(inspectNode?.successCriteria.join(" ")).toContain("Visible browser-driver tools");
    expect(inspectNode?.successCriteria.join(" ")).toContain("Visible scheduling and safety tools");
    expect(inspectNode?.expectedEvidence.join(" ")).toContain("workspace evidence map");
    expect(inspectNode?.expectedEvidence.join(" ")).toContain("browser-driver evidence map");
    expect(inspectNode?.expectedEvidence.join(" ")).toContain("scheduling/safety evidence");
  });

  it("threads incomplete organism_status preflight audits into capability constraints before implementation", async () => {
    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can use all components for any task.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One answer should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- task-tree core ready: yes.",
        "- status organs ready: no; missing: realtime_status, safety_status.",
        "- three-lane tools ready: no.",
        "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
      ].join("\n"),
      complexitySignals: [
        "frontier autonomous chat-system work",
        "multi-file or cross-component implementation",
        "tests, verification, or review",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const capabilityNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "capabilities")
      : undefined;
    expect(capabilityNode?.objective).toContain("organism_status preflight audit constraints");
    expect(capabilityNode?.objective).toContain("full capability visible: no");
    expect(capabilityNode?.objective).toContain("status organs ready: no; missing: realtime_status, safety_status");
    expect(capabilityNode?.objective).toContain("three-lane tools ready: no");
    expect(capabilityNode?.successCriteria.join(" ")).toContain("False, unknown, or missing organism_status preflight fields");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("organism_status preflight audit constraints");
  });

  it("expands frontier chat-OS fallback into capability, implementation, review, and integration lanes", async () => {
    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can use memory, tools, society, safety, and task distribution for any task.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One chat response should be enough." })),
      planningIntent: "organism_entry",
      complexitySignals: [
        "frontier autonomous chat-system work",
        "memory, tool, MCP, platform, or society integration",
        "tests, verification, or review",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const capabilityNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "capabilities")
      : undefined;
    expect(capabilityNode?.objective).toContain("organism_status control plane");
    expect(capabilityNode?.expectedEvidence.join(" ")).toContain("organism_status posture");
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.lane === "direct") : false).toBe(true);
  });

  it("expands distributed subagent worktree requests into component workstream teams", async () => {
    const plan = await planChatTaskTree({
      task: "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces across roadmap, memory, realtime, and framework.",
      // The owner's own prompt with Omega's workstream contract, as a run that carries the contract plans it. It names
      // modules only as bare words, so a routed turn no longer hands it the contract.
      workstreamContract: organismEntryWorkstreamContract(),
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One summary should be enough." })),
      planningIntent: "organism_entry",
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "dependent steps or phased rollout",
        "long-running or safety-gated work",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["roadmap-workstream", "coder", "coder", ["capabilities"]],
      ["memory-workstream", "coder", "coder", ["capabilities"]],
      ["runtime-workstream", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["roadmap-workstream", "memory-workstream", "runtime-workstream"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const roadmap = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "roadmap-workstream") : undefined;
    const memory = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "memory-workstream") : undefined;
    const runtime = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "runtime-workstream") : undefined;
    const review = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "review") : undefined;
    expect(roadmap?.objective).toContain("dedicated isolated team slice to roadmap");
    expect(memory?.objective).toContain("dedicated isolated team slice to memory");
    expect(runtime?.objective).toContain("dedicated isolated team slice to framework/tool-forge, realtime");
    expect(roadmap?.expectedEvidence.join(" ")).toContain("merge-review handle");
    expect(memory?.expectedEvidence.join(" ")).toContain("memory capability proof");
    expect(runtime?.expectedEvidence.join(" ")).toContain("isolated runtime worktree");
    expect(review?.objective).toContain("merge-review gates");
    expect(review?.expectedEvidence.join(" ")).toContain("unmerged-worktree gap list");
  });

  it("recovers thin distributed subagent trees into component workstream teams", async () => {
    const thinDistributedTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and implement the team setup.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current team setup.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the distributed subagent setup.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces across Omega's roadmap, memory, realtime, and framework.",
      provider: fakeModel(thinDistributedTree),
      planningIntent: "organism_entry",
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "dependent steps or phased rollout",
        "long-running or safety-gated work",
      ],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("thin tree");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["roadmap-workstream", "coder", "coder", ["capabilities"]],
      ["memory-workstream", "coder", "coder", ["capabilities"]],
      ["runtime-workstream", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["roadmap-workstream", "memory-workstream", "runtime-workstream"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("carries connector component and safety evidence into distributed component teams", async () => {
    const plan = await planChatTaskTree({
      task: "Create subagent teams on isolated worktrees for Omega's connector tools, component safety, memory, realtime, and framework integration.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One team plan should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message); gmail (gmail_search).",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "memory, tool, MCP, platform, or society integration",
        "long-running or safety-gated work",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["component-workstream", "coder", "coder", ["capabilities"]],
      ["memory-workstream", "coder", "coder", ["capabilities"]],
      ["runtime-workstream", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["component-workstream", "memory-workstream", "runtime-workstream"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const component = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "component-workstream") : undefined;
    expect(component?.objective).toContain("connector app-tool workstream evidence");
    expect(component?.objective).toContain("slack (slack_post_message); gmail (gmail_search)");
    expect(component?.objective).toContain("component/release-audit workstream evidence");
    expect(component?.objective).toContain("component_status");
    expect(component?.objective).toContain("scheduling/safety workstream evidence");
    expect(component?.objective).toContain("schedule_task, safety_status");
    expect(component?.successCriteria.join(" ")).toContain("Visible connector app tools");
    expect(component?.successCriteria.join(" ")).toContain("Visible component/release audit tools");
    expect(component?.successCriteria.join(" ")).toContain("Visible scheduling and safety tools");
    expect(component?.expectedEvidence.join(" ")).toContain("component workstream connector app-tool map");
    expect(component?.expectedEvidence.join(" ")).toContain("component workstream release-audit map");
    expect(component?.expectedEvidence.join(" ")).toContain("component workstream scheduling/safety map");
  });

  it("preserves external research lanes in distributed component team plans", async () => {
    const plan = await planChatTaskTree({
      task: "Create subagent teams on isolated worktrees and research online current docs for Omega's connector tools, memory, realtime, and framework integration.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One team plan should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "research plus coding",
        "memory, tool, MCP, platform, or society integration",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["external-research", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect", "external-research"]],
      ["component-workstream", "coder", "coder", ["capabilities"]],
      ["memory-workstream", "coder", "coder", ["capabilities"]],
      ["runtime-workstream", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["component-workstream", "memory-workstream", "runtime-workstream"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const external = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "external-research") : undefined;
    expect(external?.objective).toContain("current docs");
    expect(external?.expectedEvidence.join(" ")).toContain("web_search/web_fetch");
  });

  it("keeps distributed component workstream planning local while using visible runtime organs", async () => {
    const plan = await planChatTaskTree({
      task: "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces across Omega's roadmap, memory, realtime, and framework.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One team plan should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "dependent steps or phased rollout",
        "long-running or safety-gated work",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["roadmap-workstream", "coder", "coder", ["capabilities"]],
      ["memory-workstream", "coder", "coder", ["capabilities"]],
      ["runtime-workstream", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["roadmap-workstream", "memory-workstream", "runtime-workstream"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.id === "external-research") : true).toBe(false);
    const roadmap = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "roadmap-workstream") : undefined;
    const memory = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "memory-workstream") : undefined;
    const runtime = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "runtime-workstream") : undefined;
    const review = plan.mode === "tree" ? plan.nodes.find((node) => node.id === "review") : undefined;
    expect(roadmap?.objective).toContain("task-tree orchestration workstream evidence");
    expect(roadmap?.objective).toContain("run_task_tree, drive_task_tree");
    expect(roadmap?.objective).toContain("background-lane workstream evidence");
    expect(roadmap?.objective).toContain("start_background_task");
    expect(roadmap?.objective).toContain("society/direct synthesis workstream evidence");
    expect(roadmap?.objective).toContain("run_task_tree_elastic");
    expect(roadmap?.successCriteria.join(" ")).toContain("Visible task-tree orchestration tools");
    expect(roadmap?.successCriteria.join(" ")).toContain("Visible background-lane tools");
    expect(roadmap?.successCriteria.join(" ")).toContain("Visible society/direct synthesis tools");
    expect(roadmap?.expectedEvidence.join(" ")).toContain("distribution workstream task-tree map");
    expect(roadmap?.expectedEvidence.join(" ")).toContain("distribution workstream society/direct map");
    expect(memory?.objective).toContain("memory workstream evidence");
    expect(memory?.objective).toContain("recall, remember");
    expect(memory?.successCriteria.join(" ")).toContain("Visible memory tools");
    expect(memory?.expectedEvidence.join(" ")).toContain("memory workstream map");
    expect(runtime?.objective).toContain("framework/tool-forge evidence");
    expect(runtime?.objective).toContain("forge_tool, improve_tool");
    expect(runtime?.objective).toContain("realtime/session-continuity evidence");
    expect(runtime?.objective).toContain("realtime_status");
    expect(runtime?.successCriteria.join(" ")).toContain("Visible framework/tool-forge tools");
    expect(runtime?.expectedEvidence.join(" ")).toContain("realtime/session-continuity organ map");
    expect(review?.expectedEvidence.join(" ")).toContain("unmerged-worktree gap list");
  });

  it("expands full-stack organism snapshots into research and runtime-organ coverage", async () => {
    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can use all components, realtime, research, forge, and task distribution.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One chat response should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "frontier autonomous chat-system work",
        "memory, tool, MCP, platform, or society integration",
        "tests, verification, or review",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["external-research", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect", "external-research"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["implement", "coder", "coder", ["runtime-organs"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const runtimeNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "runtime-organs")
      : undefined;
    expect(runtimeNode?.objective).toContain("framework/tool-forge and realtime/session-continuity organs");
    expect(plan.mode === "tree" ? plan.nodes.length : 0).toBe(8);
  });

  it("augments existing runtime-organ nodes with visible runtime organ evidence", async () => {
    const treeWithRuntimeNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capability/runtime surfaces, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "runtime-organs",
          title: "Map runtime organs",
          objective: "Map runtime organs for the chat runtime.",
          role: "critic",
          lane: "society",
          dependsOn: ["capabilities"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the runtime wiring.",
          role: "coder",
          lane: "coder",
          dependsOn: ["runtime-organs"],
        },
      ],
    });
    const plan = await planChatTaskTree({
      task: "Wire framework forge and realtime session continuity into Omega chat runtime.",
      provider: fakeModel(treeWithRuntimeNode),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => node.id) : []).toEqual([
      "inspect",
      "capabilities",
      "runtime-organs",
      "implement",
      "coordinate",
      "integrate",
    ]);
    const runtimeNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "runtime-organs")
      : undefined;
    expect(runtimeNode?.objective).toContain("framework/tool-forge evidence");
    expect(runtimeNode?.objective).toContain("framework_status, forge_tool, improve_tool");
    expect(runtimeNode?.objective).toContain("realtime/session-continuity evidence");
    expect(runtimeNode?.objective).toContain("realtime_status");
    expect(runtimeNode?.successCriteria.join(" ")).toContain("Visible framework/tool-forge tools");
    expect(runtimeNode?.successCriteria.join(" ")).toContain("Visible realtime/session-continuity tools");
    expect(runtimeNode?.expectedEvidence.join(" ")).toContain("framework/tool-forge organ map");
    expect(runtimeNode?.expectedEvidence.join(" ")).toContain("realtime/session-continuity organ map");
    const coordinateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "coordinate")
      : undefined;
    const integrateNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "integrate")
      : undefined;
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry framework/tool-forge evidence into final synthesis");
      expect(node?.objective).toContain("framework_status, forge_tool, improve_tool");
      expect(node?.objective).toContain("Carry realtime/session-continuity evidence into final synthesis");
      expect(node?.objective).toContain("realtime_status");
      expect(node?.expectedEvidence.join(" ")).toContain("final response framework/tool-forge summary");
      expect(node?.expectedEvidence.join(" ")).toContain("final response realtime/session-continuity summary");
    }
  });

  it("repairs model-authored final coordinators onto the direct lane", async () => {
    const treeWithFinalOwnerWithoutLane = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          dependsOn: ["coordinate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so final coordination uses the direct lane.",
      provider: fakeModel(treeWithFinalOwnerWithoutLane),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct final lane repair");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("repairs model-authored final integrators onto the society lane", async () => {
    const treeWithFinalIntegratorOnCoderLane = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "coder",
          dependsOn: ["coordinate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so final society synthesis stays in the society lane.",
      provider: fakeModel(treeWithFinalIntegratorOnCoderLane),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("society final lane repair");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("keeps local feature inventory implementation on local lanes unless external research is requested", async () => {
    const plan = await planChatTaskTree({
      task: "Explore all features and local components in Omega chat, then implement all with memory, society, tools, task distribution, and safety features.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One local implementation pass should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "local feature/component inventory",
        "research plus coding",
        "memory, tool, MCP, platform, or society integration",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["implement", "coder", "coder", ["runtime-organs"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.id === "external-research") : true).toBe(false);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.lane === "direct") : false).toBe(true);
  });

  it("splits parallel roadmap and benchmark prompts into receipt-safe workstream lanes", async () => {
    const plan = await planChatTaskTree({
      task: "Can we have 2 things in parallel, working on roadmpa and the terminal bench work.",
      // The owner's own prompt with Omega's workstream contract, as a run that carries the contract plans it. It names
      // modules only as bare words, so a routed turn no longer hands it the contract.
      workstreamContract: organismEntryWorkstreamContract(),
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One update should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["roadmap-workstream", "coder", "coder", ["inspect"]],
      ["benchmark-workstream", "researcher", "researcher", ["inspect"]],
      ["review", "reviewer", "coder", ["roadmap-workstream", "benchmark-workstream", "capabilities"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const benchmarkNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "benchmark-workstream")
      : undefined;
    expect(benchmarkNode?.objective).toContain("not benchmark-specific decomposition modules");
    expect(benchmarkNode?.expectedEvidence.join(" ")).toContain("command output");
  });

  it("recovers thin parallel roadmap and benchmark trees into workstream lanes", async () => {
    const thinParallelTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and update the parallel work.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current roadmap and run state.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the requested parallel update.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Can we have 2 things in parallel, working on the Omega roadmpa and the terminal bench work.",
      provider: fakeModel(thinParallelTree),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("thin tree");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["roadmap-workstream", "coder", "coder", ["inspect"]],
      ["benchmark-workstream", "researcher", "researcher", ["inspect"]],
      ["review", "reviewer", "coder", ["roadmap-workstream", "benchmark-workstream", "capabilities"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const benchmarkNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "benchmark-workstream")
      : undefined;
    expect(benchmarkNode?.objective).toContain("not benchmark-specific decomposition modules");
  });

  it("adds organism evidence guardrails to parallel roadmap and benchmark workstream fallback", async () => {
    const plan = await planChatTaskTree({
      task: "Can we have 2 things in parallel, working on the Omega roadmap and the terminal bench run without overclaiming parser progress.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One status note should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- workspace evidence: inspect files, search code, run commands, and gather local proof before editing or claiming progress. Tools: file_search, read_file, terminal_exec.",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes partial; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence no.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- status organs ready: no; missing: safety_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ],
    });

    const nodes = plan.mode === "tree" ? plan.nodes : [];
    const inspectNode = nodes.find((node) => node.id === "inspect");
    const reviewNode = nodes.find((node) => node.id === "review");
    const coordinateNode = nodes.find((node) => node.id === "coordinate");
    const integrateNode = nodes.find((node) => node.id === "integrate");
    expect(inspectNode?.objective).toContain("Include workspace evidence");
    expect(inspectNode?.objective).toContain("file_search, read_file, terminal_exec");
    expect(inspectNode?.objective).toContain("Include scheduling/safety evidence");
    expect(inspectNode?.objective).toContain("schedule_task, safety_status");
    expect(reviewNode?.objective).toContain("Check latest workflow organism evidence");
    expect(reviewNode?.objective).toContain("full organism evidence no");
    expect(reviewNode?.objective).toContain("Check organism_status preflight constraints");
    expect(reviewNode?.objective).toContain("status organs ready: no; missing: safety_status");
    expect(reviewNode?.objective).toContain("Check connector app-tool evidence");
    expect(reviewNode?.objective).toContain("slack (slack_post_message)");
    expect(reviewNode?.objective).toContain("Check component/release audit evidence");
    expect(reviewNode?.objective).toContain("component_status");
    expect(reviewNode?.successCriteria.join(" ")).toContain("Review blocks full-readiness claims");
    expect(reviewNode?.expectedEvidence.join(" ")).toContain("review scheduling/safety finding");
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry latest workflow organism evidence into final synthesis");
      expect(node?.objective).toContain("connector apps mapped 1");
      expect(node?.objective).toContain("Carry organism_status preflight constraints into final synthesis");
      expect(node?.objective).toContain("status organs ready: no; missing: safety_status");
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.successCriteria.join(" ")).toContain("Final synthesis names unresolved preflight constraints");
      expect(node?.expectedEvidence.join(" ")).toContain("final response organism-evidence summary");
    }
  });

  it("routes parallel roadmap and benchmark fallback through runtime organs when visible", async () => {
    const plan = await planChatTaskTree({
      task: "Can we have 2 things in parallel, working on the Omega roadmap and the benchmark run while checking realtime and framework organs.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One parallel update should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["roadmap-workstream", "coder", "coder", ["runtime-organs"]],
      ["benchmark-workstream", "researcher", "researcher", ["runtime-organs"]],
      ["review", "reviewer", "coder", ["roadmap-workstream", "benchmark-workstream", "capabilities", "runtime-organs"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const runtimeNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "runtime-organs")
      : undefined;
    expect(runtimeNode?.objective).toContain("framework/tool-forge evidence");
    expect(runtimeNode?.objective).toContain("framework_status, forge_tool, improve_tool");
    expect(runtimeNode?.objective).toContain("realtime/session-continuity evidence");
    expect(runtimeNode?.objective).toContain("realtime_status");
    expect(runtimeNode?.successCriteria.join(" ")).toContain("Visible framework/tool-forge tools");
    expect(runtimeNode?.expectedEvidence.join(" ")).toContain("realtime/session-continuity organ map");
  });

  it("keeps local onboarding setup-flow implementation on local lanes unless external research is requested", async () => {
    const plan = await planChatTaskTree({
      task: "Inspect local docs and implement the Omega chat onboarding flow: easy setup that does all settings and asks the required choices during setup; add it to the roadmap.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One setup-flow implementation pass should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "research plus coding",
        "roadmap, handoff, or acceptance-proof work",
        "memory, tool, MCP, platform, or society integration",
        "onboarding/setup flow integration",
        "frontier autonomous chat-system work",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["implement", "coder", "coder", ["runtime-organs"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.id === "external-research") : true).toBe(false);
  });

  it("expands external coding bridge repair into external research and full lane mix", async () => {
    const plan = await planChatTaskTree({
      task: "Maybe use Claude Code and research online to fix Omega's bridge fast.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One bridge fix should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "research plus coding",
        "external coding bridge repair",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["external-research", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect", "external-research"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["implement", "coder", "coder", ["runtime-organs"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("expands handover documentation packages into local capability evidence without a coder lane", async () => {
    const plan = await planChatTaskTree({
      task: "Give me a complete Omega handover doc with links of docs you kept editing so my engineers can continue.",
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One handover answer should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "roadmap, handoff, or acceptance-proof work",
        "handoff/documentation package",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["integrate", "integrator", "society", ["runtime-organs"]],
    ]);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.lane === "coder") : true).toBe(false);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.id === "external-research") : true).toBe(false);
  });

  it("expands RSI inventory prompts into capability and runtime-organ evidence without a coder lane", async () => {
    const plan = await planChatTaskTree({
      task: "Study the RSI implementation, docs, and full transcript, then tell me how much of the distributed RSI loop is done without changing code.",
      // The owner's own prompt with Omega's workstream contract, as a run that carries the contract plans it. It names
      // modules only as bare words, so a routed turn no longer hands it the contract.
      workstreamContract: organismEntryWorkstreamContract(),
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One analysis should be enough." })),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools, inspect RSI opt-in, and improve runtime behavior. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "memory, tool, MCP, platform, or society integration",
        "RSI or recursive self-improvement loop work",
      ],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["external-research", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect", "external-research"]],
      ["runtime-organs", "critic", "society", ["capabilities"]],
      ["integrate", "integrator", "society", ["runtime-organs"]],
    ]);
    expect(plan.mode === "tree" ? plan.nodes.some((node) => node.lane === "coder") : true).toBe(false);
    const runtimeNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "runtime-organs")
      : undefined;
    expect(runtimeNode?.objective).toContain("framework/tool-forge and realtime/session-continuity organs");
  });

  it("adds missing direct and society lanes to thin frontier organism-entry trees", async () => {
    const thinTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and implement the chat runtime.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      provider: fakeModel(thinTree),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("frontier organism-entry lane mix");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("adds final society integration when a frontier tree only has capability society lanes", async () => {
    const capabilityOnlySocietyTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, and implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["capabilities"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      provider: fakeModel(capabilityOnlySocietyTree),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("adds missing implementation before review and final synthesis in capability-only frontier trees", async () => {
    const capabilityOnlyTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and map capabilities before final synthesis.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, task-tree, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      provider: fakeModel(capabilityOnlyTree),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("implementation coverage");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("inserts direct coordination before existing frontier society integration", async () => {
    const societyOnlyFinalTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["capabilities"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      provider: fakeModel(societyOnlyFinalTree),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["coordinate", "owner", "direct", ["capabilities"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("preserves all society integration dependencies when inserting frontier direct coordination", async () => {
    const multiIntegratorTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, implement in parallel, then integrate both streams.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "implement-a",
          title: "Implement memory bridge",
          objective: "Implement the memory bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["capabilities"],
        },
        {
          id: "implement-b",
          title: "Implement tool bridge",
          objective: "Implement the tool bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["capabilities"],
        },
        {
          id: "integrate-a",
          title: "Integrate memory result",
          objective: "Integrate the final memory result.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement-a"],
        },
        {
          id: "integrate-b",
          title: "Integrate tool result",
          objective: "Integrate the final tool result.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement-b"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      provider: fakeModel(multiIntegratorTree),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement-a", "coder", "coder", ["capabilities"]],
      ["implement-b", "coder", "coder", ["capabilities"]],
      ["coordinate", "owner", "direct", ["implement-a", "implement-b"]],
      ["integrate-a", "integrator", "society", ["coordinate"]],
      ["integrate-b", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("preserves chained society integration ordering without coordinator cycles", async () => {
    const chainedIntegratorTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, integrate memory, then integrate tools.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the shared bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate-a",
          title: "Integrate memory result",
          objective: "Integrate the final memory result.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
        {
          id: "integrate-b",
          title: "Integrate tool result",
          objective: "Integrate the final tool result after memory synthesis.",
          role: "integrator",
          lane: "society",
          dependsOn: ["integrate-a"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so chained society final synthesis stays acyclic.",
      provider: fakeModel(chainedIntegratorTree),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate-a", "integrator", "society", ["coordinate"]],
      ["integrate-b", "integrator", "society", ["coordinate", "integrate-a"]],
    ]);
    expect(plan.mode === "tree" ? computeTaskPlanWaves(plan.nodes) : []).toEqual([
      ["inspect"],
      ["implement"],
      ["coordinate"],
      ["integrate-a"],
      ["integrate-b"],
    ]);
  });

  it("orders inserted runtime organ coverage before existing frontier society integration", async () => {
    const treeWithExistingSocietyFinal = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can use all runtime organs and society synthesis.",
      provider: fakeModel(treeWithExistingSocietyFinal),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect", "runtime-organs"]],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["inspect", "capabilities"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const runtimeNode = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "runtime-organs")
      : undefined;
    expect(runtimeNode?.objective).toContain("framework/tool-forge evidence");
    expect(runtimeNode?.objective).toContain("realtime/session-continuity evidence");
  });

  it("keeps inserted runtime evidence upstream of existing final coordinator nodes", async () => {
    const treeWithExistingFinalPair = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["coordinate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so final synthesis uses runtime organs before claiming readiness.",
      provider: fakeModel(treeWithExistingFinalPair),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["inspect", "capabilities"]],
      ["coordinate", "owner", "direct", ["inspect", "runtime-organs"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("enforces direct-before-society ordering when both final nodes already exist", async () => {
    const treeWithIndependentFinalPair = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, coordinate, and integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["implement"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so society synthesis follows direct coordination.",
      provider: fakeModel(treeWithIndependentFinalPair),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate", "integrator", "society", ["implement", "coordinate"]],
    ]);
  });

  it("repairs inverted final dependencies when direct coordination depends on society synthesis", async () => {
    const treeWithInvertedFinalPair = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, integrate, then coordinate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["integrate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so direct coordination precedes society synthesis even when provider inverted them.",
      provider: fakeModel(treeWithInvertedFinalPair),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct-before-society dependency repair");
    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct-to-society final ordering");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["integrate", "integrator", "society", ["implement", "coordinate"]],
      ["coordinate", "owner", "direct", ["implement"]],
    ]);
    expect(plan.mode === "tree" ? computeTaskPlanWaves(plan.nodes) : []).toEqual([
      ["inspect"],
      ["implement"],
      ["coordinate"],
      ["integrate"],
    ]);
  });

  it("makes existing final coordinators wait for terminal review work", async () => {
    const treeWithEarlyFinalCoordinator = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, review, coordinate, and integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "review",
          title: "Review",
          objective: "Review the implementation evidence.",
          role: "reviewer",
          lane: "coder",
          dependsOn: ["implement"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["coordinate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so final coordination waits for implementation and review evidence.",
      provider: fakeModel(treeWithEarlyFinalCoordinator),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("final terminal dependencies");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["inspect", "review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("does not treat early society integrators as final synthesis", async () => {
    const treeWithEarlySocietyIntegrator = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, integrate policy, publish, then finish.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "integrate",
          title: "Integrate policy",
          objective: "Integrate the orchestration policy before implementation evidence is published.",
          role: "integrator",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "publish",
          title: "Publish result",
          objective: "Prepare the implemented result for review.",
          role: "coder",
          lane: "coder",
          dependsOn: ["integrate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so early society policy work does not satisfy final synthesis.",
      provider: fakeModel(treeWithEarlySocietyIntegrator),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct coordinator");
    expect(plan.mode === "tree" ? plan.rationale : "").toContain("society integration");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["integrate", "integrator", "society", ["inspect"]],
      ["publish", "coder", "coder", ["integrate"]],
      ["review", "reviewer", "coder", ["publish"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate-2", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("does not treat final-looking society nodes with downstream work as final synthesis", async () => {
    const treeWithUpstreamFinalLookingSocietyNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, integrate response policy, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "integrate",
          title: "Integrate response policy",
          objective: "Integrate final response policy before implementation evidence is published.",
          role: "integrator",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge after the policy integration step.",
          role: "coder",
          lane: "coder",
          dependsOn: ["integrate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so final-looking society work with downstream implementation stays upstream.",
      provider: fakeModel(treeWithUpstreamFinalLookingSocietyNode),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct coordinator");
    expect(plan.mode === "tree" ? plan.rationale : "").toContain("society integration");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["integrate", "integrator", "society", ["inspect"]],
      ["implement", "coder", "coder", ["integrate"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate-2", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("does not treat early direct coordinate steps as final coordination", async () => {
    const treeWithEarlyDirectCoordinate = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate architecture, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate architecture",
          objective: "Coordinate the architecture plan before implementation work starts.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["coordinate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so early direct coordination does not satisfy final synthesis.",
      provider: fakeModel(treeWithEarlyDirectCoordinate),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct coordinator");
    expect(plan.mode === "tree" ? plan.rationale : "").toContain("society integration");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["coordinate"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate-2", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate-2"]],
    ]);
  });

  it("does not treat final-looking direct nodes with downstream work as final coordination", async () => {
    const treeWithUpstreamFinalLookingDirectNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate response architecture, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate final response architecture",
          objective: "Coordinate the final response architecture before implementation work starts.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["coordinate"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so final-looking direct work with downstream implementation stays upstream.",
      provider: fakeModel(treeWithUpstreamFinalLookingDirectNode),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct coordinator");
    expect(plan.mode === "tree" ? plan.rationale : "").toContain("society integration");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["coordinate"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate-2", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate-2"]],
    ]);
  });

  it("does not treat early coordinator-decision wording as final coordination", async () => {
    const treeWithEarlyCoordinatorDecision = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, decide coordination policy, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "decide",
          title: "Coordinator decision",
          objective: "Make a coordinator decision about architecture before implementation work starts.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["decide"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so early coordinator decisions do not satisfy final synthesis.",
      provider: fakeModel(treeWithEarlyCoordinatorDecision),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("direct coordinator");
    expect(plan.mode === "tree" ? plan.rationale : "").toContain("society integration");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["decide", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["decide"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const finalCoordinate = plan.mode === "tree"
      ? plan.nodes.find((node) => node.id === "coordinate")
      : undefined;
    expect(finalCoordinate?.objective).toContain("final coordinator decision");
  });

  it("does not treat early direct owner decisions as final coordination", async () => {
    const treeWithEarlyDirectDecision = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, make an owner decision, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "decide",
          title: "Choose architecture path",
          objective: "Choose which internal architecture path to use before implementation.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["decide"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      provider: fakeModel(treeWithEarlyDirectDecision),
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["decide", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["decide"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("adds missing full-stack organ coverage to thin frontier organism-entry trees", async () => {
    const thinTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and implement the chat runtime.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });

    const plan = await planChatTaskTree({
      task: "Perfect the Omega chat OS so it can use all components, realtime, research, forge, and task distribution.",
      provider: fakeModel(thinTree),
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    });

    expect(plan.mode === "tree" ? plan.rationale : "").toContain("capability map");
    expect(plan.mode === "tree" ? plan.nodes.map((node) => [node.id, node.role, node.lane, node.dependsOn]) : []).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect", "runtime-organs"]],
      ["external-research", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect", "external-research"]],
      ["runtime-organs", "critic", "society", ["inspect", "external-research", "capabilities"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("creates reusable orchestration and wave structures from parsed plan nodes", () => {
    const plan: ChatTaskPlanTree = {
      mode: "tree",
      rationale: "Fan out research, then integrate.",
      nodes: [
        {
          id: "research-a",
          title: "Research A",
          objective: "Inspect memory.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
          successCriteria: ["Memory inspected."],
          expectedEvidence: ["memory files"],
        },
        {
          id: "research-b",
          title: "Research B",
          objective: "Inspect society.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
          successCriteria: ["Society inspected."],
          expectedEvidence: ["society files"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Connect the findings.",
          role: "integrator",
          lane: "society",
          dependsOn: ["research-a", "research-b"],
          successCriteria: ["Findings integrated."],
          expectedEvidence: ["implementation plan"],
        },
      ],
    };

    expect(computeTaskPlanWaves(plan.nodes)).toEqual([["research-a", "research-b"], ["integrate"]]);

    const orchestration = orchestrationForTaskPlan("Explore the organism", plan);
    expect(orchestration.workItems.map((item) => item.id)).toEqual(["research-a", "research-b", "integrate"]);
    expect(orchestration.workItems[2]?.dependsOn).toEqual(["research-a", "research-b"]);
    expect(orchestration.metadata).toMatchObject({
      protocol: "omega-chat-task-plan/v0",
      executes: false,
      verified: false,
    });
  });

  it("is read-only and rejects an empty task", async () => {
    const tool = createTaskTreePlannerTool(fakeModel(JSON.stringify({ mode: "single" })));
    expect(tool.annotations).toMatchObject({
      readOnly: true,
      risk: "low",
      approval: { mode: "never" },
    });

    await expect(tool.execute({ task: "   " }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("non-empty"),
    });
  });
});

describe("task-tree planner — the caller's stop", () => {
  it("a planner call that fails BECAUSE it was stopped throws instead of returning a fallback plan", async () => {
    const controller = new AbortController();
    const provider: ModelProvider = {
      id: "aborting-planner",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        expect(request.signal).toBe(controller.signal);
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    };
    await expect(planChatTaskTree({ task: "Build and test a parser", provider, signal: controller.signal })).rejects.toThrow(/cancelled/);
  });

  it("an ordinary planner failure still falls back (the stop is the only thing that must not)", async () => {
    const provider: ModelProvider = {
      id: "failing-planner",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        throw new Error("upstream 500");
      },
    };
    const plan = await planChatTaskTree({ task: "Explain this repo", provider, signal: new AbortController().signal });
    expect(plan.mode).toBeDefined();
  });

  it("plan_task_tree forwards the calling run's signal to the planner call", async () => {
    const controller = new AbortController();
    const seen: ModelRequest[] = [];
    const tool = createTaskTreePlannerTool({
      id: "recording-planner",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        seen.push(request);
        return { content: JSON.stringify({ mode: "single", rationale: "direct is enough" }) };
      },
    });
    await tool.execute({ task: "Explain this repo" }, { signal: controller.signal } as never);
    expect(seen[0]!.signal).toBe(controller.signal);
  });
});

