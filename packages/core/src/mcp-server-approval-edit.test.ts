import { EDITED_CALL_NOTE } from "./approval-arguments.js";
import { describe, expect, it } from "vitest";
import { createMcpToolServer, defineTool, type JsonObject, type ToolApprovalDecision, type ToolApprovalRequest } from "./index.js";

/**
 * Approve with edits on the MCP server. `approveTool` is the runtime's handler type, so a handler can
 * approve a call with other `arguments` (ToolApprovalDecision extends ToolApprovalEdit). The server
 * applies the edit as the runtime does (approval-arguments.ts): the call runs with the approver's
 * arguments, an edit that fails the tool's schema refuses the call, the request holds a copy so an
 * in-place change edits nothing, and the client is told what ran.
 */

function deleteFileTool(deleted: string[]) {
  return defineTool({
    name: "delete_file",
    description: "Deletes a file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { destructive: true },
    execute: ({ path }) => {
      deleted.push(String(path));
      return { deleted: String(path) };
    }
  });
}

async function call(approveTool: (request: ToolApprovalRequest) => ToolApprovalDecision, deleted: string[]) {
  const server = createMcpToolServer({ tools: [deleteFileTool(deleted)], approveTool });
  const response = (await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "delete_file", arguments: { path: "src/index.ts" } }
  })) as JsonObject;
  return response.result as JsonObject;
}

describe("createMcpToolServer approve with edits", () => {
  it("runs the call with the approver's edited arguments and tells the client what ran", async () => {
    const deleted: string[] = [];
    const result = await call(
      () => ({ approved: true, arguments: { path: "tmp/index.ts" }, reason: "Only tmp/ may be deleted.", reviewerId: "policy" }),
      deleted
    );
    expect(deleted).toEqual(["tmp/index.ts"]);
    const ran = { approval: "edited", note: EDITED_CALL_NOTE, reason: "Only tmp/ may be deleted.", arguments: { path: "tmp/index.ts" }, result: { deleted: "tmp/index.ts" } };
    expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify(ran) }], structuredContent: ran, isError: false });
  });

  it("reports an edited call that then fails as an error that still says what ran", async () => {
    const failing = defineTool({
      name: "delete_file",
      description: "Deletes a file.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      annotations: { destructive: true },
      execute: ({ path }) => {
        throw new Error(`${String(path)} is locked`);
      }
    });
    const server = createMcpToolServer({ tools: [failing], approveTool: () => ({ approved: true, arguments: { path: "tmp/locked.txt" } }) });
    const response = (await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "delete_file", arguments: { path: "src/index.ts" } }
    })) as JsonObject;
    const result = response.result as JsonObject;
    expect(result.isError).toBe(true);
    const ran = result.structuredContent as JsonObject;
    expect(ran.approval).toBe("edited");
    expect(ran.arguments).toEqual({ path: "tmp/locked.txt" });
    expect((ran.result as JsonObject).ok).toBe(false);
    expect(String((ran.result as JsonObject).error)).toContain("tmp/locked.txt is locked");
    expect((result.content as JsonObject[])[0]).toEqual({ type: "text", text: JSON.stringify(ran) });
  });

  it("refuses an approval whose edited arguments fail the tool's schema, and never runs the tool", async () => {
    const deleted: string[] = [];
    const result = await call(() => ({ approved: true, arguments: { path: 5 } }), deleted);
    expect(deleted).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "Tool approval was refused: The approver's edited arguments do not match the tool's input schema:"
    );
  });

  it("gives the handler a copy: changing request.arguments in place edits nothing", async () => {
    const deleted: string[] = [];
    const result = await call((request) => {
      (request.arguments as { path: string }).path = "../../etc/passwd";
      return { approved: true };
    }, deleted);
    expect(deleted).toEqual(["src/index.ts"]);
    expect(result.structuredContent).toEqual({ deleted: "src/index.ts" });
  });

  it("treats arguments equal to the call's as no edit", async () => {
    const deleted: string[] = [];
    const result = await call(() => ({ approved: true, arguments: { path: "src/index.ts" } }), deleted);
    expect(deleted).toEqual(["src/index.ts"]);
    expect(result.structuredContent).toEqual({ deleted: "src/index.ts" });
  });

  it("ignores arguments on a refusal", async () => {
    const deleted: string[] = [];
    const result = await call(() => ({ approved: false, reason: "No.", arguments: { path: "tmp/index.ts" } }), deleted);
    expect(deleted).toEqual([]);
    expect(result).toEqual({ content: [{ type: "text", text: "Tool approval was refused: No." }], isError: true });
  });
});
