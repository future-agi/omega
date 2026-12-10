// Bridge plans: trust and target change each tool's risk, review status, transport and the
// reasons a reviewer is given. Nothing is registered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bridge-plan.ts";

test("the plan for each case: trust lowers the read-only tools' risk; a frontend target adds a reason", async (t) => {
  // The notes server sets no openWorldHint, so every tool is open-world (the MCP default) and needs review.
  const log = t.mock.method(console, "log", () => {});
  const [untrusted, trusted, frontend] = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "trusted=false target=server: 3 tools, 3 need approval, 3 need review",
    "  notes_add_note   high review_then_register",
    "  notes_list_notes high review_then_register",
    "  notes_server_env high review_then_register",
    "trusted=true target=server: 3 tools, 1 need approval, 3 need review",
    "  notes_add_note   high review_then_register",
    "  notes_list_notes low  review_then_register",
    "  notes_server_env low  review_then_register",
    "trusted=true target=frontend: 3 tools, 1 need approval, 3 need review",
    "  notes_add_note   high review_then_register",
    "  notes_list_notes low  review_then_register",
    "  notes_server_env low  review_then_register"
  ]);
  assert.deepEqual(trusted!.tools[1]!.review.reasons, ["Tool may touch open-world or remote state."]);
  assert.deepEqual(untrusted!.tools[1]!.review.reasons, [
    "Server annotations are untrusted until the connector source is reviewed.",
    "Tool risk high requires approval-gated execution.",
    "Tool may touch open-world or remote state."
  ]);
  assert.deepEqual(frontend!.tools[0]!.review.reasons, [
    "Tool risk high requires approval-gated execution.",
    "Tool may touch open-world or remote state.",
    "Frontend or hybrid bridges must surface the same permission prompt before execution."
  ]);
  assert.equal(trusted!.tools[0]!.bridge.transport, "server_mcp_client");
  assert.equal(frontend!.tools[0]!.bridge.transport, "frontend_tool_bridge");
  assert.equal(frontend!.summary.frontendBridgeTools, 3);
  assert.deepEqual(trusted!.tools[2]!.permissions.map((permission) => permission.id), [
    "mcp.server_env.invoke",
    "mcp.server_env.terminal"
  ], "permissions are inferred from the tool's argument names and description");
});
