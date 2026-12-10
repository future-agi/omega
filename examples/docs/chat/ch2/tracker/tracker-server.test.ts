// The tracker MCP server the MCP page adds: in process, and as the stdio process `node tracker-server.ts`
// that `omega mcp add` and the plugin start.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main, SEED } from "./tracker-server.ts";

const SERVER = fileURLToPath(new URL("./tracker-server.ts", import.meta.url));

test("the server lists four tools and filters open issues by label", async () => {
  const { tools, blockers } = await main();
  assert.deepEqual(tools, ["list_issues", "get_issue", "comment_on_issue", "close_issue"]);
  assert.deepEqual(
    JSON.parse(blockers!.content[0]!.text).map((issue: { id: string }) => issue.id),
    ["ISS-101", "ISS-103"]
  );
});

test("over stdio: initialize, then a comment lands in TRACKER_FILE", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-tracker-"));
  try {
    const file = join(dir, "tracker.json");
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "comment_on_issue", arguments: { id: "ISS-101", text: "seen" } } }
    ];
    const run = spawnSync(process.execPath, [SERVER], {
      input: lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
      env: { PATH: process.env["PATH"] ?? "", TRACKER_FILE: file },
      encoding: "utf8"
    });
    const replies = run.stdout.trim().split("\n").map((line) => JSON.parse(line) as { result: Record<string, unknown> });
    assert.equal((replies[0]!.result["serverInfo"] as { name: string }).name, "docs-tracker");
    assert.deepEqual(replies[1]!.result["content"], [{ type: "text", text: "commented on ISS-101" }]);
    const saved = JSON.parse(readFileSync(file, "utf8")) as typeof SEED;
    assert.deepEqual(saved.find((issue) => issue.id === "ISS-101")!.comments, ["seen"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
