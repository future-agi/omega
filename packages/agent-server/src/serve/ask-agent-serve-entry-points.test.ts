// serve ask_agent: both serve entry points (the runs route `omega runs create` hits, and the Studio chat route) offer ask_agent to
// the app-registered entry agent and record agent.ask.started. Deterministic: scripted functionModel, in-process Studio serve.
import { afterEach, describe, expect, it } from "vitest";
import { askCall, serveAsk, toolTurns } from "./ask-agent-serve.fixture.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const script = {
  concierge: (request: Parameters<typeof toolTurns>[0]) => toolTurns(request).length === 0 ? askCall({ agent: "archivist", request: "Where is the code?" }) : "relayed",
  archivist: "The code is 4471."
};

for (const route of ["runs route (POST /studio/v1/runs)", "chat route (POST /studio/v1/threads/:id/chat)"] as const) {
  describe(`serve ask_agent: ${route}`, () => {
    it(`serve ask_agent: the ${route} offers ask_agent to the entry agent and records agent.ask.started`, async () => {
      const s = await serveAsk({ peers: [{ id: "archivist" }], script });
      cleanups.push(s.close);
      const run = route.startsWith("runs") ? await s.runs("Ask the archivist.") : await s.chat("Ask the archivist.");
      expect(run.status).toBe("succeeded");
      expect(s.offered(s.requestsOf("concierge")[0])).toEqual(expect.arrayContaining(["ask_agent", "ask_agent_result"]));
      expect(s.askTool(s.requestsOf("concierge")[0])?.description).toContain("archivist");
      expect(s.events("agent.ask.started")).toHaveLength(1);
      expect(s.events("agent.ask.finished").map((e) => e.data.status)).toEqual(["done"]);
      expect(s.requestsOf("archivist")).toHaveLength(1);
    });
  });
}
