import { afterEach, describe, expect, it } from "vitest";
import { McpHttpClient, createMcpToolServer, defineTool, serveMcpHttp, type McpHttpServer } from "./index.js";

/**
 * How a call in flight over Streamable HTTP stops: a client that drops the connection cancels it (what
 * Omega's `McpHttpClient` does when its call is aborted), while a `notifications/cancelled` POST is
 * accepted with 202 and does not stop it, because the server keeps no session to tell clients' request
 * ids apart. The docs page states both; these tests keep them true.
 */

const servers: McpHttpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A tool that finishes after `ms` unless its signal aborts first. */
function slowTool(ms: number) {
  const state = { started: false, aborted: false, finished: false };
  const tool = defineTool({
    name: "slow",
    description: "Waits, then answers.",
    inputSchema: { type: "object", properties: {} },
    execute: (_input, context) =>
      new Promise<string>((resolve) => {
        state.started = true;
        const timer = setTimeout(() => {
          state.finished = true;
          resolve("finished");
        }, ms);
        context.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          state.aborted = true;
          resolve("aborted");
        }, { once: true });
      })
  });
  return { tool, state };
}

async function until(read: () => boolean): Promise<void> {
  for (let waited = 0; waited < 5_000; waited += 5) {
    if (read()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

describe("serveMcpHttp cancellation", () => {
  it("aborts the call when the client drops the connection, as McpHttpClient does on cancel", async () => {
    const { tool, state } = slowTool(5_000);
    const server = await serveMcpHttp(createMcpToolServer({ tools: [tool] }));
    servers.push(server);
    const client = new McpHttpClient({ url: server.url, requestTimeoutMs: 10_000 });
    const cancel = new AbortController();

    const call = client.callTool("slow", {}, { signal: cancel.signal });
    await until(() => state.started);
    cancel.abort();
    await expect(call).rejects.toThrow("MCP request was cancelled: tools/call");
    await until(() => state.aborted);
    expect(state.finished).toBe(false);
  });

  it("accepts notifications/cancelled with 202 but lets the call finish while its connection is open", async () => {
    const { tool, state } = slowTool(150);
    const server = await serveMcpHttp(createMcpToolServer({ tools: [tool] }));
    servers.push(server);
    const post = (message: object) =>
      fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(message) });

    const call = post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "slow", arguments: {} } });
    await until(() => state.started);
    const cancelled = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "user stopped" } });
    expect([cancelled.status, await cancelled.text()]).toEqual([202, ""]);

    const response = await call;
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: "finished" }], isError: false }
    });
    expect(state).toEqual({ started: true, aborted: false, finished: true });
  });
});
