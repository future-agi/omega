import { expect, it, vi } from "vitest";

import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import {
  adapter, ANSWER, buildDelegation, context, delegate, delegatingRoot, fixtureTool, hasToolResult, isMember,
  MEMBER, modelProbe, nestedInput, OTHER, OTHER_ANSWER, OTHER_TEXT, PIN, pinFields, PIN_MODES, PIN_REF,
  result, rootToolResults, ROOT, toolCall,
} from "./subagent-model-round5.fixture.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, TraceEvent } from "./types.js";

const MATCH_TEXT = "Answer reported by the selected model.";
const matchingAnswer = (model: string) => ({ ...ANSWER, content: MATCH_TEXT, raw: { model } });
const memberTraceData = (events: TraceEvent[]) => events.filter(({ kind }) => kind === "model.subagent.served").map(({ data }) => data);
const served = (providerId: string, modelId: string) => ({ nestedAgentId: expect.stringContaining(MEMBER), providerId, modelId });

it.each([
  { mode: "fixed", report: "an off-list model", modelId: OTHER.modelId },
  { mode: "allowed-list explicit", report: "an off-list model", modelId: OTHER.modelId },
  { mode: "allowed-list implicit", report: "an off-list model", modelId: OTHER.modelId },
  { mode: "allowed-list explicit", report: "a listed model other than the pin", modelId: OTHER.modelId, alternativeOnList: true },
  { mode: "fixed", report: "a dated alias", modelId: `${PIN.modelId}-2026-01-01` },
] as const)("(1) $mode delivers a response reporting $report and flags the mismatch", async ({ mode, modelId, ...testCase }) => {
  const reply = modelId === OTHER.modelId ? OTHER_ANSWER : { ...ANSWER, raw: { model: modelId } };
  const root = delegatingRoot(ROOT, reply);
  const member = adapter("member-adapter", PIN, () => reply);
  const events: TraceEvent[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: root.provider,
    resolveModelProvider: () => member.provider,
    trace: { record: (event) => { events.push(event); } },
    buildTools: buildDelegation,
  }).executeTask(await context("alternativeOnList" in testCase ? {
    ...pinFields(mode), subagentModelPolicy: { mode: "allowed-list", modelIds: [PIN_REF, `${OTHER.providerId}/${OTHER.modelId}`] },
  } : pinFields(mode)));

  expect(outcome.kind).toBe("completed");
  expect((mode === "allowed-list implicit" ? root : member).generate.mock.calls.some(([request]) => isMember(request))).toBe(true);
  expect(rootToolResults(root.generate)).toContain(reply.content);
  // Keep the existing serving attribution; the added diagnostic contains only a boolean.
  expect.soft(result(outcome).subagentModel).toEqual({
    providerId: PIN.providerId, modelId, policy: mode === "fixed" ? "fixed" : "allowed-list", servedModelMismatch: true,
  });
  expect.soft(memberTraceData(events)).toEqual([{ ...served(PIN.providerId, modelId), servedModelMismatch: true }]);
});

it.each(PIN_MODES)("(1) guard: %s leaves the flag absent when the report matches the selection", async (mode) => {
  const selected = mode === "allowed-list implicit" ? ROOT : PIN;
  const root = delegatingRoot(ROOT, matchingAnswer(selected.modelId));
  const member = adapter("member-adapter", PIN, () => matchingAnswer(selected.modelId));
  const events: TraceEvent[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, resolveModelProvider: () => member.provider, buildTools: buildDelegation,
    trace: { record: (event) => { events.push(event); } },
  }).executeTask(await context(pinFields(mode)));

  expect(outcome.kind).toBe("completed");
  expect(rootToolResults(root.generate)).toContain(MATCH_TEXT);
  expect(result(outcome).subagentModel).toEqual({
    providerId: selected.providerId, modelId: selected.modelId, policy: mode === "fixed" ? "fixed" : "allowed-list",
  });
  expect(memberTraceData(events)).toEqual([served(selected.providerId, selected.modelId)]);
});

it("(1) guard: fixed leaves the flag absent when there is no reported model", async () => {
  const root = delegatingRoot();
  const member = adapter("member-adapter", PIN);
  const events: TraceEvent[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, resolveModelProvider: () => member.provider, buildTools: buildDelegation,
    trace: { record: (event) => { events.push(event); } },
  }).executeTask(await context(pinFields("fixed")));

  expect(outcome.kind).toBe("completed");
  expect(rootToolResults(root.generate)).toContain(ANSWER.content);
  expect(result(outcome).subagentModel).toEqual({ providerId: PIN.providerId, modelId: PIN.modelId, policy: "fixed" });
  expect(memberTraceData(events)).toEqual([served(PIN.providerId, PIN.modelId)]);
});

async function memberStream(kind: "native" | "synthetic", report: "matching" | "different") {
  const root = delegatingRoot();
  const rootProvider: ModelProvider = { ...root.provider, stream: async function* (request) {
    yield { kind: "model.stream.completed", response: await root.generate(request) };
  } };
  const probeId = "stream-probe";
  const reply = report === "matching" ? matchingAnswer(PIN.modelId) : OTHER_ANSWER;
  const member = adapter("member-adapter", PIN, (request) => {
    if (request.agent.id === probeId) return reply;
    // The probe is the latest answered call even though the member attempts a follow-up turn.
    if (hasToolResult(request)) throw new TypeError("Scripted follow-up failure.");
    return toolCall("probe_stream");
  });
  const stream = vi.fn(async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.agent.id === probeId) yield { kind: "model.stream.delta", content: reply.content };
    yield { kind: "model.stream.completed", response: await member.generate(request) };
  });
  const events: TraceEvent[] = [];
  const received: ModelStreamEvent[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: rootProvider,
    resolveModelProvider: () => ({ ...member.provider, ...(kind === "native" ? { stream } : {}) }),
    trace: { record: (event) => { events.push(event); } },
    buildTools: (provider, _spec, _ctx, runtime) => [
      delegate(runtime, { ...nestedInput, toolNames: ["probe_stream"] }),
      fixtureTool("probe_stream", async () => {
        for await (const event of provider.stream!(modelProbe(provider, probeId))) received.push(event);
        return { read: true };
      }),
    ],
  }).executeTask(await context(pinFields("fixed")));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(member.generate.mock.calls.filter(([request]) => request.agent.id === probeId)).toHaveLength(1);
  expect(stream.mock.calls.some(([request]) => request.agent.id === probeId)).toBe(kind === "native");
  expect(received).toContainEqual(expect.objectContaining({ kind: "model.stream.delta", content: reply.content }));
  expect(received).toContainEqual(expect.objectContaining({ kind: "model.stream.completed", response: reply }));
  return { traces: memberTraceData(events), receipt: result(outcome).subagentModel };
}

it.each(["native", "synthetic"] as const)("(1) fixed delivers an off-list answer on the %s member stream and flags the mismatch", async (kind) => {
  const { traces, receipt } = await memberStream(kind, "different");
  expect.soft(receipt).toEqual({ providerId: PIN.providerId, modelId: OTHER.modelId, policy: "fixed", servedModelMismatch: true });
  expect.soft(traces).toEqual([served(PIN.providerId, PIN.modelId), { ...served(PIN.providerId, OTHER.modelId), servedModelMismatch: true }]);
});

it.each(["native", "synthetic"] as const)("(1) guard: fixed delivers a matching answer on the %s member stream without a flag", async (kind) => {
  const { traces, receipt } = await memberStream(kind, "matching");
  expect(receipt).toEqual({ providerId: PIN.providerId, modelId: PIN.modelId, policy: "fixed" });
  expect(traces).toEqual([served(PIN.providerId, PIN.modelId), served(PIN.providerId, PIN.modelId)]);
});

it.each([
  { policy: "no policy", override: false }, { policy: "inherit", override: false },
  { policy: "no policy", override: true }, { policy: "inherit", override: true },
] as const)("(1) guard: $policy delivers a different reported member model without a flag with run override=$override", async ({ policy, override }) => {
  const root = delegatingRoot(ROOT, OTHER_ANSWER);
  const selected = delegatingRoot(PIN, OTHER_ANSWER);
  const events: TraceEvent[] = [];
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, resolveModelProvider: () => selected.provider, buildTools: buildDelegation,
    trace: { record: (event) => { events.push(event); } },
  }).executeTask(await context({
    ...(policy === "inherit" ? { subagentModelPolicy: { mode: "inherit" } } : {}),
    ...(override ? { model: { execution: { ref: PIN } } } : {}),
  }));

  expect(outcome.kind).toBe("completed");
  expect(rootToolResults((override ? selected : root).generate)).toContain(OTHER_TEXT);
  if (override) expect(result(outcome).model).toEqual({ providerId: PIN.providerId, modelId: PIN.modelId, layer: "call" });
  const route = override ? PIN : ROOT;
  expect(result(outcome).subagentModel).toEqual(policy === "inherit" ? {
    providerId: route.providerId, modelId: route.modelId, policy: "inherit",
  } : undefined);
  expect(memberTraceData(events)).toEqual(policy === "inherit" ? [served(route.providerId, route.modelId)] : []);
});
