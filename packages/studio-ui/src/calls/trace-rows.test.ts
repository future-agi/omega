// A turn's trace tree as Timing rows (STUDIO-10X §6.14, P22, calm rules 9, 15 and 16): steps named as the story names
// them, never by node id; each step's model and tool calls indented under it, numbered per step; waits hatched and
// never agent time; bars at the server's real offsets, so the two researchers who ran side by side start at the same
// x; tokens and cost as the server counted them, a cost only where a price exists ("not priced" otherwise, with why);
// no run id, node id or file path in any word.
import { describe, expect, it } from "vitest";
import type {
  StudioCostTotals, StudioModelCall, StudioTokenTotals, StudioTraceModelCall, StudioTraceStep, StudioTraceToolCall, StudioTraceTree, StudioTraceWait
} from "@omega/studio-protocol/client";
import { filterTraceRows, isChildCall, modelCallsOf, offsetWords, traceCostWords, traceTokenWords, traceTreeRows, unpricedWhy } from "./trace-rows.js";

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number | null) => (ms === null ? null : new Date(T0 + ms).toISOString());
const tokens = (input: number, output: number, reportedCalls = 1): StudioTokenTotals => ({ input, output, reasoning: 0, total: input + output, reportedCalls });
const priced = (usd: number, calls = 1): StudioCostTotals => ({ usd, pricedCalls: calls, unpriced: [] });
const unpriced = (model: string, calls = 1): StudioCostTotals => ({ usd: null, pricedCalls: 0, unpriced: [{ model, calls, reason: "no-price", pricedNow: false }] });
const base = (id: string, nodeId: string, parentId: string | null, from: number | null, took: number | null, status: StudioTraceStep["status"] = "succeeded") => ({
  id, parentId, nodeId, occurrence: 1, status, startedAt: at(from), endedAt: from === null || took === null ? null : at(from + took),
  offsetMs: from, durationMs: took
});
const step = (nodeId: string, from: number, took: number, extra: Partial<StudioTraceStep> = {}): StudioTraceStep => ({
  ...base(`step:${nodeId}:1`, nodeId, null, from, took), kind: "step", nodeKind: "agent", input: { topic: "refunds" }, output: { notes: "ok" }, error: null,
  agentMs: took, humanWaitMs: 0, modelCalls: 0, toolCalls: 0, tokens: tokens(0, 0, 0), cost: { usd: null, pricedCalls: 0, unpriced: [] }, ...extra
});
const OPEN_ROUTER = "openrouter:google/gemini-3.5-flash";
const modelCall = (callId: string, nodeId: string, from: number, took: number, cost: StudioCostTotals, model = OPEN_ROUTER): StudioTraceModelCall => {
  const call: StudioModelCall = {
    callId, model, turn: 0, startedAt: at(from), durationMs: took, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    costUsd: cost.usd, toolCalls: [], content: { promptSource: "step-input", prompt: [{ role: "system", content: "Find numbers." }], response: "41 refunds" }
  };
  return { ...base(callId, nodeId, `step:${nodeId}:1`, from, took), kind: "model", call, tokens: tokens(100, 20), cost };
};
const toolCall = (callId: string, nodeId: string, from: number, took: number, args: Record<string, string>): StudioTraceToolCall => ({
  ...base(`tool:${callId}`, nodeId, `step:${nodeId}:1`, from, took), kind: "tool",
  call: { callId, toolName: "acme_numbers", source: "model", tag: "read-only", status: "succeeded", startedAt: at(from), durationMs: took, progress: [], error: null,
    arguments: args, result: { refunds: 41 } }
});
const wait: StudioTraceWait = {
  ...base("wait:i1", "writer", null, 600, 4100, "waited"), kind: "wait", waitKind: "tool", label: "issue_refund", decision: "approve", withdrawn: false
};

/** Research team: numbers and policies side by side from 10 ms, an approval, then the writer. */
const TREE: StudioTraceTree = {
  runId: "workflow_run_0123456789abcdef", status: "succeeded", live: false, contentLane: "local", throughSeq: 30,
  startedAt: at(0), endedAt: at(5600), wallMs: 5600, agentMs: 1500, humanWaitMs: 4100, idleMs: 0, modelCalls: 4, toolCalls: 1,
  tokens: tokens(400, 80, 4), cost: { usd: 0.0003, pricedCalls: 2, unpriced: [{ model: OPEN_ROUTER, calls: 2, reason: "no-price", pricedNow: false }] },
  nodes: [
    step("numbers", 10, 390, { modelCalls: 2, toolCalls: 1, tokens: tokens(200, 40, 2), cost: priced(0.0003, 2) }),
    modelCall("model_n_0", "numbers", 20, 180, priced(0.00012), "vertex:gemini-3.5-flash"),
    toolCall("n1", "numbers", 205, 10, { metric: "a very long metric name that the row shortens because the label column is narrow" }),
    modelCall("model_n_1", "numbers", 220, 180, priced(0.00018), "vertex:gemini-3.5-flash"),
    step("policies", 10, 490, { modelCalls: 1, tokens: tokens(100, 20), cost: unpriced(OPEN_ROUTER) }),
    modelCall("model_p_0", "policies", 20, 470, unpriced(OPEN_ROUTER)),
    wait,
    step("writer", 4700, 900, { modelCalls: 1, tokens: tokens(100, 20), cost: unpriced(OPEN_ROUTER) }),
    modelCall("model_w_0", "writer", 4710, 880, unpriced(OPEN_ROUTER))
  ]
};
const LABELS: Record<string, string> = { numbers: "Find the numbers", policies: "Read the policies", writer: "Write the brief" };
const title = (nodeId: string) => LABELS[nodeId] ?? nodeId;

describe("a turn's trace tree as Timing rows", () => {
  // The wait's interrupt was decided on this machine (its record's actor "local"), as the run's interrupts say.
  const timing = traceTreeRows(TREE, title, new Map([["i1", "local"]]));

  it("names steps as the story does, nests each step's calls under it and numbers its model calls", () => {
    expect(timing.rows.map((row) => [row.depth, row.kind, row.label.split("(")[0]])).toEqual([
      [0, "run", "Whole turn"], [0, "step", "Find the numbers"], [1, "model", "Model call 1 · gemini-3.5-flash"], [1, "tool", "acme_numbers"],
      [1, "model", "Model call 2 · gemini-3.5-flash"], [0, "step", "Read the policies"], [1, "model", "Model call 1 · google/gemini-3.5-flash"],
      [0, "wait", "Approved by you"], [0, "step", "Write the brief"], [1, "model", "Model call 1 · google/gemini-3.5-flash"]
    ]);
  });

  it("puts each bar at its real offset: the two researchers start at the same x (P22)", () => {
    const numbers = timing.rows.find((row) => row.name === "numbers")!;
    const policies = timing.rows.find((row) => row.name === "policies")!;
    expect(numbers.left).toBe(policies.left);
    expect(numbers.left).toBeCloseTo((10 / 5600) * 100, 6);
    expect(policies.width).toBeCloseTo((490 / 5600) * 100, 6);
    expect(offsetWords(TREE.nodes[4]!)).toBe("+0.0 s");
    expect(offsetWords(TREE.nodes[8]!)).toBe("+4.7 s");
  });

  it("hatches a person's wait and keeps it out of agent time; the header line says both apart, with wall-clock", () => {
    expect(timing.rows.filter((row) => row.hatched).map((row) => row.kind)).toEqual(["wait"]);
    expect(timing.hasWaits).toBe(true);
    expect(timing.summary).toBe("5.6 s wall-clock · agent 1.5 s · waiting for you 4.1 s · 4 model calls · 1 tool call · 480 tokens · cost: 2 of 4 calls priced ($0.0003)");
    expect(timing.rows.find((row) => row.kind === "wait")!.meta).toBe("issue_refund in Write the brief · 4.1 s");
  });

  it("says each step's and call's tokens and cost as the server counted them: priced, or not priced with why", () => {
    expect(timing.rows.find((row) => row.name === "numbers")!.meta).toBe("Done · 0.4 s · 240 tokens · $0.0003");
    expect(timing.rows.find((row) => row.name === "policies")!.meta).toBe("Done · 0.5 s · 120 tokens · No price set for openrouter:google/gemini-3.5-flash");
    expect(timing.rows.find((row) => row.id === "model_n_0")!.meta).toBe("Done · 0.2 s · 120 tokens · $0.0001");
    expect(unpricedWhy(unpriced(OPEN_ROUTER))).toBe(`No price set for ${OPEN_ROUTER}`);
    expect(traceCostWords({ usd: null, pricedCalls: 0, unpriced: [] }, 0)).toBeUndefined();
    expect(traceTokenWords(tokens(0, 0, 0), 2)).toBe("no token counts reported");
  });

  it("shortens a long tool call in its label only, with the whole call in its title (rule 15)", () => {
    const tool = timing.rows.find((row) => row.kind === "tool")!;
    expect(tool.label).toContain("…");
    expect(tool.title).toBe('acme_numbers(metric: "a very long metric name that the row shortens because the label column is narrow")');
  });

  it("lists one step's model calls in the order they began", () => {
    expect(modelCallsOf(TREE, "step:numbers:1").map((call) => call.call.callId)).toEqual(["model_n_0", "model_n_1"]);
  });

  it("says a still-open row is still open while the turn runs, and never that it runs once the turn does not", () => {
    const open = { ...step("writer", 4700, 0), status: "running" as const, endedAt: null, durationMs: null };
    const live = traceTreeRows({ ...TREE, live: true, status: "running", endedAt: null, nodes: [open] }, title);
    expect(live.rows[1]!.meta).toBe("Running · still open");
    expect(live.summary.startsWith("5.6 s so far")).toBe(true);
    const stopped = traceTreeRows({ ...TREE, live: false, status: "interrupted", endedAt: null, nodes: [{ ...open, status: "interrupted" }] }, title);
    expect(stopped.rows.map((row) => row.meta)).toEqual(["Interrupted · no end recorded", "Interrupted · no end recorded"]);
    // The server may time an interrupted turn to its last event: it still never ended, and says so.
    const timed = traceTreeRows({ ...TREE, live: false, status: "interrupted", endedAt: at(100), nodes: [] }, title);
    expect(timed.rows[0]!.meta).toBe("Interrupted · no end recorded");
  });

  it("a tool call that waits for a person has no bar and keeps its tag; once the turn stopped under it, it never ran", () => {
    const pendingCall = (status: StudioTraceToolCall["status"]): StudioTraceToolCall => ({
      ...base("tool:w1", "writer", "step:writer:1", null, null, status), kind: "tool",
      call: { callId: "w1", toolName: "write_file", source: "model", tag: "destructive", status: "waiting", startedAt: null, durationMs: null, progress: [],
        error: null, arguments: { path: "notes.md" } }
    });
    const open = step("writer", 4700, 900, { status: "waiting", endedAt: null, durationMs: null });
    const live = traceTreeRows({ ...TREE, live: true, status: "waiting", endedAt: null, nodes: [open, pendingCall("waiting")] }, title);
    const row = live.rows.find((item) => item.id === "tool:w1")!;
    expect([row.kind, row.depth, row.meta, row.width]).toEqual(["tool", 1, "Waiting for you · still open · destructive", 0]);
    const stopped = traceTreeRows({ ...TREE, live: false, status: "interrupted", endedAt: null, nodes: [open, pendingCall("interrupted")] }, title);
    expect(stopped.rows.find((item) => item.id === "tool:w1")!.meta).toBe("Interrupted · not run · destructive");
  });

  it("a child workflow's calls sit under the step that ran the child, belong to its node on the map, and are told apart", () => {
    // Research ran a child: its tool step `echo` and its agent step `ask` keep their own nodes, under Research's step.
    const research = step("research", 5, 14, { nodeKind: "workflow", toolCalls: 1, modelCalls: 1, tokens: tokens(100, 20), cost: unpriced(OPEN_ROUTER) });
    const echo = { ...toolCall("e1", "echo", 8, 1, { name: "STUDIO_FIXTURE_VAR" }), parentId: "step:research:1", childRunId: "wr_child" };
    const ask = { ...modelCall("model_a", "ask", 10, 6, unpriced(OPEN_ROUTER)), parentId: "step:research:1", childRunId: "wr_child" };
    const own = modelCall("model_w_0", "writer", 4710, 880, unpriced(OPEN_ROUTER));
    const tree: StudioTraceTree = { ...TREE, nodes: [research, echo, ask, step("writer", 4700, 900), own] };
    const rows = traceTreeRows(tree, (nodeId) => ({ research: "Research", writer: "Write the brief" })[nodeId] ?? nodeId).rows;
    expect(rows.slice(1, 4).map((row) => [row.kind, row.depth, row.nodeId, row.label])).toEqual([
      ["step", 0, "research", "Research"], ["tool", 1, "research", 'acme_numbers(name: "STUDIO_FIXTURE_VAR")'], ["model", 1, "research", "Model call 1 · google/gemini-3.5-flash"]
    ]);
    expect(rows.slice(1).every((row) => row.meta.includes("Interrupted") === false)).toBe(true);
    expect([isChildCall(echo), isChildCall(ask), isChildCall(own)]).toEqual([true, true, false]);
    // Told by its run, never by its node: a child's call whose node has the id of the step that ran the child (S2-TRACE
    // minor) is the child's; the step's own call is not.
    const twin = { ...modelCall("model_t", "research", 11, 4, unpriced(OPEN_ROUTER)), parentId: "step:research:1", childRunId: "wr_child" };
    const mine = { ...modelCall("model_m", "research", 12, 4, unpriced(OPEN_ROUTER)), parentId: "step:research:1" };
    expect([isChildCall(twin), isChildCall(mine)]).toEqual([true, false]);
    // A call no step of the turn made sits at the turn's level, its own node; it is no child's.
    const loose = { ...modelCall("model_x", "ghost", 30, 5, unpriced(OPEN_ROUTER)), parentId: null };
    const top = traceTreeRows({ ...TREE, nodes: [loose] }, title).rows[1]!;
    expect([top.depth, top.nodeId, isChildCall(loose)]).toEqual([0, "ghost", false]);
  });

  it("says no run id, no node id and no file path", () => {
    const words = [timing.summary, ...timing.rows.flatMap((row) => [row.label, row.meta])].join("\n");
    expect(words).not.toMatch(/workflow_run_|run:|step:|model_n_|wait:|\.omega|traces\/|\.json/);
    expect(timing.rows.filter((row) => row.kind === "step").map((row) => row.label)).not.toContain("numbers");
  });
});

describe("filterTraceRows", () => {
  const all = traceTreeRows(TREE, title).rows;
  const labels = (rows: readonly { label: string }[]) => rows.map((row) => row.label.split("(")[0]);

  it("filterTraceRows keeps a matching call under its step", () => {
    const rows = filterTraceRows(all, { text: "ACME_NUMBERS", problemsOnly: false });
    expect(labels(rows)).toEqual(["Whole turn", "Find the numbers", "acme_numbers"]);
    expect(rows.map((row) => row.depth)).toEqual([0, 0, 1]);
    // The bars keep their place on the turn's time axis.
    expect(rows[2]!.left).toBe(all.find((row) => row.kind === "tool")!.left);
    // A step's name matches by its label; a model id by its name; blank text keeps every row.
    expect(labels(filterTraceRows(all, { text: "read the pol", problemsOnly: false }))).toEqual(["Whole turn", "Read the policies"]);
    expect(filterTraceRows(all, { text: "vertex:gemini", problemsOnly: false }).map((row) => row.kind)).toEqual(["run", "step", "model", "model"]);
    expect(filterTraceRows(all, { text: "  ", problemsOnly: false })).toEqual(all);
    expect(labels(filterTraceRows(all, { text: "no such row", problemsOnly: false }))).toEqual(["Whole turn"]);
  });

  it("finds the words of an answer, a result and an error, with the step above them", () => {
    const nodes = TREE.nodes.map((node) => node.id === "step:policies:1" ? { ...step("policies", 10, 490), output: null, error: "No hotel service answers (tried 3 addresses)" }
      : node.id === "step:writer:1" ? { ...step("writer", 4700, 900), output: { plan: [{ hotel: "Lumen", price: 41.5 }] } } : node);
    const rows = traceTreeRows({ ...TREE, nodes }, title).rows;
    const found = (text: string) => labels(filterTraceRows(rows, { text, problemsOnly: false })).slice(1);
    expect(found("3 addresses")).toEqual(["Read the policies"]);
    expect(found("lumen")).toEqual(["Write the brief"]);
    expect(found("41.5")).toEqual(["Write the brief"]);
    // The model's answer, and a tool's result.
    expect(found("41 refunds")).toHaveLength(7);
    expect(found("41")).toContain("acme_numbers");
    // What went in is not searched in a model call: every later call holds the whole conversation.
    expect(found("Find numbers.")).toEqual([]);
  });

  it("problemsOnly keeps failed rows and the turn row", () => {
    const failing = { ...TREE, status: "failed" as const, nodes: TREE.nodes.map((node) => node.id === "model_n_1" ? { ...node, status: "failed" as const } : node.id === "step:policies:1" ? { ...node, status: "cancelled" as const } : node) };
    const rows = traceTreeRows(failing, title).rows;
    expect(labels(filterTraceRows(rows, { text: "", problemsOnly: true }))).toEqual([
      "Whole turn", "Find the numbers", "Model call 2 · gemini-3.5-flash", "Read the policies"
    ]);
    expect(labels(filterTraceRows(all, { text: "", problemsOnly: true }))).toEqual(["Whole turn"]);
    expect(labels(filterTraceRows(rows, { text: "policies", problemsOnly: true }))).toEqual(["Whole turn", "Read the policies"]);
  });
});

it.each([
  ["running", { callId: "ask-1", agentName: "Travel Desk" }, "Travel Desk (ask-1)", "waiting for answer"],
  ["succeeded", { callId: "ask-1", agentName: "Travel Desk", afterMs: 14300 }, "Travel Desk (ask-1)", "answered ask-1, 14.3 s after the ask"],
  ["running", undefined, "unknown ask", "waiting for answer"],
] as const)("names the source and outcome of a %s collect in Timing", (status, collection, target, meta) => {
  const ordinary = toolCall("collect-1", "numbers", 100, 2992, { askId: "opaque-handle" });
  const call = { ...ordinary, status,
    call: { ...ordinary.call, toolName: "ask_agent_result", status,
      ...(status === "succeeded" ? { ask: { status: "done" as const, agentId: "desk", agentName: "Travel Desk", open: false, code: null, sent: null, limit: null, runId: null } } : {}) },
    ...(collection === undefined ? {} : { collection }) };
  const row = traceTreeRows({ ...TREE, live: status === "running", nodes: [TREE.nodes[0]!, call] }, title).rows.at(-1);
  expect(row).toMatchObject({ label: `ask_agent_result collect-1 -> ${target}`, meta });
});

it.each([0, 1])("reports a zero cost only with token evidence (%i calls reported)", (reportedCalls) => {
  const evidence = { tokens: tokens(0, 0, reportedCalls), cost: priced(0) };
  const timing = traceTreeRows({ ...TREE, modelCalls: 1, ...evidence,
    nodes: [step("numbers", 10, 390, { modelCalls: 1, ...evidence }), { ...modelCall("m", "numbers", 20, 180, priced(0)), ...evidence }] }, title);
  const cost = reportedCalls === 0 ? "cost unknown (no call reported tokens)" : "$0.00";
  expect(timing.summary).toContain(cost);
  for (const row of timing.rows.filter((item) => item.kind !== "run")) expect(row.meta).toContain(cost);
  if (reportedCalls === 0) expect(JSON.stringify(timing)).not.toContain("$0.00");
});
