// Step rows (STUDIO-10X §6.4 item 3): one row per step that ran, named by its label (else its id humanized); the input
// and the answer are not steps; a person's time is its own row before the step that asked; a reused step has no time;
// a row's time is the server's figure for that execution; a step running now (from the stream) shows before its record.
import { describe, expect, it } from "vitest";
import { STUDIO_CANCELLED_STEP_ERROR, STUDIO_WORKER_EXIT_PREFIX, type StudioGraphDocument, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import type { TurnTotals } from "../run/run-totals.js";
import { barShares, finishedCount, humanize, stepCount, stepRows, whyStep } from "./step-rows.js";
import { groupLine, rowLook } from "./StepsGroup.js";

const step = (nodeId: string, kind: string, status: string, superstep: number, extra: Record<string, unknown> = {}) =>
  ({ nodeId, kind, status, superstep, startedAt: "2026-10-17T10:00:00.000Z", endedAt: "2026-10-17T10:00:01.000Z", input: null, ...extra });
const view = (steps: unknown[], lineage?: unknown): StudioRunView => ({ steps, checkpoints: [], ...(lineage === undefined ? {} : { lineage }) }) as unknown as StudioRunView;
const graph = { nodes: [
  { id: "lookup", kind: "tool", label: "Look up order" }, { id: "draft", kind: "agent", label: "Draft reply" },
  { id: "reply", kind: "agent", label: null }, { id: "final", kind: "output", label: "Answer" }, { id: "input", kind: "input", label: null }
] } as unknown as StudioGraphDocument;
const stepTotal = (nodeId: string, agentMs: number, humanWaitMs = 0) => ({
  nodeId, occurrence: 1, status: "succeeded", startedAt: null, endedAt: null, agentMs, humanWaitMs, modelCalls: 0, toolCalls: 0,
  tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
});
const totals = { steps: [stepTotal("lookup", 400), stepTotal("draft", 1100), stepTotal("reply", 700, 4100)] } as unknown as TurnTotals;
const decided: StudioInterrupt = {
  id: "i1", runId: "r", threadId: "t", entryId: "support", workflowId: "support", kind: "tool", nodeId: "reply", label: "write_file", key: "c1",
  checkpointId: "cp", reason: "destructive", input: {}, answerSchema: null, breakpoint: null,
  tool: { toolName: "write_file", callId: "c1", inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"], status: "resolved",
  createdAt: "2026-10-17T10:00:02.000Z", updatedAt: "2026-10-17T10:00:06.100Z", expiresAt: null,
  resolution: { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: "2026-10-17T10:00:06.100Z", receiptId: "rc" }
};

describe("stepRows", () => {
  const ran = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1), step("draft", "agent", "succeeded", 2),
    step("reply", "agent", "succeeded", 3), step("final", "output", "succeeded", 4)]);

  it("names steps by label or humanized id, leaving out the input and the answer", () => {
    const rows = stepRows({ view: ran, graph, totals: undefined, decisions: [] });
    expect(rows.map((row) => row.title)).toEqual(["Look up order", "Draft reply", "Reply"]);
    expect(stepCount(rows)).toBe(3);
    expect(rows.every((row) => row.durationMs === undefined)).toBe(true);
    expect(humanize("sync_crm")).toBe("Sync crm");
    expect(humanize("exportReport")).toBe("Export report");
  });

  it("takes each row's time from the totals and puts the person's time on its own row before the step that asked", () => {
    const rows = stepRows({ view: ran, graph, totals, decisions: [decided] });
    expect(rows.map((row) => [row.kind, row.title, row.durationMs])).toEqual([
      ["step", "Look up order", 400], ["step", "Draft reply", 1100], ["wait", "Approved by you", 4100], ["step", "Reply", 700]
    ]);
    expect(rows[2]!.decision).toMatchObject({ about: "write_file", interruptId: "i1" });
    // The bar is against the turn's longest step; a person's time has no bar and sets no scale.
    const shares = barShares(rows);
    expect(shares.get("wait:i1")).toBe(0);
    expect(shares.get("step:draft:1")).toBe(1);
    expect(shares.get("step:reply:1")).toBeCloseTo(700 / 1100);
  });

  it("counts the steps a fork took from its parent even when its own record holds only the new ones", () => {
    const fork = view([step("input", "input", "succeeded", 0), step("reply", "agent", "succeeded", 3)],
      { relation: "fork", inheritedNodeIds: ["input", "lookup", "draft"], editedNodeIds: ["draft"] });
    const rows = stepRows({ view: fork, graph, totals: undefined, decisions: [] });
    expect(rows.map((row) => [row.title, row.status])).toEqual([["Look up order", "reused"], ["Draft reply", "reused"], ["Reply", "done"]]);
    expect(stepCount(rows)).toBe(3);
    expect(groupLine("Support", rows, undefined, false, "paused")).toBe("Support is paused · 3 steps so far");
  });

  it("shows a step the fork is running once, as running, and not also as reused", () => {
    const fork = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1)],
      { relation: "fork", inheritedNodeIds: ["input", "lookup", "draft"], editedNodeIds: [] });
    const rows = stepRows({ view: fork, graph, status: "running", totals: undefined, decisions: [], live: { draft: "running" } });
    expect(rows.filter((row) => row.nodeId === "draft").map((row) => row.status)).toEqual(["running"]);
  });

  it("adds no row for a step the fork's record already holds, nor for the input", () => {
    const fork = view(ran.steps as unknown[], { relation: "fork", inheritedNodeIds: ["input", "lookup", "draft"], editedNodeIds: [] });
    expect(stepCount(stepRows({ view: fork, graph, totals: undefined, decisions: [] }))).toBe(3);
    const copy = view([step("reply", "agent", "succeeded", 3)], { relation: "copy", inheritedNodeIds: ["lookup"], editedNodeIds: [] });
    expect(stepCount(stepRows({ view: copy, graph, totals: undefined, decisions: [] }))).toBe(1);
    expect(stepCount(stepRows({ view: fork, graph: undefined, totals: undefined, decisions: [] }))).toBe(3);
  });

  it("marks steps a version took from the run it came from as reused, with no time", () => {
    const replay = view(ran.steps as unknown[], { relation: "replay", inheritedNodeIds: ["input", "lookup", "draft"] });
    const rows = stepRows({ view: replay, graph, totals, decisions: [] });
    expect(rows.map((row) => [row.title, row.status, row.durationMs])).toEqual([
      ["Look up order", "reused", undefined], ["Draft reply", "reused", undefined], ["Reply", "done", 700]
    ]);
  });

  it("shows a step running now; a step that waits says so itself, with no second row for the same wait", () => {
    const early = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1)]);
    const pending = { ...decided, status: "pending" as const, resolution: null };
    const rows = stepRows({ view: early, graph, totals: undefined, decisions: [pending], live: { lookup: "done", reply: "waiting" } });
    expect(rows.map((row) => [row.kind, row.title, row.status])).toEqual([["step", "Look up order", "done"], ["step", "Reply", "waiting"]]);
  });

  it("names the step a pending decision waits on when no step row shows it yet", () => {
    const early = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1)]);
    const approval = { ...decided, kind: "approval" as const, tool: null, label: "Reply", status: "pending" as const, resolution: null } as unknown as StudioInterrupt;
    const rows = stepRows({ view: early, graph, totals: undefined, decisions: [approval] });
    expect(rows.map((row) => [row.kind, row.title, row.status, row.decision?.about])).toEqual([
      ["step", "Look up order", "done", undefined], ["wait", "Waiting for you", "waiting", "Reply"]
    ]);
  });

  it("says which way a person decided on the wait row, once (its title is its word)", () => {
    const rejected = { ...decided, resolution: { ...decided.resolution!, decision: "reject" as const } };
    const ran = view([step("input", "input", "succeeded", 0), step("reply", "agent", "succeeded", 1)]);
    const row = stepRows({ view: ran, graph, totals: undefined, decisions: [rejected] })[0]!;
    expect(row.decision).toMatchObject({ word: "Rejected by you", kind: "reject" });
    expect(rowLook(row)).toEqual({ word: "Rejected by you", icon: "cross", tone: "error" });
    expect(rowLook(row).word).toBe(row.title);
  });

  it("shows the approval step a person rejected as Rejected, never Failed, and a step that failed for its own reason as Failed", () => {
    const gate = { failure: "approval_rejected", approvalId: "refund" };
    const rejected = view([step("input", "input", "succeeded", 0),
      step("lookup", "tool", "failed", 1, { error: "boom" }),
      step("draft", "approval", "failed", 2, { error: "Approval refund was rejected: too much", metadata: gate })]);
    const rows = stepRows({ view: rejected, graph, totals: undefined, decisions: [] });
    expect(rows.map((row) => [row.title, rowLook(row).word])).toEqual([["Look up order", "Failed"], ["Draft reply", "Rejected"]]);
    expect(rowLook(rows[1]!)).toMatchObject({ icon: "cross", tone: "error" });
  });

  it("shows the step a cancel aborted as Cancelled, never Failed, and counts only the steps that finished", () => {
    const aborted = step("draft", "agent", "failed", 2, { error: STUDIO_CANCELLED_STEP_ERROR });
    const cancelled = { ...view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1), aborted]), status: "cancelled" } as unknown as StudioRunView;
    const rows = stepRows({ view: cancelled, graph, totals: undefined, decisions: [] });
    expect(rows.map((row) => [row.title, row.status])).toEqual([["Look up order", "done"], ["Draft reply", "cancelled"]]);
    expect(rows[1]!.error).toBeUndefined();
    expect(finishedCount(rows)).toBe(1);
    // Why? opens the last agent step that answered, never the one the cancel aborted.
    expect(whyStep(rows)).toBeUndefined();
    const later = { ...view([step("input", "input", "succeeded", 0), step("draft", "agent", "succeeded", 1), { ...aborted, nodeId: "reply", superstep: 2 }]), status: "cancelled" } as unknown as StudioRunView;
    expect(whyStep(stepRows({ view: later, graph, totals: undefined, decisions: [] }))).toBe("draft");
    // A replay's reused agent step is still the one Why? opens (its calls are on the version it came from).
    const replay = view([step("input", "input", "succeeded", 0), step("draft", "agent", "succeeded", 1)], { relation: "replay", inheritedNodeIds: ["input", "draft"] });
    expect(whyStep(stepRows({ view: replay, graph, totals: undefined, decisions: [] }))).toBe("draft");
    // Why? opens the step that gave a reason (Support's Draft reply answers { route, reason }), not the last agent step;
    // with no step giving one, the last agent step that answered.
    const routed = view([
      step("input", "input", "succeeded", 0), step("draft", "agent", "succeeded", 1, { output: { content: '{"route":"refund","reason":"A-1001 was lost."}' } }),
      step("reply", "agent", "succeeded", 2, { output: { content: "Refunded." } })
    ]);
    expect(whyStep(stepRows({ view: routed, graph, totals: undefined, decisions: [] }), routed)).toBe("draft");
    expect(whyStep(stepRows({ view: routed, graph, totals: undefined, decisions: [] }))).toBe("reply");
    const plain = view([step("input", "input", "succeeded", 0), step("draft", "agent", "succeeded", 1, { output: { content: "Hi" } }),
      step("reply", "agent", "succeeded", 2, { output: { content: "Bye" } })]);
    expect(whyStep(stepRows({ view: plain, graph, totals: undefined, decisions: [] }), plain)).toBe("reply");
    // The step's own record says the cancel stopped it (its error is the cancel's), whatever the run's status says yet,
    // as the map reads it (run-model.ts statusesFromView).
    const stillRunning = { ...cancelled, status: "running" } as unknown as StudioRunView;
    expect(stepRows({ view: stillRunning, status: "cancelled", graph, totals: undefined, decisions: [] })[1]!.status).toBe("cancelled");
    expect(stepRows({ view: stillRunning, graph, totals: undefined, decisions: [] })[1]!.status).toBe("cancelled");
  });

  it("shows the step omega dev's stop cut off Interrupted (no error, no time), also above the attempt Continue finished", () => {
    const exit = `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}4811) stopped with omega dev; the run is interrupted and Continue finishes it from its last saved point.`;
    const cut = step("draft", "agent", "failed", 2, { error: exit });
    const stopped = { ...view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1), cut]), status: "interrupted" } as unknown as StudioRunView;
    const rows = stepRows({ view: stopped, graph, totals: undefined, decisions: [] });
    expect(rows.map((row) => [row.title, row.status, row.error])).toEqual([["Look up order", "done", undefined], ["Draft reply", "interrupted", undefined]]);
    expect(rowLook(rows[1]!)).toMatchObject({ word: "Interrupted" });
    const continued = { ...view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1), cut, step("draft", "agent", "succeeded", 2)]),
      status: "succeeded" } as unknown as StudioRunView;
    expect(stepRows({ view: continued, graph, totals: undefined, decisions: [] }).map((row) => [row.title, row.status]))
      .toEqual([["Look up order", "done"], ["Draft reply", "interrupted"], ["Draft reply", "done"]]);
    expect(JSON.stringify(stepRows({ view: continued, graph, totals: undefined, decisions: [] }))).not.toContain("pid");
  });

  it("keeps a step that failed for its own reason Failed in a cancelled turn, as the map does; only the step the cancel stopped is Cancelled", () => {
    // Two steps at once: Look up order fails on its own, then the cancel stops Draft reply (one-build's precise cancel).
    const steps = [step("input", "input", "succeeded", 0), step("lookup", "tool", "failed", 1, { error: "lookup timed out" }),
      step("draft", "agent", "failed", 1, { error: STUDIO_CANCELLED_STEP_ERROR })];
    const cancelled = { ...view(steps), status: "cancelled" } as unknown as StudioRunView;
    const rows = stepRows({ view: cancelled, graph, totals: undefined, decisions: [] });
    expect(rows.map((row) => [row.title, row.status, row.error])).toEqual([
      ["Look up order", "failed", "lookup timed out"], ["Draft reply", "cancelled", undefined]
    ]);
    // Followed live before the view has the records: the stream's executions say the same (a still-running one stops with
    // the turn; a failed one stays Failed).
    const live = stepRows({
      view: { ...view([step("input", "input", "succeeded", 0)]), status: "running" } as unknown as StudioRunView, status: "cancelled", graph,
      totals: undefined, decisions: [],
      executions: [{ nodeId: "lookup", superstep: 1, status: "failed" }, { nodeId: "draft", superstep: 1, status: "cancelled" }, { nodeId: "reply", superstep: 1, status: "running" }]
    });
    expect(live.map((row) => [row.title, row.status])).toEqual([["Look up order", "failed"], ["Draft reply", "cancelled"], ["Reply", "cancelled"]]);
  });

  it("says a stopped turn's steps so far in the present (waiting, paused, interrupted), and an ended turn's steps", () => {
    const one = stepRows({ view: view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1)]), graph, totals: undefined, decisions: [] });
    expect(groupLine("Support", one, undefined, false, "waiting")).toBe("Support is waiting for you · 1 step so far");
    expect(groupLine("Support", one, undefined, false, "paused")).toBe("Support is paused · 1 step so far");
    expect(groupLine("Support", one, undefined, false, "interrupted")).toBe("Support was interrupted · 1 step so far");
    expect(groupLine("Support", one, undefined, false)).toBe("Support worked on it · 1 step");
    expect(groupLine("Support", one, undefined, true)).toBe("Support is working on it · 1 step so far");
  });

  it("says a cancelled turn's steps started and finished, as its note does (never \"1 step\" beside \"before a step finished\")", () => {
    const aborted = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "failed", 1, { error: STUDIO_CANCELLED_STEP_ERROR })]);
    const none = stepRows({ view: aborted, status: "cancelled", graph, totals: undefined, decisions: [] });
    expect(groupLine("Slow steps", none, undefined, false, undefined, true)).toBe("Slow steps started 1 step · none finished");
    const later = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1), step("draft", "agent", "failed", 2, { error: STUDIO_CANCELLED_STEP_ERROR })]);
    const one = stepRows({ view: later, status: "cancelled", graph, totals: undefined, decisions: [] });
    expect(groupLine("Slow steps", one, undefined, false, undefined, true)).toBe("Slow steps started 2 steps · 1 finished");
  });

  it("says a running turn waits for you when a decision is asked before any step row (never \"is starting…\" beside it)", () => {
    const asked = { ...decided, nodeId: "reply", status: "pending", resolution: null } as StudioInterrupt;
    const rows = stepRows({ view: view([step("input", "input", "succeeded", 0)]), graph, totals: undefined, decisions: [asked] });
    expect(rows.map((row) => `${row.kind}:${row.status}`)).toEqual(["wait:waiting"]);
    expect(groupLine("Support", rows, undefined, true)).toBe("Support is waiting for you");
    expect(groupLine("Support", [], undefined, true)).toBe("Support is starting…");
  });

  it("keeps a decided wait right before the step that asked through every state of its resume (rows never change places)", () => {
    // The states the verifier's probe saw for a tool wait (support-tools), each a frame the page can hold: the decision is
    // known decided before the record or the stream says the step runs again.
    const pending = { ...decided, status: "pending", resolution: null } as StudioInterrupt;
    const asked = view([step("input", "input", "succeeded", 0), step("reply", "agent", "waiting", 1)]);
    const order = (rows: ReturnType<typeof stepRows>) => rows.map((row) => `${row.kind}:${row.nodeId}:${row.status}`);
    expect(order(stepRows({ view: asked, status: "waiting", graph, totals: undefined, decisions: [pending] }))).toEqual(["step:reply:waiting"]);
    // Decided while the store still says the run waits: the person's row first, the step still waiting for the run.
    expect(order(stepRows({ view: asked, status: "waiting", graph, totals: undefined, decisions: [decided] }))).toEqual(["wait:reply:done", "step:reply:waiting"]);
    // The run runs again and nothing waits for the step: it is resuming (Running), never "Waiting for you" beside "Approved by you".
    expect(order(stepRows({ view: asked, status: "running", graph, totals: undefined, decisions: [decided] }))).toEqual(["wait:reply:done", "step:reply:running"]);
    // The stream tells of the resumed execution (a later superstep): it takes the waiting record's place.
    const resumed = [{ nodeId: "reply", superstep: 2, status: "running" as const }];
    expect(order(stepRows({ view: asked, status: "running", graph, totals: undefined, decisions: [decided], executions: resumed, live: { reply: "running" } })))
      .toEqual(["wait:reply:done", "step:reply:running"]);
    // A view read with no record of the step yet, the page's statuses saying it runs: still the person's row first.
    expect(order(stepRows({ view: view([step("input", "input", "succeeded", 0)]), status: "running", graph, totals: undefined, decisions: [decided], live: { reply: "running" } })))
      .toEqual(["wait:reply:done", "step:reply:running"]);
    // Recorded done.
    const done = view([step("input", "input", "succeeded", 0), step("reply", "agent", "waiting", 1), step("reply", "agent", "succeeded", 2)]);
    expect(order(stepRows({ view: done, status: "running", graph, totals: undefined, decisions: [decided] }))).toEqual(["wait:reply:done", "step:reply:done"]);
  });

  it("keeps a step held by the run's other decision waiting after its own is decided (two decisions at once)", () => {
    const held = view([step("input", "input", "succeeded", 0), step("draft", "agent", "waiting", 1), step("reply", "agent", "waiting", 1)]);
    const other = { ...decided, id: "i2", nodeId: "draft", status: "pending", resolution: null } as StudioInterrupt;
    const rows = stepRows({ view: held, status: "waiting", graph, totals: undefined, decisions: [other, decided] });
    expect(rows.map((row) => `${row.kind}:${row.nodeId}:${row.status}`)).toEqual(["step:draft:waiting", "wait:reply:done", "step:reply:waiting"]);
  });

  it("never says a step waits for you once its turn ended: it stopped with the turn (cancelled, failed, interrupted)", () => {
    const gate = { id: "review", kind: "approval", label: "Review" };
    const g = { nodes: [...graph.nodes, gate] } as unknown as StudioGraphDocument;
    const steps = [step("input", "input", "succeeded", 0), step("draft", "agent", "succeeded", 1), step("review", "approval", "waiting", 2)];
    const approval = { ...decided, kind: "approval" as const, tool: null, nodeId: "review", label: "Review", status: "pending" as const, resolution: null } as unknown as StudioInterrupt;
    const at = (status: string, decisions: StudioInterrupt[] = []) =>
      stepRows({ view: { ...view(steps), status } as unknown as StudioRunView, graph: g, totals: undefined, decisions }).map((row) => [row.kind, row.title, row.status]);
    // While the turn waits, the step's own row says so (and no second row for the same wait).
    expect(at("waiting", [approval])).toEqual([["step", "Draft reply", "done"], ["step", "Review", "waiting"]]);
    // Cancelled while it waited (live, and the same after a reload): the record still says waiting, the row says Cancelled.
    expect(at("cancelled")).toEqual([["step", "Draft reply", "done"], ["step", "Review", "cancelled"]]);
    expect(at("cancelled", [approval])).toEqual([["step", "Draft reply", "done"], ["step", "Review", "cancelled"]]);
    expect(at("failed")).toEqual([["step", "Draft reply", "done"], ["step", "Review", "cancelled"]]);
    expect(at("interrupted")).toEqual([["step", "Draft reply", "done"], ["step", "Review", "interrupted"]]);
    // The live model can know of the end before the view does: its word wins.
    const waitingView = { ...view(steps), status: "waiting" } as unknown as StudioRunView;
    expect(stepRows({ view: waitingView, status: "cancelled", graph: g, totals: undefined, decisions: [approval] }).at(-1)!.status).toBe("cancelled");
    // A wait the stream told of (no record yet) in an ended turn, and a question still open there, say no "Waiting for you".
    const early = { ...view([step("input", "input", "succeeded", 0)]), status: "cancelled" } as unknown as StudioRunView;
    const rows = stepRows({ view: early, graph: g, totals: undefined, decisions: [approval],
      executions: [{ nodeId: "review", superstep: 1, status: "waiting" }] });
    expect(rows.some((row) => row.status === "waiting")).toBe(false);
  });

  it("keeps a failed step's error", () => {
    const failed = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "failed", 1, { error: "The CRM is unreachable." })]);
    expect(stepRows({ view: failed, graph, totals: undefined, decisions: [] })[0]).toMatchObject({ status: "failed", error: "The CRM is unreachable." });
  });

  it("keeps a step the stream says finished while the view has no record of it yet: rows never vanish, the count never goes back", () => {
    // The frames slow-steps sends, against the view the page last read (it lags the stream by one read).
    const slow = { nodes: [{ id: "input", kind: "input", label: null }, { id: "step1", kind: "agent", label: "Step 1" },
      { id: "step2", kind: "agent", label: "Step 2" }, { id: "final", kind: "output", label: null }] } as unknown as StudioGraphDocument;
    const read0 = view([step("input", "input", "succeeded", 0)]);
    const read1 = view([step("input", "input", "succeeded", 0), step("step1", "agent", "succeeded", 1)]);
    const ex = (nodeId: string, superstep: number, status: "running" | "done") => ({ nodeId, superstep, status });
    const shown = (v: StudioRunView, executions: ReturnType<typeof ex>[], status: "running" | "succeeded" = "running") =>
      stepRows({ view: v, status, graph: slow, totals: undefined, decisions: [], executions }).map((row) => `${row.nodeId}:${row.status}`);
    const frames = [
      shown(read0, [ex("input", 0, "done"), ex("step1", 1, "running")]),
      // step1 finished; the view is read again only after the checkpoint.
      shown(read0, [ex("input", 0, "done"), ex("step1", 1, "done")]),
      shown(read0, [ex("input", 0, "done"), ex("step1", 1, "done"), ex("step2", 2, "running")]),
      shown(read1, [ex("input", 0, "done"), ex("step1", 1, "done"), ex("step2", 2, "running")]),
      // step2 finished and the run ended before the last read.
      shown(read1, [ex("input", 0, "done"), ex("step1", 1, "done"), ex("step2", 2, "done")], "succeeded")
    ];
    expect(frames).toEqual([
      ["step1:running"], ["step1:done"], ["step1:done", "step2:running"], ["step1:done", "step2:running"], ["step1:done", "step2:done"]
    ]);
    // Keys stay the same once the view has the record, so a row is never remounted.
    const before = stepRows({ view: read0, graph: slow, totals: undefined, decisions: [], executions: [ex("step1", 1, "done")] });
    const after = stepRows({ view: read1, graph: slow, totals: undefined, decisions: [], executions: [ex("step1", 1, "done")] });
    expect(before.map((row) => row.key)).toEqual(after.map((row) => row.key));
  });

  it("shows an approval step once: its waiting record gives way to the execution that resumed it, after the person's row", () => {
    const gate = { nodes: [{ id: "input", kind: "input", label: null }, { id: "review", kind: "approval", label: "Review" }, { id: "final", kind: "output", label: null }] } as unknown as StudioGraphDocument;
    const approved = { ...decided, kind: "approval" as const, tool: null, label: null, nodeId: "review" } as unknown as StudioInterrupt;
    const waited = view([step("input", "input", "succeeded", 0), step("review", "approval", "waiting", 1)]);
    const pending = { ...approved, status: "pending", resolution: null } as unknown as StudioInterrupt;
    expect(stepRows({ view: waited, graph: gate, totals: undefined, decisions: [pending] }).map((row) => `${row.kind}:${row.status}`)).toEqual(["step:waiting"]);
    // Approved: the stream says review runs again in the next superstep before the view is read again.
    const resumed = stepRows({ view: waited, graph: gate, totals: undefined, decisions: [approved], executions: [{ nodeId: "review", superstep: 2, status: "running" }] });
    expect(resumed.map((row) => `${row.kind}:${row.title}:${row.status}`)).toEqual(["wait:Approved by you:done", "step:Review:running"]);
    // The view after the run keeps both records (waiting, then succeeded): still one step, the person's time before it.
    const done = view([step("input", "input", "succeeded", 0), step("review", "approval", "waiting", 1), step("review", "approval", "succeeded", 2), step("final", "output", "succeeded", 3)]);
    const rows = stepRows({ view: done, graph: gate, totals: undefined, decisions: [approved] });
    expect(rows.map((row) => `${row.kind}:${row.title}:${row.status}`)).toEqual(["wait:Approved by you:done", "step:Review:done"]);
    expect(stepCount(rows)).toBe(1);
    // Its occurrence counts the waiting record, as the run totals do, and is the same before and after the read.
    expect(rows[1]!.key).toBe(resumed[1]!.key);
    // A page status read before the approval (the node "waits") beside a record that has the resumed step: no second,
    // waiting row for the step, while the run goes on and once it ended.
    const going = { ...done, status: "running" } as unknown as StudioRunView;
    expect(stepRows({ view: going, graph: gate, totals: undefined, decisions: [approved], live: { review: "waiting" } }).map((row) => `${row.kind}:${row.status}`))
      .toEqual(["wait:done", "step:done"]);
    // The stream's executions place a node: a page status that says otherwise adds no row (a loop's second run is one).
    expect(stepRows({ view: going, graph: gate, totals: undefined, decisions: [approved], live: { review: "running" },
      executions: [{ nodeId: "review", superstep: 2, status: "done" }] }).map((row) => `${row.kind}:${row.status}`)).toEqual(["wait:done", "step:done"]);
    const ended = { ...done, status: "succeeded" } as unknown as StudioRunView;
    expect(stepRows({ view: ended, graph: gate, totals: undefined, decisions: [approved], live: { review: "waiting" } }).map((row) => `${row.kind}:${row.status}`))
      .toEqual(["wait:done", "step:done"]);
  });

  it("never shows an execution from before the view's newest superstep as new, but shows a sibling in that superstep", () => {
    const read = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1), step("draft", "agent", "succeeded", 2)]);
    const rows = stepRows({ view: read, graph, totals: undefined, decisions: [], executions: [
      { nodeId: "lookup", superstep: 1, status: "done" }, { nodeId: "reply", superstep: 1, status: "done" }, { nodeId: "reply", superstep: 3, status: "running" }
    ] });
    expect(rows.map((row) => `${row.nodeId}:${row.status}`)).toEqual(["lookup:done", "draft:done", "reply:running"]);
    // A parallel superstep: the view holds lookup@1, the stream says draft@1 still runs beside it.
    const sibling = stepRows({ view: view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1)]), graph, totals: undefined, decisions: [],
      executions: [{ nodeId: "lookup", superstep: 1, status: "done" }, { nodeId: "draft", superstep: 1, status: "running" }] });
    expect(sibling.map((row) => `${row.nodeId}:${row.status}`)).toEqual(["lookup:done", "draft:running"]);
  });

  it("drops an execution the stream never saw end once its node ran again (a Continue after a dead worker)", () => {
    const read = view([step("input", "input", "succeeded", 0), step("lookup", "tool", "succeeded", 1)]);
    const rows = stepRows({ view: read, graph, totals: undefined, decisions: [], executions: [
      { nodeId: "draft", superstep: 2, status: "running" }, { nodeId: "draft", superstep: 3, status: "running" }
    ] });
    expect(rows.map((row) => `${row.nodeId}:${row.status}`)).toEqual(["lookup:done", "draft:running"]);
    // A finished one is kept (a loop's earlier run the view has not recorded yet).
    const loop = stepRows({ view: read, graph, totals: undefined, decisions: [], executions: [
      { nodeId: "draft", superstep: 2, status: "done" }, { nodeId: "draft", superstep: 3, status: "running" }
    ] });
    expect(loop.map((row) => `${row.nodeId}:${row.status}`)).toEqual(["lookup:done", "draft:done", "draft:running"]);
  });
  it("U6: a subgraph pause row (nodeId = the root step that holds it) anchors Paused at that step, not at a root step of the child's name", () => {
    const pause: StudioInterrupt = {
      ...decided, id: "bp", kind: "breakpoint", nodeId: "review", label: null, childNodeId: "review:check", childLabel: null, tool: null,
      decisions: ["continue"], reason: "The graph paused before review:check.",
      breakpoint: { before: ["review:check"], after: [], nextNodeIds: ["review:check"] },
      resolution: { decision: "continue", reason: null, answer: null, actor: "local", resolvedAt: "2026-10-17T10:00:06.100Z", receiptId: "rc" }
    };
    const rows = stepRows({ view: view([step("check", "tool", "succeeded", 1), step("review", "workflow", "succeeded", 2)]),
      graph: { nodes: [{ id: "check", kind: "tool", label: null }, { id: "review", kind: "workflow", label: null }] } as unknown as StudioGraphDocument,
      totals: undefined, decisions: [pause] });
    expect(rows.map((row) => `${row.kind}:${row.nodeId}`)).toEqual(["step:check", "wait:review", "step:review"]);
    expect(rows[1]!.title).toBe("Paused");
  });
});

describe("a reused step's line", () => {
  it("says in plain words that the step was kept and not run again, with no raw 'came from' wording", async () => {
    const { stepRowLines } = await import("./StepsGroup.js");
    const line = stepRowLines({ kind: "step", status: "reused", nodeId: "draft", nodeKind: "agent", title: "Draft", occurrence: 1 } as never, undefined, undefined);
    expect(line.meta?.text).toBe("Kept as it was, not run again");
    expect(line.meta?.text).not.toMatch(/came from/);
  });

  it("draws that line in the page's own type, wrapping, so it is no stray code-looking text on a phone", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("./story.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.step-row\[data-status="reused"\] \.step-meta\s*\{[^}]*font-family:\s*inherit[^}]*white-space:\s*normal/);
  });
});
