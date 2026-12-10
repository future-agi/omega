// Chat's consumers of the MCP hint defaults. A hint the server leaves out takes its default from the MCP
// specification (2025-06-18, schema `ToolAnnotations`): `readOnlyHint` false, `destructiveHint` true,
// `idempotentHint` false, `openWorldHint` true. Core's `importMcpTools` applies them; chat's MCP bridge
// (`loadChatMcpTools`, which passes `trusted` on as `trustedServer`) hands the tools on unchanged, and the
// chat approval gate rates a call by those annotations when a call reaches it. A trusted read-only tool's
// own policy is `never`, and outside plan mode chat's posture (`planModeApprovalRequirement`) sends no call
// to the gate, so in default, auto-edit and full-access mode `omega chat` runs such a tool unasked, as
// before; only a host posture of its own sends the call to the gate. This file pins the annotations the hint
// defaults set, the gate's rating of a call, and chat's wiring for them. No case pins how plan mode, `omega web`
// or the gate read an MCP tool's own read-only claim, which belongs to the approval gates (lead ruling 152, whose
// gate side the approval gates' lane implements: a server's `readOnlyHint` never lets an MCP tool skip a plan-mode
// or web refusal). A
// trusted tool that is not read-only and says `destructiveHint: false` is not destructive, stays `high` risk,
// and chat asks about it as before, with the factor `open_world_tool` (or `mutating_tool` when it also says
// `openWorldHint: false`).
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type LocalSandbox,
  type McpClient,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalRequest,
  type ToolDefinition
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { makeChatApproveTool, planModeApprovalRequirement } from "./approval-gate.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatConfirmRequest } from "./types.js";

const SCHEMA = { type: "object" as const, properties: { id: { type: "string" } }, additionalProperties: false };

/** A scripted MCP server; `calls` records each tool call it receives. */
function recordsServer(calls: string[]): McpClient {
  return {
    async listTools() {
      return [
        { name: "lookup", description: "Read one record.", inputSchema: SCHEMA, annotations: { readOnlyHint: true } },
        { name: "lookup_closed", description: "Read one record.", inputSchema: SCHEMA, annotations: { readOnlyHint: true, openWorldHint: false } },
        { name: "act", description: "Act on one record.", inputSchema: SCHEMA },
        { name: "append", description: "Add one record.", inputSchema: SCHEMA, annotations: { destructiveHint: false } },
        { name: "append_closed", description: "Add one record.", inputSchema: SCHEMA, annotations: { destructiveHint: false, openWorldHint: false } }
      ];
    },
    async callTool(name: string) {
      calls.push(name);
      return { content: [{ type: "text", text: "ok" }] };
    }
  };
}

async function bridged(trusted: boolean, calls: string[] = []): Promise<Map<string, ToolDefinition>> {
  const result = await loadChatMcpTools([{ name: "records", command: "records-mcp", trusted }], { mcpClientFactory: () => recordsServer(calls) });
  return new Map(result.tools.map((tool) => [tool.name, tool]));
}

function requestFor(tool: ToolDefinition): ToolApprovalRequest {
  return {
    id: `approval-${tool.name}`,
    toolName: tool.name as ToolApprovalRequest["toolName"],
    callId: `call-${tool.name}`,
    arguments: { id: "r1" },
    reason: "test approval",
    ...(tool.annotations?.risk !== undefined ? { risk: tool.annotations.risk } : {}),
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
  };
}

/** The directory-trust getter of a trusted folder: an omitted getter reads as untrusted. */
const trustedDirectory = (): boolean => true;

/** The chat gate with a confirm handler that records each card and declines. */
function gate(mode?: ChatPermissionMode) {
  const cards: Array<Pick<ChatConfirmRequest, "risk" | "factor">> = [];
  const approve = makeChatApproveTool(
    { confirm: async (request) => { cards.push({ risk: request.risk, ...(request.factor !== undefined ? { factor: request.factor } : {}) }); return false; } },
    false,
    { async readFile() { throw new Error("no files in this test"); } } as unknown as LocalSandbox,
    true,
    () => [],
    undefined,
    undefined,
    mode === undefined ? undefined : () => mode,
    undefined,
    trustedDirectory
  );
  return { approve, cards };
}

/** Calls `toolName` once on the first turn, then finishes. */
function callOnce(toolName: string): ModelProvider {
  let turn = 0;
  return {
    id: "scripted-chat-mcp-call",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name: toolName, arguments: { id: "r1" } }] } : { content: "done" };
    }
  };
}

afterEach(() => resetMcpLiveGateForTests());

describe("chat MCP bridge and approval gate: the MCP hint defaults", () => {
  it("a trusted server's read-only tool without openWorldHint is open-world, and the gate asks when a call reaches it", async () => {
    const tools = await bridged(true);
    const lookup = tools.get("records_lookup")!;
    const { approve, cards } = gate();
    const decision = await approve(requestFor(lookup));
    expect({ approved: decision.approved, cards }).toEqual({ approved: false, cards: [{ risk: "high", factor: "open_world_tool" }] });
    expect(lookup.annotations).toMatchObject({ readOnly: true, destructive: false, openWorld: true, risk: "low", approval: { mode: "never" } });
  });

  it("omega chat's own wiring still runs that tool unasked in default, auto-edit and full-access mode, as before", async () => {
    // What `omega chat` gives its runtime (chat-command.ts, chat/omega-runtime.ts): threshold `high`,
    // `approvalRequired` = `planModeApprovalRequirement(mode)` and this gate as `approveTool`. The tool's own
    // policy is `never` and outside plan mode the posture sends nothing to the gate, so the call never reaches
    // it. Plan mode is not pinned here: whether it takes an MCP tool's read-only claim is lead ruling 152's.
    const seen: Record<string, unknown> = {};
    for (const mode of ["default", "auto-edit", "full-access"] as const) {
      const calls: string[] = [];
      const tools = await bridged(true, calls);
      const { approve, cards } = gate(mode);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(callOnce("records_lookup")),
        tools: [...tools.values()].reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
        approvalRiskThreshold: "high",
        approvalRequired: planModeApprovalRequirement(() => mode),
        approveTool: approve
      });
      const output = await runtime.run(
        { id: "chat_mcp_hints", name: "Chat MCP hints", instructions: "Use the tool.", model: "scripted-chat-mcp-call", tools: ["records_lookup"], sandbox: { mode: "none" } },
        { input: "go" }
      );
      seen[mode] = { cards, calls, ok: output.toolResults[0]?.ok };
    }
    const unasked = { cards: [], calls: ["lookup"], ok: true };
    expect(seen).toEqual({ default: unasked, "auto-edit": unasked, "full-access": unasked });
  });

  it("the same tool marked openWorldHint false is imported closed-world, low risk, with approval never, as before", async () => {
    // Only the annotations: how the gate weighs an MCP tool's own read-only and risk claims is lead ruling 152's.
    const tools = await bridged(true);
    const closed = tools.get("records_lookup_closed")!;
    expect(closed.annotations).toMatchObject({ readOnly: true, destructive: false, openWorld: false, risk: "low", approval: { mode: "never" } });
  });

  it("a trusted server's tool with no hints is open-world and destructive, and the gate asks about it", async () => {
    const tools = await bridged(true);
    const act = tools.get("records_act")!;
    expect(act.annotations).toMatchObject({ readOnly: false, destructive: true, idempotent: false, openWorld: true, risk: "high", approval: { mode: "on-risk" } });

    const { approve, cards } = gate();
    expect((await approve(requestFor(act))).approved).toBe(false);
    expect(cards).toEqual([{ risk: "high", factor: "destructive_tool" }]);
  });

  it("a trusted server's tool that says destructiveHint false is not destructive, and chat still asks about it", async () => {
    // Not read-only, so `high` risk with an `on-risk` policy. The card's factor is open_world_tool, or mutating_tool
    // when the tool also says openWorldHint: false (both were destructive_tool when the import overrode the hint).
    const tools = await bridged(true);
    const append = tools.get("records_append")!;
    const closed = tools.get("records_append_closed")!;
    const additive = { readOnly: false, destructive: false, risk: "high", approval: { mode: "on-risk" } };
    expect(append.annotations).toMatchObject({ ...additive, openWorld: true });
    expect(closed.annotations).toMatchObject({ ...additive, openWorld: false });
    for (const [tool, factor] of [[append, "open_world_tool"], [closed, "mutating_tool"]] as const) {
      const { approve, cards } = gate();
      const decision = await approve(requestFor(tool));
      expect({ approved: decision.approved, reason: decision.reason, cards }).toEqual({
        approved: false,
        reason: `Declined: high-risk tool request not confirmed (${factor}).`,
        cards: [{ risk: "high", factor }]
      });
    }

    // Chat's own wiring, as in the case above: default and auto-edit ask and the server never gets the call; plan
    // mode refuses it; full access runs it unasked. The same as before this change, apart from the factor.
    const seen: Record<string, unknown> = {};
    for (const mode of ["default", "auto-edit", "plan", "full-access"] as const) {
      const calls: string[] = [];
      const wired = await bridged(true, calls);
      const { approve, cards } = gate(mode);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(callOnce("records_append")),
        tools: [...wired.values()].reduce((registry, entry) => registry.register(entry), new ToolRegistry()),
        approvalRiskThreshold: "high",
        approvalRequired: planModeApprovalRequirement(() => mode),
        approveTool: approve
      });
      const output = await runtime.run(
        { id: "chat_mcp_hints", name: "Chat MCP hints", instructions: "Use the tool.", model: "scripted-chat-mcp-call", tools: ["records_append"], sandbox: { mode: "none" } },
        { input: "go" }
      );
      seen[mode] = { cards, calls, ok: output.toolResults[0]?.ok };
    }
    const asked = { cards: [{ risk: "high", factor: "open_world_tool" }], calls: [], ok: false };
    expect(seen).toEqual({
      default: asked,
      "auto-edit": asked,
      plan: { cards: [], calls: [], ok: false },
      "full-access": { cards: [], calls: ["append"], ok: true }
    });
  });

  it("an untrusted server's tools all get the defaults, whatever their hints say", async () => {
    const tools = await bridged(false);
    for (const name of ["records_lookup", "records_lookup_closed", "records_act", "records_append", "records_append_closed"]) {
      expect(tools.get(name)!.annotations).toMatchObject({ readOnly: false, destructive: true, idempotent: false, openWorld: true, risk: "high" });
    }
  });
});
