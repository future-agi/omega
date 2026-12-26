import { describe, expect, it } from "vitest";
import { FleetClient } from "./index.js";

/** A row as a Console server sends it: what is asked for is in `approval`, its tool call in `approval.review`. */
const CONSOLE_ROW = {
  approval: {
    id: "appr_1",
    conversationId: "conv_1",
    title: 'Approve command: open_app {"app":"terminal"}',
    risk: "high",
    requestedAt: "2026-12-26T02:43:53.341Z",
    proposedAction: { kind: "command", summary: 'open_app {"app":"terminal"}' },
    review: {
      kind: "tool_call",
      tool: "open_app",
      arguments: { app: "terminal" },
      boundToAction: true,
    },
  },
  conversationId: "conv_1",
  taskId: "task_1",
  agentId: "agent_1",
  stepIndex: 1,
  requestedAt: "2026-12-26T02:43:53.341Z",
  runId: "conv_1",
  status: "waiting_approval",
};
const STUDIO_ROW = {
  id: "ap_42",
  runId: "run_1",
  status: "pending",
  tool: "refund",
  arguments: { amount: 5 },
};

function client(rows: readonly unknown[]): FleetClient {
  const answer = async (): Promise<Response> => Response.json({ approvals: rows });
  return new FleetClient({
    url: "http://127.0.0.1:1",
    apiKey: "k",
    mode: "workspace",
    fetch: answer as typeof fetch,
  });
}

describe("FleetClient.approvals", () => {
  it("reads the id, the title and the tool call of a Console server's row", async () => {
    const [first] = await client([CONSOLE_ROW]).approvals({ conversationId: "conv_1" });
    expect(first).toMatchObject({
      id: "appr_1",
      conversationId: "conv_1",
      agentId: "agent_1",
      status: "waiting_approval",
      tool: "open_app",
      title: CONSOLE_ROW.approval.title,
      arguments: { app: "terminal" },
      requestedAt: "2026-12-26T02:43:53.341Z",
    });
    expect(first?.raw).toEqual(CONSOLE_ROW);
  });

  it("reads the decision and the reason of a decided one from the row itself", async () => {
    const decided = {
      ...CONSOLE_ROW,
      status: "denied",
      decision: "deny",
      reason: "not today",
      decidedAt: "2026-12-26T02:44:00.000Z",
    };
    const [first] = await client([decided]).approvals({ state: "decided" });
    expect(first).toMatchObject({
      id: "appr_1",
      status: "denied",
      reason: "not today",
      decidedAt: "2026-12-26T02:44:00.000Z",
    });
  });

  it("reads the flat row of a Studio server as before", async () => {
    const [first] = await client([STUDIO_ROW]).approvals();
    expect(first).toEqual({ ...STUDIO_ROW, raw: STUDIO_ROW });
  });
});
