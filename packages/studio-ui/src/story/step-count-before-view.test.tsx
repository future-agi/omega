// Before GET /runs/:id loads an ended turn's view, input and answer end steps are absent from listedRows and endSteps.
// An ended turn omits its step count rather than painting a lower number, and a cancelled turn's note reads "Cancelled."
// before the view arrives. Running, paused, and view-loaded turns keep their full counts.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { STUDIO_CANCELLED_STEP_ERROR, type StudioGraphDocument, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import type { TurnTotals } from "../run/run-totals.js";
import { endSteps, finishedCount, listedRows, stepRows, turnRows, type StepRow } from "./step-rows.js";
import { groupLine, StepsGroup, type StopKind } from "./StepsGroup.js";
import { cancelledNote, TurnView } from "./TurnView.js";
import type { TurnVersion } from "./turn-model.js";
import type { ConversationRunRecord } from "./useConversation.js";

const at = "2026-11-29T10:00:00.000Z";
const step = (nodeId: string, kind: string, status: string, superstep: number, extra: Record<string, unknown> = {}) => ({
  nodeId, kind, status, superstep, startedAt: at, endedAt: "2026-11-29T10:00:01.000Z", input: null, output: { text: "ok" }, ...extra
});
const graph = {
  nodes: [
    { id: "input", kind: "input", label: "Input" },
    { id: "lookup", kind: "tool", label: "Look up order" },
    { id: "draft", kind: "agent", label: "Draft reply" },
    { id: "output", kind: "output", label: "Output" }
  ]
} as unknown as StudioGraphDocument;

const totals: TurnTotals = {
  runId: "run_1", status: "succeeded", live: false, wallMs: 2900, agentMs: 2900, humanWaitMs: 0, idleMs: 0,
  waits: 0, modelCalls: 0, toolCalls: 1, models: [],
  tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
  cost: { usd: null, pricedCalls: 0, unpriced: [] },
  steps: []
};

const twoDoneRows: readonly StepRow[] = [
  { key: "step:lookup:1", kind: "step", nodeId: "lookup", occurrence: 1, status: "done", title: "Look up order", nodeKind: "tool", durationMs: 1200 },
  { key: "step:draft:1", kind: "step", nodeId: "draft", occurrence: 1, status: "done", title: "Draft reply", nodeKind: "agent", durationMs: 1700 }
];
const twoCancelledRows: readonly StepRow[] = [
  { key: "step:lookup:1", kind: "step", nodeId: "lookup", occurrence: 1, status: "done", title: "Look up order", nodeKind: "tool", durationMs: 1200 },
  { key: "step:draft:1", kind: "step", nodeId: "draft", occurrence: 1, status: "cancelled", title: "Draft reply", nodeKind: "agent", durationMs: undefined }
];
const runningRows: readonly StepRow[] = [
  { key: "step:lookup:1", kind: "step", nodeId: "lookup", occurrence: 1, status: "done", title: "Look up order", nodeKind: "tool", durationMs: 1200 },
  { key: "step:draft:1", kind: "step", nodeId: "draft", occurrence: 1, status: "running", title: "Draft reply", nodeKind: "agent", durationMs: undefined }
];

const pauseInterrupt: StudioInterrupt = {
  id: "bp", runId: "run_1", threadId: "t1", entryId: "support", workflowId: "support", kind: "breakpoint", nodeId: "draft", label: null, key: "bp",
  checkpointId: "cp", reason: "Paused before Draft reply.", input: {}, answerSchema: null, tool: null, decisions: ["continue"],
  breakpoint: { before: ["draft"], after: [], nextNodeIds: ["draft"] }, status: "pending",
  createdAt: at, updatedAt: at, expiresAt: null, resolution: null
} as unknown as StudioInterrupt;

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const version: TurnVersion = { runId: "run_1", number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined };
const noop = () => undefined;

const renderGroup = (opts: {
  readonly rows: readonly StepRow[];
  readonly totals: TurnTotals | undefined;
  readonly view: StudioRunView | undefined;
  readonly running: boolean;
  readonly stopped?: StopKind | undefined;
  readonly cancelled?: boolean;
}) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <StepsGroup runId="run_1" agent="Support" rows={opts.rows} totals={opts.totals} view={opts.view} graph={graph}
      running={opts.running} stopped={opts.stopped} cancelled={opts.cancelled === true} level="answers"
      changed="" selectedNodeId={undefined} onSelectNode={noop} />
  </ConnectionProvider>
);

const renderTurn = (record: ConversationRunRecord) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <TurnView turn={{ number: 1, versions: [version] }} version={version} record={record} parent={undefined} agent="Support"
      graph={graph} selected={false} saysPageStatus={false} atRest={false} last={true} level="answers" setLevel={noop}
      canRetry={false} selectedNodeId={undefined} link="#/t/t1?run=run_1" onSelectNode={noop} onWhy={noop}
      onPickVersion={noop} onRetried={noop} onDecided={noop} canOpenRecord={true} primary={{ kind: "composer" }}
      activeDecision={undefined} onChooseDecision={noop} onRetryPlan={noop} />
  </ConnectionProvider>
);

const lineOf = (html: string) => /<span class="steps-line">([^<]*)<\/span>/.exec(html)?.[1];
const cancelledNoteOf = (html: string) => /data-testid="turn-cancelled"[^>]*>([^<]*)<\/p>/.exec(html)?.[1];

describe("turn step count before the run view loads", () => {
  it("omits the step count for an ended turn while its view is undefined, then paints the full count once loaded", () => {
    const before = lineOf(renderGroup({ rows: twoDoneRows, totals, view: undefined, running: false }));
    expect(before).toBe("Support worked on it · 2.9 s");
    expect(before).not.toContain("2 steps");
    expect(before).not.toMatch(/\d+ steps?/);
    expect(groupLine("Support", twoDoneRows, totals, false, undefined, false, 0, false)).toBe("Support worked on it · 2.9 s");
    expect(groupLine("Support", twoDoneRows, undefined, false, undefined, false, 0, false)).toBe("Support worked on it");

    const loadedView = {
      status: "succeeded", checkpoints: [],
      steps: [
        step("input", "input", "succeeded", 0),
        step("lookup", "tool", "succeeded", 1),
        step("draft", "agent", "succeeded", 2),
        step("output", "output", "succeeded", 3)
      ]
    } as unknown as StudioRunView;
    const after = lineOf(renderGroup({ rows: twoDoneRows, totals, view: loadedView, running: false }));
    expect(after).toBe("Support worked on it · 4 steps · 2.9 s");
  });

  it("omits the step count for a cancelled turn while its view is undefined, then paints the full count once loaded", () => {
    const before = lineOf(renderGroup({ rows: twoCancelledRows, totals, view: undefined, running: false, cancelled: true }));
    expect(before).toBe("Support started on it · 2.9 s");
    expect(before).not.toContain("started 2 steps");
    expect(before).not.toMatch(/\d+ steps?/);
    expect(groupLine("Support", twoCancelledRows, totals, false, undefined, true, 0, false)).toBe("Support started on it · 2.9 s");
    expect(groupLine("Support", twoCancelledRows, undefined, false, undefined, true, 0, false)).toBe("Support started on it");

    const loadedView = {
      status: "cancelled", checkpoints: [],
      steps: [
        step("input", "input", "succeeded", 0),
        step("lookup", "tool", "succeeded", 1),
        step("draft", "agent", "failed", 2, { error: STUDIO_CANCELLED_STEP_ERROR })
      ]
    } as unknown as StudioRunView;
    const after = lineOf(renderGroup({ rows: twoCancelledRows, totals, view: loadedView, running: false, cancelled: true }));
    expect(after).toBe("Support started 3 steps · 2 finished · 2.9 s");
  });

  it("reads 'Cancelled.' on TurnView before the view loads, then cancelledNote(finishedCount(rows) + endSteps(view)) once loaded", () => {
    const beforeRecord: ConversationRunRecord = {
      runId: "run_1", status: "cancelled", view: undefined, totals: undefined, decisions: [],
      live: {
        runId: "run_1", status: "cancelled", nodes: { lookup: "done", draft: "cancelled" },
        executions: [{ nodeId: "lookup", superstep: 1, status: "done" }, { nodeId: "draft", superstep: 2, status: "cancelled" }],
        checkpoints: [], view: undefined, replayed: true
      }
    };
    expect(finishedCount(turnRows(beforeRecord, graph))).toBe(1);
    const beforeHtml = renderTurn(beforeRecord);
    expect(cancelledNoteOf(beforeHtml)).toBe("Cancelled.");
    expect(lineOf(beforeHtml)).toBe("Support started on it");

    const loadedView = {
      id: "run_1", workflowId: "support", traceId: "", status: "cancelled",
      createdAt: at, updatedAt: at, startedAt: at, endedAt: at, output: null,
      supersteps: 2, checkpoints: [], threadId: "t1", entryId: "support",
      steps: [
        step("input", "input", "succeeded", 0),
        step("lookup", "tool", "succeeded", 1),
        step("draft", "agent", "failed", 2, { error: STUDIO_CANCELLED_STEP_ERROR })
      ]
    } as unknown as StudioRunView;
    const afterRecord: ConversationRunRecord = {
      runId: "run_1", status: "cancelled", view: loadedView, totals: undefined, decisions: [], live: undefined
    };
    const afterRows = turnRows(afterRecord, graph);
    const afterHtml = renderTurn(afterRecord);
    expect(cancelledNoteOf(afterHtml)).toBe(cancelledNote(finishedCount(afterRows) + endSteps(loadedView)));
    expect(cancelledNoteOf(afterHtml)).toBe("Cancelled after 2 steps.");
  });
});

describe("a turn cancelled while paused, with only its wait row", () => {
  it("reads 'started on it' before its view loads, not 'started no step', then today's line once loaded", () => {
    const waitOnly = [
      { key: "wait:bp", kind: "wait", nodeId: "draft", occurrence: 1, status: "done", title: "Paused before Draft reply" }
    ] as unknown as readonly StepRow[];
    const before = lineOf(renderGroup({ rows: waitOnly, totals, view: undefined, running: false, cancelled: true }));
    expect(before).toBe("Support started on it · 2.9 s");
    expect(before).not.toContain("no step");

    const loadedView = {
      status: "cancelled", checkpoints: [],
      steps: [step("input", "input", "succeeded", 0)]
    } as unknown as StudioRunView;
    const after = lineOf(renderGroup({ rows: waitOnly, totals, view: loadedView, running: false, cancelled: true }));
    expect(after).toBe(groupLine("Support", listedRows(waitOnly, loadedView, graph, totals), totals, false, undefined, true));
  });
});

describe("step count guards", () => {
  it("keeps a running turn's 'so far' count", () => {
    const runningView = {
      status: "running", checkpoints: [],
      steps: [step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1)]
    } as unknown as StudioRunView;
    expect(lineOf(renderGroup({ rows: runningRows, totals: undefined, view: runningView, running: true }))).toBe("Support is working on it · 3 steps so far");
    expect(lineOf(renderGroup({ rows: runningRows, totals: undefined, view: undefined, running: true }))).toBe("Support is working on it · 2 steps so far");
    expect(groupLine("Support", runningRows, undefined, true, undefined, false, 0, false)).toBe("Support is working on it · 2 steps so far");
  });

  it("keeps a paused turn's count (steps that ran, excluding the step it is paused before)", () => {
    const pausedView = {
      status: "paused", checkpoints: [],
      steps: [step("input", "input", "succeeded", 0)],
      pause: { kind: "breakpoint", checkpointId: "cp", before: ["draft"], after: [], nextNodeIds: ["draft"], reason: "Paused before Draft reply." }
    } as unknown as StudioRunView;
    const rows = stepRows({ view: pausedView, status: "paused", graph, totals: undefined, decisions: [pauseInterrupt], live: { draft: "paused" } });
    expect(lineOf(renderGroup({ rows, totals: undefined, view: pausedView, running: false, stopped: "paused" }))).toBe("Support is paused · 1 step so far");
    const pausedRows: readonly StepRow[] = [
      { key: "step:lookup:1", kind: "step", nodeId: "lookup", occurrence: 1, status: "done", title: "Look up order", nodeKind: "tool", durationMs: 1200 },
      { key: "step:draft:1", kind: "step", nodeId: "draft", occurrence: 1, status: "paused", title: "Draft reply", nodeKind: "agent", durationMs: undefined }
    ];
    expect(lineOf(renderGroup({ rows: pausedRows, totals: undefined, view: undefined, running: false, stopped: "paused" }))).toBe("Support is paused · 1 step so far");
    expect(groupLine("Support", pausedRows, undefined, false, "paused", false, 0, false)).toBe("Support is paused · 1 step so far");
  });

  it("keeps an ended turn's text with its view loaded and the zero-row case", () => {
    const loadedView = {
      status: "succeeded", checkpoints: [],
      steps: [
        step("input", "input", "succeeded", 0),
        step("lookup", "tool", "succeeded", 1),
        step("draft", "agent", "succeeded", 2),
        step("output", "output", "succeeded", 3)
      ]
    } as unknown as StudioRunView;
    expect(lineOf(renderGroup({ rows: twoDoneRows, totals, view: loadedView, running: false }))).toBe("Support worked on it · 4 steps · 2.9 s");
    expect(lineOf(renderGroup({ rows: twoDoneRows, totals: undefined, view: loadedView, running: false }))).toBe("Support worked on it · 4 steps");
    expect(groupLine("Support", [], totals, false, undefined, false)).toBe("Support ran no step · 2.9 s");
    expect(groupLine("Support", [], totals, false, undefined, true)).toBe("Support started no step · 2.9 s");
  });
});
