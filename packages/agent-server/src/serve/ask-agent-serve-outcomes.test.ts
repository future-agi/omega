// serve ask_agent: the trace tree a served Studio answers for a chat turn carries each ask's own outcome on its tool
// call (`call.ask`): answered, refused by the target, timed out and then collected (not open: the collecting call
// is named), collected, and not sent at the limit, with the counts from the results' own fields. The tool calls themselves all succeeded (ask_agent returns, it
// does not throw), so `call.status` alone would say nothing of the ask. Deterministic: functionModel scripted per
// agent id, in-process Studio serve, in-memory trace sink.
import { afterEach, describe, expect, it } from "vitest";
import { getRunTraceTree, type StudioTraceToolCall } from "@omega/studio-protocol";
import { askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

describe("serve ask_agent: each ask's outcome on its tool call in the trace tree", () => {
  it("serve ask_agent: the trace tree carries done, refused, timed_out collected by a4, collected and not_sent on the ask calls", async () => {
    const s = await serveAsk({
      peers: [{ id: "archivist" }, { id: "slowpoke", slowMs: 400 }, { id: "vault", askPolicy: { from: "none" } }],
      askAgents: { timeoutMs: 100, maxPerRun: 2 },
      script: {
        concierge: (request) => {
          const turns = toolTurns(request);
          switch (turns.length) {
            case 0: return askCall({ agent: "archivist", request: "Where is the code?" }, "a1");
            case 1: return askCall({ agent: "vault", request: "Open up." }, "a2");
            case 2: return askCall({ agent: "slowpoke", request: "Take your time." }, "a3");
            case 3: return collectCall(String(parsed(turns[2]).askId), "a4");
            case 4: return askCall({ agent: "archivist", request: "One more." }, "a5");
            default: return "all asked";
          }
        },
        archivist: "The code is 4471.",
        slowpoke: "Finally."
      }
    });
    cleanups.push(s.close);
    const run = await s.chat("Do the rounds.");
    expect(run.status).toBe("succeeded");
    const tree = await getRunTraceTree(s.client, run.id);
    const calls = tree.nodes.filter((node): node is StudioTraceToolCall => node.kind === "tool").map((node) => node.call);
    expect(calls.map((call) => [call.callId, call.toolName, call.status])).toEqual([
      ["a1", "ask_agent", "succeeded"], ["a2", "ask_agent", "succeeded"], ["a3", "ask_agent", "succeeded"],
      ["a4", "ask_agent_result", "succeeded"], ["a5", "ask_agent", "succeeded"]
    ]);
    const asks = Object.fromEntries(calls.map((call) => [call.callId, call.ask]));
    expect(asks.a1).toMatchObject({ status: "done", code: null, agentId: "archivist", agentName: "Archivist", sent: 1, limit: 2, open: false, runId: expect.any(String) });
    expect(asks.a2).toMatchObject({ status: "refused", code: "ask_refused_by_target", agentId: "vault", agentName: "Vault", runId: null, open: false });
    expect(asks.a3).toMatchObject({ status: "timed_out", code: "ask_timeout", agentId: "slowpoke", open: false, sent: 2, limit: 2, runId: null,
      collectedBy: { callId: "a4", afterMs: expect.any(Number) } });
    expect(asks.a4).toMatchObject({ status: "done", agentId: "slowpoke", runId: expect.any(String) });
    expect(asks.a5).toMatchObject({ status: "not_sent", code: "ask_run_limit", agentId: "archivist", sent: 2, limit: 2, runId: null });
    // The asked agents' runs the outcomes name are the runs the trace recorded for those asks.
    const toRuns = s.events("agent.ask.finished").filter((event) => event.data.status === "done").map((event) => event.data.toRunId);
    expect(toRuns).toEqual(expect.arrayContaining([asks.a1!.runId, asks.a4!.runId]));
  });
});
