// Unit tests for the two pure renderers in ask-agent-trace.ts: askResultLines (one ask result, as it happens) and
// askTraceLines (one run's asks, afterwards). The events are built by hand with fixed timestamps; the agents are invented.
// Times in the fixture are milliseconds after the request started (run.started at 0).
import { describe, expect, it } from "vitest";
import type { JsonObject, TraceEvent, TraceEventKind } from "./index.js";
import { askResultLines, askTraceLines, secondsText } from "./ask-agent-trace.js";
import * as root from "./index.js";

const T0 = Date.parse("2026-05-12T09:00:00.000Z");
const CALLER_RUN = "run_d625243b-9c1e-4a57-8f30-1b2c3d4e5f60";
const CALLER_TRACE = "trace_7e2a9c41-5d3b-4f86-a1c0-9b8e2d6f4a13";
const TRACE_FILE = "/tmp/omega-ask-walk/trace.json";

const ASK_ARCHIVE = "ask_c024c233-1111-4222-8333-444455556666";
const ASK_PAYROLL = "ask_89fa1cda-1111-4222-8333-444455556666";
const ASK_TRAVEL = "ask_ba98c1c3-1111-4222-8333-444455556666";
const ASK_LIMIT = "ask_7587867e-1111-4222-8333-444455556666";
const RUN_TRAVEL = "run_ed62d446-1111-4222-8333-444455556666";
const RUN_ARCHIVE = "run_d10263b9-1111-4222-8333-444455556666";
const TRACE_TRAVEL = "trace_3c9f1b2e-8a47-4d05-b6e1-2f0c9d7a5e38";
const TRACE_ARCHIVE = "trace_a4d8e6f0-1b5c-4e92-8d3a-6c7f0e2b9d51";

const Q_ARCHIVE = "Find Rowan Vale's past Lisbon trips.";
const Q_PAYROLL = "What is Rowan Vale's travel allowance?";
const Q_TRAVEL = "Which seat and trains does Rowan Vale take to and from Lisbon?";
const Q_LIMIT = "Which train did Rowan Vale take back from Lisbon on 15 May 2026?";
const A_TRAVEL = "An aisle seat on the 7:40 train from Porto to Lisbon. I have no note of a return train.";
const A_ARCHIVE = "Rowan Vale's last Lisbon trip was Tuesday 12 to Friday 15 May 2026: 3 nights at Hotel Aurora.";
const REQUEST = "Book Rowan Vale's usual Lisbon trip. Ask Payroll for Rowan's travel allowance and keep the trip within it.";
const REPLY_FIRST = "Nothing is booked: I need the travel week and Rowan Vale's travel allowance.";
const REPLY = `${REPLY_FIRST}\n  What I found:\n  - Outbound: the 7:40 from Porto to Lisbon.`;

const REFUSED_REASON = "Payroll's settings refused this ask: they don't list Trip Planner, so Payroll didn't run or see the question.\nDetail: ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner).";
const REFUSED_REASON_NONE = "Payroll's settings refused this ask: they take no asks from other agents, so Payroll didn't run or see the question.\nDetail: ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from.";
const LIMIT_REASON = "Not sent: Trip Planner had already sent both of its 2 asks for this request, so Archive Search didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.\nSam Ito (Platform) manages this app's ask settings and can raise the limit.\nDetail: ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun.";
const LIMIT_REASON_NO_CONTACT = "Not sent: Trip Planner had already sent both of its 2 asks for this request, so Archive Search didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.\nDetail: ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun.";
const TIMED_OUT_MESSAGE = "Archive Search was still working when Trip Planner stopped waiting, 1.0 s after the ask. The ask stayed open for Trip Planner to collect.\nIf Trip Planner replies before collecting it, Archive Search keeps working, and Trip Planner can collect the answer in a later request of this session.\nDetail: asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.";
const DEPTH_REASON = "This chain of asks is as deep as it may go (trip-planner -> travel-desk -> archive-search), so Travel Desk answers with what it has. The app owner can raise the limit.\nDetail: ask_depth_limit; askAgents.maxDepth is 3.";

let counter = 0;
const ev = (kind: TraceEventKind, ms: number, data: JsonObject, runId = CALLER_RUN, traceId = CALLER_TRACE): TraceEvent =>
  ({ id: `evt_${++counter}`, traceId, runId, kind, timestamp: new Date(T0 + ms).toISOString(), data });

const TRIP = { fromAgentId: "trip-planner", fromAgentName: "Trip Planner", fromRunId: CALLER_RUN };
const peerRows = [{ id: "travel-desk", name: "Travel Desk" }, { id: "archive-search", name: "Archive Search" }];
const PAYROLL_UNAVAILABLE = { id: "payroll", name: "Payroll", contact: "Dana Okafor (Finance)" };

interface OfferedOptions { readonly unavailable?: JsonObject[]; readonly contact?: string | null; readonly maxPerRun?: number; readonly peers?: JsonObject[]; readonly ms?: number }
const offered = (options: OfferedOptions = {}): TraceEvent => ev("agent.ask.offered", options.ms ?? 50, {
  ...TRIP, peers: options.peers ?? peerRows, unavailable: options.unavailable ?? [PAYROLL_UNAVAILABLE], maxPerRun: options.maxPerRun ?? 2, made: 0,
  timeoutMs: 1000, maxRunMs: 600_000, ...(options.contact === null ? {} : { contact: options.contact ?? "Sam Ito (Platform)" }), message: "offered"
});
const started = (ms: number, askId: string, toAgent: string, request: string, runId = CALLER_RUN): TraceEvent =>
  ev("agent.ask.started", ms, { askId, ...TRIP, fromRunId: runId, toAgent, depth: 1, wait: "answer", request }, runId);
const doneEvent = (ms: number, askId: string, toAgentId: string, toAgentName: string, answer: string, toRunId: string, toTraceId: string, runId = CALLER_RUN): TraceEvent =>
  ev("agent.ask.finished", ms, { askId, ...TRIP, fromRunId: runId, toAgentId, toAgentName, status: "done", answer, toRunId, toTraceId }, runId);
const timedOutEvent = (ms: number, askId: string, toAgentId: string, toAgentName: string): TraceEvent =>
  ev("agent.ask.finished", ms, { askId, ...TRIP, toAgentId, toAgentName, status: "timed_out", code: "ask_timeout" });
const refusedEvent = (ms: number, askId: string, toAgentId: string, toAgentName: string, code: string, reason: string, extra: JsonObject = {}): TraceEvent =>
  ev("agent.ask.refused", ms, { askId, ...TRIP, toAgentId, toAgentName, status: "refused", code, reason, ...extra });
const collectEvent = (ms: number, askId: string, toAgentId: string, toAgentName: string): TraceEvent =>
  ev("agent.ask.collect", ms, { askId, ...TRIP, toAgentId, toAgentName, wait: 5000 });
const runStarted = (ms = 0, runId = CALLER_RUN, traceId = CALLER_TRACE): TraceEvent => ev("run.started", ms, {}, runId, traceId);
const runFinished = (ms: number, runId = CALLER_RUN, traceId = CALLER_TRACE): TraceEvent => ev("run.finished", ms, {}, runId, traceId);
const inOrder = (events: TraceEvent[]): TraceEvent[] => [...events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

interface WalkOptions { readonly doneAt?: number; readonly collectAt?: number; readonly withRunStarted?: boolean; readonly withOffered?: boolean; readonly payrollContact?: boolean; readonly limitContact?: boolean }
/** The walk's run: Archive Search is slow and collected, Payroll refuses, Travel Desk answers, the follow-up hits the limit. */
const walkEvents = (options: WalkOptions = {}): TraceEvent[] => {
  const doneAt = options.doneAt ?? 2000, collectAt = options.collectAt ?? 1500;
  const payrollExtra = options.payrollContact === false ? {} : { toContact: "Dana Okafor (Finance)" };
  return inOrder([
    ...(options.withRunStarted === false ? [] : [runStarted()]),
    ...(options.withOffered === false ? [] : [offered({ ms: options.withRunStarted === false ? 100 : 50, contact: options.limitContact === false ? null : undefined, unavailable: [options.payrollContact === false ? { id: "payroll", name: "Payroll" } : PAYROLL_UNAVAILABLE] })]),
    started(100, ASK_ARCHIVE, "archive-search", Q_ARCHIVE),
    timedOutEvent(1100, ASK_ARCHIVE, "archive-search", "Archive Search"),
    started(1200, ASK_PAYROLL, "payroll", Q_PAYROLL),
    refusedEvent(1200, ASK_PAYROLL, "payroll", "Payroll", "ask_refused_by_target", REFUSED_REASON, payrollExtra),
    started(1300, ASK_TRAVEL, "travel-desk", Q_TRAVEL),
    doneEvent(1400, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
    collectEvent(collectAt, ASK_ARCHIVE, "archive-search", "Archive Search"),
    doneEvent(doneAt, ASK_ARCHIVE, "archive-search", "Archive Search", A_ARCHIVE, RUN_ARCHIVE, TRACE_ARCHIVE),
    started(2100, ASK_LIMIT, "archive-search", Q_LIMIT),
    refusedEvent(2100, ASK_LIMIT, "archive-search", "Archive Search", "ask_run_limit", options.limitContact === false ? LIMIT_REASON_NO_CONTACT : LIMIT_REASON),
    runFinished(2200)
  ]);
};

const agentOf = (id: string, name: string): JsonObject => ({ id, name });
const doneResult = (askId: string, agent: JsonObject, runId: string, answer: string, detail = "Detail: asks sent for this request: 2 of 2."): JsonObject =>
  ({ askId, status: "done", agent, runId, traceId: "trace_x", answer, message: `${String(agent.name)} answered from its own memory and tools.\n${detail}` });
const result = (askId: string, status: string, agent: JsonObject, message: string | undefined, extra: JsonObject = {}): JsonObject =>
  ({ askId, status, agent, ...(message === undefined ? {} : { message }), ...extra });

const walkResults = {
  timedOut: result(ASK_ARCHIVE, "timed_out", agentOf("archive-search", "Archive Search"), TIMED_OUT_MESSAGE, { code: "ask_timeout" }),
  refused: result(ASK_PAYROLL, "refused", agentOf("payroll", "Payroll"), REFUSED_REASON, { code: "ask_refused_by_target" }),
  travel: doneResult(ASK_TRAVEL, agentOf("travel-desk", "Travel Desk"), RUN_TRAVEL, A_TRAVEL),
  collected: doneResult(ASK_ARCHIVE, agentOf("archive-search", "Archive Search"), RUN_ARCHIVE, A_ARCHIVE),
  limit: result(ASK_LIMIT, "refused", agentOf("archive-search", "Archive Search"), LIMIT_REASON, { code: "ask_run_limit" })
};

const traceOptions = { runId: CALLER_RUN, request: REQUEST, reply: REPLY, traceFile: TRACE_FILE };
const openLines = (lines: readonly string[]): string[] => lines.filter((line) => line.includes("omega trace get"));

describe("secondsText", () => {
  it("shows one decimal under 10 s and whole seconds from 10 s", () => {
    expect(secondsText(0)).toBe("0.0");
    expect(secondsText(100)).toBe("0.1");
    expect(secondsText(1000)).toBe("1.0");
    expect(secondsText(2200)).toBe("2.2");
    expect(secondsText(9949)).toBe("9.9");
    expect(secondsText(10_000)).toBe("10");
    expect(secondsText(10_499)).toBe("10");
    expect(secondsText(10_500)).toBe("11");
    expect(secondsText(600_000)).toBe("600");
  });
  it("is exported from the package index with the two line builders", () => {
    expect(root.askResultLines).toBe(askResultLines);
    expect(root.askTraceLines).toBe(askTraceLines);
    expect(root.secondsText).toBe(secondsText);
  });
});

describe("askTraceLines: the walk's run", () => {
  it("prints the header, the rows in time order and the outcome, as designed", () => {
    expect(askTraceLines(walkEvents(), traceOptions)).toEqual([
      "Trace of request d625243b (Trip Planner's run). Times are seconds after the request started.",
      `  Request: "${REQUEST}"`,
      "  Could ask: Travel Desk, Archive Search; up to 2 asks per request; waits up to 1.0 s for each answer. Couldn't ask: Payroll (its settings).",
      "  4 tries: 2 answered, 1 refused by Payroll's settings, 1 not sent (limit); asks sent: 2 of 2.",
      `  Open Trip Planner's run: omega trace get ${CALLER_TRACE} --trace-file ${TRACE_FILE}`,
      `  1. Answered later (see 1b). At 0.1 s Trip Planner asked Archive Search: "${Q_ARCHIVE}"`,
      "     At 1.1 s Trip Planner stopped waiting; Archive Search kept working and the ask stayed open.",
      "     Detail: ask c024c233; asks sent for this request: 1 of 2.",
      `  2. Refused by Payroll's settings. At 1.2 s Trip Planner tried to ask Payroll: "${Q_PAYROLL}"`,
      "     Payroll's settings don't list Trip Planner, so Payroll didn't run or see the question.",
      "     Fix: Dana Okafor (Finance) can add Trip Planner to Payroll's settings.",
      "     Detail: ask 89fa1cda; ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner).",
      `  3. Answered. At 1.3 s Trip Planner asked Travel Desk: "${Q_TRAVEL}"`,
      "     Travel Desk answered at 1.4 s, in Travel Desk's run ed62d446.",
      `     Answer: "${A_TRAVEL}"`,
      `     Open Travel Desk's run: omega trace get ${TRACE_TRAVEL} --trace-file ${TRACE_FILE}`,
      "     Detail: ask ba98c1c3; asks sent for this request: 2 of 2.",
      "  1b. Collected. At 1.5 s Trip Planner came back for the answer to ask 1; Archive Search answered at 2.0 s, in Archive Search's run d10263b9. The collect waited 0.5 s.",
      `     Answer: "${A_ARCHIVE}"`,
      `     Open Archive Search's run: omega trace get ${TRACE_ARCHIVE} --trace-file ${TRACE_FILE}`,
      "     Detail: ask c024c233.",
      `  4. Not sent (this app's limit). At 2.1 s Trip Planner tried to ask Archive Search: "${Q_LIMIT}"`,
      "     This app allows 2 asks per request and Trip Planner had already sent both, so Archive Search didn't see the question.",
      "     Fix: Sam Ito (Platform) can raise the limit in this app's ask settings.",
      "     Detail: ask 7587867e; ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun.",
      `  Outcome: at 2.2 s Trip Planner replied (first line): "${REPLY_FIRST}"`
    ]);
  });
});

describe("askTraceLines: cases beyond the walk", () => {
  it("names no contact on a refusal or the limit: no Fix line, and the reasons still print", () => {
    const lines = askTraceLines(walkEvents({ payrollContact: false, limitContact: false }), traceOptions);
    expect(lines.some((line) => line.trim().startsWith("Fix:"))).toBe(false);
    expect(lines).toContain("     Payroll's settings don't list Trip Planner, so Payroll didn't run or see the question.");
    expect(lines).toContain("     This app allows 2 asks per request and Trip Planner had already sent both, so Archive Search didn't see the question.");
    expect(lines).toContain(`  2. Refused by Payroll's settings. At 1.2 s Trip Planner tried to ask Payroll: "${Q_PAYROLL}"`);
    expect(lines).toContain(`  4. Not sent (this app's limit). At 2.1 s Trip Planner tried to ask Archive Search: "${Q_LIMIT}"`);
    expect(lines).toContain("  Could ask: Travel Desk, Archive Search; up to 2 asks per request; waits up to 1.0 s for each answer. Couldn't ask: Payroll (its settings).");
  });

  it("says 'them' instead of 'both' when the limit is not 2", () => {
    const three = [
      runStarted(), offered({ maxPerRun: 3, ms: 50, unavailable: [], contact: null }),
      started(100, ASK_ARCHIVE, "archive-search", "One?"), doneEvent(200, ASK_ARCHIVE, "archive-search", "Archive Search", "One.", RUN_ARCHIVE, TRACE_ARCHIVE),
      started(300, ASK_TRAVEL, "travel-desk", "Two?"), doneEvent(400, ASK_TRAVEL, "travel-desk", "Travel Desk", "Two.", RUN_TRAVEL, TRACE_TRAVEL),
      started(500, ASK_PAYROLL, "archive-search", "Three?"), doneEvent(600, ASK_PAYROLL, "archive-search", "Archive Search", "Three.", RUN_ARCHIVE, TRACE_ARCHIVE),
      started(700, ASK_LIMIT, "archive-search", "Four?"),
      refusedEvent(700, ASK_LIMIT, "archive-search", "Archive Search", "ask_run_limit",
        "Not sent: Trip Planner had already sent all 3 of its asks for this request, so Archive Search didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 3 asks.\nDetail: ask_run_limit; asks sent for this request: 3 of 3; the setting is askAgents.maxPerRun."),
      runFinished(800)
    ];
    const lines = askTraceLines(three, { runId: CALLER_RUN });
    expect(lines).toContain("     This app allows 3 asks per request and Trip Planner had already sent them, so Archive Search didn't see the question.");
    expect(lines.some((line) => line.trim().startsWith("Fix:"))).toBe(false);
    expect(lines.some((line) => line.includes("Couldn't ask"))).toBe(false);
  });

  it("describes an agent whose askPolicy.from is none as one that takes no asks from other agents", () => {
    const events = inOrder([
      runStarted(), offered({ ms: 50, unavailable: [PAYROLL_UNAVAILABLE] }),
      started(100, ASK_PAYROLL, "payroll", Q_PAYROLL),
      refusedEvent(100, ASK_PAYROLL, "payroll", "Payroll", "ask_refused_by_target", REFUSED_REASON_NONE, { toContact: "Dana Okafor (Finance)" }),
      started(200, ASK_TRAVEL, "travel-desk", Q_TRAVEL), doneEvent(300, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
      runFinished(400)
    ]);
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    const text = lines.join("\n");
    expect(text).toContain("doesn't take asks from other agents");
    expect(text).not.toContain("don't list");
    expect(lines.find((line) => line.trim().startsWith("Fix:"))).toBe("     Fix: Dana Okafor (Finance) can change Payroll's settings.");
    expect(lines).toContain("     Detail: ask 89fa1cda; ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from.");
  });

  it("names the unavailable agents in the header when there are more than 3, as their settings", () => {
    const four = [
      { id: "payroll", name: "Payroll" }, { id: "legal", name: "Legal" }, { id: "facilities", name: "Facilities" }, { id: "audit", name: "Audit" }
    ];
    const events = [runStarted(), offered({ ms: 50, unavailable: four }), started(100, ASK_TRAVEL, "travel-desk", Q_TRAVEL),
      doneEvent(200, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL), runFinished(300)];
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    const header = lines.find((line) => line.includes("Could ask:"))!;
    expect(header.startsWith("  Could ask: Travel Desk, Archive Search; up to 2 asks per request; waits up to 1.0 s for each answer. Couldn't ask: ")).toBe(true);
    expect(header).toMatch(/Payroll.*Legal.*Facilities/);
    expect(header.endsWith(" (their settings).")).toBe(true);
  });

  it("does not say the agent was noted at the start for a refusal of an agent not on the offered line", () => {
    const events = inOrder([
      runStarted(), offered({ ms: 50, unavailable: [PAYROLL_UNAVAILABLE] }),
      started(100, ASK_PAYROLL, "legal", "Is this contract signed?"),
      refusedEvent(100, ASK_PAYROLL, "legal", "Legal", "ask_refused_by_target",
        "Legal's settings refused this ask: they don't list Trip Planner, so Legal didn't run or see the question.\nDetail: ask_refused_by_target; not counted, asks sent for this request: still 0 of 2; setting: Legal's askPolicy.from (add trip-planner).",
        { toContact: "Priya Nair (Legal Ops)" }),
      started(200, ASK_TRAVEL, "travel-desk", Q_TRAVEL), doneEvent(300, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
      runFinished(400)
    ]);
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    const text = lines.join("\n");
    expect(text).not.toContain("as noted at the start");
    expect(lines).toContain("  1. Refused by Legal's settings. At 0.1 s Trip Planner tried to ask Legal: \"Is this contract signed?\"");
    expect(lines).toContain("     Legal's settings don't list Trip Planner, so Legal didn't run or see the question.");
    expect(lines).toContain("     Fix: Priya Nair (Legal Ops) can add Trip Planner to Legal's settings.");
    const couldAsk = lines.find((line) => line.includes("Could ask:"))!;
    expect(couldAsk).toContain("Couldn't ask: Payroll (its settings).");
    expect(couldAsk).not.toContain("Legal");
  });

  it("prints no Open line when there is no traceFile", () => {
    const lines = askTraceLines(walkEvents(), { runId: CALLER_RUN, request: REQUEST, reply: REPLY });
    expect(openLines(lines)).toEqual([]);
    expect(lines.join("\n")).not.toContain("--trace-file");
    expect(lines).toContain(`     Answer: "${A_TRAVEL}"`);
    expect(lines).toContain("     Detail: ask ba98c1c3; asks sent for this request: 2 of 2.");
  });

  it("prints one Open line when a child trace id equals the caller's", () => {
    const shared = walkEvents().map((event) => event.kind === "agent.ask.finished" && event.data.status === "done"
      ? { ...event, data: { ...event.data, toTraceId: CALLER_TRACE } } : event);
    const lines = askTraceLines(shared, traceOptions);
    expect(openLines(lines)).toEqual([`  Open Trip Planner's run: omega trace get ${CALLER_TRACE} --trace-file ${TRACE_FILE}`]);
    expect(lines).toContain(`     Answer: "${A_TRAVEL}"`);
  });

  it("says the answer was ready when the collect came after the answer", () => {
    const lines = askTraceLines(walkEvents({ doneAt: 1600, collectAt: 2500 }), traceOptions);
    const collected = lines.find((line) => line.trim().startsWith("1b. Collected."))!;
    expect(collected).toContain("the answer was ready");
    expect(collected).toContain("At 2.5 s Trip Planner came back for the answer to ask 1");
    expect(collected).toContain("Archive Search answered at 1.6 s, in Archive Search's run d10263b9");
    expect(collected).not.toContain("waited");
    expect(lines.find((line) => line.startsWith("  1. "))).toBe(`  1. Answered later (see 1b). At 0.1 s Trip Planner asked Archive Search: "${Q_ARCHIVE}"`);
  });

  it("measures times from the first ask when there is no run.started", () => {
    const events = walkEvents({ withRunStarted: false });
    expect(events.some((event) => event.kind === "run.started")).toBe(false);
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST, reply: REPLY });
    expect(lines[0]).toBe("Trace of request d625243b (Trip Planner's run). Times are seconds after the first ask.");
    expect(lines).toContain(`  1. Answered later (see 1b). At 0.0 s Trip Planner asked Archive Search: "${Q_ARCHIVE}"`);
    expect(lines).toContain("     At 1.0 s Trip Planner stopped waiting; Archive Search kept working and the ask stayed open.");
    expect(lines).toContain(`  2. Refused by Payroll's settings. At 1.1 s Trip Planner tried to ask Payroll: "${Q_PAYROLL}"`);
    expect(lines).toContain(`  Outcome: at 2.1 s Trip Planner replied (first line): "${REPLY_FIRST}"`);
  });

  it("ends with the run finished time when there is no reply", () => {
    const lines = askTraceLines(walkEvents(), { runId: CALLER_RUN, request: REQUEST, traceFile: TRACE_FILE });
    expect(lines.at(-1)).toBe("  Outcome: the run finished at 2.2 s.");
    expect(lines.join("\n")).not.toContain("replied");
  });
});

describe("askTraceLines: entries and labels", () => {
  it("shows an approval suspension as an Open entry, and the resumed run's entry without the question", () => {
    const RESUMED_RUN = "run_5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
    const resumedFrom = { fromAgentId: "trip-planner", fromAgentName: "Trip Planner", fromRunId: RESUMED_RUN };
    const events = inOrder([
      runStarted(0), offered({ ms: 50, unavailable: [] }),
      started(100, ASK_TRAVEL, "Travel Desk", "Check the seat."),
      runFinished(150),
      runStarted(60_000, RESUMED_RUN, CALLER_TRACE),
      ev("agent.ask.finished", 60_500, { askId: ASK_TRAVEL, ...resumedFrom, toAgentId: "travel-desk", toAgentName: "Travel Desk", status: "done", answer: A_TRAVEL, toRunId: RUN_TRAVEL, toTraceId: TRACE_TRAVEL }, RESUMED_RUN),
      runFinished(61_000, RESUMED_RUN, CALLER_TRACE)
    ]);
    const original = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    expect(original.some((line) => /^ {2}1 tr(y|ies): 1 open; asks sent: 1 of 2\.$/.test(line))).toBe(true);
    expect(original.find((line) => line.startsWith("  1. "))).toBe("  1. Open. At 0.1 s Trip Planner asked Travel Desk: \"Check the seat.\"");
    expect(original).toContain("     No outcome in this run: the ask waits for an approval or is still running.");
    expect(original).toContain("     Detail: ask ba98c1c3; asks sent for this request: 1 of 2.");
    expect(original.join("\n")).not.toContain(A_TRAVEL);

    const resumed = askTraceLines(events, { runId: RESUMED_RUN });
    const entry = resumed.find((line) => line.startsWith("  1. "))!;
    expect(entry.startsWith("  1. Answered.")).toBe(true);
    expect(entry).not.toContain("Check the seat.");
    expect(entry).not.toContain("\"");
    expect(resumed).toContain(`     Answer: "${A_TRAVEL}"`);
    expect(resumed.join("\n")).not.toContain("Open.");
    expect(resumed.join("\n")).not.toContain("No outcome in this run");
  });

  it("labels an ask that ends timed_out with no answer, and counts it as sent", () => {
    const events = [runStarted(), offered({ ms: 50, unavailable: [] }),
      started(100, ASK_ARCHIVE, "archive-search", Q_ARCHIVE), timedOutEvent(1100, ASK_ARCHIVE, "archive-search", "Archive Search"),
      started(1200, ASK_TRAVEL, "travel-desk", Q_TRAVEL), doneEvent(1300, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
      runFinished(1400)];
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    expect(lines.find((line) => line.startsWith("  1. "))).toBe(`  1. No answer in time. At 0.1 s Trip Planner asked Archive Search: "${Q_ARCHIVE}"`);
    expect(lines.join("\n")).toContain("no answer was recorded in this run");
    expect(lines.join("\n")).not.toContain("Answered later");
    expect(lines.find((line) => /^ {2}\d tries:/.test(line))).toMatch(/; asks sent: 2 of 2\.$/);
    expect(lines.some((line) => line.includes("1b."))).toBe(false);
  });

  it("labels an answer recorded before its timed_out event as Answered", () => {
    const events = [runStarted(), offered({ ms: 50, unavailable: [] }),
      started(100, ASK_TRAVEL, "travel-desk", Q_TRAVEL),
      doneEvent(1100, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
      timedOutEvent(1100, ASK_TRAVEL, "travel-desk", "Travel Desk"),
      runFinished(1200)];
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    expect(lines.find((line) => line.startsWith("  1. "))).toBe(`  1. Answered. At 0.1 s Trip Planner asked Travel Desk: "${Q_TRAVEL}"`);
    expect(lines).toContain("     Travel Desk answered at 1.1 s, in Travel Desk's run ed62d446.");
    expect(lines).toContain(`     Answer: "${A_TRAVEL}"`);
    const text = lines.join("\n");
    expect(text).not.toContain("Answered later");
    expect(text).not.toContain("stopped waiting");
    expect(text).not.toContain("No answer in time");
    expect(lines.find((line) => /^ {2}\d tr/.test(line))).toContain("1 answered");
  });

  it("prints an ask_invalid_request with no started event, without a question", () => {
    const REASON = "The request must be a non-empty string.";
    const events = [runStarted(), offered({ ms: 50, unavailable: [] }),
      refusedEvent(100, ASK_PAYROLL, "ghost", "ghost", "ask_invalid_request", REASON),
      started(200, ASK_TRAVEL, "travel-desk", Q_TRAVEL), doneEvent(300, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
      runFinished(400)];
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    const entry = lines.find((line) => line.startsWith("  1. "))!;
    expect(entry).toMatch(/^ {2}1\. Refused\. At 0\.1 s Trip Planner tried to ask ghost/);
    expect(entry).not.toContain("\"");
    expect(entry).not.toContain("settings");
    expect(lines).toContain(`     ${REASON}`);
    expect(lines.some((line) => /^ {5}Detail: ask 89fa1cda\b/.test(line))).toBe(true);
    expect(lines.find((line) => /^ {2}\d tries:/.test(line))).toBe("  2 tries: 1 answered, 1 refused; asks sent: 1 of 2.");
  });

  it("prints an ask_depth_limit reason word for word", () => {
    const events = [runStarted(), offered({ ms: 50, unavailable: [] }),
      started(100, ASK_LIMIT, "travel-desk", Q_TRAVEL),
      refusedEvent(100, ASK_LIMIT, "travel-desk", "Travel Desk", "ask_depth_limit", DEPTH_REASON),
      started(200, ASK_ARCHIVE, "archive-search", Q_ARCHIVE), doneEvent(300, ASK_ARCHIVE, "archive-search", "Archive Search", A_ARCHIVE, RUN_ARCHIVE, TRACE_ARCHIVE),
      runFinished(400)];
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    expect(lines.find((line) => line.startsWith("  1. "))).toMatch(/^ {2}1\. Not sent[ .(].*At 0\.1 s Trip Planner tried to ask Travel Desk: "Which seat/);
    expect(lines).toContain("     This chain of asks is as deep as it may go (trip-planner -> travel-desk -> archive-search), so Travel Desk answers with what it has. The app owner can raise the limit.");
    expect(lines).toContain("     Detail: ask 7587867e; ask_depth_limit; askAgents.maxDepth is 3.");
    expect(lines.find((line) => /^ {2}\d tries:/.test(line))).toContain("1 not sent (limit)");
  });

  it("counts the asks sent without an offered event, and leaves out the limit lines", () => {
    const events = [runStarted(),
      started(100, ASK_TRAVEL, "travel-desk", Q_TRAVEL), doneEvent(200, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
      started(300, ASK_ARCHIVE, "archive-search", Q_ARCHIVE), doneEvent(400, ASK_ARCHIVE, "archive-search", "Archive Search", A_ARCHIVE, RUN_ARCHIVE, TRACE_ARCHIVE),
      runFinished(500)];
    const lines = askTraceLines(events, { runId: CALLER_RUN, request: REQUEST });
    expect(lines.find((line) => /^ {2}\d tries:/.test(line))).toBe("  2 tries: 2 answered; 2 asks sent.");
    expect(lines.some((line) => line.includes("Could ask:"))).toBe(false);
    expect(lines.join("\n")).not.toContain(" of 2");
  });

  it("only reads the events of the run it is asked about", () => {
    const other = "run_00000000-0000-4000-8000-000000000000";
    const events = [...walkEvents(),
      ev("agent.ask.finished", 5000, { askId: "ask_ffffffff-1111-4222-8333-444455556666", ...TRIP, fromRunId: other, toAgentId: "travel-desk", toAgentName: "Travel Desk", status: "done", answer: "Elsewhere.", toRunId: RUN_TRAVEL, toTraceId: TRACE_TRAVEL }, other)];
    const lines = askTraceLines(events, traceOptions);
    expect(lines.join("\n")).not.toContain("Elsewhere.");
    expect(lines.find((line) => /^ {2}\d tries:/.test(line))).toContain("4 tries");
  });
});

describe("askResultLines: the walk's results", () => {
  const events = walkEvents();
  it("prints the six results as the walk shows them", () => {
    const printed = [
      ...askResultLines(walkResults.timedOut, events),
      ...askResultLines(walkResults.refused, events),
      ...askResultLines(walkResults.travel, events),
      ...askResultLines(walkResults.collected, events, { collected: true }),
      ...askResultLines(walkResults.limit, events)
    ];
    expect(printed).toEqual([
      `Trip Planner asked Archive Search: "${Q_ARCHIVE}"`,
      "  Archive Search was still working when Trip Planner stopped waiting, 1.0 s after the ask. The ask stayed open for Trip Planner to collect.",
      "  If Trip Planner replies before collecting it, Archive Search keeps working, and Trip Planner can collect the answer in a later request of this session.",
      "  Detail: ask c024c233; asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.",
      `Trip Planner tried to ask Payroll: "${Q_PAYROLL}"`,
      "  Refused by Payroll's settings, as noted at the start, so Payroll didn't run or see the question.",
      "  To allow it, Dana Okafor (Finance) can add Trip Planner to Payroll's settings.",
      "  Detail: ask 89fa1cda; ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner).",
      `Trip Planner asked Travel Desk: "${Q_TRAVEL}"`,
      `  Travel Desk answered 0.1 s after the ask: "${A_TRAVEL}"`,
      "  Detail: Travel Desk's run ed62d446; ask ba98c1c3; asks sent for this request: 2 of 2.",
      `Trip Planner collected Archive Search's answer to "${Q_ARCHIVE}"`,
      `  Archive Search answered 1.9 s after the ask (Trip Planner came back for it 1.4 s after the ask and waited 0.5 s): "${A_ARCHIVE}"`,
      "  Detail: Archive Search's run d10263b9; ask c024c233.",
      `Trip Planner tried to ask Archive Search: "${Q_LIMIT}"`,
      "  Not sent: Trip Planner had already sent both of its 2 asks for this request, so Archive Search didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.",
      "  Sam Ito (Platform) manages this app's ask settings and can raise the limit.",
      "  Detail: ask 7587867e; ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun."
    ]);
  });
});

describe("askResultLines: done and collected", () => {
  it("says 'under 0.1 s' when the answer came in less than 0.1 s", () => {
    const events = [started(1000, ASK_TRAVEL, "travel-desk", Q_TRAVEL), doneEvent(1040, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL)];
    expect(askResultLines(walkResults.travel, events)[1]).toBe(`  Travel Desk answered under 0.1 s after the ask: "${A_TRAVEL}"`);
  });

  it("prints a collect made after the answer was ready", () => {
    const events = walkEvents({ doneAt: 1600, collectAt: 2500 });
    expect(askResultLines(walkResults.collected, events, { collected: true })).toEqual([
      `Trip Planner collected Archive Search's answer to "${Q_ARCHIVE}"`,
      `  Archive Search answered 1.5 s after the ask (Trip Planner came back for it 2.4 s after the ask; the answer was ready): "${A_ARCHIVE}"`,
      "  Detail: Archive Search's run d10263b9; ask c024c233."
    ]);
  });

  it("prints a collect that waited for the answer, and drops the send-time count from the Detail line", () => {
    const lines = askResultLines(walkResults.collected, walkEvents(), { collected: true });
    expect(lines[1]).toContain("(Trip Planner came back for it 1.4 s after the ask and waited 0.5 s)");
    expect(lines.at(-1)).toBe("  Detail: Archive Search's run d10263b9; ask c024c233.");
    expect(lines.join("\n")).not.toContain("asks sent");
  });
});

describe("askResultLines: refused", () => {
  const noteless = [started(100, ASK_PAYROLL, "payroll", Q_PAYROLL)];
  it("does not say the refusal was noted at the start when the offered event does not list the target", () => {
    const events = inOrder([runStarted(), offered({ unavailable: [] }), ...noteless,
      refusedEvent(100, ASK_PAYROLL, "payroll", "Payroll", "ask_refused_by_target", REFUSED_REASON, { toContact: "Dana Okafor (Finance)" })]);
    expect(askResultLines(walkResults.refused, events).slice(0, 3)).toEqual([
      `Trip Planner tried to ask Payroll: "${Q_PAYROLL}"`,
      "  Refused by Payroll's settings, so Payroll didn't run or see the question.",
      "  To allow it, Dana Okafor (Finance) can add Trip Planner to Payroll's settings."
    ]);
  });

  it("does not say it was noted at the start when there is no offered event", () => {
    const events = inOrder([...noteless, refusedEvent(100, ASK_PAYROLL, "payroll", "Payroll", "ask_refused_by_target", REFUSED_REASON, { toContact: "Dana Okafor (Finance)" })]);
    expect(askResultLines(walkResults.refused, events)[1]).toBe("  Refused by Payroll's settings, so Payroll didn't run or see the question.");
  });

  it("names the owner when the refused event has no toContact", () => {
    const events = walkEvents({ payrollContact: false });
    const lines = askResultLines(walkResults.refused, events);
    expect(lines[1]).toBe("  Refused by Payroll's settings, as noted at the start, so Payroll didn't run or see the question.");
    expect(lines[2]).toBe("  To allow it, Payroll's owner can add Trip Planner to Payroll's settings.");
    expect(lines[3]).toBe("  Detail: ask 89fa1cda; ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner).");
  });

  it("says 'change' when the agent takes no asks from other agents", () => {
    const refused = result(ASK_PAYROLL, "refused", agentOf("payroll", "Payroll"), REFUSED_REASON_NONE, { code: "ask_refused_by_target" });
    const events = inOrder([runStarted(), offered(), ...noteless,
      refusedEvent(100, ASK_PAYROLL, "payroll", "Payroll", "ask_refused_by_target", REFUSED_REASON_NONE, { toContact: "Dana Okafor (Finance)" })]);
    const lines = askResultLines(refused, events);
    expect(lines[2]).toBe("  To allow it, Dana Okafor (Finance) can change Payroll's settings.");
    expect(lines[3]).toBe("  Detail: ask 89fa1cda; ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from.");
  });
});

describe("askResultLines: limits, timeouts and other results", () => {
  it("prints an ask_run_limit message word for word with the ask prefixed to its Detail line", () => {
    const noContact = result(ASK_LIMIT, "refused", agentOf("archive-search", "Archive Search"), LIMIT_REASON_NO_CONTACT, { code: "ask_run_limit" });
    expect(askResultLines(noContact, walkEvents({ limitContact: false }))).toEqual([
      `Trip Planner tried to ask Archive Search: "${Q_LIMIT}"`,
      "  Not sent: Trip Planner had already sent both of its 2 asks for this request, so Archive Search didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.",
      "  Detail: ask 7587867e; ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun."
    ]);
  });

  it("prints a timed_out message that has no Detail run id, with the ask prefixed to its Detail line", () => {
    const lines = askResultLines(walkResults.timedOut, walkEvents());
    expect(lines.at(-1)).toBe("  Detail: ask c024c233; asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.");
  });

  it("adds a Detail line with the run and ask when the message has none", () => {
    const failed = result(ASK_TRAVEL, "failed", agentOf("travel-desk", "Travel Desk"), "Travel Desk stopped before it answered.", { code: "ask_failed", runId: RUN_TRAVEL });
    const events = [started(100, ASK_TRAVEL, "travel-desk", Q_TRAVEL),
      ev("agent.ask.finished", 200, { askId: ASK_TRAVEL, ...TRIP, toAgentId: "travel-desk", toAgentName: "Travel Desk", status: "failed", code: "ask_failed", toRunId: RUN_TRAVEL })];
    expect(askResultLines(failed, events)).toEqual([
      `Trip Planner asked Travel Desk: "${Q_TRAVEL}"`,
      "  Travel Desk stopped before it answered.",
      "  Detail: Travel Desk's run ed62d446; ask ba98c1c3."
    ]);
    const noRun = result(ASK_TRAVEL, "failed", agentOf("travel-desk", "Travel Desk"), "Travel Desk stopped before it answered.", { code: "ask_failed" });
    expect(askResultLines(noRun, events).at(-1)).toBe("  Detail: ask ba98c1c3.");
  });

  it("prints a handle with the question and a Detail line, and no message lines", () => {
    const handle = result(ASK_ARCHIVE, "running", agentOf("archive-search", "Archive Search"), undefined);
    const events = [started(100, ASK_ARCHIVE, "archive-search", Q_ARCHIVE)];
    expect(askResultLines(handle, events)).toEqual([
      `Trip Planner asked Archive Search: "${Q_ARCHIVE}"`,
      "  Detail: ask c024c233."
    ]);
  });

  it("leaves the question out of the header when there is no started event, and ends it with a period", () => {
    const invalid = result(ASK_PAYROLL, "refused", agentOf("ghost", "ghost"), "The request must be a non-empty string.", { code: "ask_invalid_request" });
    const events = [refusedEvent(100, ASK_PAYROLL, "ghost", "ghost", "ask_invalid_request", "The request must be a non-empty string.")];
    expect(askResultLines(invalid, events)).toEqual([
      "Trip Planner tried to ask ghost.",
      "  The request must be a non-empty string.",
      "  Detail: ask 89fa1cda."
    ]);
  });

  it("prints the message and a Detail line with no header when there are no events", () => {
    const lines = askResultLines(walkResults.limit, []);
    expect(lines.some((line) => line.trim() === "Sam Ito (Platform) manages this app's ask settings and can raise the limit.")).toBe(true);
    expect(lines.some((line) => line.trim() === "Detail: ask 7587867e; ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun.")).toBe(true);
    expect(lines.some((line) => line.includes("tried to ask") || line.includes("asked"))).toBe(false);
  });
});

describe("askTraceLines and askResultLines: one word per state", () => {
  const UNKNOWN = { id: "unknown", name: "unknown agent" };
  const NOBODY_REASON = "No agent of this workspace is called Nobody Here.";
  const unknownEvents = (ref: string): TraceEvent[] => [runStarted(), offered({ ms: 50, unavailable: [] }),
    started(100, ASK_PAYROLL, ref, "Hi"), refusedEvent(100, ASK_PAYROLL, UNKNOWN.id, UNKNOWN.name, "ask_unknown_agent", NOBODY_REASON), runFinished(200)];

  it("labels a refusal other than the target's settings as Refused, and counts it under refused", () => {
    const events = inOrder([runStarted(), offered({ ms: 50, unavailable: [] }),
      started(100, ASK_PAYROLL, "Nobody Here", "Hi"), refusedEvent(100, ASK_PAYROLL, UNKNOWN.id, UNKNOWN.name, "ask_unknown_agent", NOBODY_REASON),
      started(200, ASK_TRAVEL, "payroll", Q_PAYROLL), refusedEvent(200, ASK_TRAVEL, "payroll", "Payroll", "ask_refused_by_target", REFUSED_REASON, { toContact: "Dana Okafor (Finance)" }),
      runFinished(300)]);
    const lines = askTraceLines(events, { runId: CALLER_RUN });
    expect(lines.find((line) => /^ {2}\d tries:/.test(line))).toBe("  2 tries: 2 refused; asks sent: 0 of 2.");
    expect(lines).toContain('  1. Refused. At 0.1 s Trip Planner tried to ask an agent it could not resolve ("Nobody Here"): "Hi"');
    expect(lines).toContain(`     ${NOBODY_REASON}`);
    expect(lines).toContain(`  2. Refused by Payroll's settings. At 0.2 s Trip Planner tried to ask Payroll: "${Q_PAYROLL}"`);
    expect(lines.join("\n")).not.toContain("Not sent");
  });

  it("names the unknown-agent marker as an agent it could not resolve, with the model's ref capped at 200 characters", () => {
    const lines = askTraceLines(unknownEvents("Z".repeat(300)), { runId: CALLER_RUN });
    expect(lines).toContain(`  1. Refused. At 0.1 s Trip Planner tried to ask an agent it could not resolve ("${"Z".repeat(200)}"): "Hi"`);
    expect(lines.find((line) => /^ {2}1 try:/.test(line))).toBe("  1 try: 1 refused; asks sent: 0 of 2.");
    const noStart = [runStarted(), refusedEvent(100, ASK_PAYROLL, UNKNOWN.id, UNKNOWN.name, "ask_invalid_request", "The request must be a non-empty string.")];
    expect(askTraceLines(noStart, { runId: CALLER_RUN })).toContain("  1. Refused. At 0.1 s Trip Planner tried to ask an agent it could not resolve.");
    expect(askTraceLines(noStart, { runId: CALLER_RUN }).join("\n")).not.toContain("unknown agent");
  });

  it("starts an unknown agent's result with an agent it could not resolve and the model's ref", () => {
    const refused = result(ASK_PAYROLL, "refused", UNKNOWN, NOBODY_REASON, { code: "ask_unknown_agent" });
    expect(askResultLines(refused, unknownEvents("Nobody Here"))).toEqual([
      'Trip Planner tried to ask an agent it could not resolve ("Nobody Here"): "Hi"',
      `  ${NOBODY_REASON}`,
      "  Detail: ask 89fa1cda."
    ]);
    const invalid = result(ASK_PAYROLL, "refused", UNKNOWN, "The request must be a non-empty string.", { code: "ask_invalid_request" });
    const events = [refusedEvent(100, ASK_PAYROLL, UNKNOWN.id, UNKNOWN.name, "ask_invalid_request", "The request must be a non-empty string.")];
    expect(askResultLines(invalid, events)[0]).toBe("Trip Planner tried to ask an agent it could not resolve.");
  });

  it("counts a sent handle with no outcome in the asks sent", () => {
    const events = [runStarted(), offered({ ms: 50, unavailable: [] }),
      started(100, ASK_ARCHIVE, "archive-search", Q_ARCHIVE),
      started(200, ASK_TRAVEL, "travel-desk", Q_TRAVEL), doneEvent(300, ASK_TRAVEL, "travel-desk", "Travel Desk", A_TRAVEL, RUN_TRAVEL, TRACE_TRAVEL),
      runFinished(400)];
    const lines = askTraceLines(events, { runId: CALLER_RUN });
    expect(lines.find((line) => /^ {2}\d tries:/.test(line))).toBe("  2 tries: 1 answered, 1 open; asks sent: 2 of 2.");
    expect(lines).toContain("     Detail: ask c024c233; asks sent for this request: 1 of 2.");
    expect(lines).toContain("     Detail: ask ba98c1c3; asks sent for this request: 2 of 2.");
  });

  const collectedWith = (after: TraceEvent[]): string[] => askTraceLines([runStarted(), offered({ ms: 50, unavailable: [] }),
    started(100, ASK_ARCHIVE, "archive-search", Q_ARCHIVE), timedOutEvent(1100, ASK_ARCHIVE, "archive-search", "Archive Search"),
    collectEvent(1500, ASK_ARCHIVE, "archive-search", "Archive Search"), ...after, runFinished(2200)], { runId: CALLER_RUN });
  const collectRow = (lines: string[]): string | undefined => lines.find((line) => line.startsWith("  1b. "));

  it("says the asked agent was still working when a collect found no answer", () => {
    expect(collectRow(collectedWith([]))).toBe("  1b. Collected. At 1.5 s Trip Planner came back for the answer to ask 1; Archive Search was still working on it.");
  });

  it("says the asked agent gave no answer, with the code, when the collected ask failed or timed out after the collect", () => {
    const failed = ev("agent.ask.finished", 1800, { askId: ASK_ARCHIVE, ...TRIP, toAgentId: "archive-search", toAgentName: "Archive Search", status: "failed", code: "ask_target_failed" });
    expect(collectRow(collectedWith([failed]))).toBe("  1b. Collected. At 1.5 s Trip Planner came back for the answer to ask 1; Archive Search gave no answer (ask_target_failed).");
    expect(collectRow(collectedWith([timedOutEvent(1800, ASK_ARCHIVE, "archive-search", "Archive Search")])))
      .toBe("  1b. Collected. At 1.5 s Trip Planner came back for the answer to ask 1; Archive Search gave no answer (ask_timeout).");
    expect(collectedWith([failed]).join("\n")).not.toMatch(/\byet\b/);
  });
});
