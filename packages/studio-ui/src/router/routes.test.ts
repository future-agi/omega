// Hash routes of the page: entries, entries with a selection, threads, and what is refused.
import { describe, expect, it } from "vitest";
import { parseRoute, routeHash, withoutSelection, type StudioPageRoute } from "./routes.js";

describe("page routes", () => {
  it("round-trip the entries home and an entry with its run and xray depth", () => {
    expect(parseRoute("")).toEqual({ kind: "home" });
    expect(parseRoute("#/")).toEqual({ kind: "home" });
    const route = parseRoute("#/e/slow-steps?run=workflow_run_1&xray=1");
    expect(route).toEqual({ kind: "entry", entryId: "slow-steps", runId: "workflow_run_1", xray: 1 });
    expect(routeHash(route)).toBe("#/e/slow-steps?run=workflow_run_1&xray=1");
    expect(parseRoute("#/e/router?xray=99")).toMatchObject({ xray: 0 });
    expect(parseRoute("#/e/%ZZ")).toEqual({ kind: "home" });
    expect(routeHash({ kind: "entry", entryId: "a b", runId: undefined, xray: 0 })).toBe("#/e/a%20b");
  });

  it("keep a thread's run, step, node and tab, and drop what is not a selection", () => {
    const hash = "#/t/thread_1?run=workflow_run_2&step=2&node=route&tab=input&xray=1";
    const route = parseRoute(hash);
    expect(route).toEqual({ kind: "thread", threadId: "thread_1", runId: "workflow_run_2", step: 2, nodeId: "route", tab: "input", xray: 1 });
    expect(routeHash(route)).toBe(hash);
    expect(parseRoute("#/t/thread_1?step=0&tab=nonsense&node=")).toEqual({ kind: "thread", threadId: "thread_1", runId: undefined, xray: 0 });
    // Calls is a node tab now (W7): it is kept like the others.
    expect(parseRoute("#/t/thread_1?node=assist&tab=calls")).toMatchObject({ nodeId: "assist", tab: "calls" });
    expect(parseRoute("#/t/thread_1?step=1.5")).toMatchObject({ step: undefined });
    expect(parseRoute("#/x/thread_1")).toEqual({ kind: "home" });
    const graph = route as Extract<StudioPageRoute, { kind: "thread" }>;
    expect(routeHash(withoutSelection(graph))).toBe("#/t/thread_1?run=workflow_run_2&xray=1");
  });

  it("accept the 10x paths: an agent opens its entry, an agent's conversation its thread, each with its selection", () => {
    expect(parseRoute("#/a/support")).toEqual({ kind: "entry", entryId: "support", runId: undefined, xray: 0 });
    expect(parseRoute("#/a/support/")).toMatchObject({ kind: "entry", entryId: "support" });
    expect(parseRoute("#/a/support/c/thread_1?run=workflow_run_2&node=route&tab=input"))
      .toEqual({ kind: "thread", threadId: "thread_1", runId: "workflow_run_2", nodeId: "route", tab: "input", xray: 0 });
    expect(parseRoute("#/a/a%20b/c/t%201")).toMatchObject({ kind: "thread", threadId: "t 1" });
    // Anything else under /a is not a place: Home.
    for (const hash of ["#/a/", "#/a/support/c/", "#/a/support/x/t1", "#/a/%ZZ/c/t1", "#/a/support/c/%ZZ", "#/a/support/c/t1/more"]) {
      expect(parseRoute(hash), hash).toEqual({ kind: "home" });
    }
    // Links the page writes keep the e and t forms (other screens and their tests read them).
    expect(routeHash(parseRoute("#/a/support"))).toBe("#/e/support");
    expect(routeHash(parseRoute("#/a/support/c/thread_1?run=r1"))).toBe("#/t/thread_1?run=r1");
  });
});
