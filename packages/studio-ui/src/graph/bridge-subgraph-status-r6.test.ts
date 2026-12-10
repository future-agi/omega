// The bridged-subgraph status code against REAL recorded frames. `__fixtures__/subgraph-status-r6.json` is a byte-for-byte
// copy of rsi's recorded fixture (packages/studio-adapter-bridge/src/__fixtures__/subgraph-status-r6.json, sha256
// 338d9d4cbf652d9e4513be2f9cab48fc58fbbb6ab6b98c11df572fb48d2c4cac, re-recorded after rsi's bridge fix #9266): a real Python LangGraph run (no model, no network) with
// a Send x3 over a subgraph `review` that finishes in reverse, a nested subgraph `deep`, one pause (instance 1) and its
// resume. `events` are the Studio events the adapter emitted, `saved` is state.bridge.subgraphStatus at the turn's end.
// This is a recorded fixture, not a live-provider run; nothing here edits it.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphNode, StudioGraphSubgraph } from "@omega/studio-protocol/client";
import { applyRunEvent, runFromView, startingRun, type RunModel } from "../run/run-model.js";
import { parseRunFrame } from "../stream/frames.js";
import { applySubgraphFrame, type LiveSubgraphs } from "./live-subgraph.js";
import { checkpoint, gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { subgraphStatus } from "./subgraph-status.js";
import { SubgraphStatusControls } from "./SubgraphStatusControls.js";

interface Topology { readonly nodes: readonly { id: string; label: string }[]; readonly groups?: readonly Group[] }
interface Group extends Topology { readonly id: string }
interface Event { readonly kind: string; readonly workflowRunId: string; readonly metadata?: { readonly ns?: readonly string[]; readonly event?: { readonly kind?: string; readonly resumedFromCheckpointId?: string } } }
interface Turn { readonly label: string; readonly events: readonly Event[]; readonly saved: { readonly schema: string; readonly runs: readonly unknown[] } }
const fixture = JSON.parse(readFileSync(new URL("./__fixtures__/subgraph-status-r6.json", import.meta.url), "utf8")) as {
  readonly graph: Topology; readonly turns: readonly [Turn, Turn];
};
const [first, resume] = fixture.turns;

/** The fixture's `graph` as the entry topology: every LangGraph node is kind "node"; a node with a group opens a subgraph. */
function topology() {
  const out: StudioGraphNode[] = [];
  const walk = (nodes: Topology["nodes"], groups: readonly Group[], parent: string | null, depth: number) => {
    for (const node of nodes) {
      const group = groups.find((candidate) => candidate.id === node.id);
      const sub: StudioGraphSubgraph | undefined = group === undefined ? undefined : {
        workflowId: node.id, name: node.id, mode: "workflow", expanded: true, nodeCount: group.nodes.length, edgeCount: 0, totalNodeCount: group.nodes.length,
        entryNodeIds: [], outputNodeId: null
      };
      out.push(gnode(node.id, "node", { localId: node.label, parentId: parent, depth, ...(sub === undefined ? {} : { subgraph: sub }) }));
      if (group !== undefined) walk(group.nodes, group.groups ?? [], node.id, depth + 1);
    }
  };
  walk(fixture.graph.nodes, fixture.graph.groups ?? [], null, 0);
  return graphDoc(out, []);
}

const frame = (event: Event) => ({ event: "", data: JSON.stringify(event) });
const live = (turn: Turn, upTo = turn.events.length): LiveSubgraphs => turn.events.slice(0, upTo).map(frame).reduce<LiveSubgraphs>(applySubgraphFrame, []);
/** The root run model the page builds from the same frames (useRun: parseRunFrame, then applyRunEvent). */
const rootRun = (turn: Turn, upTo = turn.events.length): RunModel =>
  turn.events.slice(0, upTo).map(frame).reduce((model, f) => applyRunEvent(model, parseRunFrame(f)), startingRun("run_r6"));
const indexOf = (turn: Turn, test: (event: Event) => boolean) => turn.events.findIndex(test) + 1;
const sub = (ns: string, kind: string) => (event: Event) => event.kind === "studio.subgraph" && event.metadata?.ns?.join("/") === ns && event.metadata.event?.kind === kind;

/** A run opened later (not followed): the root step plus a final checkpoint carrying the turn's saved statuses. */
const opened = (turn: Turn, status: "waiting" | "succeeded"): RunModel => runFromView(runView(status,
  [step("review", "node", 0, null, { status })],
  [{ ...checkpoint(0, [], [], ["review"]), state: { bridge: { subgraphStatus: turn.saved } } } as unknown as StudioCheckpoint], { id: turn.events[0]!.workflowRunId }));
const html = (state: ReturnType<typeof subgraphStatus>) => renderToStaticMarkup(createElement(SubgraphStatusControls, { state, onSelect: () => undefined }));
const doc = topology();
const FINISHED = { "review:__start__": "not-run", "review:slow": "done", "review:deep": "done", "review:gate": "done", "review:__end__": "not-run" };

describe("bridged subgraph status on rsi's recorded R6 frames", () => {
  it("the fixture is the recorded real-SDK run with two turns", () => {
    expect(first.events.length).toBe(52);
    expect(resume.events.length).toBe(18);
    expect(first.saved.schema).toBe("langgraph-subgraph-status/1");
  });

  it("the three Send calls are k = 0,1,2 by their ns, not by arrival, and Call 2 of 3 is offered", () => {
    // Arrival of the first step.started per call is review[0], [1], [2]; they FINISH in reverse (2, 1, 0).
    const finishedOrder = first.events.filter((e) => e.kind === "studio.subgraph" && e.metadata?.ns?.length === 1 && e.metadata.event?.kind === "workflow.step.finished"
      && (e as unknown as { metadata: { event: { nodeId: string } } }).metadata.event.nodeId === "gate").map((e) => e.metadata!.ns![0]);
    expect(finishedOrder).toEqual(["review[2]", "review[0]"]);
    const lives = live(first);
    expect(lives.filter((row) => row.ns.length === 1).map((row) => row.ns[0]!).sort()).toEqual(["review[0]", "review[1]", "review[2]"]);
    // Followed mid-run (all three started, none gated yet): three calls, picker offered, newest k selected by default.
    const mid = indexOf(first, sub("review[1]", "workflow.step.started"));
    const state = subgraphStatus(rootRun(first, mid), doc, "review", {}, undefined, live(first, mid));
    expect([state.count, state.item, state.calls, state.live]).toEqual([3, 2, true, true]);
    const picker = html(subgraphStatus(rootRun(first, mid), doc, "review", { review: 1 }, undefined, live(first, mid)));
    expect(picker).toContain("Call 2 of 3");
    expect(picker).not.toContain("Item ");
  });

  it("live: call 2 is ahead of call 0 and 1 (each read by its own ns)", () => {
    // Just after review[2] finishes slow and starts deep; [0] and [1] are still in slow.
    const at = indexOf(first, sub("review[2]", "workflow.step.started")) ;
    const upTo = first.events.findIndex((e, i) => i > at && sub("review[2]", "workflow.step.started")(e)) + 1;
    const lives = live(first, upTo), run = rootRun(first, upTo);
    const read = (k: number) => subgraphStatus(run, doc, "review", { review: k }, undefined, lives).statuses;
    expect(read(2)).toMatchObject({ "review:slow": "done", "review:deep": "running" });
    expect(read(0)).toMatchObject({ "review:slow": "running", "review:deep": "not-run" });
    expect(read(1)).toMatchObject({ "review:slow": "running", "review:deep": "not-run" });
  });

  it("the nested group: deep is one call whose check step finishes", () => {
    const start = indexOf(first, sub("review[2]/deep[0]", "workflow.step.started"));
    const during = subgraphStatus(rootRun(first, start), doc, "review:deep", { review: 2 }, undefined, live(first, start));
    expect(during.statuses).toEqual({ "review:deep:__start__": "not-run", "review:deep:check": "running", "review:deep:__end__": "not-run" });
    const end = indexOf(first, sub("review[2]/deep[0]", "workflow.step.finished"));
    expect(subgraphStatus(rootRun(first, end), doc, "review:deep", { review: 2 }, undefined, live(first, end)).statuses?.["review:deep:check"]).toBe("done");
    // The outer group at the same moment reads deep as running.
    expect(subgraphStatus(rootRun(first, end), doc, "review", { review: 2 }, undefined, live(first, end)).statuses?.["review:deep"]).toBe("running");
  });

  it("at the pause, the waiting row: call 1's gate waits, 0 and 2 are done", () => {
    const paused = opened(first, "waiting");
    expect(subgraphStatus(paused, doc, "review", { review: 1 }).statuses).toEqual({ ...FINISHED, "review:gate": "waiting" });
    expect(subgraphStatus(paused, doc, "review", { review: 0 }).statuses).toEqual(FINISHED);
    expect(subgraphStatus(paused, doc, "review", { review: 2 }).statuses).toEqual(FINISHED);
    const state = subgraphStatus(paused, doc, "review", { review: 1 });
    expect([state.count, state.item, state.live]).toEqual([3, 1, undefined]);
    expect(html(state)).toContain("Call 2 of 3");
    expect(subgraphStatus(paused, doc, "review:deep", { review: 2 }).statuses?.["review:deep:check"]).toBe("done");
  });

  it("after the turn, reading `saved` (not following) gives the node statuses the live frames gave", () => {
    // The live frames, all of them, then the run is NOT followed: the statuses must be the same for every call.
    const frames = live(first);
    const followed = rootRun(first, first.events.findIndex((e) => e.kind === "workflow.step.started" && (e as unknown as { nodeId: string }).nodeId === "review") + 4);
    const paused = opened(first, "waiting");
    for (const k of [0, 1, 2]) {
      const row = frames.find((candidate) => candidate.ns.join("/") === `review[${k}]`)!;
      const fromLive = Object.fromEntries(Object.entries(row.run!.nodes).map(([id, status]) => [`review:${id}`, status]));
      const fromSaved = subgraphStatus(paused, doc, "review", { review: k }).statuses!;
      for (const [id, status] of Object.entries(fromLive)) expect(fromSaved[id], `call ${k} ${id}`).toBe(status);
    }
    expect(followed.runId).toBe("run_r6");
  });

  it("the resume: done nodes from saved, live ones for the rest; a restarted call reads running while followed, then done when its result arrives", () => {
    // Followed on resume: only instance 1 (resumedFromCheckpointId) runs gate again; 0 and 2 restart with no step events.
    const lives = live(resume);
    const all = rootRun(resume);
    expect(lives.find((row) => row.ns.join("/") === "review[1]")?.resumed).toBe(true);
    const mid = indexOf(resume, sub("review[1]", "workflow.step.started"));
    const midLive = live(resume, mid), midRun = rootRun(resume, mid);
    // Resumed call: the saved row's done nodes stand (slow, deep), gate is live.
    const afterPause = applyRunEvent(opened(first, "waiting"), { kind: "step.started", nodeId: "review", superstep: 1 });
    const state = subgraphStatus(afterPause, doc, "review", { review: 1 }, undefined, midLive);
    expect(state.statuses).toEqual({ ...FINISHED, "review:gate": "running" });
    expect(state.live).toBe(true);
    // Re-recorded after #9266: LangGraph restarts calls 0 and 2 on the resume and the adapter now emits workflow.started with
    // resumedFromCheckpointId plus a step.started for each. Followed, a restarted call reads running (its saved done nodes stand,
    // the restarted gate is live), then done when its result arrives.
    const running = { ...FINISHED, "review:gate": "running" };
    expect(subgraphStatus(afterPause, doc, "review", { review: 0 }, undefined, midLive).statuses).toEqual(running);
    expect(subgraphStatus(afterPause, doc, "review", { review: 2 }, undefined, midLive).statuses).toEqual(running);
    for (const k of [0, 2]) {
      const end = indexOf(resume, (e) => e.kind === "studio.subgraph" && e.metadata?.ns?.join("/") === `review[${k}]` && e.metadata.event?.kind === "workflow.step.finished");
      expect(subgraphStatus(afterPause, doc, "review", { review: k }, undefined, live(resume, end)).statuses, `call ${k} done`).toEqual(FINISHED);
    }
    expect(midRun.runId).toBe(all.runId);
  });

  // After the resume the root run is 5628f2bd-..., and (since #9266) the saved rows carry child ids `<resumedRunId>:lg:<hash>`, so
  // savedRun() (which keeps rows whose runId starts with `${shown run id}:lg:`) finds them: a run opened after a resume shows them.
  it("opened after the resume (not following), every call reads its saved row (the rows carry the resumed run's id)", () => {
    const done = opened(resume, "succeeded");
    for (const k of [0, 1, 2]) expect(subgraphStatus(done, doc, "review", { review: k }).statuses, `call ${k}`).toEqual(FINISHED);
  });

  it("the resume's saved rows are child runs of the resumed run, not the original", () => {
    const rows = resume.saved.runs as { runId: string }[];
    expect(new Set(rows.map((row) => row.runId.split(":lg:")[0]))).toEqual(new Set([resume.events[0]!.workflowRunId]));
    expect(resume.events[0]!.workflowRunId).not.toBe(first.events[0]!.workflowRunId);
  });
});
