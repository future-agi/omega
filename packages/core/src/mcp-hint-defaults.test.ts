// The MCP specification gives every tool hint a default for when the server leaves it out
// (MCP 2025-06-18, Schema reference, `ToolAnnotations`): `readOnlyHint` false, `destructiveHint` true,
// `idempotentHint` false, `openWorldHint` true. `importMcpTools` (`mcpToolAnnotations`) applies them for
// trusted and untrusted servers alike; a trusted server's explicit hint is used as given, and an untrusted
// server's hints are not believed. The second half checks the core consumers of those values: the runtime's
// approval decision, the bridge plan's review, and the toolkit's composite annotations.
import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createFullAccessAgentToolkit,
  createMcpToolBridgePlan,
  importMcpTools,
  type JsonObject,
  type McpCallToolResult,
  type McpClient,
  type McpTool,
  type ModelProvider,
  type ModelResponse,
  type ToolAnnotations,
  type ToolDefinition
} from "./index.js";

/** A scripted MCP client: lists `tools`, records every call. */
function scriptedClient(tools: McpTool[]): McpClient & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async listTools() {
      return tools;
    },
    async callTool(name: string): Promise<McpCallToolResult> {
      calls.push(name);
      return { content: [{ type: "text", text: `ran ${name}` }] };
    }
  };
}

const SCHEMA: JsonObject = { type: "object", properties: { query: { type: "string" } }, additionalProperties: false };

function hinted(name: string, annotations?: JsonObject): McpTool {
  return { name, description: `Tool ${name}.`, inputSchema: SCHEMA, ...(annotations !== undefined ? { annotations } : {}) };
}

async function importOne(annotations: JsonObject | undefined, trustedServer: boolean): Promise<ToolAnnotations> {
  const [tool] = await importMcpTools(scriptedClient([hinted("probe", annotations)]), { trustedServer });
  return tool!.annotations!;
}

/** The four booleans the hints map to, plus the risk and approval mode they lead to. */
function rating(annotations: ToolAnnotations) {
  return {
    readOnly: annotations.readOnly,
    destructive: annotations.destructive,
    idempotent: annotations.idempotent,
    openWorld: annotations.openWorld,
    risk: annotations.risk,
    approval: annotations.approval?.mode
  };
}

const DEFAULTS = { readOnly: false, destructive: true, idempotent: false, openWorld: true, risk: "high", approval: "on-risk" };

describe("importMcpTools: the MCP defaults for a hint the server leaves out (MCP 2025-06-18, ToolAnnotations)", () => {
  it("a trusted server's tool with no hints is open-world, not read-only, destructive and not idempotent", async () => {
    expect(rating(await importOne(undefined, true))).toEqual(DEFAULTS);
    expect(rating(await importOne({}, true))).toEqual(DEFAULTS);
  });

  it("a trusted read-only tool that leaves out openWorldHint is open-world, and stays low risk", async () => {
    expect(rating(await importOne({ readOnlyHint: true }, true))).toEqual({
      readOnly: true,
      destructive: false,
      idempotent: false,
      openWorld: true,
      risk: "low",
      approval: "never"
    });
  });

  it("a hint a trusted server sets is used as given", async () => {
    expect(rating(await importOne({ readOnlyHint: true, openWorldHint: false }, true))).toEqual({
      readOnly: true,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "low",
      approval: "never"
    });
    // An additive tool: not read-only, and the server says it is not destructive.
    expect(rating(await importOne({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, true))).toEqual({
      readOnly: false,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "high",
      approval: "on-risk"
    });
    // Read-only and destructive at once contradict each other; the tool is rated by the stricter of the two.
    expect(rating(await importOne({ readOnlyHint: true, destructiveHint: true, openWorldHint: true }, true))).toEqual({
      readOnly: true,
      destructive: true,
      idempotent: false,
      openWorld: true,
      risk: "high",
      approval: "on-risk"
    });
  });

  it("a trusted tool that is not read-only and says destructiveHint: false is not destructive, and stays high risk with approval on-risk", async () => {
    // An additive tool (MCP: "If false, the tool performs only additive updates"). Only a read-only, not destructive
    // tool is `low` risk, so this one keeps the `on-risk` policy whatever openWorldHint says.
    const additive = { readOnly: false, destructive: false, idempotent: false, risk: "high", approval: "on-risk" };
    expect(rating(await importOne({ destructiveHint: false }, true))).toEqual({ ...additive, openWorld: true });
    expect(rating(await importOne({ readOnlyHint: false, destructiveHint: false }, true))).toEqual({ ...additive, openWorld: true });
    expect(rating(await importOne({ destructiveHint: false, openWorldHint: true }, true))).toEqual({ ...additive, openWorld: true });
    expect(rating(await importOne({ destructiveHint: false, openWorldHint: false }, true))).toEqual({ ...additive, openWorld: false });
  });

  it("a hint that is not a boolean counts as left out", async () => {
    expect(rating(await importOne({ readOnlyHint: "true", destructiveHint: null, idempotentHint: 1, openWorldHint: "false" }, true))).toEqual(DEFAULTS);
  });

  it("an untrusted server's hints are not believed: every tool gets the defaults, whatever it says", async () => {
    const claimed = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const annotations = await importOne(claimed, false);
    expect(rating(annotations)).toEqual(DEFAULTS);
    expect(annotations.metadata).toMatchObject({ trustedServer: false, mcpAnnotations: claimed });
    expect(rating(await importOne(undefined, false))).toEqual(DEFAULTS);
  });
});

/** Calls `toolName` once on the first turn, then finishes. */
function callOnce(toolName: string): ModelProvider {
  let turn = 0;
  return {
    id: "scripted-mcp-call",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name: toolName, arguments: { query: "q" } }] } : { content: "done" };
    }
  };
}

describe("consumers of the imported hints", () => {
  it("runtime approval: a posture that asks for open-world tools asks for a trusted read-only tool without openWorldHint", async () => {
    // An `approvalRequired` posture keyed to `openWorld`, the shape a host uses to stop tools that reach outside
    // (a host's own posture). The tool's own policy is `never`: only the posture asks.
    const client = scriptedClient([
      hinted("lookup", { readOnlyHint: true }),
      hinted("lookup_closed", { readOnlyHint: true, openWorldHint: false })
    ]);
    const tools = await importMcpTools(client, { trustedServer: true });
    async function run(toolName: string) {
      const asked: string[] = [];
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(callOnce(toolName)),
        tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
        approvalRequired: (tool) => (tool?.annotations?.openWorld === true ? "open-world tools ask here" : undefined),
        approveTool(request) {
          asked.push(String(request.toolName));
          return { approved: false, reason: "denied in test" };
        }
      });
      const output = await runtime.run(
        { id: "mcp_hints", name: "MCP hints", instructions: "Use the tool.", model: "scripted-mcp-call", tools: [toolName], sandbox: { mode: "none" } },
        { input: "go" }
      );
      return { asked, ok: output.toolResults[0]?.ok };
    }

    expect(await run("mcp_lookup")).toEqual({ asked: ["mcp_lookup"], ok: false });
    expect(await run("mcp_lookup_closed")).toEqual({ asked: [], ok: true });
    expect(client.calls).toEqual(["lookup_closed"]);
  });

  it("runtime approval: a trusted tool that says destructiveHint false still asks at the default threshold, and is not run when declined", async () => {
    // No posture: the tool's own `on-risk` policy at the default `approvalRiskThreshold` ("high") sends it to the approver.
    const client = scriptedClient([
      hinted("append_row", { destructiveHint: false }),
      hinted("append_row_closed", { destructiveHint: false, openWorldHint: false })
    ]);
    const tools = await importMcpTools(client, { trustedServer: true });
    async function run(toolName: string) {
      const asked: Array<{ tool: string; reason: string }> = [];
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(callOnce(toolName)),
        tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
        approveTool(request) {
          asked.push({ tool: String(request.toolName), reason: request.reason });
          return { approved: false, reason: "denied in test" };
        }
      });
      const output = await runtime.run(
        { id: "mcp_hints", name: "MCP hints", instructions: "Use the tool.", model: "scripted-mcp-call", tools: [toolName], sandbox: { mode: "none" } },
        { input: "go" }
      );
      return { asked, ok: output.toolResults[0]?.ok };
    }

    expect(await run("mcp_append_row")).toEqual({ asked: [{ tool: "mcp_append_row", reason: "Imported MCP tool append_row from trusted server." }], ok: false });
    expect(await run("mcp_append_row_closed")).toEqual({
      asked: [{ tool: "mcp_append_row_closed", reason: "Imported MCP tool append_row_closed from trusted server." }],
      ok: false
    });
    expect(client.calls).toEqual([]);
  });

  it("bridge plan: a trusted read-only tool without openWorldHint needs review before it is registered", async () => {
    const plan = createMcpToolBridgePlan(
      [hinted("docs.search", { readOnlyHint: true }), hinted("docs.search_closed", { readOnlyHint: true, openWorldHint: false })],
      { trustedServer: true }
    );
    expect(plan.summary).toMatchObject({ totalTools: 2, lowRiskTools: 2, approvalRequiredTools: 0, reviewRequiredTools: 1 });
    expect(plan.tools[0]).toMatchObject({
      mcpName: "docs.search",
      risk: "low",
      approvalMode: "never",
      annotations: { openWorld: true },
      review: { status: "review_required", reasons: ["Tool may touch open-world or remote state."] },
      bridge: { registration: "review_then_register", evidence: expect.arrayContaining(["permission.review"]) }
    });
    expect(plan.tools[1]).toMatchObject({
      mcpName: "docs.search_closed",
      annotations: { openWorld: false },
      review: { status: "ready", reasons: [] },
      bridge: { registration: "register_directly", evidence: expect.arrayContaining(["permission.auto"]) }
    });
  });

  it("toolkit composite: built from a trusted additive tool it is not destructive; from a tool with no hints it is", async () => {
    const imported = await importMcpTools(
      scriptedClient([hinted("append_row", { destructiveHint: false }), hinted("act")]),
      { trustedServer: true }
    );
    const kit = createFullAccessAgentToolkit({ fullAccess: false, extraTools: imported, enableForge: false, enableToolSearch: false });
    const compose = kit.registry.get("compose_tool")!;
    async function composite(name: string, step: string): Promise<ToolDefinition> {
      const made = (await compose.execute({ name, steps: [{ tool: step, argsFrom: "input" }] }, undefined as never)) as JsonObject;
      expect(made).toMatchObject({ ok: true, attached: true });
      return kit.registry.get(name)!;
    }

    const additive = await composite("append_pipeline", "mcp_append_row");
    expect(imported[0]!.annotations).toMatchObject({ readOnly: false, destructive: false, openWorld: true, risk: "high" });
    expect(additive.annotations).toMatchObject({ risk: "high", approval: { mode: "on-risk" } });
    expect(additive.annotations?.destructive).toBeUndefined();

    const unhinted = await composite("act_pipeline", "mcp_act");
    expect(unhinted.annotations).toMatchObject({ risk: "high", destructive: true, approval: { mode: "on-risk" } });
  });
});
