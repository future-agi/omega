import {
  importMcpTools,
  type AgentSpec,
  type JsonObject,
  type McpClient,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { describe, expect, it } from "vitest";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "./delegate-society-wiring.js";
import type { BesideTheChat } from "./swarm-beside.js";

describe("SwarmsBeside receipts, auto-decomposition, and read-only MCP admission", () => {
  it("auto-decomposes a single-goal fan-out beside the chat and reports admittedAgents, activeConcurrency, and readOnlyMcpTools in the started receipt", async () => {
    const client: McpClient = {
      listTools: async () => [
        {
          name: "search_threads",
          description: "Search emails",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "send_email",
          description: "Send email",
          inputSchema: { type: "object" },
          annotations: { destructiveHint: true },
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    };
    const mcpTools = await importMcpTools(client, {
      namePrefix: "superhuman-mail_",
      source: "superhuman-mail",
      trustedServer: false,
    });

    let releaseMembers: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseMembers = resolve;
    });
    const ranGoals: string[] = [];

    const provider = functionModel({ id: "fixture", respond: () => "Done." });
    const wiring = createDelegateSocietyWiring();
    wiring.attachMemberBinding({
      runtime: {
        run: async (agent, input) => {
          ranGoals.push(typeof input.input === "string" ? input.input : "");
          expect(agent.tools).toContain("superhuman-mail_search_threads");
          expect(agent.tools).not.toContain("superhuman-mail_send_email");
          await gate;
          return {
            id: "r-1",
            agentId: agent.id,
            sessionId: input.sessionId ?? "s",
            content: "Member done",
            messages: [],
            toolResults: [],
            learningItems: [],
            memoriesWritten: [],
            traceId: "t-1",
          };
        },
      },
      baseAgent: {
        id: "omega-chat",
        name: "Omega",
        instructions: "",
        model: "fixture",
        tools: mcpTools.map((t) => t.name),
      } as AgentSpec,
      tools: mcpTools as ToolDefinition[],
      sessionId: "sess-beside-receipt",
      workspaceId: "ws-beside-receipt",
    });

    const finished: Promise<unknown>[] = [];
    const beside: BesideTheChat = {
      mayBegin: () => true,
      start: async ({ run }) => {
        const controller = new AbortController();
        finished.push(
          Promise.resolve().then(() =>
            run({
              taskId: "swarm-1",
              signal: controller.signal,
              update: () => {},
              checkpoint: async () => {},
              notify: () => {},
            }),
          ),
        );
        return { ok: true, id: "swarm-1" } as never;
      },
      asWorkOf: (_chat, work) => work(),
      place: () => "/tmp",
      level: () => "default",
      isTrusted: () => true,
      keepers: () => [],
      reads: () => ({ hasRead: true }),
      results: { add: () => undefined },
    };
    wiring.attachBeside(beside);

    const tool = createCooperativeDelegateSocietyTool({
      provider,
      wiring,
      goesBeside: true,
    });

    const ctx = {
      messages: [
        {
          role: "user",
          content: "use dozens of agents in swarmsn to check our superhuman-mail inbox",
        },
      ],
    } as unknown as ToolExecutionContext;

    const receipt = (await tool.execute(
      { task: "Check superhuman-mail inbox for urgent items" },
      ctx,
    )) as JsonObject;

    expect(receipt).toMatchObject({
      ok: true,
      started: true,
      id: "swarm-1",
      agents: 12,
      admittedAgents: 12,
      activeConcurrency: 12,
      queuedAgents: 0,
      autoDecomposed: true,
      readOnlyMcpTools: ["superhuman-mail_search_threads"],
    });
    expect(String(receipt["note"])).toContain("12 agents admitted");
    expect(String(receipt["note"])).toContain("active concurrency window: 12");
    expect(String(receipt["note"])).toContain("superhuman-mail_search_threads");
    expect(String(receipt["note"])).toContain("never claim only 1 agent was admitted");

    releaseMembers?.();
    await Promise.all(finished);
    expect(ranGoals).toHaveLength(12);
  });
});
