// Step times after a stop and a Continue (STUDIO-10X §6.4 item 3, calm rule 16): each row's time is the server's figure
// for the execution the run's record shows, never an attempt a stop cut short (verify6, blocking 1: "Step2 0.0 s" where
// the totals said step2#1 interrupted 0 ms, step2#2 succeeded 1208 ms); every wait a person was asked is a row, a
// withdrawn one and a pause point included, so the wait rows add up to the turn's "waiting for you"; the group line's
// time, the time waiting and the time stopped add up to the run line's.
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { shownSteps, shownTotals, stepTotals, type TurnTotals } from "../run/run-totals.js";
import { barShares, stepRows } from "./step-rows.js";
import { groupLine, groupWait, rowLook, workedMs } from "./StepsGroup.js";
import { timeWords } from "./run-line.js";

const T0 = Date.parse("2026-10-18T10:39:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const record = (nodeId: string, kind: string, status: string, superstep: number) =>
  ({ nodeId, kind, status, superstep, startedAt: at(superstep * 1000), endedAt: at(superstep * 1000 + 500), input: null });
const view = (steps: unknown[], status = "succeeded"): StudioRunView => ({ status, steps, checkpoints: [] }) as unknown as StudioRunView;
const total = (nodeId: string, occurrence: number, status: string, agentMs: number, ended: boolean, humanWaitMs = 0) => ({
  nodeId, occurrence, status, startedAt: at(0), endedAt: ended ? at(1) : null, agentMs, humanWaitMs, modelCalls: 0, toolCalls: 0,
  tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
});
const totals = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ runId: "r", status: "succeeded", steps, ...extra }) as unknown as TurnTotals;

const slow = { nodes: [
  { id: "input", kind: "input", label: null }, { id: "step1", kind: "function", label: "Step1" }, { id: "step2", kind: "function", label: "Step2" },
  { id: "final", kind: "output", label: null }
] } as unknown as StudioGraphDocument;

describe("shownSteps", () => {
  it("leaves out an attempt that never ended once its node ran again, and numbers the rest from 1 per node", () => {
    const steps = [total("input", 1, "succeeded", 1, true), total("step2", 1, "interrupted", 0, false), total("step2", 2, "succeeded", 1208, true)];
    expect(shownSteps(steps).map((step) => `${step.nodeId}#${step.occurrence}:${step.agentMs}`)).toEqual(["input#1:1", "step2#1:1208"]);
  });

  it("keeps an attempt that ended waiting for a person (the record keeps it too), and the attempt under way now", () => {
    const steps = [total("review", 1, "waiting", 3, true), total("review", 2, "succeeded", 9, true), total("step2", 1, "running", 40, false)];
    expect(shownSteps(steps).map((step) => `${step.nodeId}#${step.occurrence}`)).toEqual(["review#1", "review#2", "step2#1"]);
    // Live after a Continue: the cut attempt's time still grows on the server; it is never a step's.
    const live = [total("step2", 1, "running", 9000, false), total("step2", 2, "running", 300, false)];
    expect(shownSteps(live).map((step) => `${step.nodeId}#${step.occurrence}:${step.agentMs}`)).toEqual(["step2#1:300"]);
  });

  it("gives an attempt cut short and not run again yet no time: how long it ran is not known (the map's card and the row agree)", () => {
    const cut = totals([total("step1", 1, "succeeded", 1004, true), total("step2", 1, "interrupted", 0, false)], { status: "interrupted" });
    expect(shownTotals(cut).steps.map((step) => `${step.nodeId}#${step.occurrence}:${step.status}:${step.agentMs}`))
      .toEqual(["step1#1:succeeded:1004", "step2#1:interrupted:null"]);
    // One still under way (running) keeps its growing figure.
    expect(shownSteps([total("step2", 1, "running", 300, false)])[0]!.agentMs).toBe(300);
  });

  it("returns the same totals when no attempt was cut, so the map draws nothing again", () => {
    const same = totals([total("step1", 1, "succeeded", 5, true)]);
    expect(shownTotals(same)).toBe(same);
    const cut = totals([total("step1", 1, "interrupted", 0, false), total("step1", 2, "succeeded", 5, true)]);
    expect(shownTotals(cut).steps.map((step) => `${step.nodeId}#${step.occurrence}:${step.agentMs}`)).toEqual(["step1#1:5"]);
    expect(stepTotals(cut, "step1", 1)?.agentMs).toBe(5);
    expect(stepTotals(cut, "step1", 2)).toBeUndefined();
  });
});

describe("step rows after a stop and a Continue", () => {
  const server = totals([total("input", 1, "succeeded", 1, true), total("step1", 1, "succeeded", 1004, true),
    total("step2", 1, "interrupted", 0, false), total("step2", 2, "succeeded", 1208, true), total("final", 1, "succeeded", 2, true)]);

  it("reads Step2 against the attempt that finished (the worker or omega dev stopped under the first)", () => {
    const done = view([record("input", "input", "succeeded", 0), record("step1", "function", "succeeded", 1), record("step2", "function", "succeeded", 2),
      record("final", "output", "succeeded", 3)]);
    const rows = stepRows({ view: done, graph: slow, totals: server, decisions: [] });
    expect(rows.map((row) => `${row.title}:${row.status}:${row.durationMs}`)).toEqual(["Step1:done:1004", "Step2:done:1208"]);
    expect(barShares(rows).get("step:step2:1")).toBe(1);
  });

  it("shows no time on a step cut short before Continue: how long it ran is not known (never \"0.0 s\")", () => {
    const cut = totals([total("input", 1, "succeeded", 1, true), total("step1", 1, "succeeded", 1004, true), total("step2", 1, "interrupted", 0, false)],
      { status: "interrupted" });
    const read = view([record("input", "input", "succeeded", 0), record("step1", "function", "succeeded", 1)], "interrupted");
    const rows = stepRows({ view: read, status: "interrupted", graph: slow, totals: cut, decisions: [],
      executions: [{ nodeId: "step2", superstep: 2, status: "interrupted" }] });
    expect(rows.map((row) => `${row.title}:${row.status}:${row.durationMs}`)).toEqual(["Step1:done:1004", "Step2:interrupted:undefined"]);
  });

  it("counts the same while the stream still tells of the cut attempt and the one Continue ran", () => {
    const read = view([record("input", "input", "succeeded", 0), record("step1", "function", "succeeded", 1)], "running");
    // The stream told of the attempt that was cut (interrupted) and of the one Continue started.
    const twice = stepRows({ view: read, status: "succeeded", graph: slow, totals: server, decisions: [],
      executions: [{ nodeId: "step2", superstep: undefined, status: "interrupted" }, { nodeId: "step2", superstep: undefined, status: "done" }] });
    expect(twice.map((row) => `${row.key}:${row.durationMs}`)).toEqual(["step:step1:1:1004", "step:step2:1:1208"]);
    // One execution in that superstep, its frame updated by the attempt Continue started.
    const once = stepRows({ view: read, status: "succeeded", graph: slow, totals: server, decisions: [],
      executions: [{ nodeId: "step2", superstep: 2, status: "done" }] });
    expect(once.map((row) => `${row.key}:${row.durationMs}`)).toEqual(["step:step1:1:1004", "step:step2:1:1208"]);
  });
});

describe("every wait a person was asked is a row", () => {
  const tools = { nodes: [
    { id: "input", kind: "input", label: null }, { id: "assist", kind: "agent", label: "Assist" }, { id: "export", kind: "tool", label: "Export" },
    { id: "final", kind: "output", label: null }
  ] } as unknown as StudioGraphDocument;
  const ask = (id: string, from: number, to: number, decided: boolean): StudioInterrupt => ({
    id, runId: "r", threadId: "t", entryId: "support-tools", workflowId: "support-tools", kind: "tool", nodeId: "assist", label: "write_file", key: id,
    checkpointId: "cp", reason: "destructive", input: {}, answerSchema: null, breakpoint: null,
    tool: { toolName: "write_file", callId: id, inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"],
    status: decided ? "resolved" : "withdrawn", createdAt: at(from), updatedAt: at(to), expiresAt: null,
    resolution: decided ? { decision: "approve", reason: null, answer: null, actor: "local", resolvedAt: at(to), receiptId: "rc" } : null
  }) as unknown as StudioInterrupt;
  // verify6's wait-save-continue: a save while write_file waited (withdrawn after 12 113 ms), Continue, Approve (2 062 ms).
  const withdrawn = ask("w1", 1000, 13_113, false);
  const approved = ask("w1#2", 15_000, 17_062, true);
  const server = totals([total("input", 1, "succeeded", 1, true), total("assist", 1, "interrupted", 4, false),
    total("assist", 2, "succeeded", 847, true, 2062), total("export", 1, "succeeded", 369, true), total("final", 1, "succeeded", 2, true)],
  { wallMs: 17_062, agentMs: 1282, humanWaitMs: 14_175, idleMs: 1605 });
  const done = view([record("input", "input", "succeeded", 0), record("assist", "agent", "succeeded", 1), record("export", "tool", "succeeded", 2),
    record("final", "output", "succeeded", 3)]);

  it("shows the withdrawn question before the one decided, and Assist at the time of the attempt that finished", () => {
    const rows = stepRows({ view: done, graph: tools, totals: server, decisions: [approved, withdrawn] });
    expect(rows.map((row) => `${row.kind}:${row.title}:${row.durationMs}`))
      .toEqual(["wait:Withdrawn:12113", "wait:Approved by you:2062", "step:Assist:847", "step:Export:369"]);
    // The wait rows add up to the turn's time waiting for you, to the millisecond.
    const waited = rows.filter((row) => row.kind === "wait").reduce((sum, row) => sum + (row.durationMs ?? 0), 0);
    expect(waited).toBe(14_175);
    expect(rows[0]!.decision).toMatchObject({ withdrawn: true, about: "write_file", at: at(13_113) });
    expect(rowLook(rows[0]!)).toEqual({ word: "Withdrawn", icon: "hand", tone: "muted" });
    expect(rows[0]!.status).toBe("done");
  });

  it("says the group's time as the agent's: stopped time is the run line's to say, and the three add up to its total", () => {
    const rows = stepRows({ view: done, graph: tools, totals: server, decisions: [approved, withdrawn] });
    expect(groupLine("Support tools", rows, server, false)).toBe("Support tools worked on it · 2 steps · 1.3 s");
    expect(groupWait(server, false)).toBe("14.2 s waiting for you");
    expect(timeWords(server)).toBe("1.3 s run · 14.2 s waiting for you · 1.6 s stopped");
    expect(workedMs(server) + server.humanWaitMs + server.idleMs).toBe(server.wallMs);
    // Idle the run line does not say (under 0.1 s) stays in the group's time, so it still adds up.
    expect(workedMs({ agentMs: 2150, idleMs: 60 })).toBe(2210);
  });

  it("shows a pause point the turn stopped at as Paused, before the step it paused before, or after the one it paused after", () => {
    const pause = (id: string, nodeId: string, before: string[], after: string[], decided: boolean): StudioInterrupt => ({
      ...ask(id, 2000, 7000, decided), kind: "breakpoint", nodeId, label: null, tool: null,
      breakpoint: { before, after, nextNodeIds: before }, decisions: ["continue"],
      resolution: decided ? { decision: "continue", reason: null, answer: null, actor: "local", resolvedAt: at(7000), receiptId: "rc" } : null
    }) as unknown as StudioInterrupt;
    const before = pause("b1", "export", ["export"], [], true);
    const after = pause("b2", "assist", [], ["assist"], false);
    const rows = stepRows({ view: done, graph: tools, totals: server, decisions: [before, after] });
    expect(rows.map((row) => `${row.kind}:${row.title}:${row.durationMs}`))
      .toEqual(["step:Assist:847", "wait:Paused:5000", "wait:Paused:5000", "step:Export:369"]);
    expect(rowLook(rows[1]!)).toMatchObject({ word: "Paused", icon: "pause", tone: "muted" });
    // A turn stopped while paused before its first step: its group claims no step.
    const stopped = stepRows({ view: view([record("input", "input", "succeeded", 0)], "cancelled"), status: "cancelled", graph: tools, totals: undefined,
      decisions: [{ ...before, status: "withdrawn", resolution: null } as StudioInterrupt] });
    expect(stopped.map((row) => `${row.kind}:${row.title}`)).toEqual(["wait:Paused"]);
    expect(groupLine("Review gate", stopped, undefined, false, undefined, true)).toBe("Review gate started no step");
    // While it waits, a pause point is the pause bar's to say, never a row.
    const pending = { ...before, status: "pending", resolution: null } as StudioInterrupt;
    expect(stepRows({ view: done, graph: tools, totals: server, decisions: [pending] }).filter((row) => row.kind === "wait")).toEqual([]);
  });
});
