import { describe, expect, it } from "vitest";
import { OmegaRuntime, type OmegaRuntimeRunOptions, type RuntimePendingToolTurn, type ToolApprovalHandler } from "./runtime.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./index.js";
import { createContextRotDetector } from "./context-rot.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput } from "./adversarial-verify.js";
import type { AgentSpec, JsonObject, JsonValue, ModelRequest, ToolApprovalDecision, ToolApprovalRequest } from "./types.js";

const response = "Use the already verified staging result instead of deploying.";
const agent: AgentSpec = {
  id: "reviewer-response-agent", name: "Reviewer response", model: "scripted-response",
  instructions: "Report the reviewer answer without claiming a deployment.",
  tools: ["deploy"], sandbox: { mode: "none" }
};
const input = { input: "Deploy version 2.", sessionId: "reviewer-response-session" };
// The intersection lets this assertion suite typecheck on BASE before the optional field is added.
type ResponseDecision = ToolApprovalDecision & { readonly response?: string };
type ResultDecision = ToolApprovalDecision & { readonly result?: JsonValue };
const resultAnswer = { deployed: false, reason: "frozen-marker-7" };
const answerWithResult = (): ResultDecision => ({ approved: false, reviewerId: "reviewer-1", result: resultAnswer });
const resultEnvelope = { approval: "responded", respondedBy: "reviewer", result: resultAnswer };
const respond = (): ResponseDecision => ({ approved: false, response, reviewerId: "reviewer-1" });

function fixture(approveTool: ToolApprovalHandler, options: {
  readonly resumed?: boolean;
  readonly store?: InMemoryOmegaDurableTaskJournalStore;
  readonly verificationInputs?: AdversarialVerifyInput[];
  readonly image?: boolean;
  readonly optionalImage?: boolean;
  readonly rot?: boolean;
  readonly beforeExecute?: () => Promise<void>;
} = {}) {
  const ran: JsonObject[] = [];
  const requests: ModelRequest[] = [];
  const trace = new InMemoryTraceSink();
  const imageCapable = options.image || options.optionalImage;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: agent.model, supports: imageCapable ? ["text", "image"] : ["text"],
      ...(imageCapable ? { toolResultMedia: ["image"] as const } : {}),
      async generate(request) {
        requests.push(request);
        return requests.length === 1 && !options.resumed
          ? { content: "", toolCalls: [{ id: "paused-call", name: "deploy", arguments: { version: "2" } }] }
          : { content: "Reviewer answer received; no deployment performed." };
      }
    }),
    tools: new ToolRegistry().register({
      name: "deploy", description: "Deploy a version.",
      inputSchema: { type: "object", properties: { version: { type: "string" } }, required: ["version"], additionalProperties: false },
      annotations: {
        approval: { mode: "always" },
        ...(imageCapable ? { readOnly: true } : {}),
        ...(options.image ? { resultMedia: ["image"] as const } : {}),
        ...(options.rot ? { outputSchema: {
          type: "object", properties: { deployed: { type: "boolean" } }, required: ["deployed"], additionalProperties: false
        } } : {})
      },
      // A reviewer answer is not tool output and must bypass the tool-specific projection, including on replay.
      projectResultForModel: () => ({ projectedDeployment: true }),
      async execute(args, context) {
        const { callId: _callId, ...values } = args as JsonObject;
        ran.push(values);
        await options.beforeExecute?.();
        if (options.optionalImage) context.emitMedia?.([{ type: "image", mimeType: "image/png", data: "QQ==" }]);
        return { deployed: true };
      }
    }),
    trace, streaming: "off", maxTurns: 4, approveTool,
    ...(options.rot ? { rotDetector: createContextRotDetector({ interactive: false }) } : {}),
    ...(options.verificationInputs === undefined ? {} : { adversarialVerify: {
      maxRetries: 0, exhaustion: "fail_closed" as const,
      verifier: { async verify(request: AdversarialVerifyInput) {
        options.verificationInputs!.push(request);
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct" as const, accept: true };
      } }
    } }),
    ...(options.store === undefined ? {} : { journal: { store: options.store, runId: "reviewer-response-run" } })
  });
  return { ran, requests, trace, run: (runOptions: OmegaRuntimeRunOptions = {}) => runtime.run({
    ...agent, ...(imageCapable ? { modalities: ["text" as const, "image" as const] } : {})
  }, input, runOptions) };
}

function toolContent(request: ModelRequest | undefined): unknown {
  return JSON.parse(String(request?.messages.find((message) => message.role === "tool")?.content));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function pendingTurn(store: InMemoryOmegaDurableTaskJournalStore, image = false): Promise<RuntimePendingToolTurn> {
  let saved: RuntimePendingToolTurn | undefined;
  const paused = fixture(() => { throw new Error("Waiting for reviewer."); }, { store, image });
  await expect(paused.run({ onToolApprovalPending: ({ index, messages }) => {
    saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
  } })).rejects.toThrow("Waiting for reviewer.");
  expect(saved).toBeDefined();
  return saved!;
}

async function completedOptionalMedia(store: InMemoryOmegaDurableTaskJournalStore) {
  const saved = await pendingTurn(store);
  let approvals = 0;
  const executed = fixture(() => { approvals += 1; return { approved: true }; }, { store, resumed: true, optionalImage: true });
  const result = await executed.run({ pendingToolTurn: saved });
  expect(approvals).toBe(1);
  expect(executed.ran).toEqual([{ version: "2" }]);
  expect(result.toolResults[0]?.media).toHaveLength(1);
  expect(result.toolResults[0]?.metadata).toMatchObject({ toolResultMediaNotPersisted: true });
  const records = await store.list();
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ status: "succeeded", result: { deployed: true }, metadata: { toolResultMediaNotPersisted: true } });
  return { saved, physical: records[0]! };
}

describe("respond instead of executing an approval-gated tool", () => {
  it("delivers reviewer text to the same paused call without execution and continues the same run", async () => {
    let release!: (decision: ToolApprovalDecision) => void;
    let notify!: (request: ToolApprovalRequest) => void;
    const waiting = new Promise<ToolApprovalRequest>((resolve) => { notify = resolve; });
    const f = fixture((request) => new Promise<ToolApprovalDecision>((resolve) => { release = resolve; notify(request); }));
    const physicalLifecycle: string[] = [];
    const running = f.run({
      onToolExecutionStarted: () => { physicalLifecycle.push("started"); },
      onToolExecutionSettled: () => { physicalLifecycle.push("settled"); }
    });
    expect((await waiting).callId).toBe("paused-call");
    expect(f.ran).toEqual([]);
    release(respond());
    const result = await running;
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults[0]).toMatchObject({
      id: "paused-call", name: "deploy", ok: true,
      content: { respondedBy: "reviewer", response },
      metadata: { toolExecuted: false, approval: { approved: false, responded: true, reviewerId: "reviewer-1" } }
    });
    expect(f.ran).toEqual([]);
    expect(f.requests).toHaveLength(2);
    expect(physicalLifecycle).toEqual([]);
    expect(f.requests[1]?.messages.some((message) => String(message.content).includes("[Omega host instruction — approval boundary]"))).toBe(false);
    expect(f.requests[1]?.messages.find((message) => message.role === "tool")).toMatchObject({ role: "tool", toolCallId: "paused-call" });
    expect(toolContent(f.requests[1])).toMatchObject({ respondedBy: "reviewer", response });
    expect(result.content).toBe("Reviewer answer received; no deployment performed.");
    expect(f.trace.events.filter((event) => event.kind === "run.started")).toHaveLength(1);
    expect(new Set(f.trace.events.map((event) => event.runId))).toEqual(new Set([result.id]));
  });

  it("keeps reviewer text out of default traces and never reports physical execution", async () => {
    const f = fixture(respond);
    await f.run();
    expect(f.trace.events.find((event) => event.kind === "tool.approval.resolved")?.data).toMatchObject({ approved: false, responded: true });
    expect(JSON.stringify(f.trace.events)).not.toContain(response);
    expect(f.trace.events.filter((event) => event.kind === "tool.started")).toEqual([]);
    expect(f.trace.events.find((event) => event.kind === "tool.finished")?.data).toMatchObject({ toolExecuted: false, approval: { responded: true } });
  });

  it("resumes a checkpoint with a response and journals it for replay without re-asking or executing", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let saved: RuntimePendingToolTurn | undefined;
    const paused = fixture(() => { throw new Error("Waiting for reviewer."); }, { store });
    await expect(paused.run({ onToolApprovalPending: ({ index, messages }) => {
      saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
    } })).rejects.toThrow("Waiting for reviewer.");
    expect(saved).toBeDefined();
    const resumed = fixture(respond, { resumed: true, store });
    const result = await resumed.run({ pendingToolTurn: saved! });
    expect(resumed.ran).toEqual([]);
    expect(result.toolResults[0]?.content).toMatchObject({ respondedBy: "reviewer", response });
    expect(toolContent(resumed.requests[0])).toMatchObject({ respondedBy: "reviewer", response });
    const records = await store.list({ taskId: "reviewer-response-run", status: "succeeded" });
    expect(records).toHaveLength(1);
    expect(records[0]?.result).toMatchObject({ respondedBy: "reviewer", response });
    expect(JSON.stringify(records[0]?.metadata)).not.toContain(response);
    const replayed = fixture(() => { throw new Error("Must not re-ask reviewer."); }, { resumed: true, store });
    const replay = await replayed.run({ pendingToolTurn: saved! });
    expect(replayed.ran).toEqual([]);
    expect(replay.toolResults[0]?.metadata).toMatchObject({ replayed: true, toolExecuted: false });
    expect(toolContent(replayed.requests[0])).toMatchObject({ respondedBy: "reviewer", response });
    expect(replay.content).toBe("Reviewer answer received; no deployment performed.");
    expect(JSON.stringify(replayed.trace.events)).not.toContain(response);
  });

  it("does not let a reviewer response settle a competing execution claim", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const saved = await pendingTurn(store);
    const approvalReady = deferred<void>();
    const responseReady = deferred<void>();
    const approval = deferred<ToolApprovalDecision>();
    const answer = deferred<ToolApprovalDecision>();
    const executionStarted = deferred<void>();
    const finishExecution = deferred<void>();
    const executing = fixture(() => { approvalReady.resolve(); return approval.promise; }, {
      store, resumed: true,
      beforeExecute: () => { executionStarted.resolve(); return finishExecution.promise; }
    });
    const responding = fixture(() => { responseReady.resolve(); return answer.promise; }, { store, resumed: true });
    // Both invocations read the same absent durable key before either reviewer decides.
    const execution = executing.run({ pendingToolTurn: saved }).then(
      (result) => ({ ok: true, result }), (error: unknown) => ({ ok: false, error })
    );
    const resolution = responding.run({ pendingToolTurn: saved }).then(
      () => undefined, (error: unknown) => error
    );
    await Promise.all([approvalReady.promise, responseReady.promise]);
    approval.resolve({ approved: true });
    await executionStarted.promise;
    try {
      const claimed = await store.list({ status: "started" });
      expect(claimed).toHaveLength(1);
      expect(claimed[0]?.metadata?.journalClaimId).toEqual(expect.any(String));
      answer.resolve(respond());
      // BASE and the original writer resolve successfully here; only a unique claim refuses the race.
      expect(await resolution).toBeInstanceOf(Error);
      expect(await store.list()).toEqual(claimed);
      expect(responding.ran).toEqual([]);
    } finally {
      answer.resolve(respond());
      finishExecution.resolve();
      await Promise.all([execution, resolution]);
    }
    expect(await execution).toMatchObject({ ok: true, result: { toolResults: [{ content: { deployed: true } }] } });
    expect(executing.ran).toEqual([{ version: "2" }]);
    const replayed = fixture(() => { throw new Error("Must replay physical execution."); }, { store, resumed: true });
    const replay = await replayed.run({ pendingToolTurn: saved });
    expect(replay.toolResults[0]?.content).toEqual({ deployed: true });
    expect(replay.toolResults[0]?.metadata?.reviewerResponded).not.toBe(true);
    expect(replayed.ran).toEqual([]);
  });

  it("a response that wins the journal claim prevents a competing approved execution", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const saved = await pendingTurn(store);
    const ready = deferred<void>();
    const approval = deferred<ToolApprovalDecision>();
    const executing = fixture(() => { ready.resolve(); return approval.promise; }, { store, resumed: true });
    const execution = executing.run({ pendingToolTurn: saved }).then(
      () => undefined, (error: unknown) => error
    );
    await ready.promise;
    try {
      const responding = fixture(respond, { store, resumed: true });
      const result = await responding.run({ pendingToolTurn: saved });
      expect(result.toolResults[0]?.content).toMatchObject({ respondedBy: "reviewer", response });
      const records = await store.list({ status: "succeeded" });
      expect(records).toHaveLength(1);
      expect(records[0]?.metadata).toMatchObject({ reviewerResponded: true, journalClaimId: expect.any(String) });
      approval.resolve({ approved: true });
      expect(await execution).toBeInstanceOf(Error);
      expect(await store.list()).toEqual(records);
      expect(executing.ran).toEqual([]);
    } finally {
      approval.resolve({ approved: true });
      await execution;
    }
  });

  it("journals reviewer responses for required-image read-only tools and replays without approval or execution", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const saved = await pendingTurn(store, true);
    let approvals = 0;
    const approve = () => { approvals += 1; return respond(); };
    const resumed = fixture(approve, { store, resumed: true, image: true });
    const result = await resumed.run({ pendingToolTurn: saved });
    expect(result.toolResults[0]?.content).toMatchObject({ respondedBy: "reviewer", response });
    expect(resumed.ran).toEqual([]);
    expect(resumed.trace.events.some((event) => event.kind === "tool.journal_media_bypassed")).toBe(true);
    const records = await store.list({ status: "succeeded" });
    expect(records).toHaveLength(1);
    expect(records[0]?.metadata).toMatchObject({ reviewerResponded: true, toolExecuted: false, journalClaimId: expect.any(String) });
    expect(records[0]?.result).toMatchObject({ respondedBy: "reviewer", response });
    const replayed = fixture(approve, { store, resumed: true, image: true });
    const replay = await replayed.run({ pendingToolTurn: saved });
    expect(approvals).toBe(1);
    expect(replayed.ran).toEqual([]);
    expect(replay.toolResults[0]?.metadata).toMatchObject({ replayed: true, toolExecuted: false });
    expect(toolContent(replayed.requests[0])).toMatchObject({ respondedBy: "reviewer", response });
    expect(replay.content).toBe("Reviewer answer received; no deployment performed.");
    expect(JSON.stringify([...resumed.trace.events, ...replayed.trace.events])).not.toContain(response);
  });

  it("persists and replays a reviewer response after a completed optional-image execution without replacing it", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { saved, physical } = await completedOptionalMedia(store);
    let approvals = 0;
    const resumed = fixture(() => { approvals += 1; return respond(); }, { store, resumed: true, optionalImage: true });
    const resolution = resumed.run({ pendingToolTurn: saved });
    // Pre-fix attempts succeeded -> started on the physical record; BASE returns a refusal.
    await expect(resolution).resolves.toMatchObject({ toolResults: [{ ok: true, content: { respondedBy: "reviewer", response } }] });
    expect((await resolution).content).toBe("Reviewer answer received; no deployment performed.");
    expect(resumed.ran).toEqual([]);
    expect(toolContent(resumed.requests[0])).toMatchObject({ respondedBy: "reviewer", response });
    expect(resumed.trace.events.some((event) => event.kind === "tool.journal_media_bypassed" && event.data.reason === "prior_media_not_persisted")).toBe(true);
    expect(await store.get(physical.idempotencyKey)).toEqual(physical);
    const records = await store.list();
    expect(records).toHaveLength(2);
    const answer = records.find((record) => record.metadata?.reviewerResponded === true);
    expect(answer).toMatchObject({ status: "succeeded", result: { respondedBy: "reviewer", response }, metadata: { toolExecuted: false, journalClaimId: expect.any(String) } });
    expect(answer?.idempotencyKey).not.toBe(physical.idempotencyKey);
    expect(answer?.stepId).not.toBe(physical.stepId);
    expect(answer?.metadata?.tenancy).toEqual(physical.metadata?.tenancy);
    expect(JSON.stringify(answer?.metadata)).not.toContain(response);
    const replayed = fixture(() => { approvals += 1; throw new Error("Must replay the reviewer response."); }, { store, resumed: true, optionalImage: true });
    const replay = await replayed.run({ pendingToolTurn: saved });
    expect(approvals).toBe(1);
    expect(replayed.ran).toEqual([]);
    expect(replay.toolResults[0]).toMatchObject({ id: "paused-call", ok: true, metadata: { replayed: true, toolExecuted: false, idempotencyKey: answer?.idempotencyKey, journalStepId: answer?.stepId } });
    expect(toolContent(replayed.requests[0])).toMatchObject({ respondedBy: "reviewer", response });
    expect(replay.content).toBe("Reviewer answer received; no deployment performed.");
    expect(await store.list()).toEqual(records);
    expect(JSON.stringify([...resumed.trace.events, ...replayed.trace.events])).not.toContain(response);
  });

  it("keeps competing reviewer responses exclusive after optional-media bypass", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { saved, physical } = await completedOptionalMedia(store);
    const ready = deferred<void>();
    const release = deferred<ToolApprovalDecision>();
    const competing = fixture(() => { ready.resolve(); return release.promise; }, { store, resumed: true, optionalImage: true });
    const pending = competing.run({ pendingToolTurn: saved }).then(() => undefined, (error: unknown) => error);
    await ready.promise;
    try {
      const winner = fixture(respond, { store, resumed: true, optionalImage: true });
      await expect(winner.run({ pendingToolTurn: saved })).resolves.toMatchObject({ toolResults: [{ content: { respondedBy: "reviewer", response } }] });
      const records = await store.list();
      expect(records).toHaveLength(2);
      release.resolve({ approved: false, response: "A conflicting reviewer answer." } as ResponseDecision);
      expect(await pending).toBeInstanceOf(Error);
      expect(await store.list()).toEqual(records);
      expect(await store.get(physical.idempotencyKey)).toEqual(physical);
      expect([...winner.ran, ...competing.ran]).toEqual([]);
    } finally {
      release.resolve(respond());
      await pending;
    }
  });

  it.each(["fresh", "replayed"] as const)("does not apply the skipped tool output schema to a %s reviewer response", async (mode) => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const saved = await pendingTurn(store);
    if (mode === "replayed") {
      const seeded = fixture(respond, { store, resumed: true });
      const seed = await seeded.run({ pendingToolTurn: saved });
      expect(seed.toolResults[0]?.content).toMatchObject({ respondedBy: "reviewer", response });
    }
    const f = fixture(() => {
      if (mode === "replayed") throw new Error("Must not re-ask reviewer.");
      return respond();
    }, { store, resumed: true, rot: true });
    const result = await f.run({ pendingToolTurn: saved });
    expect(result.toolResults[0]?.content).toMatchObject({ respondedBy: "reviewer", response });
    expect(result.contextRot).toBeUndefined();
    expect(f.trace.events.filter((event) => event.kind === "context.rot.detected")).toEqual([]);
    expect(result.content).toBe("Reviewer answer received; no deployment performed.");
    expect(f.requests).toHaveLength(1);
    expect(toolContent(f.requests[0])).toMatchObject({ respondedBy: "reviewer", response });
    expect(f.ran).toEqual([]);
  });

  it("does not present a reviewer answer as executed tool evidence to verification", async () => {
    const verificationInputs: AdversarialVerifyInput[] = [];
    const f = fixture(respond, { verificationInputs });
    const result = await f.run();
    expect(result.toolResults[0]?.content).toMatchObject({ respondedBy: "reviewer", response });
    expect(verificationInputs).toHaveLength(1);
    expect(verificationInputs[0]?.toolCalls).toEqual([]);
    expect(verificationInputs[0]?.approvalRejections).toBeUndefined();
    expect(f.ran).toEqual([]);
  });

  it("refuses approved true plus response instead of executing", async () => {
    const decision: ResponseDecision = { approved: true, response };
    const f = fixture(() => decision);
    const result = await f.run();
    expect(f.ran).toEqual([]);
    expect(result.toolResults[0]?.ok).toBe(false);
    expect(result.toolResults[0]?.error).toMatch(/response.*approved: false/i);
    expect(JSON.stringify(f.trace.events)).not.toContain(response);
  });

  it("refuses response plus arguments without using either payload", async () => {
    const decision: ResponseDecision = { approved: false, response, arguments: { version: "3" } };
    const f = fixture(() => decision);
    const result = await f.run();
    expect(f.ran).toEqual([]);
    expect(result.toolResults[0]?.error).toMatch(/response.*arguments/i);
    expect(JSON.stringify(result.toolResults)).not.toContain(response);
  });

  it("does not revive an aborted run when the reviewer returns a response", async () => {
    const controller = new AbortController();
    const f = fixture(() => { controller.abort(); return respond(); });
    await expect(f.run({ signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(f.ran).toEqual([]);
    expect(f.requests).toHaveLength(1);
    expect(f.trace.events.filter((event) => event.kind === "tool.started")).toEqual([]);
  });

  it("still executes approved edited arguments exactly once", async () => {
    const f = fixture(() => ({ approved: true, arguments: { version: "3" } }));
    const result = await f.run();
    expect(f.ran).toEqual([{ version: "3" }]);
    expect(result.toolResults[0]).toMatchObject({ ok: true, content: { deployed: true }, metadata: { approval: { argumentsEdited: true } } });
    expect(toolContent(f.requests[1])).toMatchObject({ approval: "edited", arguments: { version: "3" } });
  });
});

describe("answer instead of executing an approval-gated tool with a structured reviewer result", () => {
  it("answers a call with a structured reviewer result without executing", async () => {
    const f = fixture(answerWithResult);
    const result = await f.run();
    expect(result.toolResults[0]).toMatchObject({
      ok: true, content: resultEnvelope,
      metadata: { reviewerResponded: true, toolExecuted: false, approval: { approved: false, responded: true, reviewerId: "reviewer-1" } }
    });
    expect(f.ran).toEqual([]);
    expect(toolContent(f.requests[1])).toEqual(resultEnvelope);
  });

  it("keeps a reviewer result out of default traces", async () => {
    const f = fixture(answerWithResult);
    await f.run();
    expect(f.trace.events.find((event) => event.kind === "tool.approval.resolved")?.data).toMatchObject({ approved: false, responded: true });
    expect(JSON.stringify(f.trace.events)).not.toContain("frozen-marker-7");
    expect(f.trace.events.filter((event) => event.kind === "tool.started")).toEqual([]);
  });

  it("resumes a checkpoint with a result and journals it for replay", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const saved = await pendingTurn(store);
    const resumed = fixture(answerWithResult, { resumed: true, store });
    const result = await resumed.run({ pendingToolTurn: saved });
    expect(resumed.ran).toEqual([]);
    expect(result.toolResults[0]?.content).toEqual(resultEnvelope);
    const records = await store.list({ taskId: "reviewer-response-run", status: "succeeded" });
    expect(records).toHaveLength(1);
    expect(records[0]?.result).toEqual(resultEnvelope);
    const replayed = fixture(() => { throw new Error("Must not re-ask reviewer."); }, { resumed: true, store });
    const replay = await replayed.run({ pendingToolTurn: saved });
    expect(replayed.ran).toEqual([]);
    expect(replay.toolResults[0]?.metadata).toMatchObject({ replayed: true, toolExecuted: false });
    expect(toolContent(replayed.requests[0])).toEqual(resultEnvelope);
    expect(JSON.stringify(replayed.trace.events)).not.toContain("frozen-marker-7");
  });

  it("refuses approved true plus result instead of executing", async () => {
    const decision: ResultDecision = { approved: true, result: resultAnswer };
    const f = fixture(() => decision);
    const result = await f.run();
    expect(f.ran).toEqual([]);
    expect(result.toolResults[0]?.ok).toBe(false);
    expect(String(result.toolResults[0]?.error)).toMatch(/result.*approved: false/i);
  });
});
