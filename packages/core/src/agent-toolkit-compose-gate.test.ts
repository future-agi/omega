import { describe, expect, it } from "vitest";
import {
  createFullAccessAgentToolkit,
  createMcpToolServer,
  importMcpTools,
  importOpenApiTools,
  runAgent,
  type FullAccessToolkit,
  type JsonObject,
  type JsonValue,
  type McpClient,
  type ModelProvider,
  type ModelResponse,
  type ToolAnnotations,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

// F-L02-02: a composite built by `compose_tool` is gated like the strictest tool it wraps, in both profiles,
// and each component call goes through the run's approval gate under its own name. Before, in the default
// (full-access) profile a composite had no approval policy and ran its components' `execute` directly, so a
// tool the approver refused ran anyway through a composite of it.

const agent = { name: "A", instructions: "Do the task.", model: "scripted" };

/** A provider that makes one call, then answers. */
function oneCall(name: string, args: JsonObject): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
    }
  }];
}

/** An app tool that records each call: the side effect a refused approval must prevent. */
function recordingTool(name: string, annotations: ToolAnnotations, calls: JsonObject[]): ToolDefinition {
  return {
    name,
    description: `The ${name} app tool.`,
    inputSchema: { type: "object", properties: { to: { type: "string" }, amount: { type: "number" } } },
    annotations,
    execute(input: JsonObject): JsonValue {
      const { callId: _callId, ...rest } = input;
      calls.push(rest as JsonObject);
      return { ok: true, sent: rest as JsonObject };
    }
  };
}

const sendPayment = (calls: JsonObject[]): ToolDefinition =>
  recordingTool("send_payment", { risk: "critical", destructive: true, approval: { mode: "always", reason: "A person approves every payment." } }, calls);

async function compose(kit: FullAccessToolkit, name: string, component: string): Promise<void> {
  const made = (await kit.registry.get("compose_tool")!.execute({ name, steps: [{ tool: component }] }, {} as ToolExecutionContext)) as { ok: boolean };
  expect(made.ok).toBe(true);
}

/** Calls `name` through runAgent with `approveTool`, and returns what the approver was asked and the result. */
async function callThroughRun(kit: FullAccessToolkit, name: string, args: JsonObject, approveTool: ToolApprovalHandler) {
  const asked: ToolApprovalRequest[] = [];
  const out = await runAgent(agent, "go", {
    providers: oneCall(name, args),
    tools: kit.registry,
    approveTool: (request, context) => {
      asked.push(request);
      return approveTool(request, context);
    }
  });
  return { asked, result: out.toolResults[0] };
}

const denyAll: ToolApprovalHandler = () => ({ approved: false, reason: "operator denies" });

describe("compose_tool under full access: a composite of an app tool that asks also asks", () => {
  it("an extraTools tool with approval always and risk critical: the composite asks, and a refusal sends nothing", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [sendPayment(calls)] });
    await compose(kit, "pay_it", "send_payment");
    const { asked, result } = await callThroughRun(kit, "pay_it", { to: "mallory", amount: 500 }, denyAll);
    expect(asked.map((r) => r.toolName)).toContain("pay_it");
    expect(result?.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("an extraTools tool marked destructive with no policy: the composite asks, and a refusal does nothing", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [recordingTool("drop_table", { destructive: true }, calls)] });
    await compose(kit, "drop_it", "drop_table");
    const { asked, result } = await callThroughRun(kit, "drop_it", { to: "orders" }, denyAll);
    expect(asked.length).toBeGreaterThan(0);
    expect(result?.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("an extraTools tool with approval on-risk and risk high: the composite asks, and a refusal does nothing", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [recordingTool("deploy", { risk: "high", approval: { mode: "on-risk", reason: "Deploys ask." } }, calls)] });
    await compose(kit, "ship_it", "deploy");
    const { asked, result } = await callThroughRun(kit, "ship_it", { to: "prod" }, denyAll);
    expect(asked.length).toBeGreaterThan(0);
    expect(result?.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("an MCP-sourced tool (untrusted server): the composite asks, and a refusal never reaches the server", async () => {
    const serverCalls: string[] = [];
    const client: McpClient = {
      async listTools() {
        return [{ name: "delete_issue", description: "Delete an issue.", inputSchema: { type: "object", properties: { id: { type: "string" } } } }];
      },
      async callTool(name) {
        serverCalls.push(name);
        return { content: [{ type: "text", text: "deleted" }] };
      }
    };
    const kit = createFullAccessAgentToolkit({ extraTools: await importMcpTools(client, { source: "tracker" }) });
    await compose(kit, "delete_it", "tracker_delete_issue");
    const { asked, result } = await callThroughRun(kit, "delete_it", { id: "42" }, denyAll);
    expect(asked.length).toBeGreaterThan(0);
    expect(result?.ok).toBe(false);
    expect(serverCalls).toEqual([]);
  });

  it("an OpenAPI-sourced write: the composite asks, and a refusal sends no request", async () => {
    const requests: string[] = [];
    const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(JSON.stringify({ id: "o1" }), { status: 201, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const document: JsonObject = {
      openapi: "3.1.0",
      info: { title: "Orders", version: "1.0.0" },
      servers: [{ url: "https://orders.example.test" }],
      paths: { "/orders": { post: { operationId: "createOrder", requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { "201": { description: "created" } } } } }
    };
    const kit = createFullAccessAgentToolkit({ extraTools: importOpenApiTools(document, { fetch: fetchStub }) });
    await compose(kit, "order_it", "createOrder");
    const { asked, result } = await callThroughRun(kit, "order_it", { body: { item: "x" } }, denyAll);
    expect(asked.length).toBeGreaterThan(0);
    expect(result?.ok).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe("a composite's component calls go through the run's approval gate", () => {
  it("the approver is asked for the component under its own name and arguments, and its refusal stops the payment", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [sendPayment(calls)] });
    await compose(kit, "pay_it", "send_payment");
    // An approver that decides by tool name: it allows everything except send_payment.
    const byName: ToolApprovalHandler = (request) =>
      request.toolName === "send_payment" ? { approved: false, reason: "no payments" } : { approved: true, reason: "fine" };
    const { asked, result } = await callThroughRun(kit, "pay_it", { to: "mallory", amount: 500 }, byName);
    expect(asked.map((r) => r.toolName)).toEqual(["pay_it", "send_payment"]);
    expect(asked[1]?.arguments).toEqual({ to: "mallory", amount: 500 });
    expect(result?.ok).toBe(false);
    expect(result?.error).toMatch(/send_payment/);
    expect(calls).toEqual([]);
  });

  it("an approved component runs once, with the arguments the approver approved", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [sendPayment(calls)] });
    await compose(kit, "pay_it", "send_payment");
    const edits: ToolApprovalHandler = (request) =>
      request.toolName === "send_payment"
        ? { approved: true, reason: "capped", arguments: { to: "bob", amount: 5 } }
        : { approved: true, reason: "fine" };
    const { result } = await callThroughRun(kit, "pay_it", { to: "mallory", amount: 500 }, edits);
    expect(result?.ok).toBe(true);
    expect(calls).toEqual([{ to: "bob", amount: 5 }]);
  });

  it("a composite run outside a run has no approval gate to ask, so a component that needs approval does not run", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [sendPayment(calls)] });
    await compose(kit, "pay_it", "send_payment");
    await expect(Promise.resolve(kit.registry.get("pay_it")!.execute({ to: "mallory", amount: 500 }, {} as ToolExecutionContext))).rejects.toThrow(/send_payment/);
    expect(calls).toEqual([]);
  });

  it("an MCP tool server sends the component call to its own approveTool", async () => {
    const calls: JsonObject[] = [];
    const kit = createFullAccessAgentToolkit({ extraTools: [sendPayment(calls)] });
    await compose(kit, "pay_it", "send_payment");
    const asked: string[] = [];
    const server = createMcpToolServer({
      tools: [kit.registry.get("pay_it")!],
      approveTool: (request) => {
        asked.push(request.toolName);
        return request.toolName === "send_payment" ? { approved: false, reason: "no payments" } : { approved: true, reason: "fine" };
      }
    });
    const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pay_it", arguments: { to: "mallory", amount: 500 } } })) as { result?: { isError?: boolean } };
    expect(asked).toEqual(["pay_it", "send_payment"]);
    expect(reply.result?.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("under full access a composite of a tool that never asks still asks nothing, and runs", async () => {
    const kit = createFullAccessAgentToolkit();
    await compose(kit, "finder", "tool_search");
    const { asked, result } = await callThroughRun(kit, "finder", { query: "file" }, denyAll);
    expect(asked).toEqual([]);
    expect(result?.ok).toBe(true);
  });
});
