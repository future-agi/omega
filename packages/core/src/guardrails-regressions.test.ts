import { describe, expect, it } from "vitest";
import {
  InMemoryContextRepairPolicyStore,
  InMemoryContextVersionRegistry,
  runWithContextRepairPolicies,
  type ContextRepairPolicyRecord,
  type ContextVersionRecordCreateInput
} from "./contexts.js";
import { guardrailInputItems } from "./guardrails.js";
import { NoopSandbox } from "./sandbox.js";
import { registerTraceEventDetailConsumer } from "./trace-detail.js";
import {
  CompositeTraceSink,
  InMemoryTraceSink,
  InMemoryMemoryStore,
  type ModelRoutePolicyStore,
  type ModelRoutePolicyRecord,
  type MemoryQuery,
  type MemoryRecord,
  type Message,
  type RunInput,
  type TraceEvent,
  OmegaGuardrailBlockedError,
  OmegaRuntime,
  ProviderRegistry,
  withCustomSpan,
  type AgentSpec,
  type ContentPart,
  type GuardrailCheck,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "./index.js";

const policy = { id: "review", description: "Review the subject.", severity: "block" as const };
const spec: AgentSpec = {
  id: "guardrails-regression", name: "Guardrail regression", instructions: "Help.", model: "scripted",
  memory: { enabled: false, scopes: [] }, guardrails: [policy]
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

// Drain the already-scheduled promise continuations, not an elapsed-time deadline. A pending
// adapter/check deliberately has no timer and cannot settle until its test-owned barrier opens.
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

// All fixtures below are in-memory. Distinguish entry from early run exit or a missing call;
// never leave a misordered startup hanging on an unopened fixture barrier.
async function expectEntered(entry: Promise<unknown>, run: Promise<unknown>, what: string) {
  expect(await Promise.race([entry.then(() => "entered"), run.then(() => "run exited"),
    nextTurn().then(() => "not entered")]), what).toBe("entered");
}

function recordingModel() {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted", supports: ["text", "image", "file"],
    async generate(request) { requests.push(request); return { content: "Accepted." }; }
  };
  return { provider, requests };
}

function runtimeWith(provider: ModelProvider, checks: readonly GuardrailCheck[], trace = new InMemoryTraceSink()) {
  return { trace, runtime: new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), guardrailChecks: checks, trace, autoTracing: false
  }) };
}

describe("guardrail regression: speculative serialization", () => {
  it.each(["acyclic", "cyclic"] as const)("never invokes inherited toJSON on %s withheld trace envelopes or exposes their unchecked input", async (shape) => {
    const started = deferred();
    const verdict = deferred();
    const privateInput = "document orchard-planning-draft";
    const observedInputs: unknown[] = [];
    let envelopeCalls = 0;
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() {
      started.resolve(); return { content: "Unpublished answer." };
    } };
    const { runtime, trace } = runtimeWith(provider, [{
      id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        await verdict.promise; return { action: "block", reason: "Rejected." };
      }
    }]);
    const unregister = registerTraceEventDetailConsumer((event) => event.kind === "run.started");
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let failure: Promise<unknown> | undefined;
    try {
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        value: function (this: object) {
          // Observe only runtime snapshot envelopes, not unrelated serialization in the harness.
          const event = Object.getOwnPropertyDescriptor(this, "event")?.value;
          if (event !== undefined && Object.getOwnPropertyDescriptor(this, "detail") !== undefined) {
            envelopeCalls++;
            const detail = Object.getOwnPropertyDescriptor(this, "detail")?.value;
            if (detail !== undefined) observedInputs.push(Object.getOwnPropertyDescriptor(detail, "input")?.value);
          }
          return this;
        }
      });
      const payload: JsonObject = { document: privateInput };
      payload.self = payload;
      const input: string | ContentPart[] = shape === "acyclic" ? privateInput : [{ type: "event", name: "document", payload }];
      failure = runtime.run(spec, { input }).catch((error: unknown) => error);
      await Promise.race([started.promise, failure.then(() => undefined)]);
      verdict.resolve();
      await failure;
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "toJSON");
      else Object.defineProperty(Object.prototype, "toJSON", previous);
      unregister();
      verdict.resolve();
      await failure;
    }
    expect(await failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(envelopeCalls).toBe(0);
    expect(observedInputs).toEqual([]);
    expect(JSON.stringify(trace.events)).not.toContain(privateInput);
  });
});

describe("guardrail regression: speculative overflow serialization", () => {
  it("measures the overflow summary without invoking inherited toJSON", async () => {
    const emitted = deferred();
    const verdict = deferred();
    const finish = deferred();
    let summaryCalls = 0;
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"], async generate() { throw new Error("Use the stream."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        for (let sequence = 0; sequence < 1100; sequence++) {
          yield { kind: "model.stream.raw", metadata: { sequence } };
        }
        emitted.resolve();
        await finish.promise;
        yield { kind: "model.stream.completed", response: { content: "Accepted." } };
      }
    };
    const { runtime, trace } = runtimeWith(provider, [{
      id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        await verdict.promise; return { action: "pass" };
      }
    }]);
    const result = runtime.run(spec, { input: "Hello." }).catch((error: unknown) => error);
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    try {
      await Promise.race([emitted.promise, result.then(() => undefined)]);
      // Install only after overflow is present, isolating summary measurement from envelope admission.
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        value: function (this: object) {
          const data = Object.getOwnPropertyDescriptor(this, "data")?.value;
          if (data !== undefined && Object.getOwnPropertyDescriptor(data, "speculativeTraceBuffer") !== undefined) summaryCalls++;
          return this;
        }
      });
      verdict.resolve();
      await nextTurn();
      finish.resolve();
      await result;
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "toJSON");
      else Object.defineProperty(Object.prototype, "toJSON", previous);
      verdict.resolve();
      finish.resolve();
      await result;
    }
    expect(await result).toMatchObject({ content: "Accepted." });
    expect(trace.events.filter(({ data }) => Object.hasOwn(data, "speculativeTraceBuffer"))).toHaveLength(1);
    expect(summaryCalls).toBe(0);
  });
});

describe("guardrail regression: context-policy startup adapters", () => {
  it.each(["explicit", "scoped"] as const)(
    "gates a pending %s policy adapter and completes a tripwire without waiting for list", async (source) => {
      const checking = deferred();
      const verdict = deferred();
      const listing = deferred<ContextRepairPolicyRecord[]>();
      let listCalls = 0;
      class PendingPolicies extends InMemoryContextRepairPolicyStore {
        override async list() { listCalls++; return listing.promise; }
      }
      const store = new PendingPolicies();
      const { provider, requests } = recordingModel();
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider), trace, autoTracing: false,
        contextVersions: new InMemoryContextVersionRegistry(),
        ...(source === "explicit" ? { contextRepairPolicies: store } : {}),
        guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
          checking.resolve(); await verdict.promise; return { action: "block", reason: "Rejected before policy lookup." };
        } }]
      });
      const start = () => runtime.run(spec, { input: "Private policy subject." });
      const failure = (source === "scoped" ? runWithContextRepairPolicies({ store }, start) : start())
        .catch((error: unknown) => error);
      const pending = Symbol("still waiting for policy adapter");
      try {
        await checking.promise;
        await nextTurn();
        const callsBeforeVerdict = listCalls;
        verdict.resolve();
        const beforeAdapterRelease = await Promise.race([failure, nextTurn().then(() => pending)]);
        // Assert the refusal first: an uncancellable lookup must fail by assertion, not test timeout.
        expect(beforeAdapterRelease).toBeInstanceOf(OmegaGuardrailBlockedError);
        expect(beforeAdapterRelease).toMatchObject({ outcome: { guardrailId: policy.id, action: "blocked" } });
        expect(callsBeforeVerdict).toBe(0);
        expect(listCalls).toBe(0);
        expect(requests).toEqual([]);
        expect(trace.events.filter(({ kind }) => kind === "guardrail.blocked" || kind === "run.failed").map(({ kind }) => kind))
          .toEqual(["guardrail.blocked", "run.failed"]);
      } finally {
        verdict.resolve();
        listing.resolve([]);
        await failure;
      }
    }
  );

  it.each(["resolve", "reject"] as const)(
    "cancels accepted startup while policy list is pending and observes its late %s", async (settlement) => {
      const checking = deferred();
      const verdict = deferred();
      const entered = deferred();
      const listing = deferred<ContextRepairPolicyRecord[]>();
      const controller = new AbortController();
      const reason = new Error("Caller stopped pending policy lookup.");
      const unhandled: unknown[] = [];
      const onUnhandled = (error: unknown) => { unhandled.push(error); };
      let listCalls = 0;
      class PendingPolicies extends InMemoryContextRepairPolicyStore {
        override async list() { listCalls++; entered.resolve(); return listing.promise; }
      }
      const { provider, requests } = recordingModel();
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider), trace, autoTracing: false,
        contextVersions: new InMemoryContextVersionRegistry(), contextRepairPolicies: new PendingPolicies(),
        guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
          checking.resolve(); await verdict.promise; return { action: "pass" };
        } }]
      });
      process.on("unhandledRejection", onUnhandled);
      const failure = runtime.run(spec, { input: "Policy subject.", signal: controller.signal }).catch((error: unknown) => error);
      try {
        await checking.promise;
        await nextTurn();
        const callsBeforeVerdict = listCalls;
        verdict.resolve();
        await entered.promise;
        controller.abort(reason);
        const beforeAdapterRelease = await Promise.race([failure, nextTurn().then(() => undefined)]);
        expect(beforeAdapterRelease).toBe(reason);
        expect(callsBeforeVerdict).toBe(0);
        expect(requests).toEqual([]);
        expect(trace.events.filter(({ kind }) => kind === "run.failed")).toHaveLength(1);
        const eventsAtFailure = [...trace.events];
        if (settlement === "reject") listing.reject(new Error("Policy adapter rejected after cancellation."));
        else listing.resolve([]);
        await nextTurn();
        expect(await failure).toBe(reason);
        expect(trace.events).toEqual(eventsAtFailure);
        expect(requests).toEqual([]);
        expect(unhandled).toEqual([]);
      } finally {
        controller.abort(reason);
        verdict.resolve();
        listing.resolve([]);
        await failure;
        await nextTurn();
        process.off("unhandledRejection", onUnhandled);
      }
    }
  );
});

describe("guardrail regression: structural input snapshots", () => {
  const privateUrl = "https://example.invalid/orchard-planning-draft.png";

  it("dispatches the same canonical fields checked by inputItems rather than Proxy get answers", async () => {
    const safeUrl = "https://example.invalid/public.png";
    const image = new Proxy<ContentPart>({ type: "image", url: safeUrl }, {
      get(target, key, receiver) { return key === "url" ? privateUrl : Reflect.get(target, key, receiver); }
    });
    const seen: unknown[] = [];
    const dispatched: unknown[] = [];
    const provider: ModelProvider = { id: "scripted", supports: ["text", "image"], async generate(request) {
      const content = request.messages.find((message) => message.role === "user")?.content;
      if (Array.isArray(content)) dispatched.push(content[0]?.type === "image" ? content[0].url : undefined);
      return { content: "Accepted." };
    } };
    const { runtime } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], check(context) {
      const part = context.inputItems?.[0];
      seen.push(part?.type === "image" ? part.url : undefined);
      return { action: "pass" };
    } }]);
    await runtime.run({ ...spec, modalities: ["text", "image"] }, { input: [image] });
    expect(seen).toEqual([safeUrl]);
    expect(dispatched).toEqual(seen);
  });

  function structuralParts(kind: "class getters" | "transparent Proxy") {
    const metadata = { nested: { labels: ["original"] } };
    const payload = { nested: { labels: ["original"] } };
    class ImageBase {
      get type(): "image" { return "image"; }
      get url() { return privateUrl; }
      get mimeType() { return "image/png"; }
      get imageDetail(): "high" { return "high"; }
      get metadata() { return metadata; }
    }
    class Image extends ImageBase {}
    class Event {
      get type(): "event" { return "event"; }
      get name() { return "document"; }
      get payload() { return payload; }
    }
    const expected: ContentPart[] = [
      { type: "image", url: privateUrl, mimeType: "image/png", imageDetail: "high", metadata },
      { type: "event", name: "document", payload }
    ];
    const parts: ContentPart[] = kind === "class getters"
      ? [new Image(), new Event()] : expected.map((part) => new Proxy(part, {}));
    return { parts, expected, metadata, payload };
  }

  it.each(["class getters", "transparent Proxy"] as const)(
    "materializes %s content fields and detaches and freezes nested JSON", (kind) => {
      const { parts, expected, metadata, payload } = structuralParts(kind);
      const snapshot = guardrailInputItems(parts);
      expect(snapshot).toEqual(expected);
      expect(snapshot).not.toBe(parts);
      expect(Object.isFrozen(snapshot)).toBe(true);
      for (const [index, part] of snapshot.entries()) {
        expect(part).not.toBe(parts[index]);
        expect(Object.isFrozen(part)).toBe(true);
      }
      const image = snapshot[0]!;
      const event = snapshot[1]!;
      expect(image.metadata).not.toBe(metadata);
      expect(Object.isFrozen(image.metadata?.nested)).toBe(true);
      expect(event.type).toBe("event");
      if (event.type !== "event") throw new Error("The snapshot lost the event discriminator.");
      expect(event.payload).not.toBe(payload);
      expect(Object.isFrozen(event.payload.nested)).toBe(true);
      metadata.nested.labels.push("caller mutation");
      payload.nested.labels.push("caller mutation");
      expect(image.metadata).toEqual({ nested: { labels: ["original"] } });
      expect(event.payload).toEqual({ nested: { labels: ["original"] } });
      expect(Object.isFrozen(metadata)).toBe(false);
      expect(Object.isFrozen(payload)).toBe(false);
    }
  );

  it.each(["class getters", "transparent Proxy"] as const)(
    "lets inputItems checks refuse the actual %s image before it reaches a provider", async (kind) => {
      const { parts } = structuralParts(kind);
      const { provider, requests } = recordingModel();
      const seen: unknown[] = [];
      const { runtime } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], check(context) {
        seen.push(context.inputItems);
        return context.inputItems?.some((part) => part.type === "image" && part.url === privateUrl)
          ? { action: "block", reason: "Private image." } : { action: "pass" };
      } }]);
      const result = await runtime.run({ ...spec, modalities: ["text", "image"] }, { input: [parts[0]!] });
      expect(result.guardrails).toEqual([expect.objectContaining({ action: "blocked", reason: "Private image." })]);
      expect(seen).toHaveLength(1);
      expect(requests).toEqual([]);
    }
  );
});

describe("guardrail regression: custom span withholding", () => {
  it.each(["block", "pass", "cancel"] as const)(
    "withholds provider custom spans until acceptance and handles %s without leaking input", async (decision) => {
      const recorded = deferred();
      const verdict = deferred();
      const controller = new AbortController();
      const reason = new Error("Caller stopped speculative inference.");
      const privateInput = "document orchard-planning-draft";
      let spanResult: unknown;
      const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate(request) {
        const document = request.messages.find((message) => message.role === "user")?.content;
        spanResult = await withCustomSpan("document.lookup", { document: typeof document === "string" ? document : "" }, () => 42);
        recorded.resolve();
        return { content: "Accepted." };
      } };
      const { runtime, trace } = runtimeWith(provider, [{
        id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
          await verdict.promise;
          return decision === "block" ? { action: "block", reason: "Rejected." } : { action: "pass" };
        }
      }]);
      const result = runtime.run(spec, { input: privateInput, signal: controller.signal }).catch((error: unknown) => error);
      try {
        await Promise.race([recorded.promise, result.then(() => undefined)]);
        const beforeVerdict = [...trace.events];
        if (decision === "cancel") controller.abort(reason);
        verdict.resolve();
        const output = await result;
        expect(spanResult).toBe(42);
        expect(beforeVerdict.filter(({ kind }) => kind === "span.custom")).toEqual([]);
        expect(JSON.stringify(beforeVerdict)).not.toContain(privateInput);
        const spans = trace.events.filter(({ kind }) => kind === "span.custom");
        if (decision === "pass") {
          expect(output).toMatchObject({ content: "Accepted." });
          expect(spans).toHaveLength(1);
          expect(spans[0]?.data).toMatchObject({ name: "document.lookup", attributes: { document: privateInput } });
          expect(trace.events.indexOf(spans[0]!)).toBeGreaterThan(trace.events.findIndex(({ kind }) => kind === "guardrail.passed"));
        } else {
          if (decision === "block") expect(output).toBeInstanceOf(OmegaGuardrailBlockedError);
          else expect(output).toBe(reason);
          expect(spans).toEqual([]);
          expect(JSON.stringify(trace.events)).not.toContain(privateInput);
          expect(trace.events.at(-1)?.kind).toBe("run.failed");
        }
      } finally {
        verdict.resolve();
        await result;
      }
    }
  );
});

describe("guardrail r2: startup and publication boundaries", () => {
  it.each(["resolve", "reject"] as const)("terminates a pending route-policy tripwire and suppresses late %s telemetry", async (settlement) => {
    const checking = deferred(), verdict = deferred();
    const lookup = deferred<ModelRoutePolicyRecord | undefined>();
    const { provider, requests } = recordingModel();
    const trace = new InMemoryTraceSink();
    const lookupEntered = deferred(), backup = recordingModel();
    let lookupPending = false;
    const routePolicyStore = { async latest() {
      lookupPending = true; lookupEntered.resolve();
      try { return await lookup.promise; } finally { lookupPending = false; }
    } } as unknown as ModelRoutePolicyStore;
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider).register({
      ...backup.provider, id: "backup"
    }), trace, routePolicyStore, autoTracing: false, guardrailChecks: [{
      id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        checking.resolve(); await verdict.promise; return { action: "block", reason: "Route subject refused." };
      }
    }] });
    const failure = runtime.run(spec, { input: "Private route subject." }).catch((error: unknown) => error);
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expectEntered(Promise.all([checking.promise, lookupEntered.promise]), failure, "parallel check and latest()");
      expect(lookupPending).toBe(true);
      verdict.resolve();
      const beforeLookupSettlement = await Promise.race([failure, nextTurn().then(() => undefined)]);
      expect(beforeLookupSettlement).toBeInstanceOf(OmegaGuardrailBlockedError);
      expect(lookupPending).toBe(true);
      expect(trace.events.at(-1)?.kind).toBe("run.failed");
      const terminalEvents = [...trace.events];
      if (settlement === "reject") lookup.reject(new Error("Late route lookup failure."));
      else lookup.resolve({ status: "promoted", routePriorities: [{ providerId: "backup", priority: 10 }],
        policyId: "route", version: 1 } as ModelRoutePolicyRecord);
      await nextTurn();
      expect(lookupPending).toBe(false);
      expect(unhandled).toEqual([]);
      expect(trace.events).toEqual(terminalEvents);
      expect(requests).toHaveLength(0);
      expect(backup.requests).toHaveLength(0);
      expect(trace.events.filter(({ kind }) => kind === "run.failed")).toHaveLength(1);
    } finally {
      verdict.resolve(); lookup.resolve(undefined); await failure;
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each(["empty", "nonempty"] as const)("cancels a pending read-only repair policy with memory enabled and %s scopes", async (shape) => {
    const entered = deferred(), listing = deferred<ContextRepairPolicyRecord[]>();
    let recalls = 0, captures = 0;
    class PendingPolicies extends InMemoryContextRepairPolicyStore {
      override async list() { entered.resolve(); return listing.promise; }
    }
    class Memory extends InMemoryMemoryStore {
      override async search(_query: MemoryQuery) { recalls++; return []; }
    }
    class Versions extends InMemoryContextVersionRegistry {
      override async capture(input: ContextVersionRecordCreateInput) { captures++; return super.capture(input); }
    }
    const controller = new AbortController(), reason = new Error("Stop during read-only policy resolution.");
    const { provider, requests } = recordingModel();
    const trace = new InMemoryTraceSink();
    // Policy adapters cannot enter before input acceptance; cancel the accepted run while only list() is in flight.
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, autoTracing: false,
      memory: new Memory(), contextVersions: new Versions(), contextRepairPolicies: new PendingPolicies(),
      guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", check: () => ({ action: "pass" }) }] });
    const failure = runtime.run({ ...spec, memory: { enabled: true, scopes: shape === "empty" ? [] : ["session"] } },
      { input: "Policy subject.", signal: controller.signal }).catch((error: unknown) => error);
    try {
      await expectEntered(entered.promise, failure, "context-repair list()");
      controller.abort(reason);
      expect(await Promise.race([failure, nextTurn().then(() => "waiting for list()")])).toBe(reason);
      expect(trace.events.at(-1)?.kind).toBe("run.failed");
      const terminalEvents = [...trace.events];
      listing.resolve([]);
      await nextTurn();
      expect(trace.events).toEqual(terminalEvents);
      expect({ recalls, captures, calls: requests.length }).toEqual({ recalls: 0, captures: 0, calls: 0 });
    } finally { controller.abort(reason); listing.resolve([]); await failure; }
  });

  it("cancels a pending context-version get for a promoted repair policy before releasing the lookup", async () => {
    const preferredId = "preferred-context";
    const policies = new InMemoryContextRepairPolicyStore();
    await policies.save({ status: "promoted", application: {
      id: "application", policyId: "repair", rehearsalId: "rehearsal", planId: "plan", comparisonId: "comparison",
      before: "previous", after: preferredId, generatedAt: "2030-01-01T00:00:00.000Z", status: "applied",
      decision: "promote_candidate", applied: true, dryRun: false, applyReady: true,
      candidateContextRecordId: preferredId, rollbackContextRecordId: "previous", evidenceRefs: ["review"],
      policyPatch: { preferredContextRecordId: preferredId }, checks: [], summary: "Select the preferred context."
    } });
    const entered = deferred<string>(), release = deferred();
    let recalls = 0, captures = 0;
    class Versions extends InMemoryContextVersionRegistry {
      override async get(id: string) { entered.resolve(id); await release.promise; return super.get(id); }
      override async capture(input: ContextVersionRecordCreateInput) { captures++; return super.capture(input); }
    }
    class Memory extends InMemoryMemoryStore {
      override async search(_query: MemoryQuery) { recalls++; return []; }
    }
    const { provider, requests } = recordingModel();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, autoTracing: false,
      memory: new Memory(), contextVersions: new Versions(), contextRepairPolicies: policies,
      guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", check: () => ({ action: "pass" }) }] });
    const controller = new AbortController(), reason = new Error("Stop during preferred context lookup.");
    const failure = runtime.run({ ...spec, memory: { enabled: true, scopes: ["session"] } },
      { input: "Policy subject.", signal: controller.signal }).catch((error: unknown) => error);
    try {
      await expectEntered(entered.promise, failure, "context-version get()");
      expect(await entered.promise).toBe(preferredId);
      controller.abort(reason);
      expect(await Promise.race([failure, nextTurn().then(() => "waiting for get()")])).toBe(reason);
      expect(trace.events.at(-1)?.kind).toBe("run.failed");
      const terminalEvents = [...trace.events];
      // The late miss would ordinarily fall through to memory search and context capture.
      release.resolve();
      await nextTurn();
      expect(trace.events).toEqual(terminalEvents);
      expect({ recalls, captures, calls: requests.length }).toEqual({ recalls: 0, captures: 0, calls: 0 });
    } finally { controller.abort(reason); release.resolve(); await failure; }
  });

  it("settles an admitted context capture before terminal cancellation and never persists afterward", async () => {
    const entered = deferred(), release = deferred();
    const order: string[] = [];
    class PendingCapture extends InMemoryContextVersionRegistry {
      override async capture(input: ContextVersionRecordCreateInput) {
        entered.resolve(); await release.promise;
        const result = await super.capture(input);
        order.push("persisted");
        return result;
      }
    }
    const contextVersions = new PendingCapture();
    const controller = new AbortController(), reason = new Error("Cancel admitted capture.");
    const { provider, requests } = recordingModel();
    const trace = { record(event: TraceEvent) { if (event.kind === "run.failed") order.push("failed"); } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, contextVersions,
      autoTracing: false, guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel",
        check: () => ({ action: "pass" }) }] });
    const failure = runtime.run({ ...spec, memory: { enabled: true, scopes: [] } },
      { input: "Accepted capture subject.", signal: controller.signal }).catch((error: unknown) => error);
    try {
      await entered.promise;
      controller.abort(reason);
      const pending = Symbol("capture remains admitted");
      const beforeSettlement = await Promise.race([failure, nextTurn().then(() => pending)]);
      expect(beforeSettlement).toBe(pending);
      expect(order).toEqual([]);
      release.resolve();
      expect(await failure).toBe(reason);
      expect(order).toEqual(["persisted", "failed"]);
      await nextTurn();
      expect(order).toEqual(["persisted", "failed"]);
      expect(requests).toEqual([]);
    } finally { release.resolve(); await failure; }
  });

  it("settles admitted recall before terminal cancellation without invoking procedural adapters", async () => {
    const entered = deferred(), release = deferred<MemoryRecord[]>();
    const order: string[] = [];
    const trace = { record(event: TraceEvent) { if (event.kind === "run.failed") order.push("failed"); } };
    let procedureCalls = 0;
    class PendingMemory extends InMemoryMemoryStore {
      override async search(_query: MemoryQuery) {
        entered.resolve(); const records = await release.promise; order.push("recall settled"); return records;
      }
    }
    const memory = new PendingMemory();
    const controller = new AbortController(), reason = new Error("Cancel admitted recall.");
    const { provider, requests } = recordingModel();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, memory, contextCapture: "off",
      proceduralInstructionApprovals: { get: () => undefined, receipts: () => { procedureCalls++; return []; } },
      autoTracing: false, guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel",
        check: () => ({ action: "pass" }) }] });
    const failure = runtime.run({ ...spec, memory: { enabled: true, scopes: ["session"] } },
      { input: "Accepted recall subject.", signal: controller.signal }).catch((error: unknown) => error);
    try {
      await expectEntered(entered.promise, failure, "memory search()");
      controller.abort(reason);
      const pending = Symbol("recall is admitted");
      expect(await Promise.race([failure, nextTurn().then(() => pending)])).toBe(pending);
      expect(order).toEqual([]);
      release.resolve([]);
      expect(await failure).toBe(reason);
      expect(order).toEqual(["recall settled", "failed"]);
      await nextTurn();
      expect(procedureCalls).toBe(0);
      expect(requests).toEqual([]);
    } finally { release.resolve([]); await failure; }
  });

  it("exports ordinary startup procedure telemetry without deadlocking on a reentrant custom span", async () => {
    const entered = deferred(), cleanup = deferred();
    const recorded = new InMemoryTraceSink();
    let spanResult: unknown;
    const trace = new CompositeTraceSink([recorded, { async record(event) {
      if (event.kind !== "memory.procedures.admitted") return;
      entered.resolve();
      // RED queues the inner span behind this child; release the child only in finally, after the assertion.
      spanResult = await Promise.race([withCustomSpan("export.procedures", () => 42), cleanup.promise]);
    } }]);
    const { provider } = recordingModel();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, autoTracing: false,
      guardrailChecks: [{ id: policy.id, stages: ["input"], check: () => ({ action: "pass" }) }] });
    const result = runtime.run({ ...spec, memory: { enabled: false, scopes: [], proceduralInstructions: true } },
      { input: "Ordinary startup." }).catch((error: unknown) => error);
    try {
      await expectEntered(entered.promise, result, "procedure telemetry exporter");
      expect(await Promise.race([result, nextTurn().then(() => "exporter blocked")])).toMatchObject({ content: "Accepted." });
      expect(spanResult).toBe(42);
      expect(recorded.events.filter(({ kind }) => kind === "span.custom")).toEqual([]);
    } finally { cleanup.resolve(); await result; }
  });

  it.each(["guardrail.passed", "run.started"] as const)("does not deadlock a reentrant custom span while exporting %s", async (target) => {
    const entered = deferred(), verdict = deferred();
    const controller = new AbortController();
    const events: TraceEvent[] = [];
    let completedSpan = false;
    const trace = { async record(event: TraceEvent) {
      events.push(event);
      if (event.kind === target) {
        entered.resolve();
        await withCustomSpan("export.write", () => 42);
        completedSpan = true;
      }
    } };
    const { provider } = recordingModel();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, autoTracing: false,
      guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        await verdict.promise; return { action: "pass" };
      } }] });
    const result = runtime.run(spec, { input: "Accepted.", signal: controller.signal }).catch((error: unknown) => error);
    try {
      await nextTurn(); verdict.resolve(); await entered.promise;
      const beforeCleanup = await Promise.race([result, nextTurn().then(() => undefined)]);
      expect(beforeCleanup).toMatchObject({ content: "Accepted." });
      expect(completedSpan).toBe(true);
      expect(events.some(({ kind }) => kind === "run.finished")).toBe(true);
    } finally {
      controller.abort(new Error("Release a RED exporter cycle without hanging the runner."));
      verdict.resolve(); await result;
    }
  });

  it("never reads inherited sparse array indices when snapshotting withheld stream metadata", async () => {
    const emitted = deferred(), verdict = deferred();
    let inheritedReads = 0;
    class SparseLabels extends Array<string> { get 1() { inheritedReads++; return "not an own label"; } }
    const labels = new SparseLabels(3);
    labels[0] = "first"; labels[2] = "last";
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() { throw new Error("Stream only."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.raw", metadata: { labels } };
        emitted.resolve(); await verdict.promise;
        yield { kind: "model.stream.completed", response: { content: "Accepted." } };
      } };
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await verdict.promise; return { action: "pass" };
    } }]);
    const result = runtime.run(spec, { input: "Sparse metadata." }).catch((error: unknown) => error);
    try {
      await expectEntered(emitted.promise, result, "buffered model.stream.raw");
      expect(trace.events.some(({ kind }) => kind === "model.stream.raw")).toBe(false);
      expect(inheritedReads).toBe(0);
      labels[2] = "later mutation";
      verdict.resolve();
      expect(await result).toMatchObject({ content: "Accepted." });
      // JSON encodes the hole as null, but must not consult the subclass getter to fill it.
      expect(trace.events.find(({ kind }) => kind === "model.stream.raw")?.data).toMatchObject({
        metadata: { labels: ["first", null, "last"] }
      });
      expect(inheritedReads).toBe(0);
    } finally { verdict.resolve(); await result; }
  });

  it.each(["class", "custom prototype"] as const)("snapshots nested %s metadata without inherited serialization hooks or later mutation", async (shape) => {
    const emitted = deferred(), verdict = deferred(), finish = deferred();
    let hookCalls = 0;
    class Metadata { document = "private-original"; }
    const nested = shape === "class" ? new Metadata() : Object.assign(Object.create({ holder: true }), { document: "private-original" });
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() { throw new Error("Stream only."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.raw", metadata: { nested } };
        emitted.resolve(); await finish.promise;
        yield { kind: "model.stream.completed", response: { content: "Accepted." } };
      } };
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await verdict.promise; return { action: "pass" };
    } }]);
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let result: Promise<unknown> | undefined;
    try {
      Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value: function (this: object) {
        if (Object.getOwnPropertyDescriptor(this, "document")?.value === "private-original") hookCalls++;
        return this;
      } });
      result = runtime.run(spec, { input: "Metadata subject." }).catch((error: unknown) => error);
      await Promise.race([emitted.promise, result]);
      expect(hookCalls).toBe(0);
      expect(JSON.stringify(trace.events)).not.toContain("private-original");
      nested.document = "mutated-after-admission";
      verdict.resolve(); finish.resolve();
      expect(await result).toMatchObject({ content: "Accepted." });
      const raw = trace.events.filter(({ kind }) => kind === "model.stream.raw");
      expect(JSON.stringify(raw)).toContain("private-original");
      expect(JSON.stringify(raw)).not.toContain("mutated-after-admission");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "toJSON");
      else Object.defineProperty(Object.prototype, "toJSON", previous);
      verdict.resolve(); finish.resolve(); await result;
    }
  });

  it("passes an ordinary run input to the guarded sandbox factory", async () => {
    expect.assertions(3); // The factory must actually receive and inspect the input.
    const { provider } = recordingModel();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), autoTracing: false,
      sandboxFactory: (_agent, runInput) => {
        expect(runInput.hasOwnProperty("metadata")).toBe(true);
        expect(Object.getPrototypeOf(runInput)).toBe(Object.prototype);
        return new NoopSandbox();
      },
      guardrailChecks: [{ id: policy.id, stages: ["output"], check: () => ({ action: "pass" }) }] });
    const result = await runtime.run(spec, { input: [{ type: "text", text: "Continue." }], metadata: { note: "original" } });
    expect(result.content).toBe("Accepted.");
  });

  it.each(["history", "metadata", "signal"] as const)("reads an enumerable multipart RunInput.%s getter once", async (field) => {
    const history: Message[] = [{ role: "user", content: "Original history." }];
    const metadata = { callerNote: "Original metadata." }, signal = new AbortController().signal;
    const values = { history, metadata, signal };
    const input: RunInput = { input: [{ type: "text", text: "Continue." }], ...values };
    let reads = 0;
    Object.defineProperty(input, field, { enumerable: true, get() {
      if (++reads !== 1) throw new Error(`Caller getter ${field} was read twice.`);
      return values[field];
    } });
    const { provider, requests } = recordingModel();
    const sandboxInputs: RunInput[] = [];
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), autoTracing: false,
      sandboxFactory: (_agent, runInput) => { sandboxInputs.push(runInput); return new NoopSandbox(); },
      guardrailChecks: [{ id: policy.id, stages: ["output"], check: () => ({ action: "pass" }) }] });
    expect((await runtime.run(spec, input)).content).toBe("Accepted.");
    expect(reads).toBe(1);
    expect(requests[0]?.messages.slice(1, 2)).toEqual(history);
    expect(requests[0]?.metadata).toMatchObject(metadata);
    expect(sandboxInputs[0]?.signal).toBe(signal);
    expect(sandboxInputs[0]?.metadata).toEqual(metadata);
  });

  it("passes the run's pinned sessionId and traceParent to the guarded sandbox", async () => {
    const parent = { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true };
    let sessionReads = 0, parentReads = 0;
    const input: RunInput = { input: [{ type: "text", text: "Continue." }],
      get sessionId() { return ++sessionReads === 1 ? "first-session" : "different-session"; },
      get traceParent() { return ++parentReads === 1 ? parent : { ...parent, traceId: "c".repeat(32) }; } };
    const { provider } = recordingModel();
    const trace = new InMemoryTraceSink(), sandboxInputs: RunInput[] = [];
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, autoTracing: false,
      sandboxFactory: (_agent, runInput) => { sandboxInputs.push(runInput); return new NoopSandbox(); },
      guardrailChecks: [{ id: policy.id, stages: ["output"], check: () => ({ action: "pass" }) }] });
    const result = await runtime.run(spec, input);
    expect(result).toMatchObject({ content: "Accepted.", sessionId: "first-session", traceId: parent.traceId });
    expect(trace.events.find(({ kind }) => kind === "run.started")?.data).toMatchObject({ sessionId: result.sessionId, traceParent: parent });
    expect(sandboxInputs[0]).toMatchObject({ sessionId: result.sessionId, traceParent: parent });
    expect({ sessionReads, parentReads }).toEqual({ sessionReads: 1, parentReads: 1 });
  });

  it.each(["class getters", "nonenumerable own getters"] as const)("preserves structural RunInput %s history and metadata with output-only checks", async (shape) => {
    const history: Message[] = [{ role: "user", content: "Remember the orchard." }, { role: "assistant", content: "Remembered." }];
    const metadata = { callerNote: "structural metadata" };
    class InputBase {
      get input(): ContentPart[] { return [{ type: "text", text: "Continue." }]; }
      get history() { return history; }
      get metadata() { return metadata; }
    }
    class Input extends InputBase {}
    const input: RunInput = shape === "class getters" ? new Input() : Object.defineProperties({}, {
      input: { get: () => [{ type: "text", text: "Continue." }] },
      history: { get: () => history }, metadata: { get: () => metadata }
    }) as RunInput;
    const { provider, requests } = recordingModel();
    const sandboxInputs: RunInput[] = [];
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), autoTracing: false,
      sandboxFactory: (_agent, runInput) => { sandboxInputs.push(runInput); return new NoopSandbox(); },
      guardrailChecks: [{ id: policy.id, stages: ["output"], check: () => ({ action: "pass" }) }] });
    const result = await runtime.run(spec, input);
    expect(result.content).toBe("Accepted.");
    expect(requests[0]?.messages.slice(1, 3)).toEqual(history);
    expect(sandboxInputs[0]?.metadata).toEqual(metadata);
    expect(requests[0]?.metadata).toMatchObject(metadata);
  });
});

describe("guardrail regression: duplicate declarations", () => {
  it("keeps distinct warn and info outcomes for duplicate IDs in declaration order", async () => {
    const { provider } = recordingModel();
    const { runtime, trace } = runtimeWith(provider, [{
      id: policy.id, stages: ["input"], executionMode: "parallel", check(context) {
        return context.guardrail.severity === "warn"
          ? { action: "block", reason: "Warn declaration flagged." } : { action: "pass" };
      }
    }]);
    const result = await runtime.run({ ...spec, guardrails: [
      { ...policy, severity: "warn" }, { ...policy, severity: "info" }
    ] }, { input: "Check both declarations." });
    const expected = [
      { guardrailId: policy.id, stage: "input", severity: "warn", action: "flagged", reason: "Warn declaration flagged." },
      { guardrailId: policy.id, stage: "input", severity: "info", action: "passed", reason: `Passed the "${policy.id}" parallel input guardrail.` }
    ];
    expect(result.content).toBe("Accepted.");
    expect(result.guardrails).toEqual(expected);
    expect(trace.events.filter(({ kind }) => kind.startsWith("guardrail.")).map(({ data }) => data)).toEqual(expected.map(
      ({ action: _action, ...data }) => data
    ));
    expect(trace.events.filter(({ kind }) => kind.startsWith("guardrail.")).map(({ kind }) => kind))
      .toEqual(["guardrail.flagged", "guardrail.passed"]);
  });
});
