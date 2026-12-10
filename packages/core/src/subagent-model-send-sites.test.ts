import { expect, it, vi } from "vitest";

import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import type { ManagedNestedAgentRuntime } from "./harness-os/managed/agent-loop/nested-runtime.js";
import { createManagedSocietyWorker, managedMemberModelScopeOf } from "./managed-member-model-scope.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { oneKeyGatewayEvidenceOf, startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";
import { preferGenerateForInternalCalls } from "./provider-generate-layer.js";
import { createMockDecompositionProvider, runSociety, type SocietyMemberEvent } from "./society-runtime.js";
import {
  adapter, ANSWER, context, delegatingRoot, fixtureTool, isMember, MEMBER, modelProbe, nestedInput,
  PIN, pinFields, result,
} from "./subagent-model-round5.fixture.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, TraceEvent } from "./types.js";

const PROBE_ID = `${MEMBER}-send-probe`;
const STREAM_START = { kind: "model.stream.started" } as const;
const STREAM_REASONING = { kind: "model.stream.reasoning", content: "Check the fixture." } as const;
const STREAM_DELTA = { kind: "model.stream.delta", content: ANSWER.content } as const;
const STREAM_END = { kind: "model.stream.completed", response: ANSWER } as const;

async function driveManaged<T>(
  member: ModelProvider,
  exercise: (facade: ModelProvider, runtime: ManagedNestedAgentRuntime) => Promise<T>,
  rootStreams = false,
): Promise<T> {
  const root = delegatingRoot();
  const stream = vi.fn(async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield STREAM_START;
    yield { kind: "model.stream.completed", response: await root.generate(request) };
  });
  const call = vi.fn(exercise);
  const outcome = await createAgentLoopExecutor({
    provider: rootStreams ? { ...root.provider, stream } : root.provider,
    resolveModelProvider: () => member,
    buildTools: (facade, _spec, _ctx, runtime) => [fixtureTool("fixture_delegate", async () => {
      await call(facade, runtime);
      return { exercised: true };
    })],
  }).executeTask(await context(pinFields("fixed")));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(call).toHaveBeenCalledTimes(1);
  expect(root.generate).toHaveBeenCalledTimes(2); // Root delegation and final answer.
  expect(root.generate.mock.calls.some(([request]) => isMember(request))).toBe(false);
  expect(stream.mock.calls.some(([request]) => isMember(request))).toBe(false);
  return await call.mock.results[0]!.value;
}

type Scenario = "success" | "reject at start" | "reject after delta" | "reject after reasoning";

function scriptedMember(scenario: Scenario, streaming: boolean) {
  const dispatches: Array<[method: "generate" | "stream", agentId: string]> = [];
  // A second physical send would succeed, exposing replay in both the log and the result.
  function begin(method: "generate" | "stream", request: ModelRequest) {
    dispatches.push([method, request.agent.id]);
    if (dispatches.length !== 1 || scenario === "success") return undefined;
    const attempt = startOneKeyGatewayAttempt((text) => text);
    attempt.response({ dispatched: true });
    const error = scenario === "reject after reasoning"
      ? new ModelStreamInterruptedError("member-adapter", "scripted", "model.stream.completed")
      : Object.assign(new ModelProviderHttpError("Scripted failure after dispatch.", 503), { replaySafe: true });
    return attempt.failure(error);
  }
  const provider: ModelProvider = {
    ...adapter("member-adapter", PIN).provider,
    async generate(request) {
      const failure = begin("generate", request);
      if (failure !== undefined) throw failure;
      return ANSWER;
    },
    ...(streaming ? {
      stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const failure = begin("stream", request);
        return (async function* () {
          if (failure !== undefined && scenario === "reject at start") throw failure;
          yield STREAM_START;
          if (failure !== undefined && scenario === "reject after reasoning") {
            yield STREAM_REASONING;
            throw failure;
          }
          yield STREAM_DELTA;
          if (failure !== undefined) throw failure;
          yield STREAM_END;
        })();
      },
    } : {}),
  };
  return { provider, dispatches };
}

async function probeFacade(provider: ModelProvider, method: "generate" | "stream") {
  const events: ModelStreamEvent[] = [];
  const settlement = await driveManaged(provider, async (facade) => {
    const scope = managedMemberModelScopeOf(facade);
    if (scope?.taskPin === undefined) throw new Error("Missing managed member task pin.");
    const request = modelProbe(facade, PROBE_ID);
    return scope.run(MEMBER, async () => {
      try {
        if (method === "generate") return { response: await facade.generate(request) };
        if (facade.stream === undefined) throw new Error("Missing facade stream.");
        for await (const event of facade.stream(request)) events.push(event);
        return { response: events.at(-1)?.response };
      } catch (error) {
        return { error };
      }
    });
  }, true);
  return { ...settlement, events };
}

it.each(["success", "reject at start"] as const)(
  "executor.ts currentProvider().generate(request): %s dispatches one member generate and zero streams",
  async (scenario) => {
    const { provider, dispatches } = scriptedMember(scenario, true);
    const { response, error } = await probeFacade(provider, "generate");
    expect(dispatches).toEqual([["generate", PROBE_ID]]);
    if (scenario === "success") expect(response).toEqual(ANSWER);
    else expect(oneKeyGatewayEvidenceOf(error)?.dispatched).toBe(true);
  },
);

it.each([
  ["success", [STREAM_START, STREAM_DELTA, STREAM_END]],
  ["reject at start", []],
  ["reject after delta", [STREAM_START, STREAM_DELTA]],
  ["reject after reasoning", [STREAM_START, STREAM_REASONING]],
] as const)(
  "executor.ts yield* provider.stream(request): %s dispatches one member stream and zero generates",
  async (scenario, expectedEvents) => {
    const { provider, dispatches } = scriptedMember(scenario, true);
    const { response, error, events } = await probeFacade(provider, "stream");
    expect(dispatches).toEqual([["stream", PROBE_ID]]);
    expect(events).toEqual(expectedEvents);
    if (scenario === "success") expect(response).toEqual(ANSWER);
    else expect(oneKeyGatewayEvidenceOf(error)?.dispatched).toBe(true);
  },
);

it.each([
  { scenario: "success", providerKind: "generate-only" },
  { scenario: "reject at start", providerKind: "generate-only" },
  { scenario: "success", providerKind: "generate-preferred" },
  { scenario: "reject at start", providerKind: "generate-preferred" },
] as const)(
  "executor.ts await provider.generate(request) in facade.stream: $providerKind $scenario dispatches one generate and zero streams",
  async ({ scenario, providerKind }) => {
    const preferred = providerKind === "generate-preferred";
    const { provider, dispatches } = scriptedMember(scenario, preferred);
    const { response, error, events } = await probeFacade(preferred ? preferGenerateForInternalCalls(provider) : provider, "stream");
    expect(dispatches).toEqual([["generate", PROBE_ID]]);
    if (scenario === "success") {
      expect(response).toEqual(ANSWER);
      const metadata = { providerId: provider.id, synthetic: true };
      expect(events).toEqual([STREAM_START, STREAM_DELTA, STREAM_END].map((event) => ({ ...event, metadata })));
    } else {
      expect(oneKeyGatewayEvidenceOf(error)?.dispatched).toBe(true);
      expect(events).toEqual([]);
    }
  },
);

const PART = "send-site-lane";
const CANDIDATES = [{ id: MEMBER, name: "Fixture member", capabilities: "inspect evidence" }];
const ROLES = [{ name: "explore", description: "inspect evidence", required: true }];
const PLAN = [{ id: PART, objective: "Inspect evidence", role: "explore", dependsOn: [], successCriterion: "Evidence described" }];
const WORKER_FAILURE = "Scripted worker failure after completed member model call.";

type WorkerOutcome = "success" | "rejection";

async function traceWorker(withPhaseTrace: boolean, outcome: WorkerOutcome) {
  const member = adapter("member-adapter", PIN);
  const dispatches: Array<{ subtaskId: string; assignee: string; attempt: number | undefined }> = [];
  const memberPhases: TraceEvent[] = [];
  const completions: Array<Extract<SocietyMemberEvent, { kind: "member.completed" }>> = [];
  const order: string[] = [];
  const society = await driveManaged(member.provider, (facade, runtime) => runSociety(
    "Inspect the fixture evidence.", CANDIDATES, { societyId: "send-site-society" }, {
      roles: ROLES,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider(PLAN),
      decompositionAuthority: "fixed",
      workerExecutor: createManagedSocietyWorker(runtime, async ({ subtaskId, assignee, attempt }) => {
        dispatches.push({ subtaskId, assignee, attempt });
        order.push("dispatch");
        // This paid-call stand-in completes before the rejection. It also verifies the invoke
        // path entered the real managed member scope: outside it the facade would hit the root.
        await facade.generate(modelProbe(facade, PROBE_ID));
        if (outcome === "rejection" && dispatches.length === 1) throw new Error(WORKER_FAILURE);
        return nestedInput;
      }),
      onMemberEvent: (event) => {
        if (event.kind === "member.completed") {
          completions.push(event);
          order.push("member completed");
        }
      },
      ...(withPhaseTrace ? { phaseTrace: { sink: { record: (event: TraceEvent) => {
        if (event.data.type === "society.phase" && event.data.phase === "member") {
          memberPhases.push(event);
          order.push(`phase ${event.data.boundary}`);
        }
      } } } } : {}),
    },
  ));

  expect(dispatches).toEqual([{ subtaskId: PART, assignee: MEMBER, attempt: withPhaseTrace ? 1 : undefined }]);
  expect(member.generate.mock.calls.filter(([request]) => request.agent.id === PROBE_ID)).toHaveLength(1);
  expect(member.generate).toHaveBeenCalledTimes(outcome === "success" ? 2 : 1); // Success also runs the prepared child.
  expect(completions).toEqual([expect.objectContaining({
    subtaskId: PART,
    memberId: MEMBER,
    ok: outcome === "success",
    summary: outcome === "success" ? ANSWER.content : `executor-error:${PART}:${MEMBER}:${WORKER_FAILURE}`,
  })]);
  expect(society.status).toBe(outcome === "success" ? "completed" : "failed");
  return { memberPhases, order };
}

it.each(["success", "rejection"] as const)(
  "society-runtime.ts return invoke(input): %s dispatches the managed worker once without phase tracing",
  async (outcome) => {
    const { memberPhases, order } = await traceWorker(false, outcome);
    expect(memberPhases).toEqual([]);
    expect(order).toEqual(["dispatch", "member completed"]);
  },
);

it.each(["success", "rejection"] as const)(
  "society-runtime.ts await invoke({ ...input, attempt: end.attempt }): %s dispatches once and finishes the member phase once",
  async (outcome) => {
    const { memberPhases, order } = await traceWorker(true, outcome);
    expect(order).toEqual(["phase started", "dispatch", "phase finished", "member completed"]);
    expect(memberPhases.map(({ data }) => data)).toMatchObject([
      { boundary: "started", partId: PART, memberId: MEMBER, attempt: 1, phaseId: expect.any(String) },
      { boundary: "finished", partId: PART, memberId: MEMBER, attempt: 1, phaseId: memberPhases[0]?.data.phaseId,
        outcome: outcome === "success" ? "success" : "failure" },
    ]);
  },
);
