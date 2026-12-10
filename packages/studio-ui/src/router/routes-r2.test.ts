// A subagent's deep link: `subagent=<sessionId>` on an entry or thread route opens the run's Subagents drawer at that
// session. It round-trips with the rest of the selection, and `subagentDeepLink` builds the hash the panel links to.
import { describe, expect, it } from "vitest";
import { parseRoute, routeHash, subagentDeepLink, withoutSelection, type GraphRoute } from "./routes.js";

describe("the subagent deep link", () => {
  it("parses and serializes `subagent` beside the run", () => {
    const hash = "#/t/thread_1?run=run_7&subagent=sess_2";
    const route = parseRoute(hash);
    expect(route).toEqual({ kind: "thread", threadId: "thread_1", runId: "run_7", xray: 0, subagent: "sess_2" });
    expect(routeHash(route)).toBe(hash);
    expect(parseRoute("#/e/agent?run=run_7&view=graph&subagent=s%20b")).toMatchObject({ kind: "entry", view: "graph", subagent: "s b" });
    expect(routeHash(parseRoute("#/e/agent?run=run_7&view=graph&subagent=s%20b"))).toBe("#/e/agent?run=run_7&view=graph&subagent=s+b");
  });

  it("drops an empty `subagent`, and a route without one has no key", () => {
    expect(parseRoute("#/t/thread_1?run=run_7&subagent=")).toEqual({ kind: "thread", threadId: "thread_1", runId: "run_7", xray: 0 });
    expect(Object.hasOwn(parseRoute("#/t/thread_1?run=run_7"), "subagent")).toBe(false);
  });

  it("is cleared with the rest of the selection", () => {
    const route = parseRoute("#/t/thread_1?run=run_7&node=agent&subagent=sess_2") as GraphRoute;
    expect(routeHash(withoutSelection(route))).toBe("#/t/thread_1?run=run_7");
  });

  it("subagentDeepLink builds the entry's hash for a run's session", () => {
    expect(subagentDeepLink("support", "run_7", "sess_2")).toBe("#/e/support?run=run_7&subagent=sess_2");
    expect(subagentDeepLink("a b", "run 7", "s/2")).toBe("#/e/a%20b?run=run+7&subagent=s%2F2");
    expect(parseRoute(subagentDeepLink("a b", "run 7", "s/2"))).toEqual({ kind: "entry", entryId: "a b", runId: "run 7", xray: 0, subagent: "s/2" });
  });
});
