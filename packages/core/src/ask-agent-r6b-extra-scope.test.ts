import { expect, it, vi } from "vitest";
import { withAskAgentHandleScope } from "./ask-agent-handle-scope.js";
import { createAskAgentTools } from "./ask-agent.js";
import type { ToolExecutionContext } from "./types.js";

it("refuses a handle send without server authority before dispatching", async () => {
  const peer = { id: "desk", name: "Travel Desk" };
  const run = vi.fn(() => ({ status: "done", answer: "Fixture" }) as const);
  const [send] = createAskAgentTools({ directory: { resolve: () => [peer], run } });
  const context = {
    agent: { id: "caller", name: "Caller" }, sessionId: "fixture-session", runId: "fixture-parent", traceId: "fixture-parent-trace"
  } as ToolExecutionContext;
  const ask = { agent: peer.id, request: "Fixture question" };

  await withAskAgentHandleScope(() => undefined, async () => {
    const refused = await send!.execute({ ...ask, wait: "handle" }, context);
    expect(refused).toMatchObject({ status: "refused", code: "ask_invalid_request", message: expect.stringContaining("cannot keep an ask handle") });
    expect(run).not.toHaveBeenCalled();
    expect(await send!.execute({ ...ask, wait: "answer" }, context)).toMatchObject({ status: "done", answer: "Fixture", asks: { sent: 1 } });
    expect(run).toHaveBeenCalledOnce();
  });
});
