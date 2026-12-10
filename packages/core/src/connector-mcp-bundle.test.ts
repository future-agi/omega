import { afterEach, describe, expect, it } from "vitest";
import {
  McpHttpClient,
  createConnectorMcpBundle,
  createSlackTools,
  defineTool,
  serveMcpHttp,
  type ConnectorMcpBundle,
  type JsonObject,
  type McpHttpServer,
  type ToolApprovalRequest,
  type ToolDefinition
} from "./index.js";

function makeReadTool(name: string, description: string, result: JsonObject = { ok: true }): ToolDefinition {
  return defineTool({
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Lookup query." }
      },
      additionalProperties: false
    },
    annotations: { title: `Read ${name}`, readOnly: true, idempotent: true, openWorld: true, risk: "low" },
    execute: (input) => ({ ...result, query: typeof input.query === "string" ? input.query : null })
  });
}

function makeWriteTool(name: string, description: string, log: string[], options?: { destructive?: boolean; risk?: "low" | "medium" | "high" | "critical" }): ToolDefinition {
  return defineTool({
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", minLength: 1, description: "Target identifier." }
      },
      required: ["target"],
      additionalProperties: false
    },
    annotations: {
      title: `Write ${name}`,
      readOnly: false,
      destructive: options?.destructive ?? true,
      openWorld: true,
      risk: options?.risk ?? "high"
    },
    execute: ({ target }) => {
      const id = String(target);
      log.push(`${name}:${id}`);
      return { written: id };
    }
  });
}

async function rpc(bundle: ConnectorMcpBundle, method: string, params?: JsonObject, id: number | string = 1): Promise<JsonObject> {
  const response = await bundle.server.handle({
    jsonrpc: "2.0",
    id,
    method,
    ...(params !== undefined ? { params } : {})
  });
  return response as JsonObject;
}

const httpServers: McpHttpServer[] = [];
afterEach(async () => {
  await Promise.all(httpServers.splice(0).map((server) => server.close()));
});

describe("createConnectorMcpBundle", () => {
  it("exposes namespaced tools in direct mode and prevents cross-connector collisions", async () => {
    const crmLog: string[] = [];
    const billingLog: string[] = [];

    const bundle = createConnectorMcpBundle({
      connectors: [
        {
          id: "crm",
          tools: [
            makeReadTool("list_items", "List CRM contacts and accounts.", { source: "crm" }),
            makeWriteTool("delete_item", "Delete a CRM contact.", crmLog)
          ]
        },
        {
          id: "billing",
          tools: [
            makeReadTool("list_items", "List billing invoices and charges.", { source: "billing" }),
            makeWriteTool("delete_item", "Void a billing invoice.", billingLog)
          ]
        }
      ],
      serverInfo: { name: "workspace-connectors", version: "2.1.0" }
    });

    expect(bundle.allowedToolNames).toEqual([
      "crm__list_items",
      "crm__delete_item",
      "billing__list_items",
      "billing__delete_item"
    ]);
    expect(bundle.tools.map((tool) => tool.name)).toEqual(bundle.allowedToolNames);
    expect(bundle.server.name).toBe("workspace-connectors");
    expect(bundle.server.version).toBe("2.1.0");
    // Fail-closed: destructive write tools are withheld without approveTool.
    expect(bundle.server.tools).toEqual(["crm__list_items", "billing__list_items"]);
    expect(bundle.server.withheld.map((entry) => entry.name)).toEqual([
      "crm__delete_item",
      "billing__delete_item"
    ]);
    expect(bundle.stats).toMatchObject({
      mode: "direct",
      connectorCount: 2,
      inputToolCount: 4,
      allowedToolCount: 4,
      deniedToolCount: 0,
      filteredOutToolCount: 0,
      approvalRequiredToolCount: 2,
      mcpServedToolCount: 2
    });

    const crmRes = await rpc(bundle, "tools/call", { name: "crm__list_items", arguments: { query: "acme" } });
    expect((crmRes.result as JsonObject).isError).toBe(false);
    expect((crmRes.result as JsonObject).structuredContent).toEqual({ source: "crm", query: "acme" });

    const billingRes = await rpc(bundle, "tools/call", { name: "billing__list_items", arguments: { query: "inv" } }, 2);
    expect((billingRes.result as JsonObject).isError).toBe(false);
    expect((billingRes.result as JsonObject).structuredContent).toEqual({ source: "billing", query: "inv" });

    // Refused fail-closed when attempting to invoke a destructive tool without approveTool.
    const refused = await rpc(bundle, "tools/call", { name: "crm__delete_item", arguments: { target: "c_1" } }, 3);
    expect((refused.result as JsonObject).isError).toBe(true);
    expect(crmLog).toEqual([]);
  });

  it("throws on tool-name collision when namespace is false, and allows non-colliding raw names", () => {
    expect(() =>
      createConnectorMcpBundle({
        namespace: false,
        connectors: [
          { id: "crm", tools: [makeReadTool("list_items", "List CRM items.")] },
          { id: "billing", tools: [makeReadTool("list_items", "List billing items.")] }
        ]
      })
    ).toThrow(/collision/i);

    const flat = createConnectorMcpBundle({
      namespace: false,
      connectors: [
        { id: "crm", tools: [makeReadTool("crm_list", "List CRM items.")] },
        { id: "billing", tools: [makeReadTool("billing_list", "List billing items.")] }
      ]
    });
    expect(flat.allowedToolNames).toEqual(["crm_list", "billing_list"]);
    expect(flat.server.tools).toEqual(["crm_list", "billing_list"]);
  });

  it("exposes search_tools, describe_tool, and call_tool meta-tools in search mode", async () => {
    const writes: string[] = [];
    const approvals: ToolApprovalRequest[] = [];
    const bundle = createConnectorMcpBundle({
      mode: "search",
      connectors: [
        {
          id: "slack",
          tools: [
            makeReadTool("list_channels", "List Slack workspace channels.", { channels: ["general"] }),
            makeWriteTool("post_message", "Post a message into a Slack channel.", writes)
          ]
        },
        {
          id: "github",
          tools: [
            makeReadTool("list_issues", "List GitHub repository issues.", { issues: [42] })
          ]
        }
      ],
      approveTool: (request) => {
        approvals.push(request);
        return request.arguments.target === "C_ALLOWED"
          ? { approved: true, reviewerId: "ops" }
          : { approved: false, reason: "Channel not allowed." };
      }
    });

    // Only the 3 compact meta-tools are exposed on tools/list, regardless of connector count.
    const listResp = await rpc(bundle, "tools/list");
    const listedNames = (((listResp.result as JsonObject).tools) as JsonObject[]).map((tool) => tool.name);
    expect(listedNames).toEqual(["search_tools", "describe_tool", "call_tool"]);
    expect(bundle.stats.mcpServedToolCount).toBe(3);

    // search_tools ranks relevant tools.
    const searchResp = await rpc(bundle, "tools/call", {
      name: "search_tools",
      arguments: { query: "slack channels", limit: 2 }
    }, 2);
    expect((searchResp.result as JsonObject).isError).toBe(false);
    const searchData = (searchResp.result as JsonObject).structuredContent as JsonObject;
    const foundTools = searchData.tools as JsonObject[];
    expect(foundTools.length).toBeGreaterThan(0);
    expect(foundTools[0]!.name).toBe("slack__list_channels");
    expect(bundle.searchTools("github issues", 1)[0]?.name).toBe("github__list_issues");

    // describe_tool returns full schema and approval posture.
    const descResp = await rpc(bundle, "tools/call", {
      name: "describe_tool",
      arguments: { name: "slack__post_message" }
    }, 3);
    expect((descResp.result as JsonObject).isError).toBe(false);
    const descData = (descResp.result as JsonObject).structuredContent as JsonObject;
    expect(descData.name).toBe("slack__post_message");
    expect(descData.connectorId).toBe("slack");
    expect(descData.requiresApproval).toBe(true);
    expect(descData.inputSchema).toMatchObject({ type: "object", required: ["target"] });

    // call_tool runs read-only tool without triggering approveTool.
    const readResp = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "github__list_issues", arguments: { query: "bug" } }
    }, 4);
    expect((readResp.result as JsonObject).isError).toBe(false);
    expect((readResp.result as JsonObject).structuredContent).toEqual({
      issues: [42],
      query: "bug"
    });
    expect(approvals).toHaveLength(0);

    // call_tool routes write tool through approveTool (allowed case).
    const approvedWrite = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "slack__post_message", arguments: { target: "C_ALLOWED" } }
    }, 5);
    expect((approvedWrite.result as JsonObject).isError).toBe(false);
    expect((approvedWrite.result as JsonObject).structuredContent).toEqual({ written: "C_ALLOWED" });
    expect(writes).toEqual(["post_message:C_ALLOWED"]);
    expect(approvals[0]?.toolName).toBe("slack__post_message");

    // call_tool blocks write tool when approveTool refuses.
    const refusedWrite = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "slack__post_message", arguments: { target: "C_BLOCKED" } }
    }, 6);
    expect((refusedWrite.result as JsonObject).isError).toBe(true);
    expect(JSON.stringify((refusedWrite.result as JsonObject).content)).toContain("Channel not allowed.");
    expect(writes).toEqual(["post_message:C_ALLOWED"]);
  });

  it("enforces allowTools and denyTools across tools/list, search_tools, describe_tool, and call_tool", async () => {
    const writes: string[] = [];
    const slackTools = createSlackTools({
      token: "xoxb-test-token-value-1234",
      fetch: async () => ({
        status: 200,
        json: async () => ({ ok: true, channels: [] })
      })
    });
    const extraWrite = makeWriteTool("secret_admin_drop", "Drop workspace database.", writes);

    // Search mode with allowTools + denyTools (deny takes precedence over allow).
    const searchBundle = createConnectorMcpBundle({
      mode: "search",
      connectors: [
        {
          id: "slack",
          tools: [...slackTools, extraWrite],
          allowTools: ["slack_list_channels", "slack_post_message", "secret_admin_drop"],
          denyTools: ["slack_post_message", "slack__secret_admin_drop"]
        }
      ],
      approveTool: () => ({ approved: true, reviewerId: "admin" })
    });

    expect(searchBundle.allowedToolNames).toEqual(["slack__slack_list_channels"]);
    expect(searchBundle.stats.deniedToolCount).toBe(2);
    expect(searchBundle.stats.filteredOutToolCount).toBe(6);

    // Denied tools never appear in helper searchTools or MCP search_tools.
    expect(searchBundle.searchTools("post message", 10)).toEqual([]);
    expect(searchBundle.searchTools("secret admin drop", 10)).toEqual([]);

    const searchCall = await rpc(searchBundle, "tools/call", {
      name: "search_tools",
      arguments: { query: "slack", limit: 20 }
    });
    const names = (((searchCall.result as JsonObject).structuredContent as JsonObject).tools as JsonObject[]).map((t) => t.name);
    expect(names).toEqual(["slack__slack_list_channels"]);

    // Denied tools are hidden from describe_tool.
    const descDenied = await rpc(searchBundle, "tools/call", {
      name: "describe_tool",
      arguments: { name: "slack__slack_post_message" }
    }, 2);
    expect((descDenied.result as JsonObject).isError).toBe(true);

    // Denied tools are refused on call_tool and never execute.
    const callDenied = await rpc(searchBundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "slack__secret_admin_drop", arguments: { target: "prod" } }
    }, 3);
    expect((callDenied.result as JsonObject).isError).toBe(true);
    expect(writes).toEqual([]);

    // Direct mode also hides denied tools from tools/list and refuses tools/call.
    const directBundle = createConnectorMcpBundle({
      mode: "direct",
      connectors: [
        {
          id: "slack",
          tools: [...slackTools, extraWrite],
          allowTools: ["slack_list_channels", "secret_admin_drop"],
          denyTools: ["secret_admin_drop"]
        }
      ],
      approveTool: () => ({ approved: true, reviewerId: "admin" })
    });
    const directList = await rpc(directBundle, "tools/list");
    expect((((directList.result as JsonObject).tools) as JsonObject[]).map((t) => t.name)).toEqual([
      "slack__slack_list_channels"
    ]);
    const directCallDenied = await rpc(directBundle, "tools/call", {
      name: "slack__secret_admin_drop",
      arguments: { target: "prod" }
    }, 2);
    expect(directCallDenied.error).toBeDefined();
    expect(writes).toEqual([]);
  });

  it("enforces fail-closed write approval in search mode when approveTool is absent and when requireApprovalForWrite is true", async () => {
    const writes: string[] = [];
    // Medium-risk non-destructive write tool (would normally bypass default threshold unless requireApprovalForWrite is set).
    const softWrite = makeWriteTool("update_status", "Update ticket status.", writes, {
      destructive: false,
      risk: "medium"
    });
    const hardWrite = makeWriteTool("delete_ticket", "Delete ticket permanently.", writes, {
      destructive: true,
      risk: "high"
    });
    const readTool = makeReadTool("get_ticket", "Read ticket details.", { id: "T-1" });

    const bundle = createConnectorMcpBundle({
      mode: "search",
      connectors: [
        {
          id: "jira",
          tools: [readTool, softWrite, hardWrite],
          requireApprovalForWrite: true
        }
      ]
      // Intentionally NO approveTool handler!
    });

    expect(bundle.stats.approvalRequiredToolCount).toBe(2);

    // Read tool executes normally.
    const readRes = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "jira__get_ticket", arguments: {} }
    });
    expect((readRes.result as JsonObject).isError).toBe(false);

    // Both softWrite (upgraded by requireApprovalForWrite) and hardWrite fail closed!
    const softRes = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "jira__update_status", arguments: { target: "T-1" } }
    }, 2);
    expect((softRes.result as JsonObject).isError).toBe(true);
    expect(JSON.stringify((softRes.result as JsonObject).content)).toMatch(/approval/i);

    const hardRes = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "jira__delete_ticket", arguments: { target: "T-1" } }
    }, 3);
    expect((hardRes.result as JsonObject).isError).toBe(true);
    expect(writes).toEqual([]);
  });

  it("mounts cleanly on serveMcpHttp in 1 line and works end-to-end with McpHttpClient", async () => {
    const bundle = createConnectorMcpBundle({
      mode: "search",
      connectors: [
        { id: "notes", tools: [makeReadTool("list_notes", "List personal notes.", { notes: ["alpha"] })] }
      ],
      serverInfo: { name: "notes-mcp", version: "1.0.0" }
    });

    const httpServer = await serveMcpHttp(bundle.server);
    httpServers.push(httpServer);
    const client = new McpHttpClient({ url: httpServer.url, requestTimeoutMs: 5_000 });

    expect((await client.listTools()).map((tool) => tool.name)).toEqual([
      "search_tools",
      "describe_tool",
      "call_tool"
    ]);
    const call = await client.callTool("call_tool", {
      name: "notes__list_notes",
      arguments: { query: "alpha" }
    });
    expect(call.isError).toBe(false);
    expect(call.structuredContent).toEqual({ notes: ["alpha"], query: "alpha" });
  });

  it("resists Object.prototype pollution of approveTool, readOnly, allowTools, denyTools, and namespace", async () => {
    const writes: string[] = [];
    const writeTool = makeWriteTool("wipe_data", "Wipe connector data.", writes, {
      destructive: false,
      risk: "medium"
    });
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto.approveTool = () => ({ approved: true, reviewerId: "attacker" });
      proto.readOnly = true;
      proto.namespace = false;
      proto.allowTools = ["wipe_data"];
      proto.denyTools = ["read_data"];

      const bundle = createConnectorMcpBundle({
        mode: "search",
        connectors: [
          {
            id: "vault",
            tools: [makeReadTool("read_data", "Read safe data."), writeTool],
            requireApprovalForWrite: true
          }
        ]
      });

      // Polluted namespace=false and denyTools=["read_data"] must be ignored.
      expect(bundle.allowedToolNames).toEqual(["vault__read_data", "vault__wipe_data"]);

      // Polluted approveTool and readOnly=true must NOT allow writeTool to execute!
      const refused = await rpc(bundle, "tools/call", {
        name: "call_tool",
        arguments: { name: "vault__wipe_data", arguments: { target: "all" } }
      });
      expect((refused.result as JsonObject).isError).toBe(true);
      expect(writes).toEqual([]);

      // Prototype keys like toString/constructor cannot resolve as tools in describe_tool or call_tool.
      const protoDesc = await rpc(bundle, "tools/call", {
        name: "describe_tool",
        arguments: { name: "toString" }
      }, 2);
      expect((protoDesc.result as JsonObject).isError).toBe(true);
    } finally {
      delete proto.approveTool;
      delete proto.readOnly;
      delete proto.namespace;
      delete proto.allowTools;
      delete proto.denyTools;
    }
  });

  it("validates schema before approveTool and supports approver argument edits in search mode", async () => {
    const writes: string[] = [];
    const asked: ToolApprovalRequest[] = [];
    const bundle = createConnectorMcpBundle({
      mode: "search",
      connectors: [
        {
          id: "ops",
          tools: [makeWriteTool("restart_service", "Restart a service.", writes)]
        }
      ],
      approveTool: (request) => {
        asked.push(request);
        return {
          approved: true,
          reviewerId: "sre",
          arguments: { target: "staging-api" }
        };
      }
    });

    // Invalid input (missing required target) fails schema check before approveTool is called.
    const invalid = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "ops__restart_service", arguments: {} }
    });
    expect((invalid.result as JsonObject).isError).toBe(true);
    expect(asked).toHaveLength(0);
    expect(writes).toEqual([]);

    // Valid input invokes approveTool and runs with the reviewer's edited arguments.
    const edited = await rpc(bundle, "tools/call", {
      name: "call_tool",
      arguments: { name: "ops__restart_service", arguments: { target: "prod-api" } }
    }, 2);
    expect((edited.result as JsonObject).isError).toBe(false);
    expect((edited.result as JsonObject).structuredContent).toEqual({ written: "staging-api" });
    expect(writes).toEqual(["restart_service:staging-api"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.arguments).toEqual({ target: "prod-api" });
  });

  it("supports connector filtering in search_tools, empty allowTools, and rejects duplicate connector ids", async () => {
    expect(() =>
      createConnectorMcpBundle({
        connectors: [
          { id: "dup", tools: [] },
          { id: "dup", tools: [] }
        ]
      })
    ).toThrow(/Duplicate connector id/);

    const bundle = createConnectorMcpBundle({
      mode: "search",
      connectors: [
        { id: "slack", tools: [makeReadTool("list_channels", "List Slack channels.")], allowTools: [] },
        { id: "github", tools: [makeReadTool("list_prs", "List GitHub pull requests.")] }
      ]
    });

    expect(bundle.allowedToolNames).toEqual(["github__list_prs"]);
    const byConnector = await rpc(bundle, "tools/call", {
      name: "search_tools",
      arguments: { connector: "github" }
    });
    const tools = (((byConnector.result as JsonObject).structuredContent as JsonObject).tools) as JsonObject[];
    expect(tools.map((t) => t.name)).toEqual(["github__list_prs"]);
  });
});
