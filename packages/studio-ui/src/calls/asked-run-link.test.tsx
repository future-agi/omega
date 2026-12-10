// @vitest-environment jsdom
// The asked agent's run, wherever an ask_agent call that named one shows (Timing's details, the calls under a story
// row): a real link to that agent's run in Studio, which carries the page that asked so the run's page can lead back.
// An unavailable run points to the asking turn and project trace file.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioAskOutcome, StudioNodeToolCall, StudioTraceStep, StudioTraceToolCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { RunGoneNote, runOwnerRoute } from "../app/asked-run.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { askedRunHref } from "./AskedRunLink.js";
import { TraceDetails } from "./TraceDetails.js";

const at = (ms: number) => new Date(Date.parse("2026-10-22T10:00:00.000Z") + ms).toISOString();
const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_travel_1", open: false, ...extra
});
const call = (ask: StudioAskOutcome): StudioNodeToolCall => ({
  callId: "a1", toolName: "ask_agent", source: "model", tag: "writes", status: "succeeded", startedAt: at(100), durationMs: 1200, progress: [], error: null,
  arguments: { agent: "travel-desk", request: "Which train?" }, ask
});
const STEP: StudioTraceStep = {
  kind: "step", id: "step:planner:1", parentId: null, nodeId: "planner", occurrence: 1, status: "succeeded", startedAt: at(50), endedAt: at(2000), offsetMs: 50,
  durationMs: 1950, nodeKind: "agent", input: null, output: null, error: null, agentMs: 1950, humanWaitMs: 0, modelCalls: 0, toolCalls: 1,
  tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
};
const node = (tool: StudioNodeToolCall): StudioTraceToolCall => ({
  kind: "tool", id: "tool:a1", parentId: STEP.id, nodeId: "planner", occurrence: 1, status: "succeeded", startedAt: at(100), endedAt: at(1300), offsetMs: 100, durationMs: 1200, call: tool
});
const tree = (tool: StudioNodeToolCall): StudioTraceTree => ({
  runId: "run_planner_1", status: "succeeded", live: false, contentLane: "local", throughSeq: 9, startedAt: at(0), endedAt: at(2000), wallMs: 2000, agentMs: 1950,
  humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: 1, tokens: STEP.tokens, cost: STEP.cost, nodes: [STEP, node(tool)]
});

describe("the asked run is a link to the asked agent's run", () => {
  it("Timing opens the asked run trace with the asking page as its return link", () => {
    window.location.hash = "#/e/trip-planner?run=run_planner_1";
    const html = renderToStaticMarkup(<TraceDetails node={node(call(outcome({})))} tree={tree(call(outcome({})))} actions={{}} />);
    expect(html).toContain("Open Travel Desk&#x27;s run");
    const href = /data-testid="asked-run-link"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*data-testid="asked-run-link"/.exec(html);
    const link = (href?.[1] ?? href?.[2] ?? "").replaceAll("&amp;", "&");
    const route = parseRoute(link);
    expect(route).toMatchObject({ kind: "entry", entryId: "travel-desk", runId: "run_travel_1", view: "trace", from: "#/e/trip-planner?run=run_planner_1" });
  });

  it("an ask with no run (refused, not sent) has no link", () => {
    const refused = call(outcome({ status: "refused", runId: null }));
    expect(renderToStaticMarkup(<TraceDetails node={node(refused)} tree={tree(refused)} actions={{}} />)).not.toContain("asked-run-link");
    expect(askedRunHref(outcome({ runId: null }), "#/")).toBeUndefined();
    expect(askedRunHref(outcome({ agentId: null }), "#/")).toBeUndefined();
  });

  it("the route keeps only a page to go back to: a home or garbled `from` is dropped, and it round-trips", () => {
    const route = parseRoute(`#/e/travel-desk?run=r1&from=${encodeURIComponent("#/t/thread-1?run=w1")}`);
    expect(route).toMatchObject({ view: "trace", from: "#/t/thread-1?run=w1" });
    expect(parseRoute(routeHash(route))).toEqual(route);
    expect(parseRoute(`#/e/travel-desk?run=r1&from=${encodeURIComponent("#/")}`)).not.toHaveProperty("from");
    expect(parseRoute("#/e/travel-desk?run=r1&from=%E0")).not.toHaveProperty("from");
  });
});

describe("opening the asked run", () => {
  it("a run of another entry opens on that entry (its conversation when it has one)", () => {
    const route = { kind: "entry" as const, entryId: "trip-planner", runId: "run_travel_1", xray: 0 };
    expect(runOwnerRoute(route, "trip-planner", { id: "run_travel_1", entryId: "travel-desk", threadId: null }))
      .toEqual({ kind: "entry", entryId: "travel-desk", runId: "run_travel_1", xray: 0 });
    expect(runOwnerRoute(route, "trip-planner", { id: "run_travel_1", entryId: "travel-desk", threadId: "th-9" }))
      .toEqual({ kind: "thread", threadId: "th-9", runId: "run_travel_1", xray: 0 });
    expect(runOwnerRoute(route, "trip-planner", { id: "run_travel_1", entryId: "trip-planner", threadId: null })).toBeUndefined();
    expect(runOwnerRoute(route, "trip-planner", { id: "run_travel_1", entryId: null, threadId: null })).toBeUndefined();
    expect(runOwnerRoute(route, "trip-planner", { id: "other", entryId: "travel-desk", threadId: null })).toBeUndefined();
  });

  it("a missing run with no ID uses the generic lead and keeps the asking turn link", () => {
    const asked = renderToStaticMarkup(<RunGoneNote gone="not-found" from="#/e/trip-planner?run=run_planner_1" />);
    expect(asked).toContain("This run was not found on this server (HTTP 404).");
    expect(asked).toContain('href="#/e/trip-planner?run=run_planner_1"');
    expect(asked).toContain("Open the turn that asked");
  });

  it("a deleted turn only shows the deletion note", () => {
    const html = renderToStaticMarkup(<RunGoneNote gone="deleted" from="#/e/trip-planner" />);
    expect(html).toContain('data-gone="deleted"');
    expect(html).toContain("This turn was deleted.");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("<details");
  });
});
