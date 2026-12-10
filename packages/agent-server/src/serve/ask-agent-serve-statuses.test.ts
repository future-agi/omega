// serve ask_agent: a served Studio chat turn to an app-registered entry agent is offered ask_agent / ask_agent_result and the trace
// records every ask status. Deterministic: functionModel scripted per agent id, in-process Studio serve, in-memory trace sink.
import { afterEach, describe, expect, it } from "vitest";
import { askCall, collectCall, parsed, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

describe("serve ask_agent: statuses on a served chat turn", () => {
  it("serve ask_agent: a chat turn records done, refused, timed_out then collected, and ask_run_limit as not sent in the trace", async () => {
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
    const first = s.requestsOf("concierge")[0];
    expect(s.offered(first)).toEqual(expect.arrayContaining(["ask_agent", "ask_agent_result"]));
    const finished = s.events("agent.ask.finished").map((e) => e.data.status);
    const refused = s.events("agent.ask.refused");
    const notSent = s.events("agent.ask.not_sent");
    expect(s.events("agent.ask.started").length).toBeGreaterThanOrEqual(3);
    expect(finished).toEqual(expect.arrayContaining(["done", "timed_out"]));
    expect(finished.filter((status) => status === "done").length).toBeGreaterThanOrEqual(2); // archivist, then the collected slowpoke
    expect(refused.map((e) => e.data.code)).toEqual(["ask_refused_by_target"]);
    expect(refused.every((e) => e.data.status === "refused")).toBe(true);
    expect(notSent.map((e) => [e.data.code, e.data.status])).toEqual([["ask_run_limit", "not_sent"]]);
    expect(s.events("agent.ask.collected").map((e) => e.data.callId)).toEqual(["a4"]);
    // The refused vault ask and the limited archivist ask started no run of their target.
    expect(s.requestsOf("vault")).toHaveLength(0);
    expect(s.requestsOf("archivist")).toHaveLength(1);
  });
});
