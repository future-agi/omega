// Keyless test for cookbook 81. Run: node --test examples/cookbook/81-battle-training-mcp/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  GuardedMcpProxy,
  StreamableHttpMcpClient,
  ToolPolicyDeniedError,
  parseStreamablePayload,
  runBattleTrainingRecipe,
  startMockBattleTrainingServer,
} from "./index.mjs";

test("parseStreamablePayload decodes both JSON and SSE MCP responses", () => {
  const jsonMsg = parseStreamablePayload('{"jsonrpc":"2.0","id":1,"result":{"v":1}}', "application/json");
  assert.equal(jsonMsg.result.v, 1);

  const sseMsg = parseStreamablePayload(
    'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"v":2}}\n\n',
    "text/event-stream",
  );
  assert.equal(sseMsg.result.v, 2);
});

test("GuardedMcpProxy filters tools to read-only allowlist and blocks unapproved writes", async () => {
  const mock = await startMockBattleTrainingServer({ sse: true });
  try {
    const client = new StreamableHttpMcpClient(mock.url);
    await client.initialize();
    const proxy = new GuardedMcpProxy(client);

    const allowed = await proxy.listAllowedTools();
    assert.deepEqual(
      allowed.map((t) => t.name),
      ["battle_list_seasons", "battle_get_leaderboard", "battle_get_bot"],
    );

    await assert.rejects(
      () => proxy.invoke("battle_submit_bot", { version: "v1" }),
      (err) => err instanceof ToolPolicyDeniedError && err.reason === "not_in_allowlist",
    );
  } finally {
    mock.server.close();
  }
});

test("GuardedMcpProxy allows mutating tool only when explicit approver approves", async () => {
  const mock = await startMockBattleTrainingServer({ sse: false });
  try {
    const client = new StreamableHttpMcpClient(mock.url);
    await client.initialize();
    const seen = [];
    const proxy = new GuardedMcpProxy(client, {
      approver: async (toolName) => {
        seen.push(toolName);
        return toolName === "battle_submit_bot";
      },
    });

    const res = await proxy.invoke("battle_submit_bot", { version: "v2" });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.ok, true);
    assert.deepEqual(seen, ["battle_submit_bot"]);
    assert.equal(proxy.auditLog[0].decision, "approved");
  } finally {
    mock.server.close();
  }
});

test("runBattleTrainingRecipe runs end-to-end keyless and CLI exits 0", async () => {
  const summary = await runBattleTrainingRecipe({ live: false });
  assert.equal(summary.mode, "keyless");
  assert.equal(summary.totalTools, 4);
  assert.equal(summary.topBot, "vanguard-bot");
  assert.equal(summary.blockedMutating, true);
  assert.equal(summary.auditEvents, 2);

  const scriptPath = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const proc = spawnSync(process.execPath, [scriptPath], { encoding: "utf8" });
  assert.equal(proc.status, 0, proc.stderr);
  const out = JSON.parse(proc.stdout);
  assert.equal(out.topBot, "vanguard-bot");
});
