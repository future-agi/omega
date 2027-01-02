import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SocietyTreeStreamEvent,
  type ToolDefinition,
} from "@omega/core";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "../chat/delegate-society-wiring.js";
import { SwarmControls } from "../chat/swarm-controls.js";
import { SwarmOfChat } from "../chat/swarm-of-chat.js";
import { runSociety } from "./run-society.js";
import { runSocietyChatTurn } from "./society-turn.js";
import { planRosterRoutes } from "./roster.js";

interface CapturedCall {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string | undefined;
  readonly promptText: string;
}

function makeRecordingProvider(
  id: string,
  calls: CapturedCall[],
  replyFn?: (request: ModelRequest, index: number) => ModelResponse,
): ModelProvider {
  let index = 0;
  return {
    id,
    supports: ["text"] as const,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const idx = index++;
      const promptText = request.messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      calls.push({
        providerId: id,
        model: request.agent.model,
        reasoningEffort: request.reasoningEffort,
        promptText,
      });
      if (replyFn !== undefined) return replyFn(request, idx);
      return {
        content: `[${id}|effort=${request.reasoningEffort ?? "unset"}] completed`,
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      };
    },
  };
}

function makeRuntime(
  providers: readonly ModelProvider[],
  tools: readonly ToolDefinition[] = [],
): OmegaRuntime {
  const providerReg = new ProviderRegistry();
  for (const provider of providers) providerReg.register(provider);
  const toolReg = new ToolRegistry();
  for (const tool of tools) toolReg.register(tool);
  return new OmegaRuntime({
    providers: providerReg,
    tools: toolReg,
    approvalRiskThreshold: "critical",
  });
}

function stubTool(name: string, readOnly = false): ToolDefinition {
  return {
    name,
    description: `stub ${name}`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly, destructive: !readOnly },
    async execute() {
      return { ok: true, tool: name };
    },
  };
}

describe("Swarm Architecture Overhaul — per-worker model/effort, Coordinator-First, recursive tree", () => {
  it("(a1) delivers distinct per-worker model & reasoningEffort onto outgoing ModelRequest payloads via delegate_to_society", async () => {
    const calls: CapturedCall[] = [];
    const opusProvider = makeRecordingProvider("anthropic:claude-opus-5-6", calls);
    const haikuProvider = makeRecordingProvider("anthropic:claude-haiku-4-5", calls);
    const astraProvider = makeRecordingProvider("openai:gpt-6.3-astra", calls);

    const readTool = stubTool("file_read", true);
    const runtime = makeRuntime([opusProvider, haikuProvider, astraProvider], [readTool]);
    const baseAgent: AgentSpec = {
      id: "chat-root",
      name: "Omega",
      instructions: "Root instructions.",
      model: "anthropic:claude-opus-5-6",
      tools: ["file_read"],
    };

    const controls = new SwarmControls();
    const wiring = createDelegateSocietyWiring(controls);
    const streamEvents: SocietyTreeStreamEvent[] = [];
    wiring.attachSocietyStreamSink((ev) => streamEvents.push(ev));
    wiring.attachMemberBinding({
      runtime,
      baseAgent,
      tools: [readTool],
      sessionId: "sess-route-1",
      workspaceId: "ws-route-1",
      roleAwareRouting: true,
      availableProviders: [
        { id: "anthropic:claude-opus-5-6", family: "anthropic", tier: "flagship" },
        { id: "anthropic:claude-haiku-4-5", family: "anthropic", tier: "fast" },
        { id: "openai:gpt-6.3-astra", family: "openai", tier: "flagship" },
      ],
    });

    const delegateTool = createCooperativeDelegateSocietyTool({
      provider: opusProvider,
      wiring,
    });

    const result = await delegateTool.execute(
      {
        task: "Audit and verify module behavior",
        children: [
          {
            id: "worker-impl",
            role: "implement",
            goal: "Analyze core module implementation details",
            effort: "high",
          },
          {
            id: "worker-scout",
            role: "explore",
            goal: "Scan workspace imports quickly",
            model: "anthropic:claude-haiku-4-5",
            effort: "low",
          },
          {
            id: "worker-verify",
            role: "review",
            goal: "Independently verify implementation invariants",
          },
        ],
      },
      { sessionId: "sess-route-1", workspaceId: "ws-route-1" } as never,
    );

    expect((result as { ok?: boolean }).ok).toBe(true);

    const implCall = calls.find((c) => c.promptText.includes("id: worker-impl"));
    const scoutCall = calls.find((c) => c.promptText.includes("id: worker-scout"));
    const verifyCall = calls.find((c) => c.promptText.includes("id: worker-verify"));

    expect(implCall).toBeDefined();
    expect(implCall?.providerId).toBe("anthropic:claude-opus-5-6");
    expect(implCall?.reasoningEffort).toBe("high");

    expect(scoutCall).toBeDefined();
    expect(scoutCall?.providerId).toBe("anthropic:claude-haiku-4-5");
    expect(scoutCall?.reasoningEffort).toBe("low");

    expect(verifyCall).toBeDefined();
    expect(verifyCall?.providerId).toBe("openai:gpt-6.3-astra");
    expect(verifyCall?.reasoningEffort).toBe("high");

    // Verify stream events emitted live model + effort metadata for TUI pills & @ohm Console
    const delegatedEvents = streamEvents.filter((e) => e.kind === "agent.task.delegated");
    const scoutEv = delegatedEvents.find((e) => e.metadata?.["subtaskId"] === "worker-scout");
    const verifyEv = delegatedEvents.find((e) => e.metadata?.["subtaskId"] === "worker-verify");
    expect(scoutEv?.metadata?.["model"]).toBe("anthropic:claude-haiku-4-5");
    expect(scoutEv?.metadata?.["effort"]).toBe("low");
    expect(verifyEv?.metadata?.["model"]).toBe("openai:gpt-6.3-astra");
    expect(verifyEv?.metadata?.["effort"]).toBe("high");
  });

  it("(a2) honors /swarm model & /swarm effort operator overrides via SwarmControls on real worker model calls", async () => {
    const calls: CapturedCall[] = [];
    const opusProvider = makeRecordingProvider("anthropic:claude-opus-5-6", calls);
    const astraProvider = makeRecordingProvider("openai:gpt-6.3-astra", calls);

    const runtime = makeRuntime([opusProvider, astraProvider]);
    const controls = new SwarmControls();
    const cmd = controls.applySwarmRouteCommand(
      "/swarm model explore openai:gpt-6.3-astra minimal",
    );
    expect(cmd.ok).toBe(true);

    const wiring = createDelegateSocietyWiring(controls);
    wiring.attachMemberBinding({
      runtime,
      baseAgent: {
        id: "chat-root",
        name: "Omega",
        instructions: "Root.",
        model: "anthropic:claude-opus-5-6",
        tools: [],
      },
      tools: [],
      sessionId: "sess-ctrl-1",
      workspaceId: "ws-ctrl-1",
    });

    const tool = createCooperativeDelegateSocietyTool({ provider: opusProvider, wiring });
    const res = await tool.execute(
      {
        task: "Check configuration files",
        children: [
          { id: "part-a", role: "explore", goal: "Check tsconfig settings" },
          { id: "part-b", role: "explore", goal: "Check package exports" },
        ],
      },
      { sessionId: "sess-ctrl-1", workspaceId: "ws-ctrl-1" } as never,
    );
    expect((res as { ok?: boolean }).ok).toBe(true);
    const partACall = calls.find((c) => c.promptText.includes("part-a"));
    const partBCall = calls.find((c) => c.promptText.includes("part-b"));
    expect(partACall?.providerId).toBe("openai:gpt-6.3-astra");
    expect(partACall?.reasoningEffort).toBe("minimal");
    expect(partBCall?.providerId).toBe("openai:gpt-6.3-astra");
    expect(partBCall?.reasoningEffort).toBe("minimal");
  });

  it("(a3) routes per-role models & efforts inside runSociety and runSocietyChatTurn with cross-family verifier", async () => {
    const calls: CapturedCall[] = [];
    const plannerProvider: ModelProvider = {
      id: "anthropic:claude-opus-5-6",
      supports: ["text"] as const,
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const text = request.messages.map((m) => String(m.content)).join("\n");
        if (text.includes("Propose the specialist roster")) {
          calls.push({
            providerId: "anthropic:claude-opus-5-6",
            model: request.agent.model,
            reasoningEffort: request.reasoningEffort,
            promptText: "roster-derive",
          });
          return {
            content: "researcher, implementer, verifier",
            finishReason: "stop",
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        }
        if (text.includes("Merge them into ONE final answer")) {
          return {
            content: "Synthesized verified result from all workers.",
            finishReason: "stop",
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        }
        // Return a clean parallel 3-subtask plan JSON for the society decomposer
        return {
          content: JSON.stringify({
            mode: "society",
            rationale: "independent parallel streams",
            subtasks: [
              {
                id: "t-research",
                objective: "Gather facts about module layout",
                role: "researcher",
                dependsOn: [],
                successCriterion: "facts gathered",
              },
              {
                id: "t-impl",
                objective: "Draft implementation plan",
                role: "implementer",
                dependsOn: [],
                successCriterion: "plan drafted",
              },
              {
                id: "t-verify",
                objective: "Audit risks and invariants",
                role: "verifier",
                dependsOn: [],
                successCriterion: "audit done",
              },
            ],
          }),
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      },
    };
    const opusWorker = makeRecordingProvider("anthropic:claude-opus-5-6", calls);
    const haikuWorker = makeRecordingProvider("anthropic:claude-haiku-4-5", calls);
    const astraWorker = makeRecordingProvider("openai:gpt-6.3-astra", calls);

    const pool = [
      { id: "anthropic:claude-opus-5-6", family: "anthropic", tier: "flagship" as const },
      { id: "anthropic:claude-haiku-4-5", family: "anthropic", tier: "fast" as const },
      { id: "openai:gpt-6.3-astra", family: "openai", tier: "flagship" as const },
    ];

    // Also verify roster planning helper
    const planned = planRosterRoutes(["researcher", "implementer", "verifier"], {
      baseModel: "anthropic:claude-opus-5-6",
      availableProviders: pool,
    });
    expect(planned.map((r) => `${r.roleName}:${r.model}:${r.effort}`)).toEqual([
      "researcher:anthropic:claude-haiku-4-5:medium",
      "implementer:anthropic:claude-opus-5-6:high",
      "verifier:openai:gpt-6.3-astra:high",
    ]);

    const streamEvents: SocietyTreeStreamEvent[] = [];
    const run = await runSociety(
      { text: "Audit and implement modular cache" },
      {
        provider: opusWorker,
        decompositionProvider: plannerProvider,
        roles: ["researcher", "implementer", "verifier"],
        depth: 0,
        roleAwareRouting: true,
        availableProviders: pool,
        memberProviders: {
          "anthropic:claude-opus-5-6": opusWorker,
          "anthropic:claude-haiku-4-5": haikuWorker,
          "openai:gpt-6.3-astra": astraWorker,
        },
        onStreamEvent: (ev) => streamEvents.push(ev),
      },
      () => {},
    );

    expect(run.workerRoutes).toBeDefined();
    const researchCall = calls.find((c) => c.promptText.includes("Subtask (t-research"));
    const implCall = calls.find((c) => c.promptText.includes("Subtask (t-impl"));
    const verifyCall = calls.find((c) => c.promptText.includes("Subtask (t-verify"));
    expect(researchCall?.providerId).toBe("anthropic:claude-haiku-4-5");
    expect(researchCall?.reasoningEffort).toBe("medium");
    expect(implCall?.providerId).toBe("anthropic:claude-opus-5-6");
    expect(implCall?.reasoningEffort).toBe("high");
    expect(verifyCall?.providerId).toBe("openai:gpt-6.3-astra");
    expect(verifyCall?.reasoningEffort).toBe("high");

    // Verify runSocietyChatTurn threads routing + fast roster derivation cleanly
    const turn = await runSocietyChatTurn({
      text: "Audit and implement modular cache",
      provider: plannerProvider,
      depth: 0,
      roleAwareRouting: true,
      availableProviders: pool,
      memberProviders: {
        "anthropic:claude-opus-5-6": opusWorker,
        "anthropic:claude-haiku-4-5": haikuWorker,
        "openai:gpt-6.3-astra": astraWorker,
      },
    });
    expect(turn.workerRoutes).toBeDefined();
    const rosterCall = calls.find((c) => c.promptText === "roster-derive");
    expect(rosterCall?.reasoningEffort).toBe("low");
  });

  it("(b) enforces Coordinator-First off-main-thread execution when Swarm Mode is ON", async () => {
    const swarm = new SwarmOfChat();
    const wiring = createDelegateSocietyWiring();
    const calls: CapturedCall[] = [];
    const delegatedCalls: string[] = [];

    const allTools: ToolDefinition[] = [
      stubTool("file_read", true),
      stubTool("file_write", false),
      stubTool("edit_file", false),
      stubTool("shell", false),
      stubTool("terminal_exec", false),
      stubTool("web_search", true),
      stubTool("steer_swarm", false),
      stubTool("send_message", false),
      {
        name: "delegate_to_society",
        description: "delegate parallel workers",
        inputSchema: { type: "object", properties: { task: { type: "string" } } },
        async execute(input) {
          delegatedCalls.push(JSON.stringify(input));
          return { ok: true, mergedArtifact: "Workers completed refactor and tests." };
        },
      },
    ];

    // Swarm Mode OFF: main thread keeps all tools
    expect(swarm.mainThreadTools(allTools).map((t) => t.name)).toContain("file_write");
    expect(swarm.mainThreadTools(allTools).map((t) => t.name)).toContain("shell");
    expect(swarm.coordinatorDirective()).toBe("");

    // Swarm Mode ON: Coordinator-First off-main-thread enforcement
    swarm.setCoordinatorMode(true);
    wiring.setCoordinatorPolicy?.(true);

    const gatedTools = swarm.mainThreadTools(allTools);
    const gatedNames = gatedTools.map((t) => t.name);
    expect(gatedNames).toContain("delegate_to_society");
    expect(gatedNames).toContain("steer_swarm");
    expect(gatedNames).toContain("send_message");
    expect(gatedNames).not.toContain("file_write");
    expect(gatedNames).not.toContain("edit_file");
    expect(gatedNames).not.toContain("shell");
    expect(gatedNames).not.toContain("terminal_exec");
    expect(gatedNames).not.toContain("file_read");
    expect(gatedNames).not.toContain("web_search");
    expect(wiring.filterMainThreadTools?.(allTools).map((t) => t.name)).toEqual(gatedNames);

    const assessment = swarm.assessMainThreadWork(
      "Implement OAuth flow and run integration tests",
      {
        baseModel: "anthropic:claude-opus-5-6",
      },
    );
    expect(assessment.shouldDelegate).toBe(true);
    expect(assessment.inlineAllowed).toBe(false);

    const directive = swarm.coordinatorDirective({ baseModel: "anthropic:claude-opus-5-6" });
    expect(directive).toContain("SWARM COORDINATOR MODE ACTIVE");

    // Prove main-thread Coordinator runs ONLY delegation tool and offloads work off-main-thread
    let mainThreadStep = 0;
    const coordinatorModel = makeRecordingProvider("anthropic:claude-opus-5-6", calls, () => {
      mainThreadStep += 1;
      if (mainThreadStep === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "call-coord-1",
              name: "delegate_to_society",
              arguments: { task: "Implement OAuth flow and verify tests" },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      }
      return {
        content: "Delegated to workers; verified complete.",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      };
    });

    const runtime = makeRuntime([coordinatorModel], gatedTools);
    const out = await runtime.run(
      {
        id: "main-coordinator",
        name: "Coordinator",
        instructions: directive,
        model: "anthropic:claude-opus-5-6",
        tools: gatedTools.map((t) => t.name),
      },
      { input: "Implement OAuth flow and run integration tests" },
      { strictToolAllowlist: true },
    );

    expect(delegatedCalls).toHaveLength(1);
    expect(String(out.content)).toContain("Delegated to workers");
  });

  it("(c) emits nested parentId, depth (0 -> 1 -> 2), model, and effort for recursive sub-agents and shared SwarmTreeNode snapshot", async () => {
    const calls: CapturedCall[] = [];
    const streamEvents: SocietyTreeStreamEvent[] = [];

    // Depth-0 worker calls delegate_to_society to spawn depth-1 workers; depth-1 worker spawns depth-2 leaf workers!
    const opusProvider = makeRecordingProvider("anthropic:claude-opus-5-6", calls, (request) => {
      const prompt = request.messages.map((m) => String(m.content)).join("\n");
      const hasToolResult = request.messages.some((m) => m.role === "tool");
      if (!hasToolResult && prompt.includes("lead-l0")) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "nest-l1",
              name: "delegate_to_society",
              arguments: {
                task: "Level 1 sub-swarm",
                children: [
                  {
                    id: "sub-l1-impl",
                    role: "implement",
                    goal: "Implement sub-module and delegate leaf check",
                    effort: "high",
                  },
                  {
                    id: "sub-l1-scout",
                    role: "explore",
                    goal: "Quickly inspect sibling files",
                    model: "anthropic:claude-haiku-4-5",
                    effort: "low",
                  },
                ],
              },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      }
      if (!hasToolResult && prompt.includes("sub-l1-impl")) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "nest-l2",
              name: "delegate_to_society",
              arguments: {
                task: "Level 2 leaf verification swarm",
                children: [
                  {
                    id: "leaf-l2-read",
                    role: "explore",
                    goal: "Read leaf spec",
                    model: "anthropic:claude-haiku-4-5",
                    effort: "low",
                  },
                  {
                    id: "leaf-l2-verify",
                    role: "review",
                    goal: "Verify leaf contract",
                    model: "openai:gpt-6.3-astra",
                    effort: "high",
                  },
                ],
              },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      }
      return {
        content: "done",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      };
    });
    const haikuProvider = makeRecordingProvider("anthropic:claude-haiku-4-5", calls);
    const astraProvider = makeRecordingProvider("openai:gpt-6.3-astra", calls);

    const runtime = makeRuntime([opusProvider, haikuProvider, astraProvider]);
    const wiring = createDelegateSocietyWiring();
    wiring.attachSocietyStreamSink((ev) => streamEvents.push(ev));
    wiring.attachMemberBinding({
      runtime,
      baseAgent: {
        id: "chat-root",
        name: "Omega",
        instructions: "Root.",
        model: "anthropic:claude-opus-5-6",
        tools: [],
      },
      tools: [],
      sessionId: "sess-nest-1",
      workspaceId: "ws-nest-1",
      nestingDepth: 3,
      roleAwareRouting: true,
      availableProviders: [
        { id: "anthropic:claude-opus-5-6", family: "anthropic", tier: "flagship" },
        { id: "anthropic:claude-haiku-4-5", family: "anthropic", tier: "fast" },
        { id: "openai:gpt-6.3-astra", family: "openai", tier: "flagship" },
      ],
    });

    const delegateTool = createCooperativeDelegateSocietyTool({
      provider: opusProvider,
      wiring,
    });
    runtime.tools.register(delegateTool);

    const result = await delegateTool.execute(
      {
        task: "Root 3-level nested orchestration",
        children: [
          {
            id: "lead-l0",
            role: "implement",
            goal: "Coordinate level 1 sub-swarm",
            effort: "high",
          },
          {
            id: "peer-l0",
            role: "explore",
            goal: "Parallel root explorer",
            effort: "low",
          },
        ],
      },
      { sessionId: "sess-nest-1", workspaceId: "ws-nest-1" } as never,
    );
    expect((result as { ok?: boolean }).ok).toBe(true);

    const delegated = streamEvents.filter((e) => e.kind === "agent.task.delegated");
    const l0 = delegated.find((e) => e.metadata?.["subtaskId"] === "lead-l0");
    const l1 = delegated.find((e) => e.metadata?.["subtaskId"] === "sub-l1-impl");
    const l2Read = delegated.find((e) => e.metadata?.["subtaskId"] === "leaf-l2-read");
    const l2Verify = delegated.find((e) => e.metadata?.["subtaskId"] === "leaf-l2-verify");

    expect(l0?.metadata?.["depth"]).toBe(0);
    expect(l0?.metadata?.["model"]).toBe("anthropic:claude-opus-5-6");
    expect(l0?.metadata?.["effort"]).toBe("high");

    expect(l1?.metadata?.["depth"]).toBe(1);
    expect(l1?.metadata?.["parentId"]).toBe("lead-l0");
    expect(l1?.metadata?.["model"]).toBe("anthropic:claude-opus-5-6");
    expect(l1?.metadata?.["effort"]).toBe("high");

    expect(l2Read?.metadata?.["depth"]).toBe(2);
    expect(l2Read?.metadata?.["parentId"]).toBe("sub-l1-impl");
    expect(l2Read?.metadata?.["model"]).toBe("anthropic:claude-haiku-4-5");
    expect(l2Read?.metadata?.["effort"]).toBe("low");

    expect(l2Verify?.metadata?.["depth"]).toBe(2);
    expect(l2Verify?.metadata?.["parentId"]).toBe("sub-l1-impl");
    expect(l2Verify?.metadata?.["model"]).toBe("openai:gpt-6.3-astra");
    expect(l2Verify?.metadata?.["effort"]).toBe("high");

    // Verify shared 1:1 SwarmTreeNode snapshot reconstructed full depth 0 -> 1 -> 2 tree!
    const snap = wiring.swarmTreeSnapshot?.();
    expect(snap).toBeDefined();
    expect(snap!.maxDepth).toBeGreaterThanOrEqual(2);
    const findNode = (
      nodes: readonly { readonly id: string; readonly children: readonly unknown[] }[],
      id: string,
    ): Record<string, unknown> | undefined => {
      for (const n of nodes) {
        if (n.id === id) return n as unknown as Record<string, unknown>;
        const found = findNode(
          n.children as readonly { readonly id: string; readonly children: readonly unknown[] }[],
          id,
        );
        if (found !== undefined) return found;
      }
      return undefined;
    };
    const l2Node = findNode(snap!.roots, "leaf-l2-verify");
    expect(l2Node).toBeDefined();
    expect(l2Node?.["parentId"]).toBe("sub-l1-impl");
    expect(l2Node?.["depth"]).toBe(2);
    expect(l2Node?.["model"]).toBe("openai:gpt-6.3-astra");
    expect(l2Node?.["effort"]).toBe("high");
  });
});
