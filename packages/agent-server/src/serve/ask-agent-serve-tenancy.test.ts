// serve ask_agent: a served run's asks obey the caller's tenancy and the target's askPolicy exactly as on app.run.
// Serve facts: the runs route carries userId / workspaceId / sessionId from the request body into the workflow run options (no orgId
// field exists on a serve run request); an app is one workspace, so "out of tenancy" there is a target whose askPolicy does not admit
// the entry agent: it is not offered (absent from the tool description) and an ask for it is refused and starts no run.
import { afterEach, describe, expect, it } from "vitest";
import { askCall, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

describe("serve ask_agent: caller scope and askPolicy", () => {
  it("serve ask_agent: the caller's userId and workspaceId on a served run propagate to the asked run", async () => {
    const s = await serveAsk({
      peers: [{ id: "archivist" }],
      script: {
        concierge: (request) => toolTurns(request).length === 0 ? askCall({ agent: "archivist", request: "Probe." }) : "relayed",
        archivist: (request) => toolTurns(request).length === 0
          ? { content: "", toolCalls: [{ id: "p1", name: "tenancy_probe", arguments: {} }] } : "probed ok"
      }
    });
    cleanups.push(s.close);
    const run = await s.runs("Ask.", { userId: "user-ada", workspaceId: "ws-lab" });
    expect(run.status).toBe("succeeded");
    expect(s.events("agent.ask.started")).toHaveLength(1);
    expect(s.tenancy).toEqual([expect.objectContaining({ agentId: "archivist", userId: "user-ada", workspaceId: "ws-lab" })]);
  });

  it("serve ask_agent: a target whose askPolicy excludes the entry agent is not offered and its refused ask starts no run", async () => {
    const s = await serveAsk({
      peers: [{ id: "archivist" }, { id: "vault", askPolicy: { from: ["someone-else"] } }, { id: "sealed", askPolicy: { from: "none" } }],
      script: {
        concierge: (request) => toolTurns(request).length === 0 ? askCall({ agent: "vault", request: "Open up." }) : "refused, noted",
        archivist: "ok", vault: "never", sealed: "never"
      }
    });
    cleanups.push(s.close);
    const run = await s.runs("Ask the vault.");
    expect(run.status).toBe("succeeded");
    const tool = s.askTool(s.requestsOf("concierge")[0]);
    expect(tool, "ask_agent is offered").toBeDefined();
    expect(tool!.description).toContain("archivist");
    expect(tool!.description).not.toContain("vault");
    expect(tool!.description).not.toContain("sealed");
    expect(s.events("agent.ask.refused")).toHaveLength(1);
    expect(s.events("agent.ask.refused")[0]!.data).toMatchObject({ toAgentId: "vault", status: "refused", code: "ask_refused_by_target" });
    expect(s.events("agent.ask.finished")).toHaveLength(0);
    expect(s.requestsOf("vault")).toHaveLength(0);
    expect(s.requestsOf("sealed")).toHaveLength(0);
    expect(s.requestsOf("archivist")).toHaveLength(0);
  });
});
