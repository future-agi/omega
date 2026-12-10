import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDefaultTraceEgress, resolveDefaultTraceSinkDetail } from "./default-trace-sink.js";
import { resolveOtelEgressFromEnv, type OtelEgressOptions, type OtlpTraceExportRequest } from "./otel-egress.js";
import type { OtlpAnyValue, OtlpKeyValue, OtlpSpan } from "./otel-export.js";
import type { TraceEvent } from "./types.js";

// Keep the module lookup inside each encoder test so the unimplemented base can still run
// the transport controls, rather than losing the entire suite during module collection.
async function encode(request: OtlpTraceExportRequest): Promise<Uint8Array> {
  const modulePath = "./otel-protobuf.js";
  const module = await import(/* @vite-ignore */ modulePath) as {
    encodeOtlpProtobuf: (request: OtlpTraceExportRequest) => Uint8Array;
  };
  return module.encodeOtlpProtobuf(request);
}

function envelope(span: Partial<OtlpSpan> = {}): OtlpTraceExportRequest {
  return { resourceSpans: [{
    resource: { attributes: [{ key: "r", value: { stringValue: "v" } }] },
    scopeSpans: [{ scope: { name: "s", version: "v" }, spans: [{
      traceId: "000102030405060708090a0b0c0d0e0f", spanId: "1011121314151617",
      name: "x", kind: 1, startTimeUnixNano: "1", endTimeUnixNano: "2",
      attributes: [], status: { code: 1 }, ...span
    }] }]
  }] };
}

type Field = { wire: number; value: bigint | Uint8Array };
type Message = Map<number, Field[]>;

// Independent, test-only wire reader. No production field tables or encoding helpers are reused.
function decode(bytes: Uint8Array): Message {
  let offset = 0;
  const fields: Message = new Map();
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= bytes.length) throw new Error("truncated varint");
      const byte = bytes[offset++]!;
      value |= BigInt(byte & 127) << shift;
      if ((byte & 128) === 0) return value;
    }
    throw new Error("oversized varint");
  };
  while (offset < bytes.length) {
    const tag = Number(varint());
    const wire = tag & 7;
    let value: bigint | Uint8Array;
    if (wire === 0) value = varint();
    else {
      const size = wire === 1 ? 8 : wire === 5 ? 4 : wire === 2 ? Number(varint()) : -1;
      if (size < 0 || offset + size > bytes.length) throw new Error("invalid wire field");
      value = bytes.slice(offset, offset + size);
      offset += size;
    }
    const number = tag >>> 3;
    fields.set(number, [...(fields.get(number) ?? []), { wire, value }]);
  }
  return fields;
}

function raw(message: Message, field: number, wire = 2, index = 0): Uint8Array {
  const entry = message.get(field)?.[index];
  expect(entry?.wire).toBe(wire);
  if (!(entry?.value instanceof Uint8Array)) throw new Error(`missing bytes field ${field}`);
  return entry.value;
}
function integer(message: Message, field: number): bigint {
  const entry = message.get(field)?.[0];
  expect(entry?.wire).toBe(0);
  if (typeof entry?.value !== "bigint") throw new Error(`missing integer field ${field}`);
  return entry.value;
}
function text(message: Message, field: number): string {
  return new TextDecoder().decode(raw(message, field));
}
function hex(message: Message, field: number): string {
  return Buffer.from(raw(message, field)).toString("hex");
}
function fixed64(message: Message, field: number): string {
  const bytes = raw(message, field, 1);
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true).toString();
}
function children(message: Message, field: number): Message[] {
  return (message.get(field) ?? []).map((_, index) => decode(raw(message, field, 2, index)));
}
function anyValue(message: Message): OtlpAnyValue | { bytesValue: string } {
  if (message.has(1)) return { stringValue: text(message, 1) };
  if (message.has(2)) return { boolValue: integer(message, 2) !== 0n };
  if (message.has(3)) return { intValue: BigInt.asIntN(64, integer(message, 3)).toString() };
  if (message.has(4)) {
    const bytes = raw(message, 4, 1);
    return { doubleValue: new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true) };
  }
  if (message.has(5)) return { arrayValue: { values: children(decode(raw(message, 5)), 1).map(anyValue) as OtlpAnyValue[] } };
  if (message.has(6)) return { kvlistValue: { values: attributes(decode(raw(message, 6)), 1) } };
  if (message.has(7)) return { bytesValue: Buffer.from(raw(message, 7)).toString("base64") };
  throw new Error("missing AnyValue variant");
}
function attributes(message: Message, field: number): OtlpKeyValue[] {
  return children(message, field).map((pair) => ({ key: text(pair, 1), value: anyValue(decode(raw(pair, 2))) as OtlpAnyValue }));
}
function spanValue(span: Message): object {
  const status = decode(raw(span, 15));
  return {
    traceId: hex(span, 1), spanId: hex(span, 2),
    ...(span.has(3) ? { traceState: text(span, 3) } : {}),
    ...(span.has(4) ? { parentSpanId: hex(span, 4) } : {}),
    name: text(span, 5), kind: Number(integer(span, 6)),
    startTimeUnixNano: fixed64(span, 7), endTimeUnixNano: fixed64(span, 8),
    attributes: attributes(span, 9),
    ...(span.has(11) ? { events: children(span, 11).map((event) => ({
      timeUnixNano: fixed64(event, 1), name: text(event, 2), attributes: attributes(event, 3)
    })) } : {}),
    ...(span.has(13) ? { links: children(span, 13).map((link) => ({
      traceId: hex(link, 1), spanId: hex(link, 2),
      ...(link.has(3) ? { traceState: text(link, 3) } : {}), attributes: attributes(link, 4)
    })) } : {}),
    status: { ...(status.has(2) ? { message: text(status, 2) } : {}), code: Number(integer(status, 3)) }
  };
}
function decodeEnvelope(bytes: Uint8Array): object {
  return { resourceSpans: children(decode(bytes), 1).map((resource) => ({
    resource: { attributes: attributes(decode(raw(resource, 1)), 1) },
    scopeSpans: children(resource, 2).map((scope) => {
      const instrumentation = decode(raw(scope, 1));
      return {
        scope: { name: text(instrumentation, 1), version: text(instrumentation, 2) },
        spans: children(scope, 2).map(spanValue)
      };
    })
  })) };
}
function firstSpan(bytes: Uint8Array): Message {
  return children(children(children(decode(bytes), 1)[0]!, 2)[0]!, 2)[0]!;
}

const traceEvents: TraceEvent[] = [
  { id: "run-start", traceId: "00112233445566778899aabbccddeeff", runId: "run-1", kind: "run.started", timestamp: "2026-01-01T00:00:00.000Z", data: { agentId: "a" } },
  { id: "tool-start", traceId: "00112233445566778899aabbccddeeff", runId: "run-1", kind: "tool.started", timestamp: "2026-01-01T00:00:00.001Z", data: { name: "lookup", callId: "call-1", safe: "visible", private: "omit" } },
  { id: "tool-end", traceId: "00112233445566778899aabbccddeeff", runId: "run-1", kind: "tool.finished", timestamp: "2026-01-01T00:00:00.002Z", data: { name: "lookup", callId: "call-1", ok: true, safe: "visible", private: "omit" } },
  { id: "run-end", traceId: "00112233445566778899aabbccddeeff", runId: "run-1", kind: "run.finished", timestamp: "2026-01-01T00:00:00.003Z", data: {} }
];

async function send(env: Record<string, string | undefined> = {}, options: Partial<OtelEgressOptions> = {}, failFirst = false) {
  const posts: { url: string; init: RequestInit }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    posts.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: failFirst && posts.length === 1 ? 503 : 200 });
  };
  const sink = resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318", ...env }, {
    fetch, flushOnExit: false, flushIntervalMs: 1_000_000, attributeAllowlist: new Set(["safe"]), ...options
  });
  expect(sink).toBeDefined();
  try {
    for (const event of traceEvents) sink!.record(event);
    await sink!.flush();
    return { posts, stats: sink!.stats() };
  } finally {
    sink?.close();
  }
}
async function bodyBytes(post: { init: RequestInit }): Promise<Uint8Array> {
  return new Uint8Array(await new Response(post.init.body).arrayBuffer());
}
function contentType(post: { init: RequestInit }): string | null {
  return new Headers(post.init.headers).get("content-type");
}

afterEach(() => vi.restoreAllMocks());

describe("OTLP protobuf encoder", () => {
  it("matches a hand-checked ExportTraceServiceRequest byte sequence", async () => {
    const expected = Uint8Array.from([
      0x0a, 0x4f, // ExportTraceServiceRequest.resource_spans (1), 79-byte ResourceSpans
      0x0a, 0x0a, // ResourceSpans.resource (1), 10-byte Resource
      0x0a, 0x08, // Resource.attributes (1), 8-byte KeyValue
      0x0a, 0x01, 0x72, // KeyValue.key (1): "r"
      0x12, 0x03, 0x0a, 0x01, 0x76, // KeyValue.value (2), AnyValue.string_value (1): "v"
      0x12, 0x41, // ResourceSpans.scope_spans (2), 65-byte ScopeSpans
      0x0a, 0x06, // ScopeSpans.scope (1), 6-byte InstrumentationScope
      0x0a, 0x01, 0x73, // InstrumentationScope.name (1): "s"
      0x12, 0x01, 0x76, // InstrumentationScope.version (2): "v"
      0x12, 0x37, // ScopeSpans.spans (2), 55-byte Span
      0x0a, 0x10, // Span.trace_id (1): 16 raw bytes, not UTF-8 hex
      0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
      0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
      0x12, 0x08, // Span.span_id (2): 8 raw bytes
      0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
      0x2a, 0x01, 0x78, // Span.name (5): "x"
      0x30, 0x01, // Span.kind (6): INTERNAL, varint 1
      0x39, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // Span.start_time_unix_nano (7), fixed64 LE 1
      0x41, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // Span.end_time_unix_nano (8), fixed64 LE 2
      0x7a, 0x02, 0x18, 0x01 // Span.status (15), Status.code (3): OK
    ]);
    expect(await encode(envelope())).toEqual(expected);
  });

  it("preserves byte ids, fixed64 nanoseconds, events, links, tracestate and error status", async () => {
    const linkedSpan = {
      ...envelope().resourceSpans[0]!.scopeSpans[0]!.spans[0]!,
      parentSpanId: "2021222324252627", traceState: "vendor=value", kind: 3 as const,
      startTimeUnixNano: "9007199254740993", endTimeUnixNano: "18446744073709551615",
      events: [{ name: "tick", timeUnixNano: "9007199254740995", attributes: [{ key: "ok", value: { boolValue: false } }] }],
      links: [{ traceId: "ffeeddccbbaa99887766554433221100", spanId: "ffeeddccbbaa9988", traceState: "vendor=link", attributes: [{ key: "count", value: { intValue: "-1" } }] }],
      status: { code: 2 as const, message: "failure" }
    };
    const request = envelope(linkedSpan);
    const bytes = await encode(request);
    expect(decodeEnvelope(bytes)).toEqual(request);
    const span = firstSpan(bytes);
    expect(raw(span, 1)).toHaveLength(16);
    expect(raw(span, 2)).toHaveLength(8);
    expect(raw(span, 4)).toEqual(Uint8Array.from([0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27]));
    expect(raw(span, 7, 1)).toEqual(Uint8Array.from([1, 0, 0, 0, 0, 0, 0x20, 0]));
    expect(raw(span, 8, 1)).toEqual(Uint8Array.from([255, 255, 255, 255, 255, 255, 255, 255]));
  });

  it("round-trips every emitted AnyValue type including zeroes, signed int64 and nested values", async () => {
    const values: OtlpAnyValue[] = [
      { stringValue: "é".repeat(80) }, { stringValue: "" },
      { boolValue: false }, { boolValue: true }, { intValue: "0" }, { intValue: "-1" },
      { intValue: "-9223372036854775808" }, { intValue: "9223372036854775807" },
      { doubleValue: 1.5 }, { doubleValue: -0 }, { arrayValue: { values: [] } },
      { arrayValue: { values: [{ boolValue: false }, { kvlistValue: { values: [{ key: "nested", value: { intValue: "-2" } }] } }] } },
      { kvlistValue: { values: [] } }, { kvlistValue: { values: [{ key: "k", value: { stringValue: "v" } }] } }
    ];
    const pairs = values.map((value, index) => ({ key: `a${index}`, value }));
    const span = firstSpan(await encode(envelope({ attributes: pairs })));
    expect(attributes(span, 9)).toEqual(pairs);
    const negative = decode(raw(children(span, 9)[5]!, 2));
    expect(integer(negative, 3)).toBe(18446744073709551615n); // int64, not zig-zag sint64
  });

  it("encodes bytes AnyValue from its OTLP JSON base64 representation", async () => {
    // The upstream mapper does not currently emit bytesValue, but OTLP defines this seventh variant.
    const request = envelope({ attributes: [{ key: "binary", value: { bytesValue: "AP+A" } }] } as unknown as Partial<OtlpSpan>);
    expect(decodeEnvelope(await encode(request))).toEqual(request);
  });

  it("preserves repeated resources, scopes and spans and an empty request", async () => {
    const resource = envelope().resourceSpans[0]!;
    const scope = resource.scopeSpans[0]!;
    const request = { resourceSpans: [
      { ...resource, scopeSpans: [{ ...scope, spans: [...scope.spans, ...scope.spans] }, scope] }, resource
    ] };
    expect(decodeEnvelope(await encode(request))).toEqual(request);
    expect(await encode({ resourceSpans: [] })).toEqual(new Uint8Array());
  });
});

describe("OTLP HTTP trace protocol selection", () => {
  it("sends application/x-protobuf with the same filtered envelope as JSON", async () => {
    const json = await send();
    const protobuf = await send({ OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf" });
    expect(protobuf.posts).toHaveLength(1);
    expect(contentType(protobuf.posts[0]!)).toBe("application/x-protobuf");
    expect(typeof protobuf.posts[0]!.init.body).not.toBe("string");
    expect(protobuf.posts[0]!.init.method).toBe("POST");
    expect(protobuf.posts[0]!.url).toBe("http://collector:4318/v1/traces");
    expect(decodeEnvelope(await bodyBytes(protobuf.posts[0]!))).toEqual(JSON.parse(String(json.posts[0]!.init.body)));
    expect(protobuf.stats).toEqual(json.stats);
    expect(protobuf.stats.attributesDropped).toBeGreaterThan(0);
  });

  it("keeps http/json and unset requests byte-for-byte identical", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unset = await send();
    const explicit = await send({ OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" });
    expect(explicit.posts).toHaveLength(1);
    expect(contentType(explicit.posts[0]!)).toBe("application/json");
    expect(typeof explicit.posts[0]!.init.body).toBe("string");
    expect(explicit.posts[0]!.init.body).toBe(unset.posts[0]!.init.body);
    expect(warn).not.toHaveBeenCalled();
  });

  it("lets traces-specific protobuf beat an unsupported common protocol without warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { posts } = await send({ OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf", OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" });
    expect(contentType(posts[0]!)).toBe("application/x-protobuf");
    expect(warn).not.toHaveBeenCalled();
  });

  it("lets traces-specific JSON beat common protobuf", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { posts } = await send({ OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf" });
    expect(contentType(posts[0]!)).toBe("application/json");
    expect(typeof posts[0]!.init.body).toBe("string");
    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back from common grpc with one variable-only warning across multiple posts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { posts } = await send({ OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" }, { batchSize: 1 });
    expect(posts.length).toBeGreaterThan(1);
    for (const post of posts) expect(contentType(post)).toBe("application/json");
    expect(warn).toHaveBeenCalledTimes(1);
    const warning = warn.mock.calls.flat().join(" ");
    expect(warning).toContain("OTEL_EXPORTER_OTLP_PROTOCOL");
    expect(warning).not.toContain("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL");
    expect(warning).not.toContain("grpc");
  });

  it("falls back from an unsupported traces protocol without revealing its value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const value = "unsupported-private-fixture";
    const { posts } = await send({ OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: value, OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf" });
    expect(contentType(posts[0]!)).toBe("application/json");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(" ")).toContain("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL");
    expect(warn.mock.calls.flat().join(" ")).not.toContain(value);
  });

  it("requires the exact http/protobuf spelling", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const value = " http/protobuf ";
    const { posts } = await send({ OTEL_EXPORTER_OTLP_PROTOCOL: value });
    expect(contentType(posts[0]!)).toBe("application/json");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(" ")).not.toContain(value);
  });

  it("retries identical protobuf bytes and keeps batching and headers", async () => {
    const { posts, stats } = await send({ OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf" }, {
      batchSize: 1, headers: { "x-tenant": "fixture", "Content-Type": "text/plain" }
    }, true);
    expect(posts.length).toBeGreaterThan(2);
    expect(await bodyBytes(posts[0]!)).toEqual(await bodyBytes(posts[1]!));
    for (const post of posts) {
      expect(contentType(post)).toBe("application/x-protobuf");
      expect(new Headers(post.init.headers).get("x-tenant")).toBe("fixture");
      const scopes = children(children(decode(await bodyBytes(post)), 1)[0]!, 2);
      expect(children(scopes[0]!, 2)).toHaveLength(1);
    }
    expect(stats.failedPosts).toBe(1);
    expect(stats.exported).toBe(posts.length - 1);
    expect(stats.dropped.post_failed).toBe(0);
  });

  it("leaves custom trace encoders on their existing JSON transport", async () => {
    const { posts } = await send({ OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf" }, {
      encodeTrace: () => [{ body: '{"custom":true}', spanCount: 1 }]
    });
    expect(posts).toHaveLength(1);
    expect(contentType(posts[0]!)).toBe("application/json");
    expect(posts[0]!.init.body).toBe('{"custom":true}');
  });
});

describe("the default sink keeps the protobuf setting apart", () => {
  it.each(["absent", "empty"] as const)("keeps absent and empty traces protocols separate when %s resolves first", async (first) => {
    const posts: { init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      posts.push({ init: init ?? {} });
      return new Response(null, { status: 200 });
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const base = {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:9/v1/traces",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf", OMEGA_OTEL_FLUSH_MS: "60000"
    };
    const configs = { absent: base, empty: { ...base, OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "" } };
    const order = first === "absent" ? ["absent", "empty"] as const : ["empty", "absent"] as const;
    try {
      const sinks = order.map((protocol) => resolveDefaultTraceSinkDetail(configs[protocol]).egress);
      expect(sinks[0]).toBeDefined(); expect(sinks[1]).toBeDefined();
      expect(sinks[0]).not.toBe(sinks[1]);
      for (const [index, protocol] of order.entries()) {
        const sink = sinks[index]!;
        expect(resolveDefaultTraceSinkDetail(configs[protocol]).egress).toBe(sink);
        for (const event of traceEvents) sink.record(event);
        await sink.flush();
        expect(posts).toHaveLength(index + 1);
        const post = posts[index]!;
        expect(contentType(post)).toBe(protocol === "absent" ? "application/x-protobuf" : "application/json");
        if (protocol === "absent") {
          expect(typeof post.init.body).not.toBe("string");
          expect(decodeEnvelope(await bodyBytes(post))).toHaveProperty("resourceSpans");
        } else {
          expect(typeof post.init.body).toBe("string");
          expect(JSON.parse(String(post.init.body))).toHaveProperty("resourceSpans");
        }
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.flat().join(" ")).toContain("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL");
    } finally { await closeDefaultTraceEgress(); }
  });

  it("two environments differing only in the trace protocol get two egress sinks", async () => {
    const base = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:9/v1/traces", OMEGA_OTEL_FLUSH_MS: "60000" };
    try {
      const a = resolveDefaultTraceSinkDetail({ ...base, ...{ OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf" } }).egress;
      const b = resolveDefaultTraceSinkDetail({ ...base, ...{ OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/json" } }).egress;
      expect(a).toBeDefined(); expect(b).toBeDefined();
      expect(a).not.toBe(b);
    } finally { await closeDefaultTraceEgress(); }
  });
});
