import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  McpStdioClient,
  createMcpClientBridgeExecutor,
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createMcpToolBridgeIntakeRecord,
  createMcpToolBridgePlan,
  createMcpToolBridgeRuntimeTools,
  type McpClient
} from "./mcp.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

interface RpcMessage {
  id?: number;
  method: string;
  params?: JsonObject;
}

function slowServer() {
  const messages: RpcMessage[] = [];
  let onCall!: (message: RpcMessage) => void;
  const callStarted = new Promise<RpcMessage>((resolve) => { onCall = resolve; });
  const stdout = new PassThrough();
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const message = JSON.parse(chunk.toString("utf8")) as RpcMessage;
      messages.push(message);
      if (message.method === "initialize") {
        queueMicrotask(() => stdout.write(`${JSON.stringify({
          jsonrpc: "2.0", id: message.id,
          result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
        })}\n`));
      } else if (message.method === "tools/call") {
        // Controlled interleaving: the test aborts only after the request reached the wire.
        onCall(message);
      }
      callback();
    }
  });
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => {
      child.emit("exit", 0, null);
      return true;
    })
  });
  spawnMock.mockReturnValueOnce(child);
  return { messages, callStarted };
}

function activatedTool(client: McpClient) {
  const intake = createMcpToolBridgeIntakeRecord({
    plan: createMcpToolBridgePlan([{
      name: "slow",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true, destructiveHint: false }
    }], { source: "synthetic-bridge", trustedServer: true, bridgeTarget: "server" }),
    status: "accepted",
    reviewerId: "synthetic-reviewer"
  });
  const activation = createMcpToolBridgeActivationPlan(intake, {
    bridgeAdapterId: "synthetic-adapter", permissionSurfaceReviewed: true, trustProviderReviewed: true
  });
  const receipt = createMcpToolBridgeActivationReceipt(activation);
  expect(receipt.status).toBe("activated");
  return createMcpToolBridgeRuntimeTools(intake, receipt, createMcpClientBridgeExecutor(client))[0]!;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  spawnMock.mockReset();
});

describe("W4-P3 activated MCP bridge cancellation", () => {
  it.each(["caller", "timeout"] as const)("forwards %s cancellation and sends a matching remote notification", async (cause) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const server = slowServer();
    const client = new McpStdioClient({ command: "synthetic-mcp", requestTimeoutMs: 10_000 });
    const callTool = vi.spyOn(client, "callTool");
    const tool = activatedTool(client);
    const registry = new ToolRegistry({ toolTimeoutMs: 20 }).register(tool);
    const controller = new AbortController();
    try {
      const execution = registry.execute(tool.name, { callId: "bridge-call" }, {
        signal: controller.signal
      } as ToolExecutionContext);
      const request = await server.callStarted;
      const signal = callTool.mock.calls[0]?.[2]?.signal;
      // Fail BASE immediately for the dropped signal, not on a test-runner timeout.
      expect(signal).toBeDefined();
      expect(signal?.aborted).toBe(false);
      expect(request.params).toMatchObject({ name: "slow", arguments: {} });
      if (cause === "caller") controller.abort(new Error("caller stopped"));
      else await vi.advanceTimersByTimeAsync(20);

      const result = await execution;
      expect(signal?.aborted).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/cancelled|timed out/);
      expect(server.messages.filter((message) => message.method === "notifications/cancelled")).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({ requestId: request.id })
        })
      ]);
    } finally {
      await client.close();
    }
  });

  it("preserves the two-argument client call and successful result when no signal exists", async () => {
    const original = { content: [{ type: "text", text: "finished" }], structuredContent: { count: 1 } };
    const callTool = vi.fn<McpClient["callTool"]>(async () => original);
    const client: McpClient = { listTools: async () => [], callTool };
    const tool = activatedTool(client);
    const result = await tool.execute({ callId: "local", query: "read" }, {} as ToolExecutionContext);
    expect(callTool).toHaveBeenCalledExactlyOnceWith("slow", { query: "read" });
    expect(result).toEqual({ ...original, isError: false });
  });
});
