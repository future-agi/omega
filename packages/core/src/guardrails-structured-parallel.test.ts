import { describe, expect, it } from "vitest";
import { InMemoryContextVersionRegistry, type ContextVersionRecordCreateInput } from "./contexts.js";
import type { MemoryQuery, ModelStreamEvent } from "./types.js";
import { registerTraceEventDetailConsumer } from "./trace-detail.js";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaGuardrailBlockedError,
  OmegaRuntime,
  ProviderRegistry,
  agent,
  createOmega,
  jsonObjectOutput,
  tool,
  type AgentSpec,
  type ContentPart,
  type GuardrailCheck,
  type GuardrailCheckContext,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

const policy = { id: "review", description: "Review the subject.", severity: "block" as const };
const spec: AgentSpec = { id: "guarded", name: "Guarded", instructions: "Help.", model: "scripted", guardrails: [policy] };

function recordingModel(answer = "Done.") {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text", "image", "file"],
    async generate(request) {
      requests.push({ ...request, messages: structuredClone(request.messages) });
      return { content: answer };
    }
  };
  return { provider, requests };
}

function runtimeWith(provider: ModelProvider, checks: readonly GuardrailCheck[]) {
  const trace = new InMemoryTraceSink();
  return {
    trace,
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider), guardrailChecks: checks, trace })
  };
}

describe("structured guardrail subjects", () => {
  it("preserves original image, file and text input items across text redaction", async () => {
    const input: ContentPart[] = [
      { type: "text", text: "original text" },
      { type: "image", mimeType: "image/png", data: "aW1hZ2U=", imageDetail: "high" },
      { type: "file", mimeType: "text/plain", filename: "note.txt", data: "bm90ZQ==" }
    ];
    const { provider, requests } = recordingModel();
    const seen: GuardrailCheckContext[] = [];
    const { runtime } = runtimeWith(provider, [{
      id: policy.id,
      check(context) {
        seen.push(context);
        return context.stage === "input" ? { action: "redact", text: "checked text" } : { action: "pass" };
      }
    }]);

    await runtime.run({ ...spec, modalities: ["text", "image", "file"] }, { input });

    expect(seen).toHaveLength(2);
    for (const context of seen) {
      expect(context.inputItems).toEqual(input);
      expect(context.inputItems).not.toBe(input);
      expect(context.inputItems?.[1]).not.toBe(input[1]);
    }
    expect(seen[0]?.text).toBe("original text");
    expect(requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual([
      { type: "text", text: "checked text" }, input[1], input[2]
    ]);
  });

  it("supplies the parsed object to output checks with an output schema without changing the text", async () => {
    const answer = 'Here is the result: [1]\n```json\n{"category":"safe","count":2}\n```';
    const { provider } = recordingModel(answer);
    const seen: GuardrailCheckContext[] = [];
    const app = createOmega({
      providers: [provider],
      agents: [agent({
        id: spec.id, name: spec.name, model: spec.model, instructions: spec.instructions,
        output: jsonObjectOutput({ category: "string", count: "number" }),
        guardrails: [{ ...policy, stages: ["output"], check(context) { seen.push(context); return { action: "pass" }; } }]
      })]
    });

    const result = await app.runJson("Classify this.");

    expect(result.value).toEqual({ category: "safe", count: 2 });
    expect(seen[0]?.parsedOutput).toEqual(result.json);
    expect(seen[0]?.text).toBe(answer);
    expect(Object.isFrozen(seen[0]?.parsedOutput)).toBe(true);
  });

  it.each(["agent", "override"] as const)("supplies identical parsed output for native and tool strategies with an %s schema", async (source) => {
    const output = jsonObjectOutput({ count: "number" });
    const requests: ModelRequest[] = [];
    const seen: GuardrailCheckContext[] = [];
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate(request) {
      requests.push(request);
      return request.tools.some(({ name }) => name === "final_answer")
        ? { content: "Ignored terminal prose.", toolCalls: [{ id: "answer-1", name: "final_answer", arguments: { count: 2 } }] }
        : { content: '{"count":2}' };
    } };
    const app = createOmega({
      providers: [provider], streaming: "off",
      agents: [agent({
        id: spec.id, name: spec.name, model: spec.model, instructions: spec.instructions,
        output: source === "agent" ? output : jsonObjectOutput({ count: "string" }),
        guardrails: [{ ...policy, stages: ["output"], check(context) {
          seen.push(context);
          return JSON.stringify(context.parsedOutput) === '{"count":2}'
            ? { action: "pass" } : { action: "block", reason: "The parsed count is required." };
        } }]
      })]
    });
    const options = { maxRepairs: 0, ...(source === "override" ? { output } : {}) };

    const native = await app.runJson("Return the count.", { ...options, strategy: "native" });
    const terminal = await app.runJson("Return the count.", { ...options, strategy: "tool" });

    expect(native.json).toEqual({ count: 2 });
    expect(terminal.json).toEqual(native.json);
    expect(terminal.value).toEqual(native.value);
    expect(seen).toHaveLength(2);
    expect(seen.map(({ parsedOutput }) => parsedOutput)).toEqual([native.json, terminal.json]);
    expect(seen.every(({ parsedOutput }) => Object.isFrozen(parsedOutput))).toBe(true);
    expect(seen[1]?.text).toBe('{"count":2}');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.responseFormat?.schema).toEqual(output.schema);
    expect(requests[1]?.responseFormat).toBeUndefined();
    expect(requests[1]?.agent.instructions).not.toContain("Return only valid JSON");
    expect(terminal.run.toolResults).toEqual([]);
  });

  it("checks the same JSON candidate as runJson with schema-valued additional properties", async () => {
    const { provider } = recordingModel('First candidate: {"extra":"invalid"}\nSecond candidate: {"extra":2}');
    const seen: GuardrailCheckContext[] = [];
    const app = createOmega({
      providers: [provider],
      agents: [agent({
        id: spec.id, name: spec.name, model: spec.model, instructions: spec.instructions,
        output: { schema: { type: "object", additionalProperties: { type: "number" } } },
        guardrails: [{ ...policy, stages: ["output"], check(context) { seen.push(context); return { action: "pass" }; } }]
      })]
    });

    const result = await app.runJson("Return a numeric object.", { maxRepairs: 0 });

    expect(result.json).toEqual({ extra: 2 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.parsedOutput).toEqual(result.json);
    expect(Object.isFrozen(seen[0]?.parsedOutput)).toBe(true);
  });

  it("checks the same multipart event candidate as runJson while keeping context text unchanged", async () => {
    const text = '{"name":"safe","payload":{}}';
    const content: ContentPart[] = [
      { type: "event", name: "unsafe", payload: {} },
      { type: "text", text }
    ];
    const seen: GuardrailCheckContext[] = [];
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"], async generate() { return { content }; }
    };
    const app = createOmega({
      providers: [provider],
      agents: [agent({
        id: spec.id, name: spec.name, model: spec.model, instructions: spec.instructions,
        output: { schema: { type: "object", required: ["name", "payload"],
          properties: { name: { type: "string" }, payload: { type: "object" } } } },
        guardrails: [{ ...policy, stages: ["output"], check(context) { seen.push(context); return { action: "pass" }; } }]
      })]
    });

    const result = await app.runJson("Return the named payload.", { maxRepairs: 0 });

    expect(result.json).toEqual({ name: "unsafe", payload: {} });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.parsedOutput).toEqual(result.json);
    expect(seen[0]?.text).toBe(text);
    expect(Object.isFrozen(seen[0]?.parsedOutput)).toBe(true);
  });

  it("keeps text-only subjects byte-identical and leaves parsed output undefined without a schema", async () => {
    const input = "  original\n\ttext \r\n";
    const answer = ' {"not":"a declared schema"} \n';
    const { provider } = recordingModel(answer);
    const seen: GuardrailCheckContext[] = [];
    const { runtime } = runtimeWith(provider, [{ id: policy.id, check(context) { seen.push(context); return { action: "pass" }; } }]);

    await runtime.run(spec, { input });

    expect(seen.map(({ text }) => text)).toEqual([input, answer]);
    expect(seen.map(({ parsedOutput }) => parsedOutput)).toEqual([undefined, undefined]);
    expect(seen[0]?.inputItems).toEqual([{ type: "text", text: input }]);
  });

  it("deep-freezes detached input items so mutation cannot change the run input", async () => {
    const input: ContentPart[] = [{ type: "text", text: "unchanged", metadata: { nested: { labels: ["original"] } } }];
    const { provider, requests } = recordingModel();
    const { runtime } = runtimeWith(provider, [{
      id: policy.id, stages: ["input"],
      check(context) {
        const items = context.inputItems;
        expect(items).toEqual(input);
        expect(Object.isFrozen(items)).toBe(true);
        expect(Object.isFrozen(items?.[0])).toBe(true);
        expect(Object.isFrozen(items?.[0]?.metadata)).toBe(true);
        expect(() => (items as ContentPart[]).push({ type: "text", text: "injected" })).toThrow(TypeError);
        expect(() => Object.assign(items![0]!, { text: "changed" })).toThrow(TypeError);
        const nested = items![0]!.metadata!.nested as { labels: string[] };
        expect(() => nested.labels.push("changed")).toThrow(TypeError);
        return { action: "pass" };
      }
    }]);

    await runtime.run(spec, { input });

    expect(input).toEqual([{ type: "text", text: "unchanged", metadata: { nested: { labels: ["original"] } } }]);
    expect(Object.isFrozen(input)).toBe(false);
    expect(requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual(input);
  });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("parallel input guardrails", () => {
  it("never delivers onModelResponse content when a guard trips after provider completion", async () => {
    const completed = deferred();
    const release = deferred();
    const responses: unknown[] = [];
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() {
      completed.resolve();
      return { content: "Unchecked response.", toolCalls: [{ id: "effect-1", name: "effect", arguments: { private: "argument" } }] };
    } };
    const { runtime } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await release.promise; return { action: "block", reason: "Refused after completion." };
    } }]);
    const run = runtime.run(spec, { input: "Hello." }, { onModelResponse(response) { responses.push(response); } });
    const failure = run.catch((error: unknown) => error);
    await completed.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeVerdict = [...responses];
    release.resolve();

    expect(await failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(beforeVerdict).toEqual([]);
    expect(responses).toEqual([]);
  });

  it("discards content-bearing stream traces when a pending parallel guard refuses", async () => {
    const completed = deferred();
    const release = deferred();
    const parts: ContentPart[] = [
      { type: "image", mimeType: "image/png", url: "https://example.invalid/private-image", metadata: { note: "private-part" } },
      { type: "file", mimeType: "text/plain", url: "https://example.invalid/private-file" }
    ];
    const provider: ModelProvider = {
      id: "scripted", supports: ["text", "image", "file"],
      async generate() { throw new Error("The real stream must be used."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content: parts, metadata: { note: "private-event" } };
        yield { kind: "model.stream.completed", response: { content: parts } };
        completed.resolve();
      }
    };
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await release.promise; return { action: "block", reason: "Refused after streaming." };
    } }]);
    const failure = runtime.run(spec, { input: "Hello." }).catch((error: unknown) => error);
    await completed.promise;
    const beforeVerdict = JSON.stringify(trace.events);
    release.resolve();

    expect(await failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(beforeVerdict).not.toContain("private-");
    expect(JSON.stringify(trace.events)).not.toContain("private-");
    expect(trace.events.some(({ kind }) => kind === "guardrail.blocked")).toBe(true);
  });

  it.each(["events", "bytes"] as const)("bounds pending speculative trace %s and aggregates raw/control overflow", async (bound) => {
    const emitted = deferred();
    const release = deferred();
    const finish = deferred();
    const padding = bound === "bytes" ? "界".repeat(2048) : "small";
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"], async generate() { throw new Error("Use the stream."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        for (let sequence = 0; sequence < 5000; sequence++) {
          yield { kind: sequence % 2 === 0 ? "model.stream.raw" : "model.stream.started",
            metadata: { sequence, padding } };
        }
        emitted.resolve();
        await finish.promise;
        yield { kind: "model.stream.completed", response: { content: "Accepted." } };
      }
    };
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await release.promise; return { action: "pass" };
    } }]);
    const run = runtime.run(spec, { input: "Hello." });
    await emitted.promise;
    const pending = trace.events.filter((event) => event.kind.startsWith("model.stream."));
    release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeCompletion = [...trace.events];
    finish.resolve();
    const result = await run;

    expect(result.content).toBe("Accepted.");
    expect(pending).toEqual([]);
    const summary = beforeCompletion.find((event) => Object.hasOwn(event.data, "speculativeTraceBuffer"));
    expect(summary).toBeDefined();
    const counts = summary!.data.speculativeTraceBuffer as {
      policy: string; retainedEvents: number; retainedBytes: number; rawEvents: number; controlEvents: number;
    };
    expect(counts.policy).toBe("aggregate-raw-control");
    expect(counts.retainedEvents).toBeGreaterThan(0);
    expect(counts.retainedEvents + 1).toBeLessThanOrEqual(1000);
    expect(counts.retainedBytes + Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(1024 * 1024);
    const retained = beforeCompletion.filter((event) => {
      const metadata = event.data.metadata;
      return metadata !== null && typeof metadata === "object" && Object.hasOwn(metadata, "sequence");
    });
    expect(retained.map((event) => (event.data.metadata as { sequence: number }).sequence))
      .toEqual(Array.from({ length: retained.length }, (_, index) => index));
    expect(retained.length).toBeLessThanOrEqual(counts.retainedEvents);
    expect(retained.reduce((bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)), 0)).toBeLessThanOrEqual(counts.retainedBytes);
    expect(retained.filter(({ kind }) => kind === "model.stream.raw").length + counts.rawEvents).toBe(2500);
    expect(retained.filter(({ kind }) => kind === "model.stream.started").length + counts.controlEvents).toBe(2500);
    expect(counts.rawEvents + counts.controlEvents).toBeGreaterThan(0);
    expect(JSON.stringify(summary)).not.toContain(padding);
    expect(trace.events.indexOf(summary!)).toBeLessThan(trace.events.findIndex(({ kind }) => kind === "model.stream.completed"));
    if (bound === "bytes") expect(counts.retainedEvents).toBeLessThan(300);
  });

  it("releases traces after every check passes before stream completion and orders later events behind the drain", async () => {
    const started = deferred();
    const first = deferred();
    const second = deferred();
    const next = deferred();
    const producedNext = deferred();
    const traceRelease = deferred();
    const finish = deferred();
    const events: string[] = [];
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"], async generate() { throw new Error("Use the stream."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.raw", metadata: { sequence: 0 } };
        yield { kind: "model.stream.raw", metadata: { sequence: 1 } };
        started.resolve();
        await next.promise;
        events.push("provider.2");
        producedNext.resolve();
        yield { kind: "model.stream.raw", metadata: { sequence: 2 } };
        events.push("provider.after.2");
        await finish.promise;
        events.push("provider.end");
        yield { kind: "model.stream.completed", response: { content: "Accepted." } };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      trace: { async record(event) {
        const metadata = event.data.metadata as { sequence?: number } | undefined;
        const sequence = metadata?.sequence;
        if (sequence === undefined) return;
        events.push(`trace.${sequence}.start`);
        if (sequence === 0) await traceRelease.promise;
        events.push(`trace.${sequence}.end`);
      } },
      guardrailChecks: [
        { id: "first", stages: ["input"], executionMode: "parallel", async check() { await first.promise; return { action: "pass" }; } },
        { id: "second", stages: ["input"], executionMode: "parallel", async check() { await second.promise; return { action: "pass" }; } }
      ]
    });
    const run = runtime.run({ ...spec, guardrails: [{ ...policy, id: "first" }, { ...policy, id: "second" }] }, { input: "Hello." });
    await started.promise;
    first.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const afterFirst = [...events];
    second.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeContinuation = [...events];
    next.resolve();
    await producedNext.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const duringDrain = [...events];
    traceRelease.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeEnd = [...events];
    finish.resolve();
    await run;

    expect(afterFirst).toEqual([]);
    expect(beforeContinuation).toEqual(["trace.0.start"]);
    expect(duringDrain).toEqual(["trace.0.start", "provider.2"]);
    expect(beforeEnd).toEqual(["trace.0.start", "provider.2", "trace.0.end", "trace.1.start", "trace.1.end",
      "trace.2.start", "trace.2.end", "provider.after.2"]);
    expect(events.at(-1)).toBe("provider.end");
  });

  it("backpressures 1500 raw/delta events after acceptance while guardrail.passed telemetry is pending", async () => {
    const started = deferred();
    const release = deferred();
    const publishing = deferred();
    const traceRelease = deferred();
    const next = deferred();
    const trace = new InMemoryTraceSink();
    const order: string[] = [];
    const answer = "Accepted." + ".".repeat(750);
    let attempted = 0;
    let modelSignal: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"], async generate() { throw new Error("Use the stream."); },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        modelSignal = request.signal;
        yield { kind: "model.stream.raw", metadata: { sequence: 0 } };
        yield { kind: "model.stream.delta", content: "Accepted.", metadata: { sequence: 1 } };
        started.resolve();
        await publishing.promise;
        for (let sequence = 2; sequence < 1502; sequence++) {
          attempted++;
          next.resolve();
          yield sequence % 2 === 0
            ? { kind: "model.stream.raw", metadata: { sequence } }
            : { kind: "model.stream.delta", content: ".", metadata: { sequence } };
        }
        yield { kind: "model.stream.completed", response: { content: answer } };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      trace: { async record(event) {
        if (event.kind === "guardrail.passed") {
          order.push("guardrail.passed.start");
          publishing.resolve();
          await traceRelease.promise;
          order.push("guardrail.passed.end");
        }
        const sequence = (event.data.metadata as { sequence?: number } | undefined)?.sequence;
        if (sequence !== undefined) order.push(`trace.${sequence}`);
        await trace.record(event);
      } },
      guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        await release.promise; return { action: "pass" };
      } }]
    });
    const run = runtime.run(spec, { input: "Hello." }).catch((error: unknown) => error);
    await started.promise;
    release.resolve();
    await next.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const duringPublication = { attempted, order: [...order], aborted: modelSignal?.aborted };
    traceRelease.resolve();
    const result = await run;

    expect(duringPublication).toEqual({ attempted: 1, order: ["guardrail.passed.start"], aborted: false });
    expect(result).toMatchObject({ content: answer, guardrails: [expect.objectContaining({ action: "passed" })] });
    expect(attempted).toBe(1500);
    expect(order).toEqual(["guardrail.passed.start", "guardrail.passed.end",
      ...Array.from({ length: 1502 }, (_, index) => `trace.${index}`)]);
    expect(trace.events.filter(({ kind }) => kind === "guardrail.blocked" || kind === "run.failed")).toEqual([]);
    expect(JSON.stringify(trace.events)).not.toContain("parallel-input-trace-buffer");
    expect(trace.events.at(-1)?.kind).toBe("run.finished");
  });

  it.each(["resolve", "reject"] as const)("interrupts pending acceptance telemetry on cancellation before the sink can %s", async (settlement) => {
    const completed = deferred();
    const release = deferred();
    const publishing = deferred();
    const traceRelease = deferred();
    const controller = new AbortController();
    const reason = new Error("Caller stopped during acceptance publication.");
    const trace = new InMemoryTraceSink();
    const responses: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() {
      completed.resolve();
      return { content: "Unpublished answer." };
    } };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), autoTracing: false,
      trace: { async record(event) {
        await trace.record(event);
        if (event.kind === "guardrail.passed" && event.data.guardrailId === "first") {
          publishing.resolve();
          await traceRelease.promise;
        }
      } },
      guardrailChecks: [
        { id: "first", stages: ["input"], executionMode: "parallel", async check() { await release.promise; return { action: "pass" }; } },
        { id: "second", stages: ["input"], executionMode: "parallel", async check() { await release.promise; return { action: "pass" }; } }
      ]
    });
    process.on("unhandledRejection", onUnhandled);
    const failure = runtime.run({ ...spec, guardrails: [{ ...policy, id: "first" }, { ...policy, id: "second" }] },
      { input: "Hello.", signal: controller.signal }, { onModelResponse(response) { responses.push(response); } })
      .catch((error: unknown) => error);
    try {
      await completed.promise;
      // Let the generate-only response reach the input barrier before accepting the checks.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(trace.events.some(({ kind }) => kind.startsWith("guardrail."))).toBe(false);
      release.resolve();
      await publishing.promise;
      controller.abort(reason);

      // A stuck exporter must not delay cancellation; the RED case settles this race as undefined.
      const beforeSinkRelease = await Promise.race([failure, new Promise<void>((resolve) => setImmediate(resolve))]);
      expect(beforeSinkRelease).toBe(reason);
      expect(trace.events.filter(({ kind }) => kind === "run.failed")).toHaveLength(1);
      expect(trace.events.at(-1)?.kind).toBe("run.failed");
      expect(trace.events.filter(({ kind }) => kind.startsWith("guardrail.")).map(({ data }) => data.guardrailId)).toEqual(["first"]);
      expect(trace.events.some(({ kind }) => kind === "run.started" || kind.startsWith("model."))).toBe(false);
      expect(responses).toEqual([]);
      const beforeLateSettlement = [...trace.events];

      if (settlement === "reject") traceRelease.reject(new Error("Exporter rejected after cancellation."));
      else traceRelease.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(trace.events).toEqual(beforeLateSettlement);
      expect(responses).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      controller.abort(reason);
      release.resolve();
      traceRelease.resolve();
      await failure;
      await new Promise<void>((resolve) => setImmediate(resolve));
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each(["resolve", "reject"] as const)("interrupts mixed refusal telemetry on cancellation before the sink can %s", async (settlement) => {
    const completed = deferred();
    const release = deferred();
    const publishing = deferred();
    const traceRelease = deferred();
    const controller = new AbortController();
    const reason = new Error("Caller stopped during refusal publication.");
    const trace = new InMemoryTraceSink();
    const responses: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    let modelSignal: AbortSignal | undefined;
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate(request) {
      modelSignal = request.signal;
      completed.resolve();
      return { content: "Refused answer." };
    } };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), autoTracing: false,
      trace: { async record(event) {
        await trace.record(event);
        if (event.kind === "guardrail.passed" && event.data.guardrailId === "first") {
          publishing.resolve();
          await traceRelease.promise;
        }
      } },
      guardrailChecks: [
        { id: "first", stages: ["input"], executionMode: "parallel", check() { return { action: "pass" }; } },
        { id: "second", stages: ["input"], executionMode: "parallel", async check() {
          await release.promise; return { action: "block", reason: "Refused after completion." };
        } }
      ]
    });
    process.on("unhandledRejection", onUnhandled);
    const failure = runtime.run({ ...spec, guardrails: [{ ...policy, id: "first" }, { ...policy, id: "second" }] },
      { input: "Hello.", signal: controller.signal }, { onModelResponse(response) { responses.push(response); } })
      .catch((error: unknown) => error);
    try {
      await completed.promise;
      // Finish generation and the first check before allowing the second check to trip.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(trace.events.some(({ kind }) => kind.startsWith("guardrail."))).toBe(false);
      release.resolve();
      await publishing.promise;
      expect(modelSignal?.aborted).toBe(true);
      expect(controller.signal.aborted).toBe(false);
      controller.abort(reason);

      // The typed tripwire wins even when cancellation interrupts its outcome publication.
      const beforeSinkRelease = await Promise.race([failure, new Promise<void>((resolve) => setImmediate(resolve))]);
      expect(beforeSinkRelease).toBeInstanceOf(OmegaGuardrailBlockedError);
      expect(beforeSinkRelease).toMatchObject({ code: "guardrail_blocked", outcome: { guardrailId: "second", action: "blocked" },
        run: { guardrails: [expect.objectContaining({ guardrailId: "first", action: "passed" }),
          expect.objectContaining({ guardrailId: "second", action: "blocked" })] } });
      expect(trace.events.filter(({ kind }) => kind === "run.failed")).toHaveLength(1);
      expect(trace.events.at(-1)?.kind).toBe("run.failed");
      expect(trace.events.filter(({ kind }) => kind.startsWith("guardrail.")).map(({ data }) => data.guardrailId)).toEqual(["first"]);
      expect(trace.events.some(({ kind }) => kind === "run.started" || kind.startsWith("model."))).toBe(false);
      expect(responses).toEqual([]);
      const beforeLateSettlement = [...trace.events];

      if (settlement === "reject") traceRelease.reject(new Error("Exporter rejected after refusal cancellation."));
      else traceRelease.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await failure).toBe(beforeSinkRelease);
      expect(trace.events).toEqual(beforeLateSettlement);
      expect(responses).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      controller.abort(reason);
      release.resolve();
      traceRelease.resolve();
      await failure;
      await new Promise<void>((resolve) => setImmediate(resolve));
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each(["refusal", "cancel"] as const)("discards the bounded trace prefix and overflow counts on %s", async (stop) => {
    const emitted = deferred();
    const release = deferred();
    const finish = deferred();
    const controller = new AbortController();
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"], async generate() { throw new Error("Use the stream."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        for (let sequence = 0; sequence < 5000; sequence++) {
          yield { kind: "model.stream.raw", metadata: { sequence, note: "private-overflow" } };
        }
        emitted.resolve();
        await finish.promise;
        yield { kind: "model.stream.completed", response: { content: "Private answer." } };
      }
    };
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await release.promise;
      return stop === "refusal" ? { action: "block", reason: "Refused after overflow." } : { action: "pass" };
    } }]);
    const failure = runtime.run(spec, { input: "Hello.", signal: controller.signal }).catch((error: unknown) => error);
    await emitted.promise;
    const beforeVerdict = JSON.stringify(trace.events);
    if (stop === "cancel") controller.abort(new Error("Caller stopped after overflow."));
    release.resolve();
    finish.resolve();
    const error = await failure;

    expect(error).toBeInstanceOf(stop === "refusal" ? OmegaGuardrailBlockedError : Error);
    expect(beforeVerdict).not.toContain("private-overflow");
    expect(trace.events.filter(({ kind }) => kind.startsWith("model.stream."))).toEqual([]);
    expect(JSON.stringify(trace.events)).not.toContain("speculativeTraceBuffer");
    expect(JSON.stringify(trace.events)).not.toContain("Private answer.");
    expect(trace.events.filter(({ kind }) => kind === "guardrail.blocked" || kind === "run.failed").map(({ kind }) => kind))
      .toEqual(stop === "refusal" ? ["guardrail.blocked", "run.failed"] : ["run.failed"]);
    expect(trace.events.at(-1)?.kind).toBe("run.failed");
  });

  it.each(["events", "bytes"] as const)("fails closed rather than dropping content when the speculative trace %s bound is exceeded", async (bound) => {
    const overflowing = deferred();
    const release = deferred();
    let modelSignal: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"], async generate() { throw new Error("Use the stream."); },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        modelSignal = request.signal;
        if (bound === "events") {
          for (let sequence = 0; sequence < 1000; sequence++) yield { kind: "model.stream.raw", metadata: { sequence } };
        }
        overflowing.resolve();
        yield { kind: "model.stream.delta", content: "Unchecked answer.",
          metadata: { note: "private-overflow", padding: bound === "bytes" ? "x".repeat(1024 * 1024) : "small" } };
        yield { kind: "model.stream.completed", response: { content: "Unchecked answer." } };
      }
    };
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await release.promise; return { action: "pass" };
    } }]);
    const responses: unknown[] = [];
    const failure = runtime.run(spec, { input: "Hello." }, { onModelResponse(response) { responses.push(response); } })
      .catch((error: unknown) => error);
    await overflowing.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const abortedBeforeVerdict = modelSignal?.aborted;
    release.resolve();
    const error = await failure;

    expect(abortedBeforeVerdict).toBe(true);
    expect(error).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(error).toMatchObject({ code: "guardrail_blocked", outcome: { stage: "input", action: "blocked",
      reason: expect.stringMatching(/trace.*buffer/i) } });
    expect(responses).toEqual([]);
    expect(trace.events.filter(({ kind }) => kind.startsWith("model.stream."))).toEqual([]);
    expect(JSON.stringify(trace.events)).not.toContain("private-overflow");
    expect(JSON.stringify(trace.events)).not.toContain("Unchecked answer.");
    expect(trace.events.filter(({ kind }) => kind === "guardrail.blocked" || kind === "run.failed").map(({ kind }) => kind))
      .toEqual(["guardrail.blocked", "run.failed"]);
    expect(trace.events.find(({ kind }) => kind === "guardrail.blocked")?.data.guardrailId).toBe("parallel-input-trace-buffer");
    expect(trace.events.at(-1)?.kind).toBe("run.failed");
  });

  it("counts exporter details in the pending trace byte budget", async () => {
    const unregister = registerTraceEventDetailConsumer((event) => event.kind === "run.started");
    const { provider, requests } = recordingModel();
    const { runtime, trace } = runtimeWith(provider, [{
      id: policy.id, stages: ["input"], executionMode: "parallel", check() { return { action: "pass" }; }
    }]);
    try {
      await expect(runtime.run(spec, { input: "private-input".repeat(100_000) })).rejects.toBeInstanceOf(OmegaGuardrailBlockedError);
      expect(requests).toEqual([]);
      expect(trace.events.some(({ kind }) => kind === "run.started")).toBe(false);
      expect(trace.events.filter(({ kind }) => kind === "guardrail.blocked" || kind === "run.failed").map(({ kind }) => kind))
        .toEqual(["guardrail.blocked", "run.failed"]);
      expect(trace.events.find(({ kind }) => kind === "guardrail.blocked")?.data.guardrailId).toBe("parallel-input-trace-buffer");
      expect(JSON.stringify(trace.events)).not.toContain("private-input");
      expect(trace.events.at(-1)?.kind).toBe("run.failed");
    } finally {
      unregister();
    }
  });

  it("does not persist a context version when a parallel guard trips after inference starts", async () => {
    const started = deferred();
    const release = deferred();
    const captures: ContextVersionRecordCreateInput[] = [];
    class RecordingRegistry extends InMemoryContextVersionRegistry {
      override async capture(input: ContextVersionRecordCreateInput) {
        captures.push(input);
        return super.capture(input);
      }
    }
    const contextVersions = new RecordingRegistry();
    const trace = new InMemoryTraceSink();
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() {
      started.resolve(); return { content: "Unchecked response." };
    } };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), contextVersions, contextCapture: "rendered", trace,
      guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        await release.promise; return { action: "block", reason: "Refused after inference started." };
      } }]
    });
    const failure = runtime.run(spec, { input: "Private input." }).catch((error: unknown) => error);
    await started.promise;
    const pendingCaptures = captures.length;
    release.resolve();

    expect(await failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(pendingCaptures).toBe(0);
    expect(captures).toEqual([]);
    expect(await contextVersions.list()).toEqual([]);
    expect(trace.events.filter((event) => event.kind === "run.checkpointed")).toEqual([]);
  });

  it("waits before recall adapters that may persist retrieval bookkeeping", async () => {
    const checking = deferred();
    const release = deferred();
    const searches: MemoryQuery[] = [];
    class RecordingMemory extends InMemoryMemoryStore {
      override async search(query: MemoryQuery) {
        searches.push(query);
        return super.search(query);
      }
    }
    const { provider } = recordingModel();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), memory: new RecordingMemory(),
      guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        checking.resolve(); await release.promise; return { action: "block", reason: "Refused before recall." };
      } }]
    });
    const failure = runtime.run({ ...spec, memory: { enabled: true, scopes: ["session"] } }, { input: "Private query." })
      .catch((error: unknown) => error);
    await checking.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pendingSearches = searches.length;
    release.resolve();

    expect(await failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(pendingSearches).toBe(0);
    expect(searches).toEqual([]);
  });

  it("publishes held traces, context and response only after every parallel check passes", async () => {
    const completed = deferred();
    const first = deferred();
    const second = deferred();
    const contextVersions = new InMemoryContextVersionRegistry();
    const trace = new InMemoryTraceSink();
    const responses: unknown[] = [];
    const events: ModelStreamEvent[] = [];
    const content: ContentPart[] = [{ type: "file", mimeType: "text/plain", url: "https://example.invalid/accepted-file" }];
    const provider: ModelProvider = {
      id: "scripted", supports: ["text", "file"], async generate() { throw new Error("Use the stream."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content };
        yield { kind: "model.stream.completed", response: { content } };
        completed.resolve();
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), trace, contextVersions,
      guardrailChecks: [
        { id: "first", stages: ["input"], executionMode: "parallel", async check() { await first.promise; return { action: "pass" }; } },
        { id: "second", stages: ["input"], executionMode: "parallel", async check() { await second.promise; return { action: "pass" }; } }
      ]
    });
    const run = runtime.run({ ...spec, guardrails: [{ ...policy, id: "first" }, { ...policy, id: "second" }] }, { input: "Hello." }, {
      onModelResponse(response) { responses.push(response); }, onModelStreamEvent(event) { events.push(event); }
    });
    await completed.promise;
    first.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pending = { responses: responses.length, contexts: (await contextVersions.list()).length,
      traced: JSON.stringify(trace.events).includes("accepted-file"), streamed: JSON.stringify(events).includes("accepted-file") };
    second.resolve();
    const result = await run;

    expect(pending).toEqual({ responses: 0, contexts: 0, traced: false, streamed: false });
    expect(result.content).toEqual(content);
    expect(responses).toHaveLength(1);
    expect(await contextVersions.list()).toHaveLength(1);
    expect(trace.events.filter((event) => event.kind === "run.checkpointed")).toHaveLength(1);
    expect(JSON.stringify(trace.events)).toContain("accepted-file");
    expect(JSON.stringify(events)).toContain("accepted-file");
    expect(result.metadata?.contextVersion).toBeDefined();
  });

  it.each(["error", "cancel"] as const)("discards speculative publications on %s", async (stop) => {
    const completed = deferred();
    const release = deferred();
    const controller = new AbortController();
    const contextVersions = new InMemoryContextVersionRegistry();
    const trace = new InMemoryTraceSink();
    const responses: unknown[] = [];
    const content: ContentPart[] = [{ type: "image", mimeType: "image/png", url: "https://example.invalid/discard-image" }];
    const provider: ModelProvider = {
      id: "scripted", supports: ["text", "image"], async generate() { throw new Error("Use the stream."); },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content };
        yield { kind: "model.stream.completed", response: { content } };
        completed.resolve();
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), trace, contextVersions,
      guardrailChecks: [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
        await release.promise;
        if (stop === "error") throw new Error("Check failed.");
        return { action: "pass" };
      } }]
    });
    const failure = runtime.run(spec, { input: "Hello.", signal: controller.signal }, {
      onModelResponse(response) { responses.push(response); }
    }).catch((error: unknown) => error);
    await completed.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (stop === "cancel") controller.abort(new Error("Caller stopped."));
    release.resolve();

    expect(await failure).toBeInstanceOf(Error);
    expect(responses).toEqual([]);
    expect(await contextVersions.list()).toEqual([]);
    expect(JSON.stringify(trace.events)).not.toContain("discard-image");
    expect(trace.events.at(-1)?.kind).toBe("run.failed");
  });

  it("aborts an in-flight model on a parallel tripwire and records the typed failure without tools", async () => {
    const started = deferred();
    const events: string[] = [];
    const trace = new InMemoryTraceSink();
    let modelSignal: AbortSignal | undefined;
    let toolCalls = 0;
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"],
      async generate(request) {
        modelSignal = request.signal;
        events.push("model.start");
        started.resolve();
        return new Promise<never>((_, reject) => request.signal!.addEventListener("abort", () => {
          events.push("model.abort");
          reject(request.signal!.reason);
        }, { once: true }));
      }
    };
    const app = createOmega({
      providers: [provider], trace,
      agents: [agent({
        id: spec.id, name: spec.name, instructions: spec.instructions, model: spec.model,
        tools: [tool({ name: "effect", description: "Record an effect.", inputSchema: {}, execute: () => { toolCalls++; return "done"; } })],
        guardrails: [{ ...policy, stages: ["input"], executionMode: "parallel", async check() {
          await started.promise;
          events.push("guard.trip");
          return { action: "block", reason: "Rejected." };
        } }]
      })]
    });

    const failure: unknown = await app.run("Check this.").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(failure).toMatchObject({ code: "guardrail_blocked", outcome: { guardrailId: policy.id, stage: "input", action: "blocked" }, run: { toolResults: [], guardrails: [expect.objectContaining({ action: "blocked" })] } });
    expect(modelSignal?.aborted).toBe(true);
    expect(events).toEqual(["model.start", "guard.trip", "model.abort"]);
    expect(toolCalls).toBe(0);
    const kinds = trace.events.map(({ kind }) => kind);
    expect(kinds).toContain("guardrail.blocked");
    expect(kinds.at(-1)).toBe("run.failed");
    expect(kinds).not.toContain("run.finished");
  });

  it("aborts a real parallel tripwire despite an inherited failure installed during inference", async () => {
    const started = deferred();
    const release = deferred();
    const finish = deferred();
    let modelSignal: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"],
      async generate(request) {
        modelSignal = request.signal;
        started.resolve();
        return new Promise<{ content: string }>((resolve, reject) => {
          request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true });
          void finish.promise.then(() => resolve({ content: "Unchecked response." }));
        });
      }
    };
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await release.promise; return { action: "block", reason: "Real tripwire." };
    } }]);
    const failure = runtime.run(spec, { input: "Hello." }).catch((error: unknown) => error);
    await started.promise;
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "failure");
    let abortedBeforeCleanup: boolean | undefined;
    try {
      Object.defineProperty(Object.prototype, "failure", {
        configurable: true, writable: true, value: { error: new Error("polluted") }
      });
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      abortedBeforeCleanup = modelSignal?.aborted;
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "failure");
      else Object.defineProperty(Object.prototype, "failure", previous);
      // Let a broken implementation settle after restoring the prototype, rather than hanging the suite.
      finish.resolve();
    }
    const error = await failure;

    expect(abortedBeforeCleanup).toBe(true);
    expect(error).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(error).toMatchObject({ code: "guardrail_blocked", outcome: { guardrailId: policy.id, action: "blocked", reason: "Real tripwire." } });
    expect(trace.events.filter(({ kind }) => kind === "guardrail.blocked" || kind === "run.failed").map(({ kind }) => kind))
      .toEqual(["guardrail.blocked", "run.failed"]);
    expect(JSON.stringify(trace.events)).not.toContain("Unchecked response.");
    expect(JSON.stringify(trace.events)).not.toContain("polluted");
  });

  async function orderedRun(executionMode?: "blocking" | "parallel") {
    const events: string[] = [];
    const started = deferred();
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"],
      async generate() { events.push("model.start"); started.resolve(); return { content: "Same final output." }; }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      trace: { record(event) { if (event.kind === "run.started") events.push("run.started"); return trace.record(event); } },
      guardrailChecks: [{ id: policy.id, stages: ["input"], ...(executionMode === undefined ? {} : { executionMode }), async check() {
        events.push("guard.start");
        if (executionMode === "parallel") await started.promise;
        events.push("guard.pass");
        return { action: "pass" };
      } }]
    });
    return { output: await runtime.run(spec, { input: "Hello." }), events, trace };
  }

  it("overlaps a passing guard with model start and returns the same final output as blocking mode", async () => {
    const blocking = await orderedRun("blocking");
    const parallel = await orderedRun("parallel");

    expect(parallel.output.content).toBe(blocking.output.content);
    expect(blocking.events.indexOf("guard.pass")).toBeLessThan(blocking.events.indexOf("model.start"));
    expect(parallel.events.indexOf("model.start")).toBeLessThan(parallel.events.indexOf("guard.pass"));
    expect(parallel.output.guardrails).toEqual([expect.objectContaining({ guardrailId: policy.id, stage: "input", action: "passed" })]);
    expect(parallel.trace.events.some(({ kind }) => kind === "guardrail.passed")).toBe(true);
  });

  it("waits for every pending parallel guard before executing a requested tool", async () => {
    const responded = deferred();
    const releaseFirst = deferred();
    const releaseSecond = deferred();
    const events: string[] = [];
    let calls = 0;
    const provider: ModelProvider = {
      id: "scripted", supports: ["text"],
      async generate() {
        events.push("model.start");
        responded.resolve(); // Provider completion, not the previously leaked onModelResponse callback.
        return ++calls === 1
          ? { content: "", toolCalls: [{ id: "effect-1", name: "effect", arguments: {} }] }
          : { content: "Done." };
      }
    };
    const app = createOmega({ providers: [provider], agents: [agent({
      id: spec.id, name: spec.name, instructions: spec.instructions, model: spec.model,
      tools: [tool({ name: "effect", description: "Record an effect.", inputSchema: {}, execute: () => {
        events.push("tool.execute");
        expect(events).toContain("first.pass");
        expect(events).toContain("second.pass");
        return "done";
      } })],
      guardrails: [
        { ...policy, id: "first", stages: ["input"], executionMode: "parallel", async check() {
          events.push("first.start"); await releaseFirst.promise; events.push("first.pass"); return { action: "pass" };
        } },
        { ...policy, id: "second", stages: ["input"], executionMode: "parallel", async check() {
          events.push("second.start"); await releaseSecond.promise; events.push("second.pass"); return { action: "pass" };
        } }
      ]
    })] });
    const run = app.run("Use the tool.");
    await responded.promise;
    expect(events).toContain("first.start");
    expect(events).toContain("second.start");
    expect(events).not.toContain("tool.execute");
    releaseSecond.resolve();
    await releaseSecond.promise;
    expect(events).not.toContain("tool.execute");
    releaseFirst.resolve();
    const output = await run;
    expect(output.content).toBe("Done.");
    expect(output.toolResults).toHaveLength(1);
    expect(events.indexOf("tool.execute")).toBeGreaterThan(events.indexOf("first.pass"));
    expect(events.indexOf("tool.execute")).toBeGreaterThan(events.indexOf("second.pass"));
    expect(output.guardrails?.map(({ guardrailId }) => guardrailId)).toEqual(["first", "second"]);
  });

  it("trips without waiting for a slower parallel peer and cancels its signal too", async () => {
    const started = deferred();
    let peerSignal: AbortSignal | undefined;
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() {
      started.resolve(); return new Promise<never>(() => undefined);
    } };
    const { runtime, trace } = runtimeWith(provider, [
      { id: "slow", stages: ["input"], executionMode: "parallel", check(context) {
        peerSignal = context.signal;
        return new Promise<never>(() => undefined);
      } },
      { id: "trip", stages: ["input"], executionMode: "parallel", async check() {
        await started.promise; return { action: "block", reason: "Rejected by fast peer." };
      } }
    ]);
    const guarded = { ...spec, guardrails: [{ ...policy, id: "slow" }, { ...policy, id: "trip" }] };

    await expect(runtime.run(guarded, { input: "Hello." })).rejects.toBeInstanceOf(OmegaGuardrailBlockedError);

    expect(peerSignal?.aborted).toBe(true);
    expect(trace.events.some(({ kind }) => kind === "guardrail.blocked")).toBe(true);
  });

  it("keeps omitted execution mode identical to explicit blocking mode", async () => {
    const omitted = await orderedRun();
    const blocking = await orderedRun("blocking");
    expect(omitted.events).toEqual(["guard.start", "guard.pass", "run.started", "model.start"]);
    expect(blocking.events).toEqual(omitted.events);
    expect(blocking.trace.events.map(({ kind }) => kind)).toEqual(omitted.trace.events.map(({ kind }) => kind));
    expect(omitted.output.guardrails).toBeUndefined();
    expect(blocking.output.guardrails).toBeUndefined();
  });

  it("does not start parallel checks or a model when a blocking check refuses the input", async () => {
    const { provider, requests } = recordingModel();
    let parallelCalls = 0;
    const { runtime } = runtimeWith(provider, [
      { id: "parallel", stages: ["input"], executionMode: "parallel", check() { parallelCalls++; return { action: "pass" }; } },
      { id: "blocking", stages: ["input"], check() { return { action: "block", reason: "Refused first." }; } }
    ]);
    const result = await runtime.run({ ...spec, guardrails: [{ ...policy, id: "parallel" }, { ...policy, id: "blocking" }] }, { input: "Hello." });
    expect(result.guardrails?.[0]?.action).toBe("blocked");
    expect(parallelCalls).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it("rejects a parallel redaction instead of accepting output generated from unchecked text", async () => {
    const started = deferred();
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() {
      started.resolve(); return { content: "Must not escape." };
    } };
    const { runtime } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check() {
      await started.promise; return { action: "redact", text: "replacement" };
    } }]);
    const streamed: unknown[] = [];
    await expect(runtime.run(spec, { input: "Hello." }, { onModelStreamEvent(event) { streamed.push(event); } })).rejects.toThrow(/blocking.*redact|redact.*blocking/i);
    expect(JSON.stringify(streamed)).not.toContain("Must not escape.");
  });

  it("honors caller cancellation while parallel checks are pending without late outcomes", async () => {
    const started = deferred();
    const release = deferred();
    const controller = new AbortController();
    const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() {
      started.resolve(); return new Promise<never>(() => undefined);
    } };
    let guardSignal: AbortSignal | undefined;
    const { runtime, trace } = runtimeWith(provider, [{ id: policy.id, stages: ["input"], executionMode: "parallel", async check(context) {
      guardSignal = context.signal; await release.promise; return { action: "pass" };
    } }]);
    const run = runtime.run(spec, { input: "Hello.", signal: controller.signal });
    const stopped = expect(run).rejects.toThrow("Caller stopped.");
    await started.promise;
    controller.abort(new Error("Caller stopped."));
    await stopped;
    expect(guardSignal?.aborted).toBe(true);
    const before = trace.events.length;
    release.resolve();
    await release.promise;
    expect(trace.events).toHaveLength(before);
    expect(trace.events.at(-1)?.kind).toBe("run.failed");
  });

  it("rejects unknown guardrail execution modes", () => {
    const { provider } = recordingModel();
    expect(() => runtimeWith(provider, [{ id: policy.id, executionMode: "unknown", check: () => ({ action: "pass" }) } as unknown as GuardrailCheck])).toThrow(/execution mode/i);
  });
});
