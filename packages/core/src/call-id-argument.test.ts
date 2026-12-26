/** A tool that has an argument of its own named `callId` gets it as the model gave it; the id of the call travels beside. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMcpToolServer } from "./mcp-server.js";
import { importMcpTools, McpStdioClient } from "./mcp.js";
import { ProviderRegistry } from "./models.js";
import {
  createPermissionGuardedTool,
  InMemoryPermissionStore,
  PermissionController,
} from "./permissions.js";
import { OmegaRuntime, type OmegaRuntimeOptions, type OmegaRuntimeRunOptions } from "./runtime.js";
import { RuntimeToolGuidanceTracker } from "./runtime-tool-guidance.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ModelProvider, ModelRequest, ToolDefinition } from "./types.js";
import { AgentWorkflowRunner } from "./workflow.js";

const text = { type: "string" };
/** Each tool of this server answers with the arguments that arrived on the wire. */
const TOOLS = [
  {
    name: "needs_it",
    inputSchema: {
      type: "object",
      properties: { callId: text, part: text },
      required: ["callId"],
      additionalProperties: false,
    },
  },
  {
    name: "may_have_it",
    inputSchema: { type: "object", properties: { callId: text, part: text } },
  },
  { name: "takes_anything", inputSchema: { type: "object" } },
  {
    name: "has_none",
    inputSchema: { type: "object", properties: { part: text }, additionalProperties: false },
  },
];
const SERVER = `
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: {
    protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "phone", version: "1" } } });
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: ${JSON.stringify(TOOLS)} } });
  if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: JSON.stringify(m.params.arguments) }] } });
});`;

let dir: string;
let client: McpStdioClient;
let connected: readonly ToolDefinition[];
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-call-id-"));
  await writeFile(path.join(dir, "server.cjs"), SERVER, "utf8");
  client = new McpStdioClient({
    command: process.execPath,
    args: [path.join(dir, "server.cjs")],
    requestTimeoutMs: 10_000,
  });
  connected = await importMcpTools(client);
});
afterAll(async () => {
  await client?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** What the model reads when a connected tool got these arguments. */
const wire = (args: JsonObject): string => JSON.stringify(JSON.stringify(args)).slice(1, -1);

/** One run whose model calls `name` with `args` once; gives what the model reads as the answer of the tool. */
async function answerTo(
  tools: readonly ToolDefinition[],
  name: string,
  args: JsonObject,
  options: Partial<OmegaRuntimeOptions> = {},
  runOptions: OmegaRuntimeRunOptions = {},
): Promise<string> {
  const id = "model-call-1";
  const requests: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "caller",
    supports: ["text"],
    generate: async (request) => {
      requests.push(request);
      return requests.length === 1
        ? { content: "", toolCalls: [{ id, name, arguments: args }] }
        : { content: "done" };
    },
  };
  const registry = new ToolRegistry({ validateInput: true });
  for (const tool of tools) registry.register(tool);
  await new OmegaRuntime({
    tools: registry,
    providers: new ProviderRegistry().register(model),
    approveTool: () => ({ approved: true, reason: "the test says yes" }),
    ...options,
  }).run(
    {
      id: "a",
      name: "a",
      instructions: "x",
      model: model.id,
      tools: tools.map((tool) => tool.name),
      sandbox: { mode: "none" },
    },
    { input: "go" },
    runOptions,
  );
  const answer = requests[1]?.messages.find((message) => message.role === "tool");
  expect(answer?.toolCallId).toBe(id);
  return typeof answer?.content === "string" ? answer.content : JSON.stringify(answer?.content);
}

describe("an argument named callId", () => {
  it.each([
    ["needs_it", { callId: "phone-42", part: "summary" }],
    ["may_have_it", { callId: "phone-42" }],
    // The same words as the id of the model's own call, which a phone tool may well use.
    ["needs_it", { callId: "model-call-1" }],
    ["may_have_it", { part: "summary" }],
    ["takes_anything", { callId: "phone-42", more: [1, { callId: "inner" }] }],
    ["has_none", { part: "summary" }],
  ])("reaches the connected tool %s as the model gave it: %j", async (name, args) => {
    expect(await answerTo(connected, `mcp_${name}`, args)).toContain(wire(args));
  });

  it("is left out, as before, for a server that takes no argument but those it names, and asked for where it is needed", async () => {
    expect(await answerTo(connected, "mcp_has_none", { part: "a", callId: "phone-42" })).toContain(
      wire({ part: "a" }),
    );
    expect(await answerTo(connected, "mcp_needs_it", { part: "a" })).toContain(
      "input.callId is required",
    );
    expect(await answerTo(connected, "mcp_needs_it", { callId: 42 })).toContain(
      "input.callId must be a string",
    );
  });

  it("is the one a person set when they said yes with a change", async () => {
    const approveTool = () => ({
      approved: true,
      reason: "the other call",
      arguments: { callId: "phone-43" },
    });
    expect(
      await answerTo(connected, "mcp_needs_it", { callId: "phone-42" }, { approveTool }),
    ).toContain(wire({ callId: "phone-43" }));
  });

  it("reaches the tool at every try, also through hooks around it", async () => {
    let tries = 0;
    const seen: unknown[] = [];
    const flaky = connected.map((tool) => ({
      ...tool,
      execute: (input: JsonObject, context: Parameters<ToolDefinition["execute"]>[1]) => {
        if (++tries === 1) throw new Error("not yet");
        return tool.execute(input, context);
      },
    }));
    const answer = await answerTo(
      flaky,
      "mcp_needs_it",
      { callId: "phone-42" },
      {
        middleware: [
          {
            name: "look",
            wrapToolExecution: (call, next) => {
              seen.push(call.arguments);
              return next();
            },
          },
        ],
      },
      { toolRetry: { maxRetries: 1, initialDelayMs: 0, tools: ["mcp_needs_it"] } },
    );
    expect(tries).toBe(2);
    expect(answer).toContain(wire({ callId: "phone-42" }));
    expect(seen).toEqual([{ callId: "phone-42" }, { callId: "phone-42" }]);
  });

  it("reaches it from a tool step of a workflow, and through Omega as a server in between", async () => {
    const registry = new ToolRegistry({ validateInput: true });
    for (const tool of connected) registry.register(tool);
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ tools: registry }),
      agents: [],
    }).run(
      {
        id: "w",
        name: "w",
        entryNodeIds: ["step"],
        nodes: [
          {
            id: "step",
            kind: "tool",
            config: { tool: "mcp_needs_it", arguments: { callId: "phone-42" } },
          },
        ],
        edges: [],
      },
      { input: "go" },
    );
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(run)).toContain(wire({ callId: "phone-42" }));

    const between = createMcpToolServer({
      tools: connected,
      approveTool: () => ({ approved: true, reason: "yes" }),
    });
    const reply = await between.handle({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "mcp_needs_it", arguments: { callId: "phone-42" } },
    });
    expect(JSON.stringify(reply)).toContain(wire({ callId: "phone-42" }));
  });

  it("is part of what a permission is given for: a yes to one phone call is none to another", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const lasting = connected.map((tool) => ({
      ...tool,
      annotations: {
        ...tool.annotations,
        permissions: (tool.annotations?.permissions ?? []).map((needed) => ({
          ...needed,
          duration: "until-revoked" as const,
        })),
      },
    }));
    const tools = lasting.map((tool) => createPermissionGuardedTool(tool, controller));
    const ask = (callId: string) => answerTo(tools, "mcp_needs_it", { callId });
    expect(await ask("phone-42")).toContain("permission grant required");
    const [request] = await store.listRequests();
    expect(request!.arguments).toEqual({ callId: "phone-42" });
    expect(request!.callId).toBe("model-call-1");
    await controller.approve(request!.id, { reviewerId: "ada" });
    expect(await ask("phone-42")).toContain(wire({ callId: "phone-42" }));
    expect(await ask("phone-43")).toContain("permission grant required");
  });

  it("makes another call of it: hanging up two phone calls is two steps, hanging up one twice is one", () => {
    const steps = (...callIds: readonly string[]): number => {
      const tracker = new RuntimeToolGuidanceTracker();
      callIds.forEach((callId, at) => {
        const call = { id: `c${at}`, name: "mcp_hang_up", arguments: { callId } };
        const result = { id: call.id, name: call.name, ok: true, content: "done" };
        tracker.observeTurn([{ call, result }]);
      });
      return tracker.stepsForward;
    };
    expect(steps("phone-42", "phone-43")).toBe(2);
    expect(steps("phone-42", "phone-42")).toBe(1);
  });

  it("stays the id of the call for a tool of the app, whatever the model writes there", async () => {
    const got: unknown[] = [];
    const own: ToolDefinition = {
      name: "own",
      description: "A tool of the app.",
      inputSchema: { type: "object", properties: { part: text } },
      execute: (input, context) => {
        got.push([input, context.toolCallId]);
        return "ok";
      },
    };
    await answerTo([own], "own", { part: "a", callId: "somebody-else" });
    expect(got).toEqual([[{ part: "a", callId: "model-call-1" }, "model-call-1"]]);
  });
});
