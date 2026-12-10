import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAgentEndpoint,
  createOmegaPortableTraceReplayCase,
  createOmegaPortableTraceReplayCaseFromRealtimeDriver,
  createOmegaPortableTraceReplayCaseFromRealtimeEvents,
  createOmegaTransportBindingFromRealtimeDescriptor,
  createOmegaWireContract,
  describeRealtimeTransport,
  runOmegaPortableTraceReplay,
  type RealtimeEvent
} from "@omega/core";
import { summarizeRealtimeTransportDiagnostics } from "@omega/core/realtime-replay";
import { InMemoryRealtimeEventSink, createOmegaPortableTraceReplayCaseFromLiveRealtimeEvents, createOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocation, createOmegaTransportBinding } from "@omega/core";
import { MODEL as STEPS_MODEL, main as driverStepsOutput } from "./driver-steps-output.ts";
import { main as driverSteps } from "./driver-steps.ts";
import { main as invocations } from "./invocations.ts";
import { main as liveSources } from "./live-sources.ts";
import { MODEL, main as portableOutput } from "./portable-output.ts";
import { answerOn, main as portable } from "./portable.ts";
import { MODEL as SMALLEST_MODEL, main as smallestOutput } from "./smallest-output.ts";
import { main as smallest } from "./smallest.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => c.arguments[0]);
const caller = createAgentEndpoint({ id: "human:caller", kind: "human", name: "Caller" });
const desk = createAgentEndpoint({ id: "agent:desk", kind: "agent", agentId: "order-desk", name: "Order desk" });
const bindingFor = (kind: "loopback" | "websocket") => createOmegaTransportBindingFromRealtimeDescriptor(describeRealtimeTransport(kind));
const event = (kind: RealtimeEvent["kind"], data: RealtimeEvent["data"], at: number): RealtimeEvent => ({
  id: `e${at}`,
  sessionId: "s",
  kind,
  timestamp: new Date(at).toISOString(),
  data
});

test("smallest: the replay rebuilds a completed and an interrupted turn; diagnostics add up the stats", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await smallestOutput();
  assert.deepEqual(lines(log), [
    "turn 1: Order 88 ships tomorrow.",
    "turn 2: interrupted (caller spoke)",
    "status closed, 30 events, 2 turns",
    'signals: {"append_transcript":1,"commit_turn":1}',
    "latency 100 ms average, packet loss up to 0.02",
    "findings: none"
  ]);
  assert.deepEqual(result.summary.transportProviders, ["omega"]);
  const recorded = (kind: string) => JSON.stringify(result.replay.timeline.filter((e) => e.kind === kind).map((e) => e.data));
  assert.match(recorded("realtime.turn.signal"), /Where is order 88\?/, "metadata mode still records a transcript signal's words");
  assert.match(recorded("realtime.response.delta"), /Order 88 ships/, "and the answer's text deltas");
  assert.doesNotMatch(recorded("realtime.response.completed"), /ships/, "while the completed output is only a summary");
  const withAnswerWords = new Set(
    result.replay.timeline.filter((e) => JSON.stringify(e.data).includes("ships")).map((e) => e.kind)
  );
  assert.deepEqual([...withAnswerWords], ["realtime.response.delta"], "the answer's words are only in the delta events");
  assert.equal(SMALLEST_MODEL, "openai:gpt-4o-mini");
  assert.equal(typeof smallest, "function");
});

test("diagnostics: findings name what is missing from a recording", () => {
  const empty = summarizeRealtimeTransportDiagnostics([]);
  assert.deepEqual(empty.findings, [
    "No realtime events recorded.",
    "Session start event is missing.",
    "No transport provider metadata recorded."
  ]);
  const failed = summarizeRealtimeTransportDiagnostics([
    event("realtime.session.started", {}, 1),
    event("realtime.turn.signal", { actions: [{ kind: "commit_turn" }] }, 2),
    event("realtime.turn.committed", { turnId: "t1", turnIndex: 1 }, 3),
    event("realtime.response.failed", { turnId: "t1", error: "No provider" }, 4)
  ]);
  assert.deepEqual(failed.findings, ["1 realtime turn failed.", "No transport provider metadata recorded."]);
});

test("portable: loopback, WebSocket and a fresh session produce one semantic trace", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await portableOutput();
  const printed = lines(log) as string[];
  assert.deepEqual(printed.slice(0, 2), ["loopback answer: Order 88 ships tomorrow.", "websocket answer: Order 88 ships tomorrow."]);
  const fingerprint = result.cases[0]!.semanticTraceFingerprint!.slice(0, 12);
  assert.deepEqual(printed.slice(2), [
    `loopback: passed, data-channel, ${fingerprint}`,
    `websocket: passed, websocket, ${fingerprint}`,
    `fresh session: passed, data-channel, ${fingerprint}`,
    "replay: passed; All 3 trace cases share semantic fingerprint."
  ]);
  assert.equal(requests.length, 3, "one model call per run");
  assert.ok(requests.every((r) => r.view.messages.at(-1)!.text === "Where is order 88?"));
  assert.ok(result.cases[2]!.evidenceRefs.some((ref) => ref.startsWith("realtime-driver:")), "the adapter's driver ran the third case");
  assert.equal(MODEL, "openai:gpt-4o-mini");
  assert.equal(typeof answerOn, "function");
  assert.equal(typeof portable, "function");
});

test("portable: different traces fail the run; one family fails by default; a throwing case fails alone", async () => {
  const wireContract = createOmegaWireContract({ id: "w", primitiveKinds: ["agent_message"] });
  const said = (text: string) => [
    event("realtime.session.started", {}, 1),
    event("realtime.input.appended", { source: "user", part: { type: "text", text } }, 2)
  ];
  const mismatch = await runOmegaPortableTraceReplay({
    wireContract,
    requireCrossFamily: false,
    cases: [
      createOmegaPortableTraceReplayCaseFromRealtimeEvents({ id: "a", transportBinding: bindingFor("loopback"), events: said("Where is order 88?"), sessionEndpoint: caller, agentEndpoint: desk }),
      createOmegaPortableTraceReplayCaseFromRealtimeEvents({ id: "b", transportBinding: bindingFor("websocket"), events: said("Where is order 8?"), sessionEndpoint: caller, agentEndpoint: desk })
    ]
  });
  assert.equal(mismatch.status, "failed");
  assert.equal(mismatch.equalityReceipt.checks.find((c) => c.id === "semantic_trace_equality")?.status, "failed");

  const oneFamily = await runOmegaPortableTraceReplay({
    wireContract,
    cases: ["a", "b"].map((id) => createOmegaPortableTraceReplayCaseFromRealtimeEvents({ id, transportBinding: bindingFor("loopback"), events: said("x"), sessionEndpoint: caller, agentEndpoint: desk }))
  });
  assert.equal(oneFamily.status, "failed");
  assert.equal(oneFamily.equalityReceipt.checks.find((c) => c.id === "transport_family_coverage")?.status, "failed");

  const throwing = await runOmegaPortableTraceReplay({
    wireContract,
    requireCrossFamily: false,
    cases: [
      createOmegaPortableTraceReplayCaseFromRealtimeEvents({ id: "ok", transportBinding: bindingFor("loopback"), events: said("x"), sessionEndpoint: caller, agentEndpoint: desk }),
      { id: "broken", transportBinding: bindingFor("websocket"), execute: async () => { throw new Error("socket closed"); } },
      createOmegaPortableTraceReplayCaseFromRealtimeDriver({
        id: "silent driver",
        transportBinding: bindingFor("websocket"),
        driver: { id: "silent", run: async () => ({ events: [] }) },
        sessionId: "s",
        sessionEndpoint: caller,
        agentEndpoint: desk
      })
    ]
  });
  assert.equal(throwing.status, "failed");
  assert.deepEqual(throwing.cases.map((c) => `${c.id}:${c.status}`), ["ok:passed", "broken:failed", "silent driver:failed"]);
  assert.equal(throwing.cases[1]!.error, "socket closed");
  assert.match(throwing.cases[2]!.error ?? "", /Realtime driver silent produced 0 event\(s\); expected at least 1\./);
  assert.equal(typeof createOmegaPortableTraceReplayCase, "function");
});

test("invocations: HTTP and a queue carry the same call; the JSON artifact replays to the same traces", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { run } = await invocations();
  assert.deepEqual(lines(log), ["in code: passed, 2/2 cases, matrix passed", "from the artifact: passed, same traces: true"]);
  assert.equal(new Set(run.cases.map((c) => c.transportFamily)).size, 2);
});

test("driver steps: the adapter's driver runs a scripted session per case and returns a passed proof receipt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await driverStepsOutput();
  assert.deepEqual(lines(log), [
    "steps 5: 1 turn committed",
    "events: realtime.session.started, realtime.transport.stats, realtime.turn.signal, realtime.input.appended, realtime.turn.detected, realtime.turn.committed, realtime.response.started, realtime.response.model_stream, realtime.response.delta, realtime.response.completed, realtime.input.cleared, realtime.session.closed",
    "driver proof receipt: passed; replay: passed"
  ]);
  assert.equal(requests.length, 2, "one model call per case: the driver runs a fresh session each time");
  assert.equal(result.cases[1]!.metadata?.transportFamily, "continuous_duplex");
  assert.equal(STEPS_MODEL, "openai:gpt-4o-mini");
  assert.equal(typeof driverSteps, "function");
});

test("live sources: a case can read a session's events or an invocation record when it runs", async () => {
  const store = new InMemoryRealtimeEventSink();
  await store.record(event("realtime.session.started", {}, 1));
  await store.record(event("realtime.input.appended", { source: "user", part: { type: "text", text: "hi" } }, 2));
  const wireContract = createOmegaWireContract({ id: "w", primitiveKinds: ["agent_message"] });
  const live = await runOmegaPortableTraceReplay({
    wireContract,
    requireCrossFamily: false,
    cases: ["loopback", "websocket"].map((kind) =>
      createOmegaPortableTraceReplayCaseFromLiveRealtimeEvents({
        id: kind,
        transportBinding: bindingFor(kind as "loopback" | "websocket"),
        eventSource: store,
        sessionId: "s",
        sessionEndpoint: caller,
        agentEndpoint: desk
      })
    )
  });
  assert.equal(live.passedCases, 2);
  const missing = await runOmegaPortableTraceReplay({
    wireContract,
    requireCrossFamily: false,
    cases: [createOmegaPortableTraceReplayCaseFromLiveRealtimeEvents({ id: "none", transportBinding: bindingFor("loopback"), eventSource: store, sessionId: "other", sessionEndpoint: caller, agentEndpoint: desk })]
  });
  assert.match(missing.cases[0]!.error ?? "", /Realtime session other produced 0 event\(s\); expected at least 1\./);

  const http = createOmegaTransportBinding({ id: "h", family: "discrete_invocation", transportProtocol: "http" });
  const running = await runOmegaPortableTraceReplay({
    wireContract,
    requireCrossFamily: false,
    cases: [createOmegaPortableTraceReplayCaseFromLiveRuntimeAdapterInvocation({
      id: "running",
      transportBinding: http,
      invocationSource: { getInvocation: async (id) => ({ id: `rec-${id}`, invocation: { id, adapterId: "a", operation: "agent_run", objective: "x", status: "running" } }) as never },
      invocationId: "inv-1",
      local: desk,
      remote: caller
    })]
  });
  assert.match(running.cases[0]!.error ?? "", /has status running; expected succeeded/);
});

test("live sources: the event store case reads the recorded call; the running invocation fails its case", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { recorded } = await liveSources();
  assert.deepEqual(lines(log), [
    "from the event store: passed, 2 cases",
    "from the registry: failed: Runtime adapter invocation inv-302 has status running; expected succeeded."
  ]);
  assert.equal(new Set(recorded.cases.map((c) => c.semanticTraceFingerprint)).size, 1);
});
