import { Buffer } from "node:buffer";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, CompositeTraceSink, FileTraceSink, InMemoryTraceSink, OmegaRuntime, ToolRegistry,
  runAgent, toOpenTelemetryGenAIExport, toOpenTelemetryGenAISpans, withCustomSpan, type AgentWorkflow } from "./index.js";
import { importOpenApiTools } from "./openapi.js";
import { registerKnownSecretValuesSource } from "./provider-secret-mask.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { runWithActiveEmbeddingRecorder } from "./trace-context/active-embedding-recorder.js";
import { activeTraceHeaders, runWithActiveTraceHeaders, toolTraceHeaders } from "./trace-context/active-trace-headers.js";
import { traceEvent } from "./tracing.js";
import type { JsonObject, TraceEvent, ToolDefinition } from "./types.js";

const customEvents = (sink: InMemoryTraceSink) => sink.events.filter((event) => event.kind === "span.custom");
const scoped = <T>(sink: InMemoryTraceSink, body: () => Promise<T>, id = "fixture") =>
  runWithActiveEmbeddingRecorder(sink, `trace_${id}`, `run_${id}`, body);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function runTool(body: () => Promise<unknown>) {
  const sink = new InMemoryTraceSink();
  const tool: ToolDefinition = { name: "work", description: "Run fixture work.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => { await body(); return "completed"; } };
  const model = scriptedModel({ id: "custom-span-fixture", turns: [
    { toolCalls: [{ id: "work-call", name: "work", arguments: {} }] }, "done"
  ] });
  const output = await runAgent({ name: "Span fixture", instructions: "Run work.", model: model.id, tools: [tool], memory: false },
    "Run work.", { providers: [model], trace: sink, autoTracing: false });
  return { sink, output };
}

async function assertRecordedCustomSpan(name: string, attributes: JsonObject,
  expected: { name: string; attributes: JsonObject }, forbidden: readonly string[]) {
  const directory = await mkdtemp(join(tmpdir(), "omega-custom-span-structural-"));
  const filePath = join(directory, "trace.json");
  const sink = new InMemoryTraceSink(), file = new FileTraceSink(filePath);
  try {
    await runWithActiveEmbeddingRecorder(new CompositeTraceSink([sink, file]), "trace_fixture", "run_fixture", () =>
      withCustomSpan(name, attributes, async () => undefined));
    expect(customEvents(sink)).toHaveLength(1);
    expect(customEvents(sink)[0]!.data).toMatchObject(expected);
    const fileEvents = await file.list();
    expect(fileEvents).toEqual(sink.events);
    const exports = [sink.events, fileEvents].map((events) => toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
    for (const exported of exports) {
      expect(exported.spans).toHaveLength(1);
      expect(exported.spans[0]).toMatchObject(expected);
    }
    const defaultExports = [sink.events, fileEvents].map((events) => toOpenTelemetryGenAIExport(events));
    for (const exported of defaultExports) {
      expect(exported.spans).toHaveLength(1);
      expect(exported.spans[0]!.name).toBe(expected.name); // Names are not protected by the attribute allowlist.
    }
    for (const text of [JSON.stringify(sink.events), await readFile(filePath, "utf8"),
      ...[...exports, ...defaultExports].map((value) => JSON.stringify(value))]) {
      for (const secret of forbidden) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function assertCustomSpanJson(location: "name" | "attribute key" | "attribute value", json: string,
  sanitized: string, forbidden: readonly string[], sensitiveKey = false) {
  expect(json.length).toBeLessThanOrEqual(128); // Exercise the key, not oversized-key omission.
  const attributes: JsonObject = { benign: "kept" }, expected: JsonObject = { benign: "kept" };
  if (location === "attribute key") { attributes[json] = "kept"; expected[sanitized] = sensitiveKey ? "[redacted]" : "kept"; }
  if (location === "attribute value") { attributes.payload = json; expected.payload = sanitized; }
  await assertRecordedCustomSpan(location === "name" ? json : "structural-json", attributes,
    { name: location === "name" ? sanitized : "structural-json", attributes: expected }, forbidden);
}

const credentialHeaders = ["Authorization", "pRoXy-AuThOrIzAtIoN", "COOKIE", "Set-Cookie", "x-API-kEy",
  "X-Auth-Token", "WWW-Authenticate", "Proxy-Authenticate"] as const;

describe("withCustomSpan", () => {
  it("records timed custom spans nested under an actual tool and their custom parent", async () => {
    const { sink, output } = await runTool(() => withCustomSpan("lookup", { count: 2, nested: { ready: true } }, async () => {
      await Promise.resolve();
      return withCustomSpan("decode", { format: "json" }, async () => 42);
    }));
    expect(output.content).toBe("done");
    const spans = toOpenTelemetryGenAISpans(sink.events);
    const tool = spans.find((span) => span.name === "execute_tool work")!;
    const parent = spans.find((span) => span.name === "lookup")!;
    const child = spans.find((span) => span.name === "decode")!;
    expect(tool).toBeDefined();
    expect(parent).toMatchObject({ parentSpanId: tool.spanId, traceId: tool.traceId, kind: "INTERNAL", status: { code: "OK" } });
    expect(child).toMatchObject({ parentSpanId: parent.spanId, traceId: parent.traceId });
    expect(parent.attributes).toMatchObject({ count: 2, nested: { ready: true } });
    expect(customEvents(sink)).toHaveLength(2);
    for (const event of customEvents(sink)) {
      expect(event.data.durationMs).toEqual(expect.any(Number));
      expect(Number(event.data.durationMs)).toBeGreaterThanOrEqual(0);
      expect(Date.parse(String(event.data.endTime))).toBeGreaterThanOrEqual(Date.parse(String(event.data.startTime)));
      expect(event.timestamp).toBe(event.data.endTime);
      expect(event.data.parentSpanId).toBe(event.data.name === "lookup" ? tool.spanId : parent.spanId);
    }
  });

  it("keeps concurrent sibling custom spans and concurrent runs on separate parents", async () => {
    const sink = new InMemoryTraceSink();
    const firstEntered = deferred(), secondEntered = deferred();
    await scoped(sink, async () => {
      await Promise.all([
        withCustomSpan("left", async () => {
          firstEntered.resolve(); await secondEntered.promise;
          await withCustomSpan("left-child", async () => undefined);
        }),
        withCustomSpan("right", async () => {
          await firstEntered.promise; secondEntered.resolve();
          await withCustomSpan("right-child", async () => undefined);
        }),
        scoped(sink, () => withCustomSpan("other-run", async () => undefined), "other")
      ]);
    });
    const spans = toOpenTelemetryGenAISpans(sink.events);
    const byName = (name: string) => spans.find((span) => span.name === name)!;
    expect(byName("left-child").parentSpanId).toBe(byName("left").spanId);
    expect(byName("right-child").parentSpanId).toBe(byName("right").spanId);
    expect(byName("left").parentSpanId).toBe(byName("right").parentSpanId);
    expect(byName("other-run").traceId).toBe("trace_other");
    expect(byName("other-run").parentSpanId).not.toBe(byName("left").spanId);
    expect(customEvents(sink)).toHaveLength(5);
  });

  it("records ERROR and rethrows the original synchronous or asynchronous callback exception", async () => {
    const sink = new InMemoryTraceSink();
    const failure = new Error("private callback detail");
    await scoped(sink, async () => {
      await expect(withCustomSpan("sync-failure", () => { throw failure; })).rejects.toBe(failure);
      await expect(withCustomSpan("async-failure", async () => { await Promise.resolve(); throw failure; })).rejects.toBe(failure);
    });
    expect(customEvents(sink)).toHaveLength(2);
    expect(customEvents(sink).map((event) => event.data.status)).toEqual(["ERROR", "ERROR"]);
    expect(toOpenTelemetryGenAISpans(sink.events).map((span) => span.status.code)).toEqual(["ERROR", "ERROR"]);
    expect(JSON.stringify(sink.events)).not.toContain(failure.message);
  });

  it("masks secret attributes, keys and names before storage and export without mutating inputs", async () => {
    const held = ["opaque", "fixture", "credential", "value"].join("-");
    const remove = registerKnownSecretValuesSource(() => [held]);
    const attrs = Object.freeze({ password: "do-not-store", plain: held, nested: { apiKey: "also-private" }, [held]: "key-value" });
    const sink = new InMemoryTraceSink();
    try {
      await scoped(sink, () => withCustomSpan(`work ${held}`, attrs, async () => "ok"));
      expect(customEvents(sink)).toHaveLength(1);
      for (const value of [sink.events, toOpenTelemetryGenAIExport(sink.events, { eventDataAllowlist: "all" })]) {
        const text = JSON.stringify(value);
        for (const secret of [held, "do-not-store", "also-private"]) expect(text).not.toContain(secret);
        expect(text).toContain("[redacted]");
      }
      expect(attrs.plain).toBe(held);
    } finally { remove(); }
  });

  describe.each(["name", "attribute key", "attribute value"] as const)("structural JSON in %s", (location) => {
    it.each(["object value", "array value", "object key"] as const)(
      "masks Unicode-escaped known values and secret shapes in a decoded %s without sensitive fields", async (placement) => {
        const held = ["opaque", "fixture", "value"].join("-");
        const shaped = ["hf", "abcdefghijklmnopqrstuvwx"].join("_");
        const remove = registerKnownSecretValuesSource(() => [held]);
        try {
          for (const secret of [held, shaped]) {
            const escaped = `\\u${secret.charCodeAt(0).toString(16).padStart(4, "0")}${secret.slice(1)}`;
            const json = placement === "object key" ? `{"${escaped}":"kept"}`
              : placement === "array value" ? `["${escaped}"]` : `{"label":"${escaped}"}`;
            const expected = placement === "object key" ? '{"[redacted]":"kept"}'
              : placement === "array value" ? '["[redacted]"]' : '{"label":"[redacted]"}';
            await assertCustomSpanJson(location, json, expected, [secret, escaped]);
          }
        } finally { remove(); }
      }
    );

    it("withholds sensitive JSON arrays and their whole subtree like native attributes", async () => {
      const password = "correct horse battery staple";
      for (const value of [[password], [{ nested: [password] }]]) {
        const native = { passwords: value };
        await assertRecordedCustomSpan("native-array", native,
          { name: "native-array", attributes: { passwords: "[redacted]" } }, [password]);
        await assertCustomSpanJson(location, JSON.stringify(native), '{"passwords":"[redacted]"}', [password], true);
      }
    });

    it("withholds credential-bearing JSON header fields case-insensitively", async () => {
      const credential = "client-session-42";
      for (const header of credentialHeaders) {
        const json = JSON.stringify({ headers: { [header]: `Bearer ${credential}`, "content-type": "application/json" } });
        const expected = JSON.stringify({ headers: { [header]: "[redacted]", "content-type": "application/json" } });
        await assertCustomSpanJson(location, json, expected, [credential], header === "x-API-kEy" || header === "X-Auth-Token");
      }
    });

    it("preserves separate benign URL and email fields without masking across JSON delimiters", async () => {
      const json = '{"url":"https://service.invalid","owner":"alice@example.invalid"}';
      await assertCustomSpanJson(location, json, json, ["[redacted]"]);
    });

    it.each(["string leaf", "object key", "JSON string literal"] as const)(
      "masks credential headers in JSON encoded inside a decoded %s", async (placement) => {
        const credential = "client-session-42";
        const inner = JSON.stringify({ headers: { Authorization: `Bearer ${credential}` } });
        const safe = JSON.stringify({ headers: { Authorization: "[redacted]" } });
        const envelope = (value: string) => JSON.stringify(placement === "string leaf" ? { body: value }
          : placement === "object key" ? { [value]: "kept" } : value);
        await assertCustomSpanJson(location, envelope(inner), envelope(safe), [credential]);
      }
    );

    it.each(["string leaf", "object key", "JSON string literal"] as const)(
      "preserves benign URL and email fields in JSON encoded inside a decoded %s", async (placement) => {
        const inner = JSON.stringify({ url: "https://service.invalid", owner: "alice@example.invalid" });
        const json = JSON.stringify(placement === "string leaf" ? { body: inner }
          : placement === "object key" ? { [inner]: "kept" } : inner);
        await assertCustomSpanJson(location, json, json, ["[redacted]"]);
      }
    );

    describe.each(["top level", "string leaf", "array element", "object key", "JSON string literal"] as const)(
      "encoded text in %s", (placement) => {
        const envelope = (value: string): string => placement === "top level" ? value
          : JSON.stringify(placement === "string leaf" ? { body: value }
            : placement === "array element" ? [value] : placement === "object key" ? { [value]: "kept" } : value);

        it("withholds the whole text when any JSON-looking layer is malformed", async () => {
          const credential = "client-session-42";
          const truncated = `{"Authorization":"Bearer ${credential}"`;
          for (const inner of [truncated, `[${truncated}`, "[".repeat(8), '"unterminated']) {
            await assertCustomSpanJson(location, envelope(inner), "[redacted]", [credential]);
          }
        });

        it("structurally masks URL-encoded JSON objects and arrays in either hex case", async () => {
          const credential = "client-session-42";
          for (const document of [{ Authorization: `Bearer ${credential}` }, [{ Authorization: `Bearer ${credential}` }]]) {
            const safe = JSON.stringify(Array.isArray(document) ? [{ Authorization: "[redacted]" }] : { Authorization: "[redacted]" });
            const encoded = encodeURIComponent(JSON.stringify(document));
            for (const inner of [encoded, encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())]) {
              await assertCustomSpanJson(location, envelope(inner), envelope(safe), [credential, inner]);
            }
          }
        });

        it("preserves benign URL-encoded JSON in decoded form", async () => {
          for (const json of ['{"a":"b"}', '["a","b"]']) {
            await assertCustomSpanJson(location, envelope(encodeURIComponent(json)), envelope(json), ["[redacted]"]);
          }
        });

        it("withholds the whole text for malformed percent encoding or decoded JSON", async () => {
          const credential = "client-session-42";
          const encoded = encodeURIComponent(JSON.stringify({ Authorization: `Bearer ${credential}` }));
          for (const inner of [`${encoded}%`, `${encoded}%GG`, `${encoded}%C3%28`, encoded.slice(0, -3)]) {
            await assertCustomSpanJson(location, envelope(inner), "[redacted]", [credential]);
          }
        });
      }
    );

    it.each([
      ["space", " "], ["tab", "\t"], ["newline", "\n"], ["carriage return", "\r"], ["mixed whitespace", " \t\n\r "]
    ] as const)("structurally masks URL-encoded JSON after leading %s", async (_label, whitespace) => {
      const credential = "client-session-42";
      for (const document of [{ Authorization: `Bearer ${credential}` }, [{ Authorization: `Bearer ${credential}` }]]) {
        const safe = JSON.stringify(Array.isArray(document) ? [{ Authorization: "[redacted]" }] : { Authorization: "[redacted]" });
        const encoded = encodeURIComponent(whitespace + JSON.stringify(document));
        for (const input of [encoded, encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())]) {
          await assertCustomSpanJson(location, input, safe, [credential, input]);
        }
      }
      await assertCustomSpanJson(location, encodeURIComponent(`${whitespace}{"label":"kept"}`), '{"label":"kept"}', ["[redacted]"]);
    });

    it("withholds malformed URL-encoded JSON after leading encoded space", async () => {
      const credential = "client-session-42";
      const encoded = encodeURIComponent(` {"Authorization":"Bearer ${credential}"}`);
      for (const input of [encoded.slice(0, -3), `${encoded}%`, `${encoded}%GG`, `${encoded}%C3%28`]) {
        await assertCustomSpanJson(location, input, "[redacted]", [credential]);
      }
    });

    it("masks URL-encoded JSON when RegExp.prototype.test is replaced after import", async () => {
      const credential = "client-session-42";
      const encoded = encodeURIComponent(JSON.stringify({ Authorization: `Bearer ${credential}` }));
      const safe = '{"Authorization":"[redacted]"}';
      expect(encoded.length).toBeLessThanOrEqual(128);
      const attributes: JsonObject = { benign: "kept" }, expected: JsonObject = { benign: "kept" };
      if (location === "attribute key") { attributes[encoded] = "kept"; expected[safe] = "kept"; }
      if (location === "attribute value") { attributes.payload = encoded; expected.payload = safe; }
      const name = location === "name" ? encoded : "captured-uri";
      const safeName = location === "name" ? safe : "captured-uri";
      const directory = await mkdtemp(join(tmpdir(), "omega-custom-span-captured-uri-"));
      const filePath = join(directory, "trace.json");
      const sink = new InMemoryTraceSink(), file = new FileTraceSink(filePath);
      const trace = new CompositeTraceSink([sink, file]);
      const originalTest = RegExp.prototype.test;
      try {
        let fileEvents: TraceEvent[] = [], texts: string[] = [];
        let exports: ReturnType<typeof toOpenTelemetryGenAIExport>[] = [];
        let defaultExports: ReturnType<typeof toOpenTelemetryGenAIExport>[] = [];
        try {
          RegExp.prototype.test = () => false;
          await runWithActiveEmbeddingRecorder(trace, "trace_fixture", "run_fixture", () =>
            withCustomSpan(name, attributes, async () => undefined));
          fileEvents = await file.list();
          exports = [sink.events, fileEvents].map((events) => toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
          defaultExports = [sink.events, fileEvents].map((events) => toOpenTelemetryGenAIExport(events));
          texts = [JSON.stringify(sink.events), await readFile(filePath, "utf8"),
            ...[...exports, ...defaultExports].map((value) => JSON.stringify(value))];
        } finally { RegExp.prototype.test = originalTest; }
        // Restore before any assertions, including when recording/exporting throws.
        expect(customEvents(sink)).toHaveLength(1);
        expect(customEvents(sink)[0]!.data).toMatchObject({ name: safeName, attributes: expected });
        expect(fileEvents).toEqual(sink.events);
        for (const exported of exports) {
          expect(exported.spans).toHaveLength(1);
          expect(exported.spans[0]).toMatchObject({ name: safeName, attributes: expected });
        }
        for (const exported of defaultExports) {
          expect(exported.spans).toHaveLength(1);
          expect(exported.spans[0]!.name).toBe(safeName);
        }
        for (const text of texts) {
          expect(text).not.toContain(credential);
          expect(text).not.toContain(encoded);
        }
      } finally { await rm(directory, { recursive: true, force: true }); }
    });

    it.each(["standard padded", "standard unpadded", "URL-safe padded", "URL-safe unpadded"] as const)(
      "masks the %s base64 spelling of a registered known value", async (variant) => {
        const held = ["???>>>", "fixture", "value"].join("-");
        const standard = Buffer.from(held, "utf8").toString("base64");
        expect(standard).toContain("+");
        expect(standard).toContain("/");
        expect(standard).toMatch(/=+$/);
        let encoded = variant.startsWith("URL-safe") ? standard.replace(/\+/g, "-").replace(/\//g, "_") : standard;
        if (variant.endsWith("unpadded")) encoded = encoded.replace(/=+$/, "");
        const remove = registerKnownSecretValuesSource(() => [held]);
        try {
          await assertCustomSpanJson(location, encoded, "[redacted]", [held, encoded]);
          await assertCustomSpanJson(location, JSON.stringify({ body: encoded }), '{"body":"[redacted]"}', [held, encoded]);
        } finally { remove(); }
      }
    );

    it("does not decode arbitrary benign base64 documents", async () => {
      const encoded = Buffer.from('{"a":"b"}', "utf8").toString("base64");
      await assertCustomSpanJson(location, encoded, encoded, ["[redacted]"]);
    });

    it("withholds 20-layer JSON strings and shares the decode-work budget across siblings", async () => {
      const tail = "nested-layer-tail";
      let deep = tail;
      for (let layer = 0; layer < 20; layer += 1) deep = JSON.stringify(deep);
      const attributes: JsonObject = { benign: "kept" }, expected: JsonObject = { benign: "kept" };
      // Oversized native keys remain omitted; names and values use the existing placeholder.
      if (location === "attribute key") attributes[deep] = "kept";
      if (location === "attribute value") { attributes.payload = deep; expected.payload = "[redacted]"; }
      await assertRecordedCustomSpan(location === "name" ? deep : "decode-budget", attributes,
        { name: location === "name" ? "[redacted]" : "decode-budget", attributes: expected }, [tail]);
      // Each document is shallow and short, but decoding/validation must share one work budget.
      const siblings = JSON.stringify(Array.from({ length: 24 }, () => "{}"));
      await assertCustomSpanJson(location, siblings, "[redacted]", []);
    }, 5_000);
  });

  it("charges URL decoding to the shared work budget and never truncates decoded JSON", async () => {
    const siblings = JSON.stringify(Array.from({ length: 16 }, () => encodeURIComponent("{}")));
    const longName = encodeURIComponent(JSON.stringify({ label: "x".repeat(130) }));
    const longValue = encodeURIComponent(JSON.stringify({ label: "x".repeat(1024) }));
    await assertRecordedCustomSpan(longName, { siblings, payload: longValue, benign: encodeURIComponent('{"a":"b"}') },
      { name: "[redacted]", attributes: { siblings: "[redacted]", payload: "[redacted]", benign: '{"a":"b"}' } }, []);
  });

  it("shares structural depth across JSON decoding layers in leaves and keys", async () => {
    const inner = `${"[".repeat(40)}0${"]".repeat(40)}`;
    for (const envelope of [JSON.stringify({ body: inner }), JSON.stringify({ [inner]: "kept" })]) {
      const payload = `${"[".repeat(40)}${envelope}${"]".repeat(40)}`;
      await assertRecordedCustomSpan("depth-budget", { payload },
        { name: "depth-budget", attributes: { payload: "[redacted]" } }, []);
    }
  });

  it("shares processed bytes across JSON decoding layers without rejecting small quoted JSON", async () => {
    let padded = `${" ".repeat(14_000)}${JSON.stringify({ label: "kept" })}`;
    let small = JSON.stringify({ label: "kept" });
    for (let layer = 0; layer < 4; layer += 1) { padded = JSON.stringify(padded); small = JSON.stringify(small); }
    expect(padded.length).toBeLessThan(16_384);
    expect(small.length).toBeLessThan(1024);
    await assertRecordedCustomSpan("byte-budget", { payload: padded, small },
      { name: "byte-budget", attributes: { payload: "[redacted]", small } }, []);
  });

  it("withholds credential-bearing native header fields case-insensitively across memory, file and OTel", async () => {
    const credential = "client-session-42";
    const headers: JsonObject = { "content-type": "application/json" }, expected: JsonObject = { "content-type": "application/json" };
    for (const header of credentialHeaders) { headers[header] = `Bearer ${credential}`; expected[header] = "[redacted]"; }
    await assertRecordedCustomSpan("native-headers", { headers },
      { name: "native-headers", attributes: { headers: expected } }, [credential]);
  });

  it.each(["name", "attribute key", "attribute value"] as const)(
    "redacts JSON secret fields before free-text masking in %s across memory, file and OTel", async (location) => {
      const password = "correct horse battery staple";
      const json = JSON.stringify({ password, header: "Authorization: Bearer example" });
      expect(json.length).toBeLessThanOrEqual(128); // Do not pass by omitting an oversized attribute key.
      const directory = await mkdtemp(join(tmpdir(), "omega-custom-span-order-"));
      const filePath = join(directory, "trace.json");
      const sink = new InMemoryTraceSink(), file = new FileTraceSink(filePath);
      const trace = new CompositeTraceSink([sink, file]);
      const attributes: JsonObject = { benign: "kept" };
      if (location === "attribute key") attributes[json] = "kept";
      if (location === "attribute value") attributes.payload = json;
      try {
        await runWithActiveEmbeddingRecorder(trace, "trace_fixture", "run_fixture", () =>
          withCustomSpan(location === "name" ? json : "json-order", attributes, async () => undefined));
        expect(customEvents(sink)).toHaveLength(1);
        const fileEvents = await file.list();
        expect(fileEvents).toEqual(sink.events);
        const exports = [sink.events, fileEvents].map((events) => toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
        for (const exported of exports) {
          expect(exported.spans).toHaveLength(1);
          expect(exported.spans[0]!.attributes.benign).toBe("kept");
        }
        for (const text of [JSON.stringify(sink.events), await readFile(filePath, "utf8"), ...exports.map((value) => JSON.stringify(value))]) {
          expect(text).not.toContain(password);
          expect(text).not.toContain("example");
          expect(text).toContain("[redacted]");
        }
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
  );

  it.each(["free-text shape", "known numeric value"] as const)(
    "keeps JSON-looking names, keys and values safe after %s masking", async (kind) => {
      const held = ["12345678", "90123456"].join("");
      const json = kind === "free-text shape" ? JSON.stringify({ label: "Authorization: Bearer example" })
        : JSON.stringify({ count: Number(held), label: "kept" });
      expect(json.length).toBeLessThanOrEqual(128);
      const remove = registerKnownSecretValuesSource(() => [held]);
      const directory = await mkdtemp(join(tmpdir(), "omega-custom-span-invalid-json-"));
      const filePath = join(directory, "trace.json");
      const sink = new InMemoryTraceSink(), file = new FileTraceSink(filePath);
      const trace = new CompositeTraceSink([sink, file]);
      try {
        await runWithActiveEmbeddingRecorder(trace, "trace_fixture", "run_fixture", () =>
          withCustomSpan(json, { [json]: "kept", payload: json, benign: '{"label":"safe"}' }, async () => undefined));
        expect(customEvents(sink)).toHaveLength(1);
        const fileEvents = await file.list();
        expect(fileEvents).toEqual(sink.events);
        // Leaf masking no longer consumes serialized quotes; only the masked numeric JSON is invalid.
        const safe = kind === "free-text shape" ? '{"label":"Authorization: Bearer [redacted]"}' : "[redacted]";
        const expected = { [safe]: "kept", payload: safe, benign: '{"label":"safe"}' };
        expect(customEvents(sink)[0]!.data).toMatchObject({ name: safe, attributes: expected });
        const exports = [sink.events, fileEvents].map((events) => toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
        for (const exported of exports) {
          expect(exported.spans).toHaveLength(1);
          expect(exported.spans[0]).toMatchObject({ name: safe, attributes: expected });
        }
        for (const text of [JSON.stringify(sink.events), await readFile(filePath, "utf8"), ...exports.map((value) => JSON.stringify(value))]) {
          expect(text).not.toContain(held);
          if (kind === "known numeric value") expect(text).not.toContain("Authorization");
          expect(text).not.toContain("example");
        }
      } finally { remove(); await rm(directory, { recursive: true, force: true }); }
    }
  );

  it("masks Unicode-escaped credentials in JSON-looking names and keys before memory, file and OTel recording", async () => {
    const held = ["opaque", "fixture", "credential", "value"].join("-");
    const escaped = held.replace("o", "\\u006f");
    const shaped = ["hf", "abcdefghijklmnopqrstuvwx"].join("_");
    const shapedEscape = shaped.replace("h", "\\u0068");
    const remove = registerKnownSecretValuesSource(() => [held]);
    const directory = await mkdtemp(join(tmpdir(), "omega-custom-span-json-"));
    const filePath = join(directory, "trace.json");
    const sink = new InMemoryTraceSink(), file = new FileTraceSink(filePath);
    const trace = new CompositeTraceSink([sink, file]);
    try {
      await runWithActiveEmbeddingRecorder(trace, "trace_fixture", "run_fixture", async () => {
        for (const value of [escaped, shapedEscape]) {
          const json = `{"password":"hide me","label":"${value}"}`;
          expect(json.length).toBeLessThanOrEqual(128); // Exercise the key, not the oversized-key omission.
          await withCustomSpan(json, { [json]: "kept", payload: json, benign: '{"label":"safe"}' }, async () => undefined);
        }
        // Normalization must be masked before truncation can leave just a credential prefix.
        await withCustomSpan(`{"password":"hide me","padding":"${"x".repeat(65)}","label":"${escaped}"}`, async () => undefined);
      });
      expect(customEvents(sink)).toHaveLength(3);
      const fileEvents = await file.list();
      expect(fileEvents).toEqual(sink.events);
      const bytes = [JSON.stringify(sink.events), await readFile(filePath, "utf8"),
        JSON.stringify(toOpenTelemetryGenAIExport(sink.events, { eventDataAllowlist: "all" })),
        JSON.stringify(toOpenTelemetryGenAIExport(fileEvents, { eventDataAllowlist: "all" }))];
      for (const text of bytes) {
        for (const secret of [held, escaped, shaped, shapedEscape, held.slice(0, 12), "hide me"]) {
          expect(text).not.toContain(secret);
          expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
        }
        expect(text).toContain("[redacted]");
      }
      for (const event of customEvents(sink).slice(0, 2)) {
        const attributes = event.data.attributes as JsonObject;
        expect(attributes[String(event.data.name)]).toBe("[redacted]");
        expect(attributes.benign).toBe('{"label":"safe"}');
        expect(String(event.data.name).length).toBeLessThanOrEqual(128);
        for (const key of Object.keys(attributes)) expect(key.length).toBeLessThanOrEqual(128);
      }
    } finally { remove(); await rm(directory, { recursive: true, force: true }); }
  });

  it("withholds over-deep JSON strings before memory, file and OTel recording", async () => {
    const password = "correct horse battery staple";
    const deep = `{"password":"${password}","tail":${"[".repeat(7000)}0${"]".repeat(7000)}}`;
    expect(deep.length).toBeGreaterThan(14_000);
    expect(deep.length).toBeLessThan(16_384);
    const directory = await mkdtemp(join(tmpdir(), "omega-custom-span-depth-"));
    const filePath = join(directory, "trace.json");
    const sink = new InMemoryTraceSink(), file = new FileTraceSink(filePath);
    const trace = new CompositeTraceSink([sink, file]);
    // Keep this control benign: leading unmatched brackets now deliberately withhold the whole JSON text.
    const brackets = `literal brackets: ${"[".repeat(100)}`;
    const shallow = JSON.stringify({ password, label: "kept", brackets });
    try {
      await runWithActiveEmbeddingRecorder(trace, "trace_fixture", "run_fixture", () =>
        withCustomSpan("deep-json", { payload: deep, shallow }, async () => undefined));
      expect(customEvents(sink)).toHaveLength(1);
      const fileEvents = await file.list();
      expect(fileEvents).toEqual(sink.events);
      for (const text of [JSON.stringify(sink.events), await readFile(filePath, "utf8"),
        JSON.stringify(toOpenTelemetryGenAIExport(sink.events, { eventDataAllowlist: "all" })),
        JSON.stringify(toOpenTelemetryGenAIExport(fileEvents, { eventDataAllowlist: "all" }))]) {
        expect(text).not.toContain(password);
        expect(text).toContain("[redacted]");
      }
      const attributes = customEvents(sink)[0]!.data.attributes as JsonObject;
      expect(attributes.payload).toBe("[redacted]");
      expect(JSON.parse(String(attributes.shallow))).toEqual({ password: "[redacted]", label: "kept", brackets });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("bounds attributes and ignores inherited fields, cycles, non-finite values and serialization hooks", async () => {
    const sink = new InMemoryTraceSink();
    let serialized = false;
    const attributes: Record<string, unknown> = Object.assign(Object.create({ inherited: "not-an-attribute" }), {
      finite: 3, invalid: Infinity, bigint: 1n, text: "x".repeat(20_000),
      toJSON: () => { serialized = true; throw new Error("must not run"); }
    });
    attributes.loop = attributes;
    attributes.many = Array.from({ length: 500 }, () => "a".repeat(2_000));
    await scoped(sink, () => withCustomSpan("bounded", attributes as JsonObject, async () => undefined));
    const [event] = customEvents(sink);
    expect(event).toBeDefined();
    const text = JSON.stringify(event!.data.attributes);
    expect(text.length).toBeLessThanOrEqual(16_384);
    expect(text).not.toContain("not-an-attribute");
    expect(text).not.toContain("toJSON");
    expect(serialized).toBe(false);
  });

  it("maps the one custom event kind to timed OTel spans and respects the export allowlist", async () => {
    const sink = new InMemoryTraceSink();
    await scoped(sink, () => withCustomSpan("mapped", { visible: 7, privatePayload: "not-allowlisted" }, async () => undefined));
    const event = customEvents(sink)[0]!;
    expect(event).toBeDefined();
    const [span] = toOpenTelemetryGenAISpans(sink.events);
    expect(span).toMatchObject({ name: "mapped", startTime: event.data.startTime, endTime: event.data.endTime,
      parentSpanId: event.data.parentSpanId, status: { code: "OK" }, attributes: { visible: 7, "omega.event.kind": "span.custom" } });
    const filtered = toOpenTelemetryGenAIExport(sink.events, { eventDataAllowlist: new Set(["visible"]) });
    expect(filtered.spans[0]!.attributes.visible).toBe(7);
    expect(JSON.stringify(filtered)).not.toContain("not-allowlisted");
    expect(toOpenTelemetryGenAIExport(sink.events).spans[0]!.attributes.privatePayload).toBeUndefined();
  });

  it("keeps custom parent IDs when an inbound trace is exported before the parent completes", async () => {
    const sink = new InMemoryTraceSink();
    let partial: ReturnType<typeof toOpenTelemetryGenAISpans> = [];
    await scoped(sink, async () => {
      sink.record(traceEvent("trace_fixture", "run_fixture", "run.started", { agentId: "fixture",
        traceParent: { traceId: "1".repeat(32), spanId: "2".repeat(16), sampled: true } }));
      await withCustomSpan("outer", async () => {
        await withCustomSpan("inner", async () => undefined);
        partial = toOpenTelemetryGenAISpans(sink.events);
      });
    });
    const inner = partial.find((span) => span.name === "inner")!;
    expect(inner).toBeDefined();
    expect(inner.parentSpanId).toBe(toOpenTelemetryGenAISpans(sink.events).find((span) => span.name === "outer")!.spanId);
  });

  it("never lets a throwing custom-span sink replace the callback result or exception", async () => {
    const failure = new Error("original callback failure");
    const sink = { record: async () => { throw new Error("private sink detail"); } };
    await runWithActiveEmbeddingRecorder(sink, "trace_failure", "run_failure", async () => {
      await expect(withCustomSpan("ok", async () => 42)).resolves.toBe(42);
      await expect(withCustomSpan("failed", async () => { throw failure; })).rejects.toBe(failure);
    });
  });

  it("uses the run root outside a tool, and executes without recording outside an active run", async () => {
    const sink = new InMemoryTraceSink();
    await scoped(sink, async () => {
      sink.record(traceEvent("trace_fixture", "run_fixture", "run.started", { agentId: "fixture" }));
      await expect(withCustomSpan("run-child", () => 42)).resolves.toBe(42);
    });
    const spans = toOpenTelemetryGenAISpans(sink.events);
    expect(spans.find((span) => span.name === "run-child")!.parentSpanId).toBe(spans[0]!.spanId);
    await expect(withCustomSpan("outside", async () => "untraced")).resolves.toBe("untraced");
    expect(customEvents(sink)).toHaveLength(1);
    const failure = new Error("outside failure");
    await expect(withCustomSpan("outside-failure", () => { throw failure; })).rejects.toBe(failure);
  });

  it("does not retain a closed tool or custom scope in detached asynchronous work", async () => {
    const sink = new InMemoryTraceSink();
    const gate = deferred();
    let detached!: Promise<void>;
    await scoped(sink, async () => {
      const tool = traceEvent("trace_fixture", "run_fixture", "tool.started", { name: "work" });
      await runWithActiveTraceHeaders(toolTraceHeaders(tool.traceId, tool, undefined), () => withCustomSpan("parent", async () => {
        detached = (async () => { await gate.promise; await withCustomSpan("late", async () => undefined); })();
      }));
      gate.resolve(); await detached;
    });
    expect(customEvents(sink).map((event) => event.data.name)).toEqual(["parent"]);
    expect(activeTraceHeaders()).toEqual({});
  });

  it("keeps an independent workflow tool's outbound traceparent after its launching agent tool closes", async () => {
    const entered = deferred(), release = deferred();
    const sent: Headers[] = [];
    const request = importOpenApiTools({
      openapi: "3.0.0", info: { title: "Fixture", version: "1" }, servers: [{ url: "http://workflow.invalid" }],
      paths: { "/probe": { get: { operationId: "request", responses: { "200": { description: "ok" } } } } }
    }, { fetch: async (_url, init) => {
      sent.push(new Headers(init?.headers));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    } })[0]!;
    const probe: ToolDefinition = { name: "probe", description: "Make a delayed fixture request.",
      inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true, approval: { mode: "never" } },
      execute: async (_input, context) => {
        entered.resolve();
        await release.promise;
        return request.execute({}, context);
      } };
    const workflow: AgentWorkflow = { id: "independent", name: "Independent workflow", entryNodeIds: ["probe"],
      outputNodeId: "probe", nodes: [{ id: "probe", kind: "tool", config: { tool: "probe" } }], edges: [] };
    const sink = new InMemoryTraceSink();
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({
      tools: new ToolRegistry().register(probe), trace: sink, autoTracing: false
    }) });
    let background: ReturnType<AgentWorkflowRunner["run"]> | undefined;
    let detached: Promise<void> | undefined;
    try {
      const launched = await runTool(async () => {
        background = runner.run(workflow, { input: {} });
        await Promise.race([entered.promise, background.then(() => { throw new Error("Workflow ended before entering its tool."); })]);
        detached = (async () => {
          await release.promise;
          await withCustomSpan("late-launcher-child", async () => undefined);
        })();
      });
      expect(launched.output.content).toBe("done");
      expect(launched.sink.events.some((event) => event.kind === "tool.finished")).toBe(true);
      expect(sink.events.some((event) => event.kind === "tool.finished")).toBe(false);
      expect(sent).toHaveLength(0);
      release.resolve();
      expect((await background!).status).toBe("succeeded");
      await detached;
      const started = sink.events.find((event) => event.kind === "tool.started")!;
      expect(started).toBeDefined();
      expect(started.traceId).not.toBe(launched.output.traceId);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.get("traceparent")).toBe(toolTraceHeaders(started.traceId, started, undefined).traceparent);
      // An explicitly independent tool lives on; detached custom work still cannot revive the closed launcher.
      expect(customEvents(launched.sink)).toEqual([]);
      expect(customEvents(sink)).toEqual([]);
      expect(activeTraceHeaders()).toEqual({});
    } finally {
      release.resolve();
      await background?.catch(() => undefined);
      await detached;
    }
  });

  it("keeps trace output byte-identical when no custom spans are opened", async () => {
    const events: TraceEvent[] = [
      { id: "start", traceId: "trace_fixture", runId: "run_fixture", kind: "run.started", timestamp: "2026-01-01T00:00:00.000Z", data: { agentId: "fixture" } },
      { id: "finish", traceId: "trace_fixture", runId: "run_fixture", kind: "run.finished", timestamp: "2026-01-01T00:00:01.000Z", data: {} }
    ];
    const sink = new InMemoryTraceSink();
    const before = JSON.stringify(events);
    const exportBefore = JSON.stringify(toOpenTelemetryGenAIExport(events));
    await scoped(sink, async () => { for (const event of events) await sink.record(event); });
    expect(JSON.stringify(sink.events)).toBe(before);
    expect(JSON.stringify(toOpenTelemetryGenAIExport(sink.events))).toBe(exportBefore);
  });
});
