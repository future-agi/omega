// The server process gets the minimal set plus the env you pass, and nothing else from this process;
// an imported tool from a server you did not mark trusted is high risk and destructive.
import assert from "node:assert/strict";
import { test } from "node:test";
import { McpStdioClient, importMcpTools } from "@omega/core";
import { ENV_REPORT_SERVER, main as serverSource } from "./mcp-server.ts";
import { main } from "./mcp-env.ts";
import { main as noKey } from "./mcp-env-no-key.ts";

test("the output script: no ambient secret, the passed token, nothing else; high risk", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await noKey();
  assert.equal(result.seen.includes("SUPPORT_DB_PASSWORD"), false);
  assert.equal(result.seen.includes("ORDERS_API_TOKEN"), true);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "server sees SUPPORT_DB_PASSWORD: no",
    "server sees ORDERS_API_TOKEN: yes",
    "server sees any other variable: no",
    "imported tool: risk high, destructive true"
  ]);
  assert.deepEqual(result.approval, {
    mode: "on-risk",
    reason: "Imported MCP tool env_names; server annotations are untrusted by default."
  });
});

test("with trustedServer: true, the server's read-only hint makes the tool low risk", async () => {
  const client = new McpStdioClient({ command: process.execPath, args: ["-e", await serverSource()] });
  try {
    const [trusted] = await importMcpTools(client, { trustedServer: true });
    assert.equal(trusted!.annotations?.risk, "low");
    assert.notEqual(trusted!.annotations?.destructive, true);
  } finally {
    await client.close();
  }
  assert.ok(ENV_REPORT_SERVER.includes("tools/list"));
});

test("main passes an empty token when ORDERS_API_TOKEN is unset", async () => {
  const saved = process.env.ORDERS_API_TOKEN;
  delete process.env.ORDERS_API_TOKEN;
  try {
    const result = await main({ command: process.execPath, args: ["-e", ENV_REPORT_SERVER] });
    assert.equal(result.seen.includes("ORDERS_API_TOKEN"), true);
  } finally {
    if (saved !== undefined) process.env.ORDERS_API_TOKEN = saved;
  }
});
