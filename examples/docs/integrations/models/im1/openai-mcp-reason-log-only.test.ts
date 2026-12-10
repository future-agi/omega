// The log-only deny reason of the OpenAI page's MCP section: the reason is listed with the denial, and the approval
// response the model gets carries none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, StructuredResponsesProvider } from "@omega/core";
import { approveTool } from "./openai-mcp-reason-log-only.ts";

test("openai mcp: a denial with shareReasonWithModel false is listed with its reason and sent without it", async () => {
  const bodies: Record<string, unknown>[] = [];
  const denials: unknown[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai:gpt-5.4",
    model: "gpt-5.4",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-example",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const output = bodies.length === 1
        ? [{ type: "mcp_approval_request", id: "mcpr_1", server_label: "billing", name: "refund", arguments: "{\"order\":\"A-1\"}" }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "I cannot issue refunds here." }] }];
      return Response.json({ id: `r${bodies.length}`, model: "gpt-5.4", status: "completed", output });
    },
    mcpServers: [{ label: "billing", url: "https://mcp.example.com/sse", requireApproval: "always" }]
  });
  const result = await runAgent(
    { name: "Support", instructions: "Answer in one sentence.", model: provider.id, tools: [] },
    "Refund order A-1.",
    {
      providers: [provider],
      streaming: "off",
      approveTool,
      run: { onModelResponse: (response) => { denials.push(...((response.metadata?.mcpApprovalDenials as unknown[] | undefined) ?? [])); } }
    }
  );
  const input = bodies[1]!.input as Record<string, unknown>[];
  assert.deepEqual(input.filter((item) => item.type === "mcp_approval_response"), [{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false }]);
  assert.deepEqual(denials, [{ server: "billing", tool: "refund", reason: "billing tools are off limits for this agent" }]);
  assert.equal(result.content, "I cannot issue refunds here.");
});
