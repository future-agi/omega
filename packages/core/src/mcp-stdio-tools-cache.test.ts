import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importMcpTools, McpStdioClient } from "./mcp.js";

// Each child reports its PID and advances the tool name on every wire-level tools/list.
const SERVER = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let lists = 0, failNext = false;
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: {
    protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fixture", version: "1" }
  } });
  if (m.method === "tools/list") {
    lists++;
    if (failNext) {
      failNext = false;
      return send({ id: m.id, error: { code: -32603, message: "discovery failed" } });
    }
    return send({ id: m.id, result: { tools: [
      { name: "tool_" + lists, description: "pid " + process.pid, inputSchema: { type: "object" } }
    ] } });
  }
  if (m.method === "tools/call") {
    if (m.params.name === "request") send({ id: "server-request", method: "notifications/tools/list_changed" });
    if (m.params.name === "notify") send({ method: "notifications/tools/list_changed" });
    if (m.params.name === "fail_next") failNext = true;
    // The preceding message is on stdout before the reply. Awaiting the call needs no timer.
    send({ id: m.id, result: { content: [] } });
  }
});`;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-tools-cache-"));
  await writeFile(path.join(dir, "server.cjs"), SERVER, "utf8");
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function withClient(cacheToolsList: boolean | undefined, run: (client: McpStdioClient) => Promise<void>) {
  const client = new McpStdioClient({
    command: process.execPath, args: [path.join(dir, "server.cjs")], requestTimeoutMs: 2_000,
    ...(cacheToolsList === undefined ? {} : { cacheToolsList })
  });
  try { await run(client); } finally { await client.close(); }
}

async function discover(client: McpStdioClient) {
  return (await importMcpTools(client)).map((tool) => tool.name);
}

describe("McpStdioClient tool-list cache", () => {
  it("reuses discovery only when cacheToolsList is true", async () => {
    for (const option of [undefined, false, true]) {
      await withClient(option, async (client) => {
        expect(await discover(client)).toEqual(["mcp_tool_1"]);
        expect(await discover(client)).toEqual([option ? "mcp_tool_1" : "mcp_tool_2"]);
      });
    }
  });

  it("refreshes on explicit invalidation and caches the replacement", async () => {
    await withClient(true, async (client) => {
      expect(await discover(client)).toEqual(["mcp_tool_1"]);
      client.invalidateToolsList();
      expect(await discover(client)).toEqual(["mcp_tool_2"]);
      expect(await discover(client)).toEqual(["mcp_tool_2"]);
    });
  });

  it("refreshes on a list_changed notification but not a request with the same method", async () => {
    await withClient(true, async (client) => {
      expect(await discover(client)).toEqual(["mcp_tool_1"]);
      await client.callTool("request", {});
      expect(await discover(client)).toEqual(["mcp_tool_1"]);
      await client.callTool("notify", {});
      expect(await discover(client)).toEqual(["mcp_tool_2"]);
      expect(await discover(client)).toEqual(["mcp_tool_2"]);
    });
  });

  it("starts discovery afresh after close and caches only the new child's list", async () => {
    await withClient(true, async (client) => {
      const oldTools = await client.listTools();
      await client.close();
      const newTools = await client.listTools();
      expect(newTools.map((tool) => tool.name)).toEqual(["tool_1"]);
      expect(newTools[0]!.description).not.toEqual(oldTools[0]!.description);
      expect(await client.listTools()).toEqual(newTools);
    });
  });

  it("retries a failed discovery and caches the subsequent success", async () => {
    await withClient(true, async (client) => {
      await client.callTool("fail_next", {});
      await expect(discover(client)).rejects.toThrow("discovery failed");
      expect(await discover(client)).toEqual(["mcp_tool_2"]);
      expect(await discover(client)).toEqual(["mcp_tool_2"]);
    });
  });
});
