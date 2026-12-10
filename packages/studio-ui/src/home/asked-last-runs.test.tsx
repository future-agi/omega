// An agent asked by another agent ran: its Home card counts the runs its asks started (`askedRuns` on the asking turn's
// trace tree, the only place the server names them) and says when it last answered and who asked, instead of "Never
// run". Only each agent's newest turn is read, once per status it reaches (the change stream says when), with two or more
// agents (an ask needs a peer).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChangeRun, StudioTraceTree } from "@omega/studio-protocol/client";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";
import { ASKING_TURNS_PER_AGENT, askedLastRuns, askingRuns } from "./asked-last-runs.js";

const run = (id: string, entryId: string | null, updatedAt: string, status: StudioChangeRun["status"] = "succeeded"): StudioChangeRun => ({
  id, threadId: null, entryId, status, toolCallWaiting: false, attempt: 1, lastCheckpointId: null, updatedAt
});
const tokens = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const cost = { usd: null, pricedCalls: 0, unpriced: [] };
const tree = (runId: string, asked: StudioTraceTree["askedRuns"], endedAt = "2026-11-27T10:00:05.000Z"): StudioTraceTree => ({
  runId, status: "succeeded", live: false, contentLane: "local", throughSeq: 9, startedAt: "2026-11-27T10:00:00.000Z", endedAt, wallMs: 5000, agentMs: 5000,
  humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: 1, tokens, cost, ...(asked === undefined ? {} : { askedRuns: asked }),
  nodes: (asked ?? []).map((one) => ({
    kind: "tool" as const, id: `tool:${one.callId}`, parentId: null, nodeId: "planner", occurrence: 1, status: "succeeded" as const,
    startedAt: "2026-11-27T10:00:01.000Z", endedAt: "2026-11-27T10:00:03.000Z", offsetMs: 1000, durationMs: 2000,
    call: { callId: one.callId, toolName: "ask_agent", source: "model" as const, tag: "writes" as const, status: "succeeded" as const, startedAt: "2026-11-27T10:00:01.000Z", durationMs: 2000, progress: [], error: null, arguments: null }
  }))
});
const asked = (callId: string, runId: string, status: "done" | "failed" | "open" | "timed_out" = "done") => ({ callId, toolName: "ask_agent", agentId: "travel-desk", agentName: "Travel Desk", runId, status });

describe("the turns whose traces may name asked runs", () => {
  it("the newest turns of each agent, newest first and keyed by status; none with a single agent", () => {
    const runs = { a: run("a", "trip-planner", "2026-11-27T10:00:00Z"), b: run("b", "trip-planner", "2026-11-27T11:00:00Z", "running"), c: run("c", null, "2026-11-27T12:00:00Z"), d: run("d", "travel-desk", "2026-11-27T09:00:00Z") };
    expect(askingRuns(runs, ["trip-planner", "travel-desk"])).toEqual([
      { runId: "b", entryId: "trip-planner", status: "running" }, { runId: "a", entryId: "trip-planner", status: "succeeded" }, { runId: "d", entryId: "travel-desk", status: "succeeded" }
    ]);
    expect(askingRuns(runs, ["trip-planner"])).toEqual([]);
  });

  it("an ask in an older turn still counts after the asking agent's newer turn asked nobody", () => {
    const runs = { p1: run("p1", "trip-planner", "2026-11-27T10:00:00Z"), p2: run("p2", "trip-planner", "2026-11-27T11:00:00Z") };
    const trees: Record<string, StudioTraceTree> = { p1: tree("p1", [asked("c1", "r1")]), p2: tree("p2", undefined) };
    const read = askingRuns(runs, ["trip-planner", "travel-desk"]).map((one) => ({ entryId: one.entryId, tree: trees[one.runId]! }));
    expect(askedLastRuns(read, () => "Trip Planner").get("travel-desk")).toMatchObject({ status: "succeeded", askedBy: "Trip Planner" });
  });

  it("reads at most ASKING_TURNS_PER_AGENT turns of each agent", () => {
    const many = Object.fromEntries(Array.from({ length: ASKING_TURNS_PER_AGENT + 3 }, (_, index) => [`p${index}`, run(`p${index}`, "trip-planner", new Date(Date.parse("2026-11-27T10:00:00Z") + index * 60_000).toISOString())]));
    const read = askingRuns(many, ["trip-planner", "travel-desk"]);
    expect(read).toHaveLength(ASKING_TURNS_PER_AGENT);
    expect(read[0]?.runId).toBe(`p${ASKING_TURNS_PER_AGENT + 2}`);
  });
});

describe("an asked agent's last run", () => {
  it("is its newest asked run, when it answered, with who asked and how the ask went", () => {
    const last = askedLastRuns([{ entryId: "trip-planner", tree: tree("p1", [asked("c1", "r1"), asked("c2", "r2", "failed")]) }], (id) => (id === "trip-planner" ? "Trip Planner" : id));
    expect(last.get("travel-desk")).toEqual({ at: "2026-11-27T10:00:03.000Z", status: "failed", askedBy: "Trip Planner" });
    expect(last.has("trip-planner")).toBe(false);
  });

  it("an open ask reads as running; an asked run with no agent id, or a tree with none, adds nothing", () => {
    const open = askedLastRuns([{ entryId: "trip-planner", tree: tree("p1", [asked("c1", "r1", "open")]) }], () => "Trip Planner");
    expect(open.get("travel-desk")?.status).toBe("running");
    expect(askedLastRuns([{ entryId: "trip-planner", tree: tree("p1", [{ ...asked("c1", "r1"), agentId: null }]) }], () => "x").size).toBe(0);
    expect(askedLastRuns([{ entryId: "trip-planner", tree: tree("p1", undefined) }], () => "x").size).toBe(0);
  });

  it("the card says it ran when asked, not \"Never run\"; its own newer run wins", () => {
    const props: AgentCardProps = {
      entry: { id: "travel-desk", label: "Travel Desk", kind: "agent", runnable: true, loadError: null } as unknown as AgentCardProps["entry"],
      shape: { kind: "text" }, purpose: undefined, examples: [], last: undefined, now: Date.parse("2026-11-27T10:05:03.000Z"), sending: false, onAsk: () => {}, onOpen: () => {}
    };
    const askedRun = { at: "2026-11-27T10:00:03.000Z", status: "succeeded" as const, askedBy: "Trip Planner" };
    const html = renderToStaticMarkup(<AgentCard {...props} asked={askedRun} />);
    expect(html).not.toContain("Never run");
    expect(html).toContain("Last run 5 min ago · asked by Trip Planner");
    const own = renderToStaticMarkup(<AgentCard {...props} asked={askedRun} last={{ at: "2026-11-27T10:04:03.000Z", status: "succeeded" }} />);
    expect(own).toContain("Last run 1 min ago");
    expect(own).not.toContain("asked by");
  });
});

it.each([["done", "succeeded"], ["failed", "failed"], ["timed_out", "cancelled"]] as const)(
  "uses the link's %s status after collection in a later turn without a local collector row", (status, shown) => {
    const base = tree("p1", [asked("c1", "r1", status)]);
    const first = base.nodes[0] as Extract<StudioTraceTree["nodes"][number], { kind: "tool" }>;
    const nodes: StudioTraceTree["nodes"] = [{ ...first, call: { ...first.call, ask: {
      status: "timed_out" as const, code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: null, runId: "r1", open: false,
      collectedBy: { callId: "c2", afterMs: 3000, status }
    } } }];
    expect(askedLastRuns([{ entryId: "trip-planner", tree: { ...base, nodes } }], () => "Trip Planner").get("travel-desk")?.status).toBe(shown);
  }
);

it("an authoritative failed forward link is not overwritten by another collector with the same call ID", () => {
  const base = tree("p1", [asked("send", "r1", "failed")]);
  const send = base.nodes[0] as Extract<StudioTraceTree["nodes"][number], { kind: "tool" }>;
  const ask = { agentId: "travel-desk", agentName: "Travel Desk", runId: "r1", sent: 1, limit: null, code: null, open: false };
  const nodes: StudioTraceTree["nodes"] = [
    { ...send, call: { ...send.call, ask: { ...ask, status: "open" as const, collectedBy: { callId: "same", afterMs: 500 } } } },
    { ...send, id: "tool:same", call: { ...send.call, callId: "same", toolName: "ask_agent_result", ask: { ...ask, status: "done" as const, runId: "r2" } } }
  ];
  expect(askedLastRuns([{ entryId: "trip-planner", tree: { ...base, nodes } }], () => "Trip Planner").get("travel-desk")?.status).toBe("failed");
});
