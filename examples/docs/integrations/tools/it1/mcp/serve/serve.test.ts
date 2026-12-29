// Serving Omega tools to MCP clients, as the MCP page shows it: over HTTP with the governance rules,
// with a server-side approveTool, over stdio as a process a client starts, an agent as one tool, and
// `omega mcp serve` started the way client-config.json tells a desktop client to.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { McpStdioClient, createMcpToolServer, serveMcpHttp } from "@omega/core";
import { main as agentCli, SPEC } from "./agent-cli.ts";
import { main as agentTool } from "./agent-tool.ts";
import { main as approve } from "./approve.ts";
import { main as orders } from "./orders.ts";

const logged = (log: { mock: { calls: Array<{ arguments: unknown[] }> } }) => log.mock.calls.map((call) => call.arguments[0]);

test("the safe tool is served; bad input and the tool that needs approval come back as tool errors", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await orders();
  assert.deepEqual(logged(log), [
    "served: lookup_order",
    "withheld: refund_order (Tool is marked destructive and requires approval.)",
    "listed: lookup_order",
    'lookup_order -> {"orderId":"A-1001","status":"shipped"}',
    "invalid -> isError true: Invalid input for lookup_order: input.orderId is required; input.order is not an allowed property. Expected fields are orderId. Required is orderId. Fix the arguments and call the tool again.",
    "refund_order -> isError true: Tool refund_order needs approval (Tool is marked destructive and requires approval.), and an MCP client cannot answer Omega's approval prompt, so this server does not run it. The server can pass approveTool to decide such calls."
  ]);
  assert.deepEqual(result.listed[0]!.inputSchema, {
    type: "object",
    properties: { orderId: { type: "string" } },
    required: ["orderId"],
    additionalProperties: false
  });
  assert.deepEqual(result.listed[0]!.annotations, { readOnlyHint: true });
  assert.deepEqual(result.found.structuredContent, { orderId: "A-1001", status: "shipped" });
});

test("with approveTool the tool is served, and each call runs only when the handler approves it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await approve();
  assert.deepEqual(logged(log), [
    "served: lookup_order, refund_order",
    'approval asked: refund_order {"orderId":"TEST-7"}',
    'refund TEST-7 -> isError false: {"orderId":"TEST-7","refunded":true}',
    'approval asked: refund_order {"orderId":"A-1001"}',
    "refund A-1001 -> isError true: Tool approval was refused: Only TEST- orders are refunded without a person."
  ]);
});

test("stdio-server.ts is a process an MCP client starts and talks to over standard streams", async () => {
  const server = fileURLToPath(new URL("./stdio-server.ts", import.meta.url));
  const stderr: string[] = [];
  const client = new McpStdioClient({
    command: process.execPath,
    args: ["--import", "tsx", server],
    requestTimeoutMs: 60_000,
    stderr: (chunk) => stderr.push(chunk)
  });
  try {
    assert.deepEqual((await client.listTools()).map((entry) => entry.name), ["lookup_order"]);
    const result = await client.callTool("lookup_order", { orderId: "B-2" });
    assert.deepEqual(result.structuredContent, { orderId: "B-2", status: "shipped" });
    assert.match(stderr.join(""), /orders MCP server ready on stdio/);
  } finally {
    await client.close();
  }
});

test("mcpAgentTool serves an agent as one tool that takes { input }", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { answer } = await agentTool();
  assert.deepEqual(logged(log), [
    "listed: lookup_order, ask_support",
    'ask_support schema: {"type":"object","properties":{"input":{"type":"string","description":"The message for the agent."}},"required":["input"],"additionalProperties":false}',
    "ask_support -> Echo: Where is order A-1001?"
  ]);
  assert.equal(answer.isError, false);
});

test("omega mcp serve, started as client-config.json says, serves the spec as ask_<id>", async (t) => {
  const config = JSON.parse(await readFile(new URL("./client-config.json", import.meta.url), "utf8")) as {
    mcpServers: { support: { command: string; args: string[] } };
  };
  assert.equal(config.mcpServers.support.command, "omega");
  assert.deepEqual(config.mcpServers.support.args.slice(0, 3), ["mcp", "serve", "--spec"]);
  assert.equal(JSON.parse(await readFile(SPEC, "utf8")).id, "support");

  const log = t.mock.method(console, "log", () => {});
  await agentCli();
  assert.deepEqual(logged(log), [
    "tools: ask_support (Answers questions about orders.)",
    "answer: Echo: Where is order A-1001?"
  ]);
});

test("serveMcpHttp refuses a host beyond loopback without authToken, and an empty authToken anywhere", async () => {
  const server = createMcpToolServer({ tools: [] });
  await assert.rejects(serveMcpHttp(server, { host: "0.0.0.0" }), {
    message: "serveMcpHttp: host 0.0.0.0 is reachable from other machines; pass authToken (a secret held in an environment variable; omega mcp serve --http takes it as --auth-token-env <VAR>)."
  });
  // An empty token would match a request that sends no Authorization header at all.
  await assert.rejects(serveMcpHttp(server, { authToken: "" }), {
    name: "TypeError",
    message: "serveMcpHttp: authToken is empty; pass a non-empty token, or leave authToken out to serve loopback without one."
  });
});
