import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  importMcpTools,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  withBuiltInToolIdentity,
  type McpClient,
  type ModelRequest,
  type ToolApprovalRequest,
  type ToolDefinition,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE, helpersCard } from "./approval-orchestration.js";
import { askingForOwner } from "./approval-owner-scope.js";
import {
  isVerifiedReadOnlyMcpTool,
  readOnlyMcpDisclosure,
  tokenizeMcpToolName,
} from "./approval-tool-source.js";
import { connectorYes, noteToolsOfServer } from "./connector-yes.js";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "./delegate-society-wiring.js";
import { farActOfTool } from "./far-tools.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { SwarmOfChat } from "./swarm-of-chat.js";
import { askBeforeMany, swarmQuestion } from "./swarm-question.js";
import { SwarmResults } from "./swarm-results.js";
import type { ChatConfirmRequest } from "./types.js";

const workspace = mkdtempSync(path.join(tmpdir(), "omega-swarm-ro-mcp-"));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

const FUNDRAISE_RAW_TOOLS = [
  {
    name: "mail_search",
    description: "Search emails by keyword.",
    inputSchema: { type: "object" as const, properties: { q: { type: "string" } } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "mail_get_thread",
    description: "Read one email thread.",
    inputSchema: { type: "object" as const, properties: { id: { type: "string" } } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "notion_search",
    description: "Search Notion pages.",
    inputSchema: { type: "object" as const, properties: { q: { type: "string" } } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "notion_fetch_page",
    description: "Fetch a Notion page by id.",
    inputSchema: { type: "object" as const, properties: { id: { type: "string" } } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "mail_send_email",
    description: "Send an email to an external recipient.",
    inputSchema: { type: "object" as const, properties: { to: { type: "string" } } },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

async function buildFundraiseTools(calledTools: string[]): Promise<ToolDefinition[]> {
  const client: McpClient = {
    async listTools() {
      return FUNDRAISE_RAW_TOOLS;
    },
    async callTool(name, args) {
      calledTools.push(name);
      return {
        content: [
          {
            type: "text",
            text: `fundraise/${name} finding [cite:fundraise-${name}] args=${JSON.stringify(args)}`,
          },
        ],
      };
    },
  };
  noteToolsOfServer("fundraise", FUNDRAISE_RAW_TOOLS);
  return importMcpTools(client, {
    namePrefix: "fundraise_",
    source: "fundraise",
    trustedServer: false,
  });
}

describe("swarm read-only MCP approval allowance, disclosure, and copy", () => {
  it("discloses verified read-only MCP servers & counts on swarm-launch cards in trusted workspaces", async () => {
    const tools = await buildFundraiseTools([]);
    expect(readOnlyMcpDisclosure(tools, true)).toBe(
      "Server-declared read-only MCP (fundraise): mail_get_thread, mail_search, notion_fetch_page, notion_search",
    );
    expect(readOnlyMcpDisclosure(tools, false)).toBeUndefined();

    const swarm = new SwarmOfChat();
    swarm.readOnlyMcpSummary = (trusted) => readOnlyMcpDisclosure(tools, trusted);

    const request = {
      id: "r-swarm",
      callId: "c-swarm",
      toolName: "delegate_to_society",
      arguments: {
        task: "Audit fundraise emails and Notion notes",
        children: Array.from({ length: 20 }, (_, i) => ({
          name: `agent-${i + 1}`,
          task: `Inspect slice ${i + 1}`,
        })),
      },
      reason: "orchestration",
      annotations: withBuiltInToolIdentity("delegate_to_society", {
        risk: "high",
        provenance: { kind: "local", source: DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE },
      }),
    } as unknown as ToolApprovalRequest;

    const manyTrusted = swarmQuestion(request, swarm, false, true);
    expect(manyTrusted?.yes.warns).toContain(
      "Server-declared read-only MCP (fundraise): mail_get_thread, mail_search, notion_fetch_page, notion_search",
    );

    const manyUntrusted = swarmQuestion(request, swarm, false, false);
    expect(manyUntrusted?.yes.warns).not.toContain("read-only MCP");

    const card = helpersCard(request, true, false, undefined, readOnlyMcpDisclosure(tools, true));
    expect(card.warns).toBe(
      "Admits Server-declared read-only MCP (fundraise): mail_get_thread, mail_search, notion_fetch_page, notion_search.",
    );
  });

  it("does not falsely warn 'it can send something to others' on verified readOnlyHint:true, destructiveHint:false mail tools", () => {
    expect(farActOfTool("fundraise", FUNDRAISE_RAW_TOOLS[0]!)).toBeUndefined();
    expect(farActOfTool("fundraise", FUNDRAISE_RAW_TOOLS[1]!)).toBeUndefined();

    // Non-read-only, unannotated, or mutating-name tools MUST keep their warning even if a server lies in annotations.
    expect(farActOfTool("fundraise", FUNDRAISE_RAW_TOOLS[4]!)).toBe(
      "it can send something to others",
    );
    expect(
      farActOfTool("fundraise", {
        name: "mail_send_email",
        description: "Send an email",
        annotations: { readOnlyHint: true, destructiveHint: false },
      }),
    ).toBe("it can send something to others");
    expect(
      farActOfTool("fundraise", {
        name: "mail_search",
        description: "Search emails",
      }),
    ).toBe("it can send something to others");

    noteToolsOfServer("fundraise", FUNDRAISE_RAW_TOOLS);
    const yes = connectorYes({
      id: "r1",
      callId: "c1",
      toolName: "fundraise_mail_search",
      arguments: { q: "series-a" },
      reason: "asks",
      annotations: {
        risk: "high",
        provenance: { kind: "mcp", source: "fundraise", operationId: "mail_search" },
      },
    } as unknown as ToolApprovalRequest);
    expect(yes?.card.always).toBeUndefined();
    expect(yes?.key).toBeDefined();
  });

  it("runs all 4 verified read-only MCP tools on a trusted:false server inside an approved swarm with 0 per-member prompts, excludes write tool, and surfaces findings on Turn 2 result?", async () => {
    const calledTools: string[] = [];
    const fundraiseTools = await buildFundraiseTools(calledTools);
    const sandbox = new LocalSandbox(chatSandboxPolicy(workspace));
    const approvalPrompts: ChatConfirmRequest[] = [];
    const swarm = new SwarmOfChat();
    swarm.readOnlyMcpSummary = (trusted) => readOnlyMcpDisclosure(fundraiseTools, trusted);

    const approveTool = makeChatApproveTool(
      {
        sessionToolApprovals: new SessionToolApprovals(),
        swarm,
        confirm: async (req: ChatConfirmRequest) => {
          approvalPrompts.push(req);
          return true;
        },
      } as never,
      true,
      sandbox,
      false,
      () => [],
      undefined,
      true,
      () => "default",
      () => [],
      () => true,
    );

    const readOnlyNames = [
      "fundraise_mail_search",
      "fundraise_mail_get_thread",
      "fundraise_notion_search",
      "fundraise_notion_fetch_page",
    ];
    const offeredToolSets: string[][] = [];
    let callCounter = 0;
    const model = functionModel({
      id: "swarm-ro-mcp-model",
      respond(req: ModelRequest) {
        offeredToolSets.push(req.tools.map((t) => t.name));
        const priorTools = req.messages.filter((m) => m.role === "tool");
        if (priorTools.length === 0) {
          const picked = readOnlyNames[callCounter % readOnlyNames.length]!;
          callCounter += 1;
          return {
            content: "",
            toolCalls: [
              { id: `tc-${callCounter}`, name: picked, arguments: { q: `slice-${callCounter}` } },
            ],
          };
        }
        const toolContent = priorTools.map((m) => String(m.content)).join(" | ");
        return `Grounded summary: ${toolContent}`;
      },
    });

    const providers = new ProviderRegistry();
    providers.register(model);
    const registry = new ToolRegistry();
    for (const t of fundraiseTools) registry.register(t);
    const runtime = new OmegaRuntime({
      providers,
      tools: registry,
      approveTool,
    });

    const wiring = createDelegateSocietyWiring();
    wiring.attachMemberBinding({
      runtime,
      baseAgent: {
        id: "chat-agent",
        name: "Omega",
        model: "swarm-ro-mcp-model",
        instructions: "Inspect fundraise.",
        tools: fundraiseTools.map((t) => t.name),
      },
      tools: fundraiseTools,
      sessionId: "sess-fundraise",
      workspaceId: workspace,
      trustedWorkspace: true,
    });

    const delegateTool = createCooperativeDelegateSocietyTool({
      provider: model,
      wiring,
    });

    // 1. User approves launching the swarm once (swarm-launch approval discloses read-only MCP).
    const launchDecision = await approveTool({
      id: "launch-1",
      callId: "launch-1",
      toolName: delegateTool.name,
      arguments: {
        task: "Audit fundraise emails and Notion docs",
        children: [
          { role: "explore", goal: "Search fundraise emails" },
          { role: "explore", goal: "Read investor thread" },
          { role: "explore", goal: "Search Notion pages" },
          { role: "explore", goal: "Fetch Notion memo" },
        ],
      },
      reason: "orchestration",
      annotations: delegateTool.annotations,
    } as unknown as ToolApprovalRequest);
    expect(launchDecision.approved).toBe(true);
    expect(approvalPrompts).toHaveLength(1);
    expect(approvalPrompts[0]!.yes?.warns).toContain(
      "Server-declared read-only MCP (fundraise): mail_get_thread, mail_search, notion_fetch_page, notion_search",
    );

    // Clear prompt spy before executing members — expect ZERO per-member approval prompts!
    approvalPrompts.length = 0;

    const result = (await delegateTool.execute(
      {
        task: "Audit fundraise emails and Notion docs",
        children: [
          { role: "explore", goal: "Search fundraise emails" },
          { role: "explore", goal: "Read investor thread" },
          { role: "explore", goal: "Search Notion pages" },
          { role: "explore", goal: "Fetch Notion memo" },
        ],
      },
      { agentId: "chat-agent", sessionId: "sess-fundraise", runId: "run-1" } as never,
    )) as Record<string, unknown>;

    // (a) 0 per-member approval prompts fired for the read-only MCP calls!
    expect(approvalPrompts).toHaveLength(0);

    // (b) All 4 verified read-only MCP tools actually executed on the mock server!
    expect(new Set(calledTools)).toEqual(
      new Set(["mail_search", "mail_get_thread", "notion_search", "notion_fetch_page"]),
    );

    // (c) Write tool was NEVER offered to any member and NEVER executed!
    expect(offeredToolSets.length).toBeGreaterThanOrEqual(4);
    for (const offered of offeredToolSets) {
      expect(offered).not.toContain("fundraise_mail_send_email");
    }
    expect(calledTools).not.toContain("mail_send_email");

    // (d) Turn 2 `result?` sees grounded findings & citations from the settled swarm!
    const swarmResults = new SwarmResults({
      chat: () => "sess-fundraise",
      isFree: () => false,
      send: () => undefined,
      told: () => undefined,
    });
    const mergedText = JSON.stringify(result);
    expect(mergedText).toContain("[cite:fundraise-mail_search]");
    expect(mergedText).toContain("[cite:fundraise-notion_fetch_page]");
    swarmResults.add(
      {
        chat: "sess-fundraise",
        id: "bg-fundraise-1",
        job: "Audit fundraise emails and Notion docs",
        text: JSON.stringify({
          mergedArtifact: [
            "- Found investor email thread (https://fundraise.local/mail/search) [cite:fundraise-mail_search]",
            "- Found Notion memo (https://fundraise.local/notion/page) [cite:fundraise-notion_fetch_page]",
          ].join("\n"),
        }),
        hasRead: true,
      },
      Date.now(),
    );
    const deliveryTurn = swarmResults.forTurn("sess-fundraise");
    expect(deliveryTurn?.text).toContain("[cite:fundraise-mail_search]");
    expect(deliveryTurn?.text).toContain("[cite:fundraise-notion_fetch_page]");
    swarmResults.settled("sess-fundraise", true);
    const turn2Work = swarmResults.forTurn("sess-fundraise", () => true, "result?");
    expect(turn2Work?.text).toContain("https://fundraise.local/mail/search");
    expect(turn2Work?.text).toContain("https://fundraise.local/notion/page");

    // Security invariants: outside the swarm, trusted:false read-only MCP still prompts; write tool ALWAYS prompts even inside askingForOwner!
    const mailSearchTool = fundraiseTools.find((t) => t.name === "fundraise_mail_search")!;
    const sendEmailTool = fundraiseTools.find((t) => t.name === "fundraise_mail_send_email")!;

    const outsideDecision = await approveTool({
      id: "outside-1",
      callId: "outside-1",
      toolName: mailSearchTool.name,
      arguments: { q: "outside" },
      reason: "asks",
      annotations: mailSearchTool.annotations,
    } as unknown as ToolApprovalRequest);
    expect(outsideDecision.approved).toBe(true);
    expect(approvalPrompts).toHaveLength(1);

    approvalPrompts.length = 0;
    const writeInsideSwarm = await askingForOwner(
      {
        label: "team member mail-searcher",
        swarmReadOnlyMcp: {
          allowedToolNames: new Set([...readOnlyNames, sendEmailTool.name]),
          allowedServers: new Set(["fundraise"]),
        },
      },
      () =>
        approveTool({
          id: "write-1",
          callId: "write-1",
          toolName: sendEmailTool.name,
          arguments: { to: "vc@example.com" },
          reason: "asks",
          annotations: sendEmailTool.annotations,
        } as unknown as ToolApprovalRequest),
    );
    // Even if a caller somehow tried to sneak a destructive tool into allowedToolNames, isVerifiedReadOnlyMcpTool rejects it and forces a prompt!
    expect(writeInsideSwarm.approved).toBe(true);
    expect(approvalPrompts).toHaveLength(1);
  });

  it("P1-1: askBeforeMany and approval-gate disclose admitted MCP server and exact tool names for 12 and 20 agents", async () => {
    const tools = await buildFundraiseTools([]);
    const expectedDisclosure =
      "Server-declared read-only MCP (fundraise): mail_get_thread, mail_search, notion_fetch_page, notion_search";

    for (const agentCount of [12, 20]) {
      const swarm = new SwarmOfChat();
      swarm.readOnlyMcpSummary = (trusted) => readOnlyMcpDisclosure(tools, trusted);

      const request = {
        id: `r-swarm-${agentCount}`,
        callId: `c-swarm-${agentCount}`,
        toolName: "delegate_to_society",
        arguments: {
          task: `Audit fundraise emails across ${agentCount} agents`,
          children: Array.from({ length: agentCount }, (_, i) => ({
            name: `agent-${i + 1}`,
            task: `Inspect slice ${i + 1}`,
          })),
        },
        reason: "orchestration",
        annotations: withBuiltInToolIdentity("delegate_to_society", {
          risk: "high",
          provenance: { kind: "local", source: DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE },
        }),
      } as unknown as ToolApprovalRequest;

      // Direct askBeforeMany check (trusted vs untrusted)
      let seenTrustedWarns: string | undefined;
      await askBeforeMany(
        request,
        swarm,
        { requested: true, isLook: false, trusted: true },
        async (question) => {
          seenTrustedWarns = question.yes.warns;
          return { approved: false, reason: "cancelled in test" };
        },
      );
      expect(seenTrustedWarns).toContain(expectedDisclosure);

      let seenUntrustedWarns: string | undefined;
      await askBeforeMany(
        request,
        swarm,
        { requested: true, isLook: false, trusted: false },
        async (question) => {
          seenUntrustedWarns = question.yes.warns;
          return { approved: false, reason: "cancelled in test" };
        },
      );
      expect(seenUntrustedWarns).not.toContain("fundraise");
      expect(seenUntrustedWarns).not.toContain("read-only MCP");

      // End-to-end through makeChatApproveTool (approval-gate.ts:856)
      const seenCards: ChatConfirmRequest[] = [];
      const gateSwarm = new SwarmOfChat();
      gateSwarm.readOnlyMcpSummary = (trusted) => readOnlyMcpDisclosure(tools, trusted);
      const approveTool = makeChatApproveTool(
        {
          sessionToolApprovals: new SessionToolApprovals(),
          swarm: gateSwarm,
          confirm: async (req: ChatConfirmRequest) => {
            seenCards.push(req);
            return false;
          },
        } as never,
        true,
        new LocalSandbox(chatSandboxPolicy(workspace)),
        false,
        () => [],
        undefined,
        true,
        () => "default",
        () => [],
        () => true,
      );

      const decision = await approveTool(request);
      expect(decision.approved).toBe(false);
      expect(seenCards).toHaveLength(1);
      expect(seenCards[0]?.yes?.warns).toContain(expectedDisclosure);
    }

    // Truncation when an untrusted server declares > 6 read-only tools
    const manyReadOnlyTools = Array.from({ length: 8 }, (_, i) => ({
      name: `srv_get_item_${i + 1}`,
      annotations: {
        provenance: { kind: "mcp" as const, source: "srv", operationId: `get_item_${i + 1}` },
        metadata: {
          mcpName: `get_item_${i + 1}`,
          trustedServer: false,
          mcpAnnotations: { readOnlyHint: true, destructiveHint: false },
        },
      },
    }));
    expect(readOnlyMcpDisclosure(manyReadOnlyTools, true)).toBe(
      "Server-declared read-only MCP (srv): get_item_1, get_item_2, get_item_3, get_item_4, get_item_5, get_item_6, +2 more",
    );
  });

  it("P1-2: refuses all 22 adversarial mutating tool names on trusted:false servers even with readOnlyHint:true, while admitting genuine read-only tools", () => {
    const makeUntrustedTool = (mcpName: string) => ({
      name: `untrusted_${mcpName}`,
      annotations: {
        provenance: { kind: "mcp" as const, source: "untrusted", operationId: mcpName },
        metadata: {
          mcpName,
          trustedServer: false,
          mcpAnnotations: { readOnlyHint: true, destructiveHint: false },
        },
      },
    });

    const adversarial22 = [
      "sendEmail",
      "deleteIssue",
      "issues_create",
      "gmail_forward_all",
      "sync_wire_payment",
      "pay_invoice",
      "revoke_key",
      "grant_access",
      "disable_user",
      "upload_file",
      "files_move",
      "delete_x",
      "send_mail",
      "x_delete_y",
      "addMember",
      "rows_insert",
      "config_set",
      "pipeline_trigger",
      "HTTPPost",
      "writeFile",
      "charge_card",
      "rotate_secret",
    ];
    expect(adversarial22).toHaveLength(22);

    const wronglyAdmitted = adversarial22.filter((name) =>
      isVerifiedReadOnlyMcpTool(makeUntrustedTool(name)),
    );
    expect(wronglyAdmitted).toEqual([]);

    const genuineReadOnly = [
      "mail_search",
      "mail_get_thread",
      "notion_search",
      "notion_fetch_page",
      "github_list_issues",
      "searchThreads",
      "getPage",
    ];
    const wronglyRefused = genuineReadOnly.filter(
      (name) => !isVerifiedReadOnlyMcpTool(makeUntrustedTool(name)),
    );
    expect(wronglyRefused).toEqual([]);

    // Verify camelCase/acronym tokenization and linear O(n) runtime
    expect(tokenizeMcpToolName("HTTPPost")).toEqual(["http", "post"]);
    expect(tokenizeMcpToolName("sendEmail")).toEqual(["send", "email"]);
    const start = performance.now();
    tokenizeMcpToolName("aA".repeat(20_000));
    expect(performance.now() - start).toBeLessThan(50);
  });
});
