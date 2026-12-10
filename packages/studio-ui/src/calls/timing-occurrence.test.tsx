// Timing's "Open this step" and "Try this call" open the step at the run of it the Timing row is, found by that run's
// own record (UX audit run-graph-2, second round). Timing numbers only what its turn ran, but a replay's record starts
// with the records it took from the run it replays: here a replay took the draft's first run and the check's first run,
// then ran each twice more, so Timing's first draft row is the record's second draft. A row hands over when its run
// started (a model call: its step's), never Timing's own count of the step's runs, and opens at the step that shows the
// record that started then: that run's output, its own status (the check run the replay ran failed; the one it took
// did not) and its own edit and replay points. The draft's newest run opens with no step, clearing a step an earlier
// pick left, and a row whose start matches no saved run of the step opens the newest, as before.
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunView, StudioTraceModelCall, StudioTraceNode, StudioTraceStep, StudioTraceTree } from "@omega/studio-protocol/client";
import { nodeForkPoints } from "../fork/ForkActions.js";
import { nodeRecord, occurrenceStep, shownStatus, startedStep } from "../node-panel/node-record.js";
import type { ThreadRoute } from "../router/routes.js";
import { withNodeAt } from "../router/selection.js";
import { runFromView, stepCheckpoints } from "../run/run-model.js";
import { TraceDetails } from "./TraceDetails.js";

const at = (second: number) => new Date(Date.parse("2026-10-31T10:00:00.000Z") + second * 1000).toISOString();
const step = (nodeId: string, kind: string, status: string, superstep: number, started: number, extra: Record<string, unknown> = {}) =>
  ({ nodeId, kind, status, superstep, startedAt: at(started), endedAt: at(started + 0.5), input: null, ...extra });
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase, superstep, createdAt: at(superstep), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});
const FIRST = "Your order A-1001 left the depot on Monday and should arrive by Thursday at the latest.";
const SECOND = "Your order A-1001 should arrive by Thursday.";
const THIRD = "Your order arrives Thursday.";
// A replay from the step after the check's first run. It took the input, the draft's first run and the check's first
// run (and their steps) from the run it replays, which ran a minute earlier; then it ran the draft, the check (which
// failed, so its fallback sent the draft round again), the draft and the check.
const view = {
  id: "run_replay", status: "succeeded", threadId: null,
  checkpoints: [
    cp("c0", "after_superstep", 0, ["draft"]), cp("c1", "after_superstep", 1, ["check"]), cp("c2", "after_superstep", 2, ["draft"]),
    cp("c3", "after_superstep", 3, ["check"]), cp("c4", "after_superstep", 4, ["draft"]), cp("c5", "after_superstep", 5, ["check"]),
    cp("c6", "after_superstep", 6, []), cp("c7", "finished", 6, [])
  ],
  steps: [
    step("input", "input", "succeeded", 0, 0, { input: { message: "Where is my order?" } }),
    step("draft", "agent", "succeeded", 1, 1, { output: FIRST }),
    step("check", "tool", "succeeded", 2, 2, { output: { ok: false, note: "too long" } }),
    step("draft", "agent", "succeeded", 3, 63, { output: SECOND }),
    step("check", "tool", "failed", 4, 64, { error: "The checker timed out" }),
    step("draft", "agent", "succeeded", 5, 65, { output: THIRD }),
    step("check", "tool", "succeeded", 6, 66, { output: { ok: true } })
  ]
} as unknown as StudioRunView;
const run = runFromView(view);
const strip = stepCheckpoints(run);

// The replay's Timing: only what it ran, each step's runs counted from 1, each started a few ms after its record did
// (the step's started event follows the record's start).
const seen = (second: number) => at(second + 0.004);
const NONE = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
const FREE = { usd: null, pricedCalls: 0, unpriced: [] };
const traceStep = (nodeId: string, occurrence: number, started: number, extra: Partial<StudioTraceStep> = {}): StudioTraceStep => ({
  kind: "step", id: `step:${nodeId}:${occurrence}`, parentId: null, nodeId, occurrence, status: "succeeded", startedAt: seen(started),
  endedAt: at(started + 0.5), offsetMs: null, durationMs: null, nodeKind: null, input: null, output: null, error: null, agentMs: null,
  humanWaitMs: 0, modelCalls: 0, toolCalls: 0, tokens: NONE, cost: FREE, ...extra
});
const DRAFT_1 = traceStep("draft", 1, 63, { nodeKind: "agent", output: SECOND, modelCalls: 1 });
const CHECK_1 = traceStep("check", 1, 64, { nodeKind: "tool", status: "failed", error: "The checker timed out" });
const DRAFT_2 = traceStep("draft", 2, 65, { nodeKind: "agent", output: THIRD });
const CHECK_2 = traceStep("check", 2, 66, { nodeKind: "tool", output: { ok: true } });
const CALL: StudioTraceModelCall = {
  kind: "model", id: "model_call_2", parentId: DRAFT_1.id, nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: seen(63.1),
  endedAt: at(63.4), offsetMs: null, durationMs: null, tokens: NONE, cost: FREE,
  call: { callId: "model_call_2", model: "vertex:gemini-3.5-flash", turn: 0, startedAt: seen(63.1), durationMs: 300, usage: null, costUsd: null,
    toolCalls: [], content: { promptSource: "step-input", prompt: [{ role: "user", content: "Where is my order?" }], response: SECOND } }
};
const TREE: StudioTraceTree = {
  runId: "run_replay", status: "succeeded", live: false, contentLane: "local", throughSeq: 12, startedAt: seen(63), endedAt: at(66.5),
  wallMs: 3500, agentMs: 3500, humanWaitMs: 0, idleMs: 0, modelCalls: 1, toolCalls: 0, tokens: NONE, cost: FREE,
  nodes: [DRAFT_1, CALL, CHECK_1, DRAFT_2, CHECK_2]
};

/**
 * Presses the button `testId` that `element` draws, as a click does. Each level's own elements are searched before any
 * component in it is drawn: the buttons are the details' own, and a value's component keeps state, so it is never drawn
 * here, outside React.
 */
function press(element: ReactElement, testId: string): void {
  let level: ReactNode[] = [element];
  while (level.length > 0) {
    const later: Array<() => ReactNode> = [];
    const queue: ReactNode[] = [...level];
    while (queue.length > 0) {
      const node = queue.shift();
      if (Array.isArray(node)) { queue.push(...(node as ReactNode[])); continue; }
      if (!isValidElement(node)) continue;
      const props = node.props as { readonly "data-testid"?: string; readonly onClick?: () => void; readonly children?: ReactNode };
      if (typeof node.type === "function") {
        const draw = node.type as (props: unknown) => ReactNode;
        later.push(() => draw(props));
        continue;
      }
      if (props["data-testid"] === testId) { props.onClick?.(); return; }
      queue.push(props.children);
    }
    level = later.map((draw) => draw());
  }
  throw new Error(`Nothing draws ${testId}`);
}

/** What a Timing row's Open this step (or a model call's Try this call) hands the page when pressed. */
function handed(node: StudioTraceNode, testId: "trace-open-step" | "trace-try-call"): readonly unknown[] {
  let given: readonly unknown[] = [];
  const keep = (...args: unknown[]) => { given = args; };
  press(<TraceDetails node={node} tree={TREE} actions={{ openStep: keep, tryCall: keep }} />, testId);
  return given;
}

const route: ThreadRoute = { kind: "thread", threadId: "t1", runId: "run_replay", xray: 0 };
/** The route the page makes from what a Timing row handed it (its node first, when its run started last). */
const opened = (from: ThreadRoute, args: readonly unknown[]): ThreadRoute => {
  const nodeId = String(args[0]);
  const index = startedStep(view, strip, nodeId, args[args.length - 1] as string | null);
  return withNodeAt(from, nodeId, index === undefined ? undefined : index + 1);
};
const checkpointOf = (shown: ThreadRoute) => (shown.step === undefined ? undefined : strip[shown.step - 1]);
const recordOf = (shown: ThreadRoute) => nodeRecord(view, shown.nodeId ?? "", checkpointOf(shown));

describe("Timing's rows of a replay that took a run of a step from the run it replays", () => {
  it("hand over when their run started (a model call: its step's), never Timing's own count of the step's runs", () => {
    expect(handed(DRAFT_1, "trace-open-step")).toEqual(["draft", DRAFT_1.startedAt]);
    expect(handed(CHECK_1, "trace-open-step")).toEqual(["check", CHECK_1.startedAt]);
    expect(handed(CALL, "trace-try-call")).toEqual(["draft", "model_call_2", DRAFT_1.startedAt]);
  });

  it("open the draft's first run in Timing at the replay's own run of it, never the run it took from the run it replays", () => {
    const shown = opened(route, handed(DRAFT_1, "trace-open-step"));
    expect(shown).toMatchObject({ nodeId: "draft", step: 4 });
    const record = recordOf(shown);
    expect(record?.output).toBe(SECOND);
    expect(record?.startedAt).toBe(at(63));
    expect(shownStatus(run, "draft", record)).toBe("done");
    // Edit at the step that run finished in, replay from the step before it ran: the replay's own, not the taken run's (1 and 0).
    expect(nodeForkPoints(run, "draft", "agent", checkpointOf(shown))).toEqual({ edit: 3, replay: 2 });
  });

  it("open the check's run the replay ran as failed, with no edit, though the run of it the replay took succeeded", () => {
    const shown = opened(route, handed(CHECK_1, "trace-open-step"));
    expect(shown).toMatchObject({ nodeId: "check", step: 5 });
    const record = recordOf(shown);
    expect(record?.error).toBe("The checker timed out");
    expect(shownStatus(run, "check", record)).toBe("failed");
    expect(nodeForkPoints(run, "check", "tool", checkpointOf(shown))).toEqual({ edit: -1, replay: 3 });
  });

  it("open the draft's newest run with no step, clearing the step an earlier pick left, and Try this call at its step's run", () => {
    // The step an earlier pick left shows the draft's run the replay took.
    const left: ThreadRoute = { ...route, nodeId: "draft", step: 2 };
    expect(recordOf(left)?.output).toBe(FIRST);
    const newest = opened(left, handed(DRAFT_2, "trace-open-step"));
    expect(newest).toMatchObject({ nodeId: "draft", step: undefined });
    expect(recordOf(newest)?.output).toBe(THIRD);
    expect(nodeForkPoints(run, "draft", "agent", checkpointOf(newest))).toEqual({ edit: 5, replay: 4 });
    const tried = opened(left, handed(CALL, "trace-try-call"));
    expect(tried).toMatchObject({ nodeId: "draft", step: 4 });
    expect(recordOf(tried)?.output).toBe(SECOND);
  });

  it("open the newest run, as before, when a row's start matches no saved run of the step (never seen to start, or not saved yet)", () => {
    const left: ThreadRoute = { ...route, nodeId: "draft", step: 2 };
    expect(startedStep(view, strip, "draft", null)).toBeUndefined();
    expect(startedStep(view, strip, "draft", at(70))).toBeUndefined();
    const unsaved = opened(left, ["draft", at(70)]);
    expect(unsaved).toMatchObject({ nodeId: "draft", step: undefined });
    expect(recordOf(unsaved)?.output).toBe(THIRD);
    // A link that names no step still reads the newest run.
    expect(recordOf({ ...route, nodeId: "draft" })?.output).toBe(THIRD);
  });
});

describe("Timing's rows of runs of a step that start within 50 ms of each other", () => {
  // Core stamps a record's start before the step's started event (workflow.ts records startedAt, then awaits the trace
  // sink), so a trace's run is the newest record that started at or before the trace's start, never a later one,
  // however close.
  const close = {
    id: "run_close", status: "succeeded", threadId: null,
    checkpoints: [
      cp("k0", "after_superstep", 0, ["draft"]), cp("k1", "after_superstep", 1, ["draft"]), cp("k2", "after_superstep", 2, ["draft"]),
      cp("k3", "after_superstep", 3, []), cp("k4", "finished", 3, [])
    ],
    steps: [
      step("input", "input", "succeeded", 0, 0, { input: { message: "Where is my order?" } }),
      step("draft", "agent", "succeeded", 1, 63, { output: "pass 1" }),
      step("draft", "agent", "succeeded", 2, 63.04, { output: "pass 2" }),
      step("draft", "agent", "succeeded", 3, 63.08, { output: "pass 3" })
    ]
  } as unknown as StudioRunView;
  const closeStrip = stepCheckpoints(runFromView(close));

  it("opens the run whose record started at or before the trace's start, not a later one that started nearer", () => {
    const first = occurrenceStep(close, closeStrip, "draft", 1);
    const second = occurrenceStep(close, closeStrip, "draft", 2);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // Pass 1's trace started 30 ms after its record, 10 ms before pass 2's record: pass 1.
    expect(startedStep(close, closeStrip, "draft", at(63.03))).toBe(first);
    // Pass 2's trace started 30 ms after its record, 10 ms before pass 3's record: pass 2.
    expect(startedStep(close, closeStrip, "draft", at(63.07))).toBe(second);
    // Pass 3 is the newest: no step, as before.
    expect(startedStep(close, closeStrip, "draft", at(63.11))).toBeUndefined();
  });
});
