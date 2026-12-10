// serve ask_agent: while a chat turn works, `GET /studio/v1/threads/{id}/chat` lists each tool call as it finishes: an
// ask whose wait ended shows with its name, its arguments and its outcome (timed_out, open for collect) while the run
// is still running, before the reply. Deterministic: functionModel scripted per agent id, in-process Studio serve.
import { afterEach, describe, expect, it } from "vitest";
import type { StudioChatAgentMessage, StudioChatToolCall } from "@omega/studio-protocol";
import { askCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("serve ask_agent: the chat poll shows each tool call while the turn works", () => {
  it("serve ask_agent: an ask that timed out shows in the chat poll as timed_out and open, with its arguments, while the run runs", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const s = await serveAsk({
      peers: [{ id: "slowpoke", slowMs: 400 }],
      askAgents: { timeoutMs: 100, maxPerRun: 2 },
      script: {
        concierge: async (request) => {
          if (toolTurns(request).length === 0) return askCall({ agent: "slowpoke", request: "Take your time." }, "a1");
          await held; // the turn keeps working until the test has polled
          return "all asked";
        },
        slowpoke: "Finally."
      }
    });
    cleanups.push(async () => { release(); await s.close(); });
    const thread = await s.client.createThread({ entryId: "concierge" });
    const run = await s.client.sendChatMessage(thread.id, { message: "Do the rounds." }, { background: true });

    let seen: { message: StudioChatAgentMessage; call: StudioChatToolCall; active: string | null } | undefined;
    for (let poll = 0; poll < 80 && seen === undefined; poll += 1) {
      const view = await s.client.chat(thread.id);
      const message = view.transcript.find((item): item is StudioChatAgentMessage => item.role === "agent" && item.runId === run.id);
      const call = message?.toolCalls.find((item) => item.id === "a1" && item.ok !== null);
      if (message !== undefined && call !== undefined) seen = { message, call, active: view.activeRunId };
      else await sleep(50);
    }
    expect(seen, "the ask call appeared on the chat poll").toBeDefined();
    expect(seen!.message.status).toBe("running");
    expect(seen!.active).toBe(run.id);
    expect(seen!.call).toMatchObject({ id: "a1", name: "ask_agent", arguments: { agent: "slowpoke", request: "Take your time." }, ok: true });
    expect(seen!.call.ask).toMatchObject({ status: "timed_out", code: "ask_timeout", agentId: "slowpoke", open: true, sent: 1, limit: 2 });

    release();
  });
});

it("run GET carries the policy refusal summary and contact while the asking turn is live", async () => {
  const sawRefusal = Promise.withResolvers<ReturnType<typeof parsed>>();
  const reply = Promise.withResolvers<void>();
  const s = await serveAsk({
    conciergeName: "Trip Planner",
    peers: [
      { id: "travel-desk", name: "Travel Desk" },
      { id: "payroll", name: "Payroll", askPolicy: { from: ["finance-lead"], contact: "Dana Okafor (Finance)" } }
    ],
    askAgents: { timeoutMs: 2_000, maxPerRun: 2 },
    script: {
      concierge: async (request) => {
        const turns = toolTurns(request);
        if (turns.length === 0) return askCall({ agent: "travel-desk", request: "Can I change my flight?" }, "ask-1");
        if (turns.length === 1) return askCall({ agent: "payroll", request: "Can you check my reimbursement?" }, "ask-2");
        sawRefusal.resolve(parsed(turns[1]));
        await reply.promise;
        return "Relayed.";
      },
      "travel-desk": () => "Yes, you can change your flight."
    }
  });
  let runId: string | undefined;
  cleanups.push(async () => {
    reply.resolve();
    try { if (runId !== undefined) await s.client.join(runId); }
    finally { await s.close(); }
  });
  const thread = await s.client.createThread({ entryId: "concierge" });
  const run = await s.client.sendChatMessage(thread.id, { message: "Check my trip and reimbursement." }, { background: true });
  runId = run.id;
  const policyMessage = expect.stringContaining("Dana Okafor (Finance) manages who can ask Payroll and can add Trip Planner.");
  expect(await sawRefusal.promise).toMatchObject({ status: "refused", code: "ask_refused_by_target", message: policyMessage });
  expect(s.requestsOf("payroll")).toHaveLength(0);

  const chat = await s.client.chat(thread.id);
  expect(chat.activeRunId).toBe(run.id);
  const message = chat.transcript.find((item): item is StudioChatAgentMessage => item.role === "agent" && item.runId === run.id);
  expect(message?.toolCalls.find(({ id }) => id === "ask-2")?.ask).toMatchObject({ status: "refused", code: "ask_refused_by_target" });

  const live = await s.client.getRun(run.id);
  expect(live.status).toBe("running");
  expect(live).toHaveProperty("askCalls", expect.arrayContaining([expect.objectContaining({
    callId: "ask-2", toolName: "ask_agent",
    ask: expect.objectContaining({ status: "refused", code: "ask_refused_by_target" }),
    result: expect.objectContaining({
      message: policyMessage,
      refusalSummary: "Not sent · Payroll's settings don't allow Trip Planner to ask. Contact Dana Okafor (Finance) to request access."
    })
  })]));
});
