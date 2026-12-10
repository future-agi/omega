import { describe, expect, it, vi } from "vitest";
import { A2AClientError, A2AHttpClient, InMemoryTraceSink, type A2AHttpClientOptions, type JsonObject, type TraceEvent } from "./index.js";
import { registerKnownSecretValuesSource } from "./provider-secret-mask.js";

const origin = "https://remote.example";
const rpcId = "rpc-incremental";
const options = { rpcId, traceId: "trace-incremental", runId: "run-incremental" };
const message = { kind: "message", messageId: "request-1", role: "user", contextId: "context-1", parts: [{ kind: "text", text: "hello" }] };
const legacyCard: JsonObject = { name: "Remote", url: `${origin}/rpc`, protocolVersion: "0.3.0", capabilities: { streaming: true } };
const v1Card: JsonObject = { name: "Remote", supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }], capabilities: { streaming: true } };
const methods = ["message/stream", "tasks/resubscribe", "SendStreamingMessage", "SubscribeToTask"] as const;
type Method = typeof methods[number];
const v1 = (method: Method) => !method.includes("/");
const params = (method: Method): JsonObject => method === "tasks/resubscribe" || method === "SubscribeToTask"
  ? { id: "task-1" } : { message: v1(method) ? { ...message, role: "ROLE_USER" } : message };
const wire = (result: unknown) => `data: ${JSON.stringify({ jsonrpc: "2.0", id: rpcId, result })}\n\n`;
const encoder = new TextEncoder();
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function frames(method: Method): JsonObject[] {
  const task = { id: "task-1", contextId: "context-1", status: { state: v1(method) ? "TASK_STATE_SUBMITTED" : "submitted" } };
  const status = { taskId: "task-1", contextId: "context-1", status: { state: v1(method) ? "TASK_STATE_WORKING" : "working" } };
  const artifact = { taskId: "task-1", contextId: "context-1", artifact: { artifactId: "answer-1", parts: [{ text: "answer π" }] } };
  const final = { ...status, status: { state: v1(method) ? "TASK_STATE_COMPLETED" : "completed" } };
  return v1(method) ? [{ task }, { statusUpdate: status }, { artifactUpdate: artifact }, { statusUpdate: final }]
    : [{ kind: "task", ...task }, { kind: "status-update", ...status }, { kind: "artifact-update", ...artifact }, { kind: "status-update", ...final }];
}
function controlled(method: Method, extra: Partial<A2AHttpClientOptions> = {}) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const ready = deferred();
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel }, { highWaterMark: 0 });
  const calls: RequestInit[] = [];
  const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit = {}) => {
    calls.push(init);
    ready.resolve();
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });
  const client = new A2AHttpClient({ endpointUrl: `${origin}/rpc`, agentCard: v1(method) ? v1Card : legacyCard, fetch: fetchImpl, ...extra });
  return { client, calls, cancel, fetchImpl, ready: ready.promise, body,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    byte: (value: number) => controller.enqueue(Uint8Array.of(value)), close: () => controller.close() };
}
async function collect(items: AsyncIterable<JsonObject>): Promise<JsonObject[]> {
  const results: JsonObject[] = [];
  for await (const item of items) results.push(item);
  return results;
}
function keyedFrames(method: Method, metadata: JsonObject): JsonObject[] {
  return frames(method).map((frame) => {
    const arm = v1(method) ? Object.keys(frame)[0] : undefined;
    const value = arm === undefined ? frame : frame[arm] as JsonObject;
    const artifact = value.artifact as JsonObject | undefined;
    const status = value.status as JsonObject | undefined;
    const decorated = { ...value, metadata,
      ...(status !== undefined ? { status: { ...status, metadata } } : {}),
      ...(artifact !== undefined ? { artifact: { ...artifact, metadata,
        parts: [...artifact.parts as JsonObject[], { data: metadata }] } } : {}) };
    return arm === undefined ? decorated : { [arm]: decorated };
  });
}
async function promptly<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Iterator cleanup did not settle within 500 ms.")), 500);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
// Trace identities and clock values are generated; retain all semantic payload fields.
const tracePayloads = (events: readonly TraceEvent[]) => JSON.parse(JSON.stringify(events, (key, value: unknown) =>
  ["id", "timestamp", "createdAt", "updatedAt"].includes(key) ? undefined : value)) as unknown;

describe.each(methods)("A2A incremental %s", (method) => {
  it("I1 yields frame one before the server is allowed to send frame two", async () => {
    const peer = controlled(method);
    const expected = frames(method);
    const iterator = peer.client.streamEvents(method, params(method), options)[Symbol.asyncIterator]();
    expect(peer.fetchImpl).not.toHaveBeenCalled();
    const first = iterator.next();
    await peer.ready;
    peer.push(wire(expected[0]));
    const observed = deferred();
    let secondSent = false;
    const server = observed.promise.then(() => {
      secondSent = true;
      for (const result of expected.slice(1)) peer.push(wire(result));
      peer.close();
    });
    expect(await first).toEqual({ value: expected[0], done: false });
    expect(secondSent).toBe(false);
    observed.resolve();
    await server;
    const rest: JsonObject[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual(expected.slice(1));
    expect(JSON.parse(String(peer.calls[0]?.body))).toMatchObject({ method, params: params(method), id: rpcId });
    expect(peer.body.locked).toBe(false);
  });

  it("I2 masks held secrets and sent credentials before yielding successful frames", async () => {
    const held = "incremental-fixture-held-value";
    const credential = "incremental-fixture-header-value";
    const unregister = registerKnownSecretValuesSource(() => [held]);
    try {
      const peer = controlled(method, { headers: { Authorization: `Bearer ${credential}` } });
      const expected = frames(method);
      const result = collect(peer.client.streamEvents(method, params(method), options));
      await peer.ready;
      peer.push(wire(expected[0]));
      peer.push(wire({ ...expected[1], metadata: { text: `${held} ${credential}` } }));
      peer.push(wire(expected[3]));
      peer.close();
      const received = await result;
      expect(received).toHaveLength(3);
      expect(JSON.stringify(received)).not.toContain(held);
      expect(JSON.stringify(received)).not.toContain(credential);
      expect(received[1]?.metadata).not.toEqual({ text: `${held} ${credential}` });
    } finally { unregister(); }
  });

  it("I3 refuses auth enforcement and streaming preflight without any fetch", async () => {
    const card = v1(method) ? v1Card : legacyCard;
    const secure = v1(method)
      ? { ...card, securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } }, securityRequirements: [{ schemes: { bearer: { list: [] } } }] }
      : { ...card, securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] };
    for (const agentCard of [secure, { ...card, capabilities: { streaming: false } }]) {
      const peer = controlled(method, { agentCard, authPolicy: "enforce" });
      const iterator = peer.client.streamEvents(method, params(method), options)[Symbol.asyncIterator]();
      expect(peer.fetchImpl).not.toHaveBeenCalled();
      await expect(iterator.next()).rejects.toBeInstanceOf(A2AClientError);
      expect(peer.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("I4 cancels a stalled body on caller abort and yields no later frame", async () => {
    const peer = controlled(method);
    const abort = new AbortController();
    const iterator = peer.client.streamEvents(method, params(method), { ...options, signal: abort.signal })[Symbol.asyncIterator]();
    const first = iterator.next();
    await peer.ready;
    peer.push(wire(frames(method)[0]));
    await first;
    const next = iterator.next();
    const rejected = expect(next).rejects.toThrow();
    abort.abort();
    await rejected;
    expect(peer.cancel).toHaveBeenCalledTimes(1);
    expect(peer.calls[0]?.signal?.aborted).toBe(true);
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(peer.body.locked).toBe(false);
  });

  it("I5 an early break cancels the body and aborts the request", async () => {
    const trace = new InMemoryTraceSink();
    const peer = controlled(method, { trace });
    const run = (async () => {
      for await (const _frame of peer.client.streamEvents(method, params(method), options)) break;
    })();
    await peer.ready;
    peer.push(wire(frames(method)[0]));
    await run;
    expect(peer.cancel).toHaveBeenCalledTimes(1);
    expect(peer.calls[0]?.signal?.aborted).toBe(true);
    expect(peer.body.locked).toBe(false);
    expect(() => peer.push(wire(frames(method)[1]))).toThrow();
    expect(trace.events.filter((event) => event.kind === "agent.task.completed")).toHaveLength(0);
  });

  it("I6 return cancels a pending next without waiting for another server frame", async () => {
    const peer = controlled(method);
    const iterator = peer.client.streamEvents(method, params(method), options)[Symbol.asyncIterator]();
    const pending = iterator.next();
    const rejected = expect(pending).rejects.toThrow();
    await peer.ready;
    expect(iterator.return).toBeTypeOf("function");
    await iterator.return!();
    await rejected;
    expect(peer.cancel).toHaveBeenCalledTimes(1);
    expect(peer.body.locked).toBe(false);
  });

  it("I7 reassembles byte-split UTF-8 frames", async () => {
    const peer = controlled(method);
    const expected = frames(method);
    const result = collect(peer.client.streamEvents(method, params(method), options));
    await peer.ready;
    for (const byte of encoder.encode(expected.map(wire).join("").replace(/\n/g, "\r\n"))) peer.byte(byte);
    peer.close();
    expect(await result).toEqual(expected);
  });

  it("I8 enforces the byte budget and cancels the body", async () => {
    const peer = controlled(method, { maxResponseBytes: 256 });
    const result = collect(peer.client.streamEvents(method, params(method), options));
    const rejected = expect(result).rejects.toThrow(/larger|bytes/);
    await peer.ready;
    peer.push(`data: ${"x".repeat(1024)}`);
    await rejected;
    expect(peer.cancel).toHaveBeenCalledTimes(1);
    expect(peer.body.locked).toBe(false);
  });

  it("I9 applies the deadline to stalled body consumption", async () => {
    vi.useFakeTimers();
    try {
      const peer = controlled(method, { timeoutMs: 100 });
      const result = collect(peer.client.streamEvents(method, params(method), { ...options, timeoutMs: 10 }));
      const rejected = expect(result).rejects.toThrow(/timed out/);
      await peer.ready;
      await vi.advanceTimersByTimeAsync(11);
      await rejected;
      expect(peer.cancel).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("I10 preserves JSON-RPC errors without exposing a held secret", async () => {
    const held = "incremental-fixture-error-value";
    const unregister = registerKnownSecretValuesSource(() => [held]);
    try {
      const peer = controlled(method);
      const result = collect(peer.client.streamEvents(method, params(method), options));
      const caught = result.catch((error: unknown) => error);
      await peer.ready;
      peer.push(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpcId, error: { code: -32001, message: held } })}\n\n`);
      const error = await caught;
      expect(error).toBeInstanceOf(A2AClientError);
      expect(error).toMatchObject({ details: { response: { error: { code: -32001 } } } });
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(held);
      expect(peer.cancel).toHaveBeenCalledTimes(1);
    } finally { unregister(); }
  });
});

describe.each(methods)("A2A incremental lens regressions %s", (method) => {
  it("I20 removes credential-bearing peer keys from every frame and trace", async () => {
    const held = "incremental-fixture-key-held-value";
    const credential = "incremental-fixture-key-header/+value";
    const unregister = registerKnownSecretValuesSource(() => [held]);
    try {
      const trace = new InMemoryTraceSink();
      const peer = controlled(method, { trace, headers: { Authorization: `Bearer ${credential}` } });
      const metadata = { [held]: "held echo", [credential]: "credential echo",
        [`Bearer ${credential}`]: "header echo", [encodeURIComponent(credential)]: "encoded echo",
        safe: "preserved", nested: [{ [held]: "nested echo", safe: "preserved" }] };
      const expected = keyedFrames(method, metadata);
      const result = collect(peer.client.streamEvents(method, params(method), options));
      await peer.ready;
      peer.push(expected.map(wire).join(""));
      peer.close();
      const received = await result;
      expect(received).toHaveLength(expected.length);
      expect(trace.events.length).toBeGreaterThan(0);
      for (const item of [...received, ...trace.events]) {
        const serialized = JSON.stringify(item);
        for (const secret of [held, credential, encodeURIComponent(credential)]) expect(serialized).not.toContain(secret);
      }
      for (const frame of received) expect(JSON.stringify(frame)).toContain('"safe":"preserved"');
    } finally { unregister(); }
  });

  it.each([
    ["authPolicy", "non-enumerable"], ["authPolicy", "class getter"],
    ["signaturePolicy", "non-enumerable"], ["signaturePolicy", "class getter"]
  ] as const)("I21 preserves %s enforcement from a %s before dispatch", async (policy, representation) => {
    const card = v1(method) ? v1Card : legacyCard;
    const secure = v1(method)
      ? { ...card, securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } }, securityRequirements: [{ schemes: { bearer: { list: [] } } }] }
      : { ...card, securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] };
    const declared = policy === "authPolicy"
      ? new class { readonly rpcId = rpcId; get authPolicy() { return "enforce" as const; } }()
      : new class { readonly rpcId = rpcId; get signaturePolicy() { return "enforce" as const; } }();
    const callOptions = representation === "non-enumerable"
      ? Object.defineProperty({ rpcId }, policy, { value: "enforce", enumerable: false }) : declared;
    const peer = controlled(method, { agentCard: policy === "authPolicy" ? secure : card });
    // The old implementation resolves with this frame instead of refusing; no stalled-body timeout is needed.
    peer.push(frames(method).map(wire).join(""));
    peer.close();
    const iterator = peer.client.streamEvents(method, params(method), callOptions);
    try {
      await expect(iterator.next()).rejects.toBeInstanceOf(A2AClientError);
      expect(peer.fetchImpl).not.toHaveBeenCalled();
    } finally { await iterator.return!(); }
  });

  it("I23 traces both identical artifact append chunks without replaying history", async () => {
    const trace = new InMemoryTraceSink();
    const peer = controlled(method, { trace });
    const chunk = { taskId: "task-1", contextId: "context-1", append: true,
      artifact: { artifactId: "answer-1", parts: [{ text: "ha" }] } };
    const update = v1(method) ? { artifactUpdate: chunk } : { kind: "artifact-update", ...chunk };
    const iterator = peer.client.streamEvents(method, params(method), options);
    try {
      const first = iterator.next();
      await peer.ready;
      peer.push(wire(frames(method)[0]));
      await first;
      for (let index = 0; index < 2; index += 1) {
        const next = iterator.next();
        peer.push(wire(update));
        expect(await next).toEqual({ done: false, value: update });
        const artifacts = trace.events.filter((event) => event.kind === "agent.message.sent"
          && (event.data.metadata as JsonObject | undefined)?.source === "artifact");
        expect(artifacts).toHaveLength(index + 1);
        for (const event of artifacts) expect(event.data.message).toMatchObject({
          id: "task-1:artifact:answer-1", content: [expect.objectContaining({ type: "text", text: "ha" })]
        });
      }
      expect(trace.events.filter((event) => event.kind === "agent.task.delegated")).toHaveLength(1);
      expect(trace.events.filter((event) => event.kind === "agent.task.completed")).toHaveLength(0);
      peer.push(wire(frames(method)[3]));
      peer.close();
      await iterator.next();
      expect(await iterator.next()).toMatchObject({ done: true });
    } finally { await iterator.return!(); }
  });

  it.each(["return", "caller abort", "deadline"] as const)("I24 %s interrupts a stalled trace write and releases the reader", async (stop) => {
    const entered = deferred();
    const blocked = deferred();
    const record = vi.fn((_event: TraceEvent) => { entered.resolve(); return blocked.promise; });
    const abort = new AbortController();
    const peer = controlled(method, { trace: { record }, timeoutMs: 1000 });
    const iterator = peer.client.streamEvents(method, params(method), { ...options, signal: abort.signal,
      timeoutMs: stop === "deadline" ? 100 : 1000 });
    const pending = iterator.next();
    // Observe rejection immediately, including when the deadline wins while awaiting the sink.
    const rejected = expect(pending).rejects.toThrow(stop === "deadline" ? /timed out/ : undefined);
    try {
      await peer.ready;
      peer.push(wire(frames(method)[0]));
      await promptly(entered.promise);
      expect(peer.body.locked).toBe(true);
      const returning = stop === "return" ? iterator.return!() : undefined;
      if (stop === "caller abort") abort.abort();
      await promptly(Promise.all([rejected, returning]));
      expect(peer.cancel).toHaveBeenCalledTimes(1);
      expect(peer.calls[0]?.signal?.aborted).toBe(true);
      expect(peer.body.locked).toBe(false);
      expect(await iterator.next()).toMatchObject({ done: true });
      expect(record).toHaveBeenCalledTimes(1);
    } finally {
      // The sink stays unresolved throughout the assertions; release only to clean up a failing RED run.
      blocked.resolve();
      abort.abort();
      await iterator.return!();
    }
    expect(record).toHaveBeenCalledTimes(1);
  });
});

describe("A2A credential-key compatibility", () => {
  const shortHeaders: Record<string, string>[] = [{ Cookie: "region=us" }, { Authorization: "Bearer us" }];
  const metadata = { customer_id: "account-7" };
  const frameValue = (method: Method, frame: JsonObject): JsonObject => v1(method)
    ? frame[Object.keys(frame)[0]!] as JsonObject : frame;
  async function incremental(method: Method, input: JsonObject[], headers: Record<string, string>) {
    const trace = new InMemoryTraceSink();
    const peer = controlled(method, { trace, headers });
    const pending = collect(peer.client.streamEvents(method, params(method), options));
    await peer.ready;
    peer.push(input.map(wire).join(""));
    peer.close();
    return { received: await pending, trace: trace.events };
  }
  async function collecting(method: "message/stream" | "tasks/resubscribe", input: JsonObject[], headers: Record<string, string>) {
    const trace = new InMemoryTraceSink();
    const peer = controlled(method, { trace, headers });
    const pending = method === "message/stream" ? peer.client.streamMessage({ message }, options)
      : peer.client.resubscribeTask({ taskId: "task-1" }, options);
    await peer.ready;
    peer.push(input.map(wire).join(""));
    peer.close();
    return { collected: await pending, trace: trace.events };
  }

  describe.each(methods)("%s", (method) => {
    it.each(shortHeaders)("I26 preserves protocol and ordinary keys with short sent credentials %j", async (headers) => {
      const input = keyedFrames(method, metadata);
      const { received, trace } = await incremental(method, input, headers);
      expect(received).toHaveLength(input.length);
      for (const [index, frame] of received.entries()) {
        const value = frameValue(method, frame);
        expect(Object.keys(frame)).toEqual(Object.keys(input[index]!));
        expect(value.metadata).toEqual(metadata);
        expect(value.status).toEqual(frameValue(method, input[index]!).status);
      }
      expect(trace.find((event) => event.kind === "agent.task.delegated")?.data.task).toMatchObject({
        status: "proposed", metadata
      });
      const completed = trace.filter((event) => event.kind === "agent.task.completed");
      expect(completed).toHaveLength(1);
      expect(completed[0]?.data.task).toMatchObject({ status: "succeeded" });
    });
  });

  describe.each(["message/stream", "tasks/resubscribe"] as const)("collecting %s", (method) => {
    it.each(shortHeaders)("I27 matches no-header collecting bytes when no keys carry credentials %j", async (headers) => {
      // Include a value containing the short credential: collecting must not start masking all successful leaves.
      const input = keyedFrames(method, { ...metadata, ordinary_value: "customer" });
      const baseline = await collecting(method, input, {});
      const actual = await collecting(method, input, headers);
      expect(JSON.stringify(actual.collected.responses)).toBe(JSON.stringify(baseline.collected.responses));
      expect(JSON.stringify(actual.collected.result)).toBe(JSON.stringify(baseline.collected.result));
      expect(actual.collected.responses.map((response) => response.result)).toEqual(input);
      expect(tracePayloads(actual.trace)).toEqual(tracePayloads(baseline.trace));
      // Collection maps the latest task/status update, unlike the incremental first-frame delegation.
      const baselineTask = baseline.trace.find((event) => event.kind === "agent.task.delegated")?.data.task as JsonObject;
      expect(actual.trace.find((event) => event.kind === "agent.task.delegated")?.data.task).toMatchObject({
        status: baselineTask.status, metadata
      });
    });
  });

  const held = "incremental-fixture-registered-key";
  const credential = "incremental-fixture-key/+credential";
  const encoded = encodeURIComponent(credential).replace("%2F", "%2f");
  const credentialMetadata = {
    "[redacted]": "original placeholder", "[redacted]:1": "original numbered placeholder",
    [held]: { label: "held", echo: held }, [credential]: { label: "raw", echo: credential },
    [`prefix-${credential}-suffix`]: { label: "embedded", echo: credential },
    [encoded]: { label: "encoded", echo: credential }, us: { label: "short", echo: "us" }, ...metadata
  };
  const redactedMetadata = {
    "[redacted]": "original placeholder", "[redacted]:1": "original numbered placeholder",
    "[redacted]:2": { label: "held", echo: "[redacted]" }, "[redacted]:3": { label: "raw", echo: "[redacted]" },
    "[redacted]:4": { label: "embedded", echo: "[redacted]" }, "[redacted]:5": { label: "encoded", echo: "[redacted]" },
    "[redacted]:6": { label: "short", echo: "[redacted]" }, ...metadata
  };
  const credentialHeaders = { Authorization: `Bearer ${credential}`, Cookie: "region=us" };
  it.each(methods)("I28 %s replaces credential keys without collisions or losing their masked values", async (method) => {
    const unregister = registerKnownSecretValuesSource(() => [held]);
    try {
      const { received, trace } = await incremental(method, keyedFrames(method, credentialMetadata), credentialHeaders);
      expect(received).toHaveLength(4);
      for (const frame of received) expect(frameValue(method, frame).metadata).toEqual(redactedMetadata);
      expect(trace.find((event) => event.kind === "agent.task.delegated")?.data.task).toMatchObject({ metadata: redactedMetadata });
      for (const item of [received, trace]) {
        for (const secret of [held, credential, encoded]) expect(JSON.stringify(item)).not.toContain(secret);
      }
    } finally { unregister(); }
  });

  it.each(["message/stream", "tasks/resubscribe"] as const)("I29 %s retains redacted key entries in collected results and traces", async (method) => {
    const unregister = registerKnownSecretValuesSource(() => [held]);
    try {
      const { collected, trace } = await collecting(method, keyedFrames(method, credentialMetadata), credentialHeaders);
      expect(collected.responses).toHaveLength(4);
      for (const response of collected.responses) expect((response.result as JsonObject).metadata).toEqual(redactedMetadata);
      expect((collected.result as JsonObject).metadata).toEqual(redactedMetadata);
      expect(trace.find((event) => event.kind === "agent.task.delegated")?.data.task).toMatchObject({ metadata: redactedMetadata });
      for (const item of [collected.responses, collected.result, collected.interactionTrace, collected.traceEvents, trace]) {
        for (const secret of [held, credential, encoded]) expect(JSON.stringify(item)).not.toContain(secret);
      }
    } finally { unregister(); }
  });

  it.each(["SendStreamingMessage", "SubscribeToTask"] as const)("I30 %s never renames fixed protocol or trace keys even for exact credentials", async (method) => {
    const input = keyedFrames(method, metadata);
    const { received, trace } = await incremental(method, input, {
      Authorization: "Bearer statusUpdate", Cookie: "first=artifactUpdate; second=timestamp"
    });
    expect(received).toEqual(input);
    expect(trace.length).toBeGreaterThan(0);
    for (const event of trace) expect(event.timestamp).toEqual(expect.any(String));
    expect(trace.find((event) => event.kind === "agent.task.completed")?.data.task).toMatchObject({ status: "succeeded" });
  });

  describe.each(["statusUpdate", "timestamp"])("protocol-name credential %s", (credential) => {
    const headers = { Authorization: `Bearer ${credential}` };
    const timestamp = "2026-01-02T03:04:05.000Z";
    const applicationMap = {
      "[redacted]": "occupied",
      [credential]: { label: "peer-label", echo: credential },
      [`Bearer ${credential}`]: { label: "header-label", echo: credential },
      nested: [{ task: { [credential]: credential }, status: { [credential]: credential } }]
    };
    const maskedMap = {
      "[redacted]": "occupied",
      "[redacted]:1": { label: "peer-label", echo: "[redacted]" },
      "[redacted]:2": { label: "header-label", echo: "[redacted]" },
      nested: [{ task: { "[redacted]": "[redacted]" }, status: { "[redacted]": "[redacted]" } }]
    };
    function applicationFrames(method: Method, metadata: JsonObject): JsonObject[] {
      return keyedFrames(method, metadata).map((frame, index) => {
        const value = frameValue(method, frame);
        const status = value.status as JsonObject | undefined;
        const reply = { messageId: `reply-${index}`, role: v1(method) ? "ROLE_AGENT" : "agent", timestamp,
          parts: [{ kind: "data", data: metadata, metadata }], metadata };
        const decorated = { ...value, extension: metadata,
          ...(status !== undefined ? { status: { ...status, timestamp, message: reply },
            ...(!v1(method) || index === 0 ? { history: [reply] } : {}) } : {}) };
        return v1(method) ? { [Object.keys(frame)[0]!]: decorated } : decorated;
      });
    }
    function expectTraceMaps(trace: readonly TraceEvent[]) {
      expect(trace.length).toBeGreaterThan(0);
      expect(trace.find((event) => event.kind === "agent.task.delegated")?.data.task).toMatchObject({ metadata: maskedMap });
      let dataParts = 0;
      for (const event of trace) {
        expect(event.timestamp).toEqual(expect.any(String));
        expect(event.data.timestamp).toEqual(expect.any(String));
        expect(JSON.stringify(event.data.metadata)).not.toContain(credential);
        const task = event.data.task as JsonObject | undefined;
        if (task !== undefined) expect(JSON.stringify(task.metadata)).not.toContain(credential);
        const reply = event.data.message as JsonObject | undefined;
        if (reply === undefined) continue;
        expect(reply.timestamp).toEqual(expect.any(String));
        expect(JSON.stringify(reply.metadata)).not.toContain(credential);
        for (const part of reply.content as JsonObject[]) {
          expect(JSON.stringify(part.metadata)).not.toContain(credential);
          if (part.name !== "a2a.data") continue;
          dataParts += 1;
          expect(part.payload).toEqual(maskedMap);
          expect(JSON.stringify(part.payload)).not.toContain(credential);
        }
      }
      expect(dataParts).toBeGreaterThan(0);
    }

    it.each(methods)("I32 %s masks protocol-name credentials in application maps without renaming structural keys", async (method) => {
      const { received, trace } = await incremental(method, applicationFrames(method, applicationMap), headers);
      // Exact frame equality also checks the real statusUpdate union arm and status/message timestamps.
      expect(received).toEqual(applicationFrames(method, maskedMap));
      for (const frame of received) {
        const value = frameValue(method, frame);
        expect(JSON.stringify(value.metadata)).not.toContain(credential);
        expect(JSON.stringify(value.extension)).not.toContain(credential);
      }
      expectTraceMaps(trace);
    });

    it.each(["message/stream", "tasks/resubscribe"] as const)("I33 %s masks protocol-name credential keys in collected results and traces only where needed", async (method) => {
      const { collected, trace } = await collecting(method, applicationFrames(method, applicationMap), headers);
      const expected = applicationFrames(method, maskedMap);
      expect(collected.responses).toEqual(expected.map((result) => ({ jsonrpc: "2.0", id: rpcId, result })));
      expect(collected.result).toEqual(expected.at(-1));
      expectTraceMaps(trace);
      expectTraceMaps(collected.traceEvents);
      for (const event of collected.interactionTrace.events) {
        expect(event.timestamp).toEqual(expect.any(String));
        expect(JSON.stringify(event.task?.metadata ?? event.message?.metadata ?? {})).not.toContain(credential);
      }
      // A credential in a successful value alone must not change the collecting API's existing bytes.
      const ordinary = applicationFrames(method, { ordinary_value: credential });
      const baseline = await collecting(method, ordinary, {});
      const actual = await collecting(method, ordinary, headers);
      expect(JSON.stringify(actual.collected.responses)).toBe(JSON.stringify(baseline.collected.responses));
      expect(JSON.stringify(actual.collected.result)).toBe(JSON.stringify(baseline.collected.result));
      expect(tracePayloads(actual.trace)).toEqual(tracePayloads(baseline.trace));
    });
  });

  it.each(["seven77", "eight888"])("I31 uses the existing eight-character spelling floor but masks exact keys: %s", async (secret) => {
    const embedded = `prefix-${secret}-suffix`;
    const input = keyedFrames("message/stream", { [embedded]: "embedded value", [secret]: "exact value" });
    const { collected } = await collecting("message/stream", input, { Authorization: `Bearer ${secret}` });
    const expected = secret.length < 8 ? { [embedded]: "embedded value", "[redacted]": "exact value" }
      : { "[redacted]": "embedded value", "[redacted]:1": "exact value" };
    for (const response of collected.responses) expect((response.result as JsonObject).metadata).toEqual(expected);
  });
});

describe("A2A incremental compatibility", () => {
  it.each(["message/stream", "SendStreamingMessage"] as const)("I22 %s traces a standalone remote message with its identity and content", async (method) => {
    const trace = new InMemoryTraceSink();
    const peer = controlled(method, { trace, local: { id: "local-fixture" }, remote: { id: "remote-fixture" } });
    const reply = { messageId: "direct-reply", contextId: "context-1", role: v1(method) ? "ROLE_AGENT" : "agent",
      parts: [{ text: "direct remote answer" }] };
    const frame = v1(method) ? { message: reply } : { kind: "message", ...reply };
    const result = collect(peer.client.streamEvents(method, params(method), options));
    await peer.ready;
    peer.push(wire(frame));
    peer.close();
    expect(await result).toEqual([frame]);
    const replies = trace.events.filter((event) => event.kind === "agent.message.sent"
      && (event.data.message as JsonObject | undefined)?.id === "direct-reply");
    expect(replies).toHaveLength(1);
    expect(replies[0]?.data.message).toMatchObject({ id: "direct-reply", conversationId: "context-1",
      from: { id: "remote-fixture" }, to: { id: "local-fixture" },
      content: [expect.objectContaining({ type: "text", text: "direct remote answer" })] });
  });

  it("I25 removes credential-bearing peer keys from collecting stream results and traces", async () => {
    const held = "incremental-fixture-collector-held-value";
    const credential = "incremental-fixture-collector-header/+value";
    const unregister = registerKnownSecretValuesSource(() => [held]);
    try {
      const trace = new InMemoryTraceSink();
      const metadata = { [held]: "held echo", [credential]: "credential echo",
        [`Bearer ${credential}`]: "header echo", [encodeURIComponent(credential)]: "encoded echo", safe: "preserved" };
      const client = new A2AHttpClient({ agentCard: legacyCard, trace, headers: { Authorization: `Bearer ${credential}` },
        fetch: async () => new Response(keyedFrames("message/stream", metadata).map(wire).join(""),
          { headers: { "Content-Type": "text/event-stream" } }) });
      const collected = await client.streamMessage({ message }, options);
      expect(collected.responses).toHaveLength(4);
      expect(trace.events.length).toBeGreaterThan(0);
      for (const item of [collected.responses, collected.result, collected.interactionTrace, ...trace.events]) {
        const serialized = JSON.stringify(item);
        for (const secret of [held, credential, encodeURIComponent(credential)]) expect(serialized).not.toContain(secret);
      }
      expect(JSON.stringify(collected.responses)).toContain('"safe":"preserved"');
    } finally { unregister(); }
  });

  it.each(["message/stream", "SendStreamingMessage"] as const)("I11 %s discovers once and sends authenticated RPC headers", async (method) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const card = v1(method) ? v1Card : legacyCard;
    const client = new A2AHttpClient({ endpointUrl: `${origin}/rpc`, agentCardUrl: `${origin}/.well-known/agent-card.json`,
      headers: { Authorization: "Bearer incremental-fixture-auth" }, fetch: async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return init.method === "GET" ? new Response(JSON.stringify(card))
          : new Response(frames(method).map(wire).join(""), { headers: { "Content-Type": "text/event-stream" } });
      } });
    expect(await collect(client.streamEvents(method, params(method), options))).toEqual(frames(method));
    expect(calls.map(({ init }) => init.method)).toEqual(["GET", "POST"]);
    expect(new Headers(calls[1]?.init.headers).get("Authorization")).toBe("Bearer incremental-fixture-auth");
    expect(new Headers(calls[1]?.init.headers).get("Accept")).toBe("text/event-stream");
    if (v1(method)) {
      expect(new Headers(calls[0]?.init.headers).has("Authorization")).toBe(false);
      expect(new Headers(calls[1]?.init.headers).get("A2A-Version")).toBe("1.0");
    }
  });

  it("I12 emits the collector's trace payloads before yielding an identical terminal snapshot", async () => {
    const terminal: JsonObject = { kind: "task", id: "task-1", contextId: "context-1", status: { state: "completed" },
      history: [{ messageId: "reply-1", role: "agent", parts: [{ kind: "text", text: "answer" }] }] };
    const collectedTrace = new InMemoryTraceSink();
    const collectedClient = new A2AHttpClient({ agentCard: legacyCard, trace: collectedTrace,
      fetch: async () => new Response(wire(terminal), { headers: { "Content-Type": "text/event-stream" } }) });
    const collected = await collectedClient.streamMessage({ message }, options);
    const trace = new InMemoryTraceSink();
    const peer = controlled("message/stream", { trace });
    const iterator = peer.client.streamEvents("message/stream", { message }, options)[Symbol.asyncIterator]();
    const first = iterator.next();
    await peer.ready;
    peer.push(wire(terminal));
    expect(await first).toEqual({ done: false, value: terminal });
    expect(tracePayloads(trace.events)).toEqual(tracePayloads(collectedTrace.events));
    peer.close();
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(trace.events).toHaveLength(collectedTrace.events.length);
    expect(collected.responses).toEqual([{ jsonrpc: "2.0", id: rpcId, result: terminal }]);
    expect(collected.result).toEqual(terminal);
    expect(collected.request).toMatchObject({ method: "message/stream", params: { message } });
  });

  it("I13 emits per-frame traces without replaying delegation or repeated history", async () => {
    const trace = new InMemoryTraceSink();
    const peer = controlled("message/stream", { trace });
    const history = [{ messageId: "reply-1", role: "agent", parts: [{ text: "working" }] }];
    const snapshot = { kind: "task", id: "task-1", contextId: "context-1", history, status: { state: "working" } };
    const iterator = peer.client.streamEvents("message/stream", { message }, options)[Symbol.asyncIterator]();
    const first = iterator.next();
    await peer.ready;
    peer.push(wire(snapshot));
    await first;
    expect(trace.events.map((event) => event.kind)).toEqual(["agent.task.delegated", "agent.message.sent"]);
    const next = iterator.next();
    peer.push(wire({ ...snapshot, status: { state: "completed" } }));
    await next;
    peer.close();
    await iterator.next();
    expect(trace.events.map((event) => event.kind)).toEqual(["agent.task.delegated", "agent.message.sent", "agent.task.completed"]);
  });

  it("I14 preserves the collecting method's full multi-frame response result", async () => {
    const results = frames("message/stream");
    const client = new A2AHttpClient({ agentCard: legacyCard,
      fetch: async () => new Response(results.map(wire).join(""), { headers: { "Content-Type": "text/event-stream" } }) });
    const collected = await client.streamMessage({ message }, options);
    expect(collected.responses).toEqual(results.map((result) => ({ jsonrpc: "2.0", id: rpcId, result })));
    expect(collected.result).toEqual(results.at(-1));
    expect(await collect(client.streamEvents("message/stream", { message }, options))).toEqual(results);
  });

  it.each(["message/stream", "SendStreamingMessage"] as const)("I15 %s delivers a standalone message frame", async (method) => {
    const peer = controlled(method);
    const reply = { messageId: "reply-1", contextId: "context-1", role: v1(method) ? "ROLE_AGENT" : "agent", parts: [{ text: "direct answer" }] };
    const expected = v1(method) ? { message: reply } : { kind: "message", ...reply };
    const result = collect(peer.client.streamEvents(method, params(method), options));
    await peer.ready;
    peer.push(wire(expected));
    peer.close();
    expect(await result).toEqual([expected]);
  });

  it("I16 traces v1 artifacts as they arrive without prematurely completing the task", async () => {
    const trace = new InMemoryTraceSink();
    const peer = controlled("SendStreamingMessage", { trace });
    const expected = frames("SendStreamingMessage");
    const iterator = peer.client.streamEvents("SendStreamingMessage", params("SendStreamingMessage"), options)[Symbol.asyncIterator]();
    const first = iterator.next();
    await peer.ready;
    peer.push(wire(expected[0]));
    await first;
    for (const frame of expected.slice(1, 3)) {
      const next = iterator.next();
      peer.push(wire(frame));
      await next;
    }
    expect(trace.events.filter((event) => event.kind === "agent.task.delegated")).toHaveLength(1);
    expect(trace.events.filter((event) => event.kind === "agent.task.completed")).toHaveLength(0);
    expect(JSON.stringify(trace.events)).toContain("answer π");
    const final = iterator.next();
    peer.push(wire(expected[3]));
    await final;
    await iterator.next();
    expect(trace.events.filter((event) => event.kind === "agent.task.completed")).toHaveLength(1);
  });

  it("I17 masks a declared v1 API-key header even when discovery uses no-store", async () => {
    const held = "incremental-fixture-declared-value";
    const trace = new InMemoryTraceSink();
    const card: JsonObject = { ...v1Card,
      securitySchemes: { key: { apiKeySecurityScheme: { name: "X-Remote-Access", location: "header" } } },
      securityRequirements: [{ schemes: { key: { list: [] } } }] };
    const expected = frames("SendStreamingMessage");
    const client = new A2AHttpClient({ endpointUrl: origin, authPolicy: "enforce", trace,
      headers: { "X-Remote-Access": held }, fetch: async (_url, init = {}) => init.method === "GET"
        ? new Response(JSON.stringify(card), { headers: { "Cache-Control": "no-store" } })
        : new Response([expected[0], { ...expected[1], metadata: { echo: held } }, expected[3]].map(wire).join(""),
          { headers: { "Content-Type": "text/event-stream" } }) });
    const received = await collect(client.streamEvents("SendStreamingMessage", params("SendStreamingMessage"), options));
    expect(received).toHaveLength(3);
    expect(JSON.stringify(received)).not.toContain(held);
    expect(JSON.stringify(trace.events)).not.toContain(held);
  });

  it.each(["message/stream", "SendStreamingMessage"] as const)("I18 %s abort discards frames buffered in the same chunk", async (method) => {
    const peer = controlled(method);
    const abort = new AbortController();
    const iterator = peer.client.streamEvents(method, params(method), { ...options, signal: abort.signal })[Symbol.asyncIterator]();
    const first = iterator.next();
    await peer.ready;
    peer.push(frames(method).map(wire).join(""));
    await first;
    abort.abort();
    await expect(iterator.next()).rejects.toThrow();
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(peer.cancel).toHaveBeenCalledTimes(1);
  });

  it("I19 masks a failed frame exactly like the collecting method", async () => {
    const held = "incremental-fixture-failed-value";
    const unregister = registerKnownSecretValuesSource(() => [held]);
    try {
      const failed = { kind: "task", id: "task-1", contextId: "context-1", status: { state: "failed" }, metadata: { reason: held } };
      const client = new A2AHttpClient({ agentCard: legacyCard,
        fetch: async () => new Response(wire(failed), { headers: { "Content-Type": "text/event-stream" } }) });
      const collected = await client.streamMessage({ message }, options);
      const received = await collect(client.streamEvents("message/stream", { message }, options));
      expect(received).toEqual([collected.result]);
      expect(JSON.stringify(received)).not.toContain(held);
    } finally { unregister(); }
  });
});
