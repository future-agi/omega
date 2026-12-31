// The step view of one run of a step that ran more than once says that run's evidence, never the newest run's (UX audit
// run-graph-2). Its status mark is its own run's, so a later run that failed or was cancelled neither marks it nor hides
// its output behind "Cancelled before it finished". An agent step's "It was told", "It was given" and "What it used"
// come from that run's own model and tool calls, and so does the call Try this call opens first. The LLM calls list
// stays every run's, as the story's row lists them.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { info: { capabilities: [] } }, gate: { kind: "offline" } }) }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("./open-call.js", () => ({ usePendingCall: () => 0, takeOpenCall: () => undefined }));
let host: ActionHost | undefined;
beforeEach(() => { vi.stubGlobal("document", new EventTarget()); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
import { STUDIO_CANCELLED_STEP_ERROR, type StudioCheckpoint, type StudioGraphDocument, type StudioNodeCall, type StudioRunView } from "@omega/studio-protocol/client";

// The page reads a step's calls from omega dev; here they are the three drafts' own: one model call in each run, and a
// tool call in the second. The list under "LLM calls" is the Calls tab's (calls/CallsTab.test.tsx). Settings for this
// step reads presets from a store that a server render cannot read, so this step offers none.
const fixture = vi.hoisted(() => {
  const at = (second: number) => new Date(Date.parse("2026-10-31T10:00:00.000Z") + second * 1000).toISOString();
  const model = (pass: number, word: string, second: number, tokens: number) => ({
    kind: "model", seq: pass * 2, at: at(second),
    call: {
      callId: `model_${pass}`, model: "vertex:gemini-3.5-flash", turn: 0, startedAt: at(second), durationMs: 400,
      usage: { inputTokens: tokens - 20, outputTokens: 20, totalTokens: tokens }, costUsd: null, toolCalls: [],
      content: {
        promptSource: "step-input", response: `Reply ${word}`,
        prompt: [{ role: "system", content: `Write a short reply. Rules for pass ${word}.` }, { role: "user", content: `The customer asked again, round ${word}.` }]
      }
    }
  });
  const tool = {
    kind: "tool", seq: 5, at: at(6),
    call: {
      callId: "tool_2", toolName: "lookup_order", source: "model", tag: "read-only", status: "succeeded", startedAt: at(6), durationMs: 50, progress: [],
      error: null, arguments: { order_id: "A-1001" }, result: { status: "late" }
    }
  };
  return { at, calls: [model(1, "one", 1.5, 100), model(2, "two", 5.5, 200), tool, model(3, "three", 9.5, 300)] };
});
vi.mock("../calls/useNodeCalls.js", () => ({
  useNodeCalls: (runId: string, nodeId: string) => ({
    calls: { runId, nodeId, contentLane: "local", throughSeq: 9, calls: nodeId === "draft" ? fixture.calls : [], streaming: null },
    live: null, problem: undefined
  })
}));
vi.mock("../calls/NodeCalls.js", () => ({ NodeCalls: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));

import { occurrenceStep } from "../node-panel/node-record.js";
import { runFromView, stepCheckpoints, type RunModel } from "../run/run-model.js";
import { outputCall, recordCalls } from "./step-calls.js";
import { StepView } from "./StepView.js";

const { at } = fixture;
const CALLS = fixture.calls as unknown as StudioNodeCall[];
const node = (id: string, kind: string, label: string, config: Record<string, unknown> = {}) =>
  ({ id, kind, label, localId: id, config, subgraph: null, description: null });
const step = (nodeId: string, kind: string, status: string, superstep: number, from: number, to: number, extra: Record<string, unknown> = {}) =>
  ({ nodeId, kind, status, superstep, startedAt: at(from), endedAt: at(to), input: null, ...extra });
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase, superstep, createdAt: at(superstep + 0.9), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});

// A router that ran twice: its first run chose to look the order up again, its second was stopped (cancelled) or failed.
const routerGraph = {
  nodes: [node("input", "input", "Input"), node("route", "decision", "Route the request"), node("lookup", "tool", "Look up order")], edges: []
} as unknown as StudioGraphDocument;
const routed = (error: string, status: string) => ({
  id: "run_route", status, threadId: null,
  checkpoints: [
    cp("c0", "after_superstep", 0, ["route"]), cp("c1", "after_superstep", 1, ["lookup"]), cp("c2", "after_superstep", 2, ["route"]), cp("c3", "failed", 3, [])
  ],
  steps: [
    step("input", "input", "succeeded", 0, 0, 0.5, { input: { message: "Where is my order?" } }),
    step("route", "decision", "succeeded", 1, 1, 1.5, { output: "Look the order up again" }),
    step("lookup", "tool", "succeeded", 2, 2, 2.5, { output: { status: "late" } }),
    step("route", "decision", "failed", 3, 3, 3.5, { error })
  ]
}) as unknown as StudioRunView;

// The same router, with a way back and a way on: each run says which one it took, by its own saved point.
const forkedGraph = {
  ...routerGraph,
  nodes: [...routerGraph.nodes, node("reply", "output", "Reply")],
  edges: [
    { id: "again", source: "route", target: "lookup", label: null, condition: { path: "output.found", equals: false } },
    { id: "on", source: "route", target: "reply", label: "found it", condition: null }
  ]
} as unknown as StudioGraphDocument;
const forked = {
  ...routed("", "succeeded"),
  checkpoints: [["again"], ["again"], ["on"]].map((matchedEdgeIds, index) => ({ ...cp(`c${index + 1}`, "after_superstep", index + 1, []), matchedEdgeIds })),
  steps: [
    step("route", "decision", "succeeded", 1, 1, 1.5, { output: { found: false } }),
    step("lookup", "tool", "succeeded", 2, 2, 2.5, { output: { status: "late" } }),
    step("route", "decision", "succeeded", 3, 3, 3.5, { output: { found: true } })
  ]
} as unknown as StudioRunView;

// A draft that ran three times, a check between each run; each run's calls began while it ran (the fixture's times).
const draftGraph = {
  nodes: [
    node("input", "input", "Input"), node("draft", "agent", "Draft reply", { model: "vertex:gemini-3.5-flash" }),
    node("check", "tool", "Check reply", { tool: "count_words" })
  ],
  edges: []
} as unknown as StudioGraphDocument;
const drafted = {
  id: "run_draft", status: "succeeded", threadId: null,
  checkpoints: [0, 1, 2, 3, 4, 5].map((superstep) => cp(`c${superstep}`, "after_superstep", superstep, [])),
  steps: [
    step("input", "input", "succeeded", 0, 0, 0.5, { input: { message: "Where is my order?" } }),
    step("draft", "agent", "succeeded", 1, 1, 3, { input: { message: "Where is my order?" }, output: "First draft of the reply" }),
    step("check", "tool", "succeeded", 2, 3.2, 4, { output: { ok: false } }),
    step("draft", "agent", "succeeded", 3, 5, 7, { input: { message: "Where is my order?" }, output: "Second draft of the reply" }),
    step("check", "tool", "succeeded", 4, 7.2, 8, { output: { ok: false } }),
    step("draft", "agent", "succeeded", 5, 9, 11, { input: { message: "Where is my order?" }, output: "Third draft of the reply" })
  ]
} as unknown as StudioRunView;

const stepPage = (run: RunModel, graph: StudioGraphDocument, nodeId: string, stepIndex: number | undefined) => (
  <StepView run={run} graph={graph} nodeId={nodeId} stepIndex={stepIndex} entryId="support" readOnly where={undefined}
    close={() => undefined} openFork={() => undefined} />
);
const stepView = (...args: Parameters<typeof stepPage>) => renderToStaticMarkup(stepPage(...args));

it("says where each run of a decision sent the turn, and on which condition", () => {
  const wentTo = (stepIndex: number) => /data-testid="step-went-to">(.*?)<\/p>/.exec(stepView(runFromView(forked), forkedGraph, "route", stepIndex))?.[1];
  expect(wentTo(0)).toBe("Went to <strong>Look up order</strong>: output.found = false");
  expect(wentTo(2)).toBe("Went to <strong>Reply</strong>: found it");
  expect(stepView(runFromView(forked), forkedGraph, "lookup", 1)).not.toContain("step-went-to");
});
const changedStepView = (...args: Parameters<typeof stepPage>) => {
  host = new ActionHost(() => stepPage(...args));
  click(host, "step-menu");
  click(host, "step-view-changes");
  return renderToStaticMarkup(host.tree);
};
/** The word of the status mark in the step view's title. */
const mark = (html: string) => html.match(/<h2[^>]*data-testid="step-view-title"[^>]*>([\s\S]*?)<\/h2>/)?.[1]?.match(/class="status-word">([^<]*)</)?.[1];
/** What one "It was told" or "It was given" says. */
const said = (html: string, testId: string) => html.match(new RegExp(`data-testid="${testId}">([\\s\\S]*?)</div>`))?.[1] ?? "";
const usedModel = (html: string) => html.match(/data-testid="step-used-model">([^<]*)</)?.[1];
const usedPart = (html: string) => html.match(/data-testid="step-used">([\s\S]*?)<\/section>/)?.[1] ?? "";

describe("the step view of an earlier run of a step whose later run did not succeed", () => {
  it("marks the earlier run by its own record and keeps its output when a later run was cancelled", () => {
    const run = runFromView(routed(STUDIO_CANCELLED_STEP_ERROR, "cancelled"));
    expect(run.nodes.route).toBe("cancelled");
    // Strip index 1 (c1) is the step that shows the router's first run.
    const html = stepView(run, routerGraph, "route", 1);
    expect(mark(html)).toBe("Done");
    expect(html).toContain("Look the order up again");
    expect(html).not.toContain('data-testid="step-did-cancelled"');
    // The newest run is the one the cancel stopped: that one says so.
    const newest = stepView(run, routerGraph, "route", undefined);
    expect(mark(newest)).toBe("Stopped");
    expect(newest).toContain('data-testid="step-did-cancelled"');
  });

  it("marks the earlier run Done, not Failed, when a later run of it failed", () => {
    const run = runFromView(routed("The router timed out", "failed"));
    expect(run.nodes.route).toBe("failed");
    const html = stepView(run, routerGraph, "route", 1);
    expect(mark(html)).toBe("Done");
    expect(html).toContain("Look the order up again");
    const newest = stepView(run, routerGraph, "route", undefined);
    expect(mark(newest)).toBe("Failed");
    expect(newest).toContain("The router timed out");
  });
});

describe("state changes belong to the displayed step occurrence", () => {
  // What changed is in its own chunk: loaded here first, as a page that has shown a step view has it.
  beforeAll(async () => { await import("./StateDiff.js"); await new Promise((resolve) => setTimeout(resolve, 0)); });
  const changedPart = (html: string) => html.match(/data-testid="step-state-diff"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";

  it("compares the selected occurrence with its previous checkpoint, not the newest state", () => {
    const html = changedPart(changedStepView(runFromView(drafted), draftGraph, "draft", 3));
    expect(html).toContain("What changed");
    expect(html).toContain('aria-label="Before at">&quot;c2&quot;</pre>');
    expect(html).toContain('aria-label="After at">&quot;c3&quot;</pre>');
    expect(html).not.toContain("c5");
  });

  it("uses the latest node occurrence rather than a finished checkpoint copy", () => {
    const view: StudioRunView = { ...drafted, checkpoints: [...drafted.checkpoints, cp("finished-copy", "finished", 6, [])] };
    const html = changedPart(changedStepView(runFromView(view), draftGraph, "draft", undefined));
    expect(html).toContain('aria-label="Before at">&quot;c4&quot;</pre>');
    expect(html).toContain('aria-label="After at">&quot;c5&quot;</pre>');
    expect(html).not.toContain("finished-copy");
  });

  it("uses the node's own checkpoint when another node ran after it", () => {
    const html = changedPart(changedStepView(runFromView(drafted), draftGraph, "check", 5));
    expect(html).toContain('aria-label="Before at">&quot;c3&quot;</pre>');
    expect(html).toContain('aria-label="After at">&quot;c4&quot;</pre>');
    expect(html).not.toContain("c5");
  });

  it("compares against the immediately preceding waiting checkpoint when present", () => {
    const view: StudioRunView = { ...drafted, checkpoints: [
      ...drafted.checkpoints.slice(0, 3), cp("wait-before-draft", "waiting", 3, ["draft"]), ...drafted.checkpoints.slice(3)
    ] };
    const html = changedPart(changedStepView(runFromView(view), draftGraph, "draft", 4));
    expect(html).toContain('aria-label="Before at">&quot;wait-before-draft&quot;</pre>');
    expect(html).toContain('aria-label="After at">&quot;c3&quot;</pre>');
  });

  it("keeps What changed out of the step until its menu item opens it, and offers no such item when nothing changed", () => {
    host = new ActionHost(() => stepPage(runFromView(drafted), draftGraph, "draft", 3));
    expect(renderToStaticMarkup(host.tree)).not.toContain("What changed");
    click(host, "step-menu");
    click(host, "step-view-changes");
    expect(renderToStaticMarkup(host.tree)).toContain("What changed in this step");
    click(host, "step-menu");
    click(host, "step-view-changes");
    expect(renderToStaticMarkup(host.tree)).not.toContain('data-testid="step-state-diff"');
    host.unmount();
    const same: StudioRunView = { ...drafted, checkpoints: drafted.checkpoints.map((checkpoint) => ({ ...checkpoint, state: { same: true } })) };
    host = new ActionHost(() => stepPage(runFromView(same), draftGraph, "draft", 3));
    click(host, "step-menu");
    expect(renderToStaticMarkup(host.tree)).not.toContain('data-testid="step-view-changes"');
  });

  it("offers Compare before and after, which opens the one Compare saved points drawer on this occurrence's two saved points", () => {
    let hash = "#/e/support?run=run_draft";
    const events: Event[] = [];
    vi.stubGlobal("window", {
      location: { get hash() { return hash; }, pathname: "/", search: "" },
      history: { replaceState: (_: unknown, __: string, url: string) => { hash = url.slice(url.indexOf("#")); } },
      dispatchEvent: (event: Event) => { events.push(event); return true; }
    });
    host = new ActionHost(() => stepPage(runFromView(drafted), draftGraph, "draft", 3));
    click(host, "step-menu");
    click(host, "step-view-compare");
    expect(decodeURIComponent(hash)).toContain("cmp=run_draft,c2,run_draft,c3");
    const request = events.find((event) => event.type === "omega-studio:open-drawer") as CustomEvent<{ drawer: string; runId: string }> | undefined;
    expect(request?.detail).toMatchObject({ drawer: "compare-checkpoints", runId: "run_draft" });
  });

  it("offers no Compare before and after for the input step", () => {
    host = new ActionHost(() => stepPage(runFromView(drafted), draftGraph, "input", 0));
    click(host, "step-menu");
    expect(renderToStaticMarkup(host.tree)).not.toContain('data-testid="step-view-compare"');
  });

  it("omits state changes for the input step", () => {
    const html = stepView(runFromView(drafted), draftGraph, "input", 0);
    expect(html).not.toContain("What changed");
    expect(html).not.toContain("No previous checkpoint");
  });

  it("does not borrow an earlier checkpoint for a step without an after-step checkpoint", () => {
    const view: StudioRunView = { ...drafted, checkpoints: drafted.checkpoints.slice(0, 5) };
    expect(stepView(runFromView(view), draftGraph, "draft", undefined)).not.toContain("What changed");
    expect(stepView(runFromView(routed("Timeout", "failed")), routerGraph, "route", undefined)).not.toContain("What changed");
  });

  it("shows no-change wording without an empty What changed section", () => {
    const view: StudioRunView = { ...drafted, checkpoints: drafted.checkpoints.map((checkpoint) => ({ ...checkpoint, state: { same: true } })) };
    const html = stepView(runFromView(view), draftGraph, "draft", 3);
    expect(html).toContain("No state change in this step.");
    expect(html).not.toContain("What changed");
  });

  it("explains a missing previous checkpoint without inventing changes", () => {
    const view: StudioRunView = { ...drafted, checkpoints: drafted.checkpoints.slice(5) };
    const html = stepView(runFromView(view), draftGraph, "draft", undefined);
    expect(html).toContain("No previous saved point to compare.");
    expect(html).not.toContain("What changed");
  });
});

describe("the step view of one run of an agent step that ran three times", () => {
  const run = runFromView(drafted);

  it("says what the middle run was told and given and what it used, from that run's own calls", () => {
    // Strip index 3 (c3) is the step that shows the draft's second run.
    const html = stepView(run, draftGraph, "draft", 3);
    expect(html).toContain("Second draft of the reply");
    expect(said(html, "step-told")).toContain("Rules for pass two.");
    expect(said(html, "step-told")).not.toContain("pass one");
    expect(said(html, "step-given")).toContain("The customer asked again, round two.");
    expect(said(html, "step-given")).not.toContain("round one");
    expect(usedModel(html)).toBe("gemini-3.5-flash · 1 model call · 200 tokens");
    expect(usedPart(html)).toContain("lookup_order");
    // The list under it is every run's calls, as the story's row lists them.
    expect(html).toContain("LLM calls (3) · and the 1 tool call they asked for");
  });

  it("says the first run's own evidence, with no tool call it did not make, and the newest run's with no step selected", () => {
    const first = stepView(run, draftGraph, "draft", 1);
    expect(said(first, "step-given")).toContain("round one.");
    expect(usedModel(first)).toBe("gemini-3.5-flash · 1 model call · 100 tokens");
    expect(usedPart(first)).not.toContain("lookup_order");
    const newest = stepView(run, draftGraph, "draft", undefined);
    expect(newest).toContain("Third draft of the reply");
    expect(said(newest, "step-told")).toContain("Rules for pass three.");
    expect(usedModel(newest)).toBe("gemini-3.5-flash · 1 model call · 300 tokens");
  });

  it("opens Try this call first on each run's own last model call, and gives no run another run's prompt", () => {
    const strip = stepCheckpoints(run);
    expect([1, 2, 3].map((occurrence) => occurrenceStep(drafted, strip, "draft", occurrence))).toEqual([1, 3, undefined]);
    const records = drafted.steps.filter((record) => record.nodeId === "draft");
    expect(records.map((record) => outputCall(recordCalls(CALLS, drafted, record))?.call.callId)).toEqual(["model_1", "model_2", "model_3"]);
    expect(recordCalls(CALLS, drafted, records[1]!).map((row) => row.call.callId)).toEqual(["model_2", "tool_2"]);
    // A call whose time says no run of the step belongs to none of them: what a run was given is then its record's input.
    expect(recordCalls(CALLS.map((row) => ({ ...row, at: "" })), drafted, records[1]!)).toEqual([]);
    // A step that ran once keeps every call it made.
    expect(recordCalls(CALLS, { steps: [records[0]!] }, records[0]!)).toEqual(CALLS);
  });
});

describe("a step not yet run in a paused run", () => {
  // A fork from edited state stops before its next step: that step waits to run, it is not "not run".
  const pausedView = {
    id: "run_paused", status: "paused", threadId: null, pause: { nextNodeIds: ["lookup"] },
    checkpoints: [cp("c0", "after_superstep", 0, ["route"]), cp("c1", "after_superstep", 1, ["lookup"])],
    steps: [
      step("input", "input", "succeeded", 0, 0, 0.5, { input: { message: "Where is my order?" } }),
      step("route", "decision", "succeeded", 1, 1, 1.5, { output: "Look the order up" })
    ]
  } as unknown as StudioRunView;
  // Without the declared graph, so the line under test is the step view's own (not the node's declared About).
  const graph = undefined as unknown as StudioGraphDocument;
  it("reads Waiting to run, not Not run", () => {
    const html = stepView(runFromView(pausedView), graph, "lookup", undefined);
    expect(html).toContain("Waiting to run");
    expect(html).not.toContain("Not run in this turn");
  });
  it("still reads Not run for a step a finished run skipped", () => {
    const done = { ...pausedView, status: "succeeded", pause: undefined } as unknown as StudioRunView;
    expect(stepView(runFromView(done), graph, "lookup", undefined)).toContain("Not run in this turn");
  });
});
