import { describe, expect, it } from "vitest";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import * as runs from "./runs.js";
import { runDueOmegaDurableTaskSchedules, type OmegaDurableTaskSchedule } from "./durable-task.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec } from "./types.js";

// The due-task scheduler queues a new durable run for an epoch whose runs all failed, up to its `maxAttempts` (3 by
// default). That is a run-level retry by another name: the new run sends the original request again. When the failed
// run's runtime can settle remote effects (here a remote MCP transfer that ran before a later approval round got a
// 429), the new run would approve and run the transfer a second time, so the epoch must count as taken.

const agent: AgentSpec = { id: "remote-effects", name: "Remote effects", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const sse = (events: readonly string[]): Response => new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** A Responses provider with a remote MCP server: approval 1 runs the transfer, the round carrying approval 2 gets one 429. */
function remoteMcpProvider(state: { remoteExecutions: number; failures: number }): StructuredResponsesProvider {
  const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "bank", name: "transfer", arguments: "{\"usd\":100}" });
  const completed = (output: Record<string, unknown>[]) =>
    ({ id: "resp_x", object: "response", model: "script", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } });
  const respond = (output: Record<string, unknown>[], stream: boolean): Response => {
    if (!stream) return Response.json(completed(output));
    return sse([
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_x", object: "response", model: "script", status: "in_progress", output: [] } })}\n\n`,
      ...output.map((item, index) => `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: index, item })}\n\n`),
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed(output) })}\n\n`,
      "data: [DONE]\n\n"
    ]);
  };
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: unknown[]; stream?: boolean };
    const stream = body.stream === true;
    const input = Array.isArray(body.input) ? body.input : [];
    const approvals = input.filter((item) => (item as { type?: string }).type === "mcp_approval_response" &&
      (item as { approve?: boolean }).approve === true).length;
    if (approvals === 0) return respond([ask("mcpr_a")], stream);
    if (approvals === 1) {
      state.remoteExecutions += 1;
      return respond([
        { type: "mcp_call", id: "mcp_1", server_label: "bank", name: "transfer", arguments: "{\"usd\":100}", output: "ok", status: "completed" },
        ask("mcpr_b")
      ], stream);
    }
    if (state.failures < 1) {
      state.failures += 1;
      return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });
    }
    return respond([{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }], stream);
  }) as typeof globalThis.fetch;
  return new StructuredResponsesProvider({
    id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: async () => true
  } as StructuredResponsesOptions);
}

const schedules: OmegaDurableTaskSchedule[] = [{ scheduleId: "nightly", taskId: "pay", cadence: "daily", lastRunAt: "2026-09-01T02:00:00.000Z" }];
const now = "2026-09-02T02:05:00.000Z";

describe("due-task scheduler after a run whose runtime can settle remote effects", () => {
  for (const withRetry of [true, false]) {
    it(`does not queue the failed epoch again, so the approved mcp_call runs once (${withRetry ? "with" : "without"} run-level retry)`, async () => {
      const state = { remoteExecutions: 0, failures: 0 };
      const store = new runs.InMemoryDurableRunStore();
      const runtime = new OmegaRuntime({ trace: new InMemoryTraceSink(), providers: new ProviderRegistry().register(remoteMcpProvider(state)), tools: new ToolRegistry() });
      const controller = new runs.DurableRunController({ store, runtime, ...(withRetry ? { retry: { maxAttempts: 3, backoffMs: 100 } } : {}) });
      const queue = new runs.DurableRunDueTaskScheduler({ controller, resolveRun: () => ({ agent, input: { input: "Transfer $100." } }) });
      const due = await runDueOmegaDurableTaskSchedules({ schedules, queue, now });
      expect(due.counts.queued).toBe(1);
      const first = await controller.dispatchNext();
      expect(first?.status).toBe("failed");
      expect(state.remoteExecutions).toBe(1);
      const again = await runDueOmegaDurableTaskSchedules({ schedules, queue, now });
      expect(again.counts.queued).toBe(0);
      expect(await controller.dispatchNext()).toBeUndefined();
      expect(state.remoteExecutions).toBe(1);
      expect(await store.list()).toHaveLength(1);
    });
  }
});
