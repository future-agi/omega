// The tools-and-mcp page quotes these messages as a reader's terminal shows them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "./what-you-see.ts";

const PAGE = readFileSync(fileURLToPath(new URL("../../../../../../docs/public-docs/help/troubleshooting/tools-and-mcp.md", import.meta.url)), "utf8");

test("registration errors: a tool with parameters and no inputSchema, a name registered twice", async () => {
  assert.equal(await main("no-input-schema"), "Error: Tool get_order has no inputSchema (did you mean inputSchema instead of parameters?)");
  assert.equal(await main("duplicate"), "Error: Tool already registered: get_order");
});

test("failed calls: each message the call's result carries", async () => {
  assert.equal(
    await main("failed-calls"),
    [
      "get_order ok=false error=Invalid input for get_order: input.orderId must be a string. Fix the arguments and call the tool again.",
      "lookup_order ok=false error=tool 'lookup_order' is not permitted for agent 'order-desk' (not in its runtime tool allowlist).",
      "refund_order ok=false error=Tool approval is required, but no approval handler is configured."
    ].join("\n")
  );
});

test("one tool's line of the failed-calls run", async () => {
  assert.equal(
    await main("failed-calls:refund_order"),
    "refund_order ok=false error=Tool approval is required, but no approval handler is configured."
  );
});

test("MCP: an id in neither list, a server that exits, a server that never answers", async () => {
  assert.match(
    await main("mcp-not-allowed"),
    /^McpServerNotAllowedError: MCP server "scratchpad" is not allowed: it is not in the curated catalog or the caller allowlist\. Allowed ids: filesystem, /
  );
  assert.equal(await main("mcp-exited"), "Error: MCP stdio server exited with code 1 signal null.");
  assert.equal(await main("mcp-timeout"), "Error: MCP request timed out: initialize");
});

test("the page quotes the not-allowed message as the run prints it, so a catalog change cannot leave it stale", async () => {
  const quoted = /<!-- output-of: [^\n]*\/what-you-see\.ts mcp-not-allowed -->\n```text\n([^\n]*)\n```/.exec(PAGE)?.[1];
  assert.equal(quoted, await main("mcp-not-allowed"));
});

test("a draft governed tool can never be admitted or granted", async () => {
  assert.equal(
    await main("draft-tool"),
    'HarnessSdkError (tool_not_admitted): Tool "doubler" is a draft (no probes); it can never be admitted.\n' +
      'HarnessSdkError (tool_not_admitted): Tool "doubler" is not admitted; a draft/unadmitted tool can never enter a managed spec\'s grants.'
  );
});
