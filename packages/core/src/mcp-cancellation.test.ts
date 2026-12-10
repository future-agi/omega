import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { importMcpTools, McpHttpClient, McpStdioClient, type McpClient } from "./mcp.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const waitFor = async (check: () => Promise<boolean>, ms = 3_000): Promise<void> => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not met in time");
};

/** A stdio server that never answers `tools/call` and logs every message it receives. */
function slowServerSource(logPath: string): string {
  return `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  appendFileSync(${JSON.stringify(logPath)}, line + "\\n");
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" }
    } }) + "\\n");
  }
});
`;
}

describe("MCP tool-call cancellation", () => {
  it("stdio: an aborted callTool rejects and sends notifications/cancelled for that request", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-mcp-cancel-"));
    const serverPath = path.join(root, "server.mjs");
    const logPath = path.join(root, "received.jsonl");
    await writeFile(logPath, "", "utf8");
    await writeFile(serverPath, slowServerSource(logPath), "utf8");
    const client = new McpStdioClient({ command: process.execPath, args: [serverPath], requestTimeoutMs: 10_000 });
    try {
      const controller = new AbortController();
      const call = client.callTool("slow", {}, { signal: controller.signal });
      const received = async (): Promise<JsonObject[]> =>
        (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as JsonObject);
      await waitFor(async () => (await received()).some((message) => message.method === "tools/call"));
      controller.abort(new Error("caller gave up"));
      await expect(call).rejects.toThrow(/cancelled/i);
      await waitFor(async () => (await received()).some((message) => message.method === "notifications/cancelled"));
      const messages = await received();
      const request = messages.find((message) => message.method === "tools/call")!;
      const cancelled = messages.find((message) => message.method === "notifications/cancelled")!;
      expect((cancelled.params as JsonObject).requestId).toBe(request.id);
    } finally {
      client.close();
    }
  });

  it("stdio: a signal that is already aborted sends nothing and rejects", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-mcp-cancel-pre-"));
    const serverPath = path.join(root, "server.mjs");
    const logPath = path.join(root, "received.jsonl");
    await writeFile(logPath, "", "utf8");
    await writeFile(serverPath, slowServerSource(logPath), "utf8");
    const client = new McpStdioClient({ command: process.execPath, args: [serverPath], requestTimeoutMs: 10_000 });
    try {
      await expect(client.callTool("slow", {}, { signal: AbortSignal.abort() })).rejects.toThrow(/cancelled/i);
      expect(await readFile(logPath, "utf8")).not.toContain("tools/call");
    } finally {
      client.close();
    }
  });

  it("HTTP: an aborted callTool rejects and posts notifications/cancelled for that request", async () => {
    const posted: Array<{ method: string; id?: number; params?: JsonObject }> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { method: string; id?: number; params?: JsonObject };
      posted.push(body);
      if (body.method.startsWith("notifications/")) return new Response(null, { status: 202 });
      if (body.method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "m", version: "1" } } });
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }) as unknown as typeof fetch;
    const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, requestTimeoutMs: 10_000 });
    const controller = new AbortController();
    const call = client.callTool("slow", {}, { signal: controller.signal });
    await waitFor(async () => posted.some((body) => body.method === "tools/call"));
    controller.abort();
    await expect(call).rejects.toThrow(/cancelled/i);
    await waitFor(async () => posted.some((body) => body.method === "notifications/cancelled"));
    const request = posted.find((body) => body.method === "tools/call")!;
    const cancelled = posted.find((body) => body.method === "notifications/cancelled")!;
    expect(cancelled.params?.requestId).toBe(request.id);
  });

  it("an imported MCP tool passes the call's signal to callTool, so a tool timeout cancels the request", async () => {
    let seenSignal: AbortSignal | undefined;
    const client: McpClient = {
      listTools: async () => [{ name: "slow", inputSchema: { type: "object", properties: {} } }],
      callTool: (_name, _args, options) => {
        seenSignal = options?.signal;
        return new Promise(() => undefined);
      }
    };
    const [tool] = await importMcpTools(client);
    const registry = new ToolRegistry({ toolTimeoutMs: 20 }).register(tool!);
    const result = await registry.execute(tool!.name, {}, {} as unknown as ToolExecutionContext);
    expect(result).toMatchObject({ ok: false, error: `Tool ${tool!.name} timed out after 20 ms.` });
    expect(seenSignal?.aborted).toBe(true);
  });
});
