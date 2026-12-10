import { expect, it } from "vitest";
import { getRunCalls, getRunTrace, getRunTraceTree } from "@omega/studio-protocol";
import { askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

it.each(["local", "off"] as const)("links an in-flight waiting ask from calls and both traces on the %s lane", async (contentLane) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const s = await serveAsk({ contentLane, peers: [{ id: "desk" }], askAgents: { timeoutMs: 10_000 }, script: {
    concierge: (request) => toolTurns(request).length === 0 ? askCall({ agent: "desk", request: "Find it.", wait: "answer" }, "send") : "Relayed.",
    desk: async () => { entered.resolve(); await release.promise; return "Found it."; }
  } });
  try {
    const thread = await s.client.createThread({ entryId: "concierge" });
    const parent = await s.client.sendChatMessage(thread.id, { message: "Ask the desk." }, { background: true });
    await entered.promise;
    const detail = await s.client.getRun(parent.id);
    const child = detail.pendingAsks?.[0]?.runId;
    expect(child).toMatch(/^run_/);
    await expect(s.client.getRun(child!)).resolves.toMatchObject({ askedBy: { runId: parent.id, callId: "send" }, status: "running" });
    const tree = await getRunTraceTree(s.client, parent.id);
    const send = tree.nodes.find((node) => node.kind === "tool" && node.call.callId === "send");
    const calls = await getRunCalls(s.client, parent.id, send!.nodeId);
    const trace = await getRunTrace(s.client, parent.id);
    const identity = { callId: "send", status: "running", askedRunId: child, askedAgentId: "desk" };
    expect.soft(send).toMatchObject({ call: identity });
    expect.soft(calls.calls.find((row) => row.kind === "tool" && row.call.callId === "send")).toMatchObject({ call: identity });
    const link = [{ askCallId: "send", toRunId: child, status: "running", agentId: "desk" }];
    expect.soft(tree.askedRuns).toMatchObject(link);
    expect.soft(trace.askedRuns).toMatchObject(link);
    expect(send).not.toHaveProperty("call.ask");

    release.resolve();
    const joined = await s.client.join(parent.id);
    expect(joined).not.toHaveProperty("pendingAsks");
    const finished = await getRunTraceTree(s.client, parent.id);
    expect(finished.askedRuns).toMatchObject([{ ...link[0], status: "done" }]);
    expect(finished.nodes.find((node) => node.kind === "tool" && node.call.callId === "send")).not.toHaveProperty("call.askedAgentId");
  } finally {
    release.resolve();
    await s.close();
  }
}, 15_000);

it("a served timeout followed by failed collection shows failure on the original ask across views", async () => {
  const release = Promise.withResolvers<void>();
  const s = await serveAsk({ peers: [{ id: "desk" }], askAgents: { timeoutMs: 100 }, script: {
    concierge: (request) => {
      const tools = toolTurns(request);
      if (tools.length === 0) return askCall({ agent: "desk", request: "Find it." }, "send");
      if (tools.length === 1) { release.resolve(); return collectCall(String(parsed(tools[0]).askId), "failed-collect"); }
      return "Done checking.";
    },
    desk: async () => { await release.promise; throw new Error("scripted child error"); }
  } });
  try {
    const thread = await s.client.createThread({ entryId: "concierge" });
    const parent = await s.client.sendChatMessage(thread.id, { message: "Ask the desk." });
    const [detail, tree, chat] = await Promise.all([s.client.getRun(parent.id), getRunTraceTree(s.client, parent.id), s.client.chat(thread.id)]);
    const send = tree.nodes.find((node) => node.kind === "tool" && node.call.callId === "send");
    const calls = await getRunCalls(s.client, parent.id, send!.nodeId);
    const call = calls.calls.find((row) => row.kind === "tool" && row.call.callId === "send");
    const turn = chat.transcript.find((row) => row.role === "agent");
    for (const [surface, row] of [["run detail", detail.askCalls?.[0]], ["trace tree", send?.kind === "tool" ? send.call : undefined],
      ["calls", call?.kind === "tool" ? call.call : undefined], ["chat", turn?.role === "agent" ? turn.toolCalls?.find(({ id }) => id === "send") : undefined]] as const) {
      expect.soft(row, surface).toMatchObject({ ask: { status: "timed_out", open: false, collectedBy: { callId: "failed-collect", status: "failed" } },
        result: { message: expect.stringContaining("but the collect failed: no answer was returned.") } });
    }
  } finally {
    release.resolve();
    await s.close();
  }
});

it.each(["local", "off"] as const)("settles the durable forward link on the sending turn after a later collection on the %s lane", async (contentLane) => {
  const release = Promise.withResolvers<void>();
  let handle: string | undefined;
  const s = await serveAsk({ contentLane, peers: [{ id: "desk" }], script: {
    concierge: (request) => {
      const tools = toolTurns(request);
      if (request.messages.some(({ role, content }) => role === "user" && content === "Collect the answer.")) {
        if (tools.some((tool) => parsed(tool).status === "done")) return "Relayed.";
        release.resolve();
        return collectCall(handle!, "collect-next");
      }
      if (tools.length === 0) return askCall({ agent: "desk", request: "Find it.", wait: "handle" }, "send");
      handle = String(parsed(tools[0]).askId);
      return "I asked the desk.";
    },
    desk: async () => { await release.promise; return "Found it."; }
  } });
  try {
    const thread = await s.client.createThread({ entryId: "concierge" });
    const original = await s.client.sendChatMessage(thread.id, { message: "Ask the desk." });
    const before = await getRunTraceTree(s.client, original.id);
    expect(before.askedRuns).toMatchObject([{ askCallId: "send", status: "open", toRunId: expect.stringMatching(/^run_/) }]);
    const collect = await s.client.sendChatMessage(thread.id, { message: "Collect the answer." });
    expect(collect.status).toBe("succeeded");
    const [tree, trace] = await Promise.all([getRunTraceTree(s.client, original.id), getRunTrace(s.client, original.id)]);
    const expected = [{ askCallId: "send", status: "done", toRunId: before.askedRuns?.[0]?.toRunId }];
    expect.soft(tree.askedRuns).toMatchObject(expected);
    expect.soft(trace.askedRuns).toMatchObject(expected);
    expect(tree.nodes).not.toContainEqual(expect.objectContaining({ call: expect.objectContaining({ callId: "collect-next" }) }));
  } finally {
    release.resolve();
    await s.close();
  }
}, 15_000);
