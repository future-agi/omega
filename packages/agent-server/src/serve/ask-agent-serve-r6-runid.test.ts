import { afterEach, expect, it, vi } from "vitest";
import { getRunTraceTree } from "@omega/studio-protocol";
import { askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function timeoutThenCollect(laterTurn: boolean) {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let askId: string | undefined;
  const s = await serveAsk({
    peers: [{ id: "travel-desk", name: "Travel Desk" }],
    askAgents: { timeoutMs: 25 },
    script: {
      concierge: (request) => {
        const turns = toolTurns(request);
        const collect = request.messages.some(({ role, content }) => role === "user" && content === "Collect the answer.");
        if (!collect && turns.length === 0) return askCall({ agent: "travel-desk", request: "Which train has seats?", wait: "answer" });
        if (askId === undefined) {
          const result = parsed(turns[0]);
          expect(result).toMatchObject({ status: "timed_out", askId: expect.any(String) });
          askId = String(result.askId);
          if (laterTurn) return "The desk is working on it.";
        }
        if (!turns.some((turn) => parsed(turn).status === "done")) {
          release();
          return collectCall(askId);
        }
        return "Take the 07:40 train.";
      },
      "travel-desk": async () => { await pending; return "Seats on the 07:40 train."; }
    }
  });
  cleanups.push(async () => { release(); await s.close(); });
  const thread = await s.client.createThread({ entryId: "concierge" });
  const sender = await s.client.sendChatMessage(thread.id, { message: "Ask about the train." });
  expect(sender.status).toBe("succeeded");
  const collector = laterTurn ? await s.client.sendChatMessage(thread.id, { message: "Collect the answer." }) : sender;
  expect(collector.status).toBe("succeeded");
  const chatCall = async (runId: string, callId: string) => {
    const view = await s.client.chat(thread.id);
    const reply = view.transcript.find((message) => message.role === "agent" && message.runId === runId);
    return reply?.role === "agent" ? reply.toolCalls?.find((call) => call.id === callId) : undefined;
  };
  return { s, sender, collector, chatCall };
}

it.each([false, true])("links the settled sending ask to its retained run in the chat poll (later turn: %s)", async (laterTurn) => {
  const { s, sender, chatCall } = await timeoutThenCollect(laterTurn);
  const trace = await getRunTraceTree(s.client, sender.id);
  const childId = trace.askedRuns?.find(({ askCallId }) => askCallId === "ask-1")?.toRunId;
  expect(childId).toMatch(/^run_/);
  const view = await s.client.getRun(sender.id);
  expect(view.askCalls?.find(({ callId }) => callId === "ask-1")?.ask.runId).toBe(childId);

  const call = await chatCall(sender.id, "ask-1");
  expect(call?.ask).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy: { callId: "collect-1" } });
  expect(call?.ask?.runId).toBe(childId);
  expect(call?.result).not.toHaveProperty("runId", childId);
});

it("does not substitute the collector's run ID when the retained child does not match the sender", async () => {
  const { s, sender, collector, chatCall } = await timeoutThenCollect(true);
  const store = s.devStore.askedRuns!;
  const children = await store.children(sender.id);
  expect(children).toHaveLength(1);
  const original = store.children.bind(store);
  vi.spyOn(store, "children").mockImplementation(async (id) => id === sender.id
    ? children.map((child) => ({ ...child, askedBy: { ...child.askedBy, callId: "different-ask" } }))
    : original(id));

  expect((await chatCall(collector.id, "collect-1"))?.ask?.runId).toBe(children[0]!.id);
  expect((await chatCall(sender.id, "ask-1"))?.ask).toMatchObject({ runId: null, open: false, collectedBy: { callId: "collect-1" } });
});
