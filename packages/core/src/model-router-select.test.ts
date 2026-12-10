import { describe, expect, it, vi } from "vitest";
import {
  agent,
  collectModelStream,
  createOmega,
  imagePart,
  InMemoryTraceSink,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  modelRouter,
  toOpenTelemetryGenAISpans,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type OmegaModelRouterOptions,
  type StreamingModelProvider
} from "./index.js";

type SelectionContext = { readonly routes: readonly string[]; readonly attempt: number };
type Select = (request: ModelRequest, context: SelectionContext) => string | undefined;
type Mode = "generate" | "buffered-stream" | "live-stream";

function request(messageCount = 1): ModelRequest {
  return {
    agent: { id: "selector-agent", name: "Selector", instructions: "Answer.", model: "selector-router" },
    messages: Array.from({ length: messageCount }, (_, index) => ({ role: "user" as const, content: `turn ${index}` })),
    tools: [],
    modalities: ["text"],
    metadata: { plan: "standard" }
  };
}

function route(id: string, fail = false) {
  const seen: ModelRequest[] = [];
  const provider: StreamingModelProvider = {
    id,
    supports: ["text"],
    async generate(input) {
      seen.push(input);
      if (fail) throw new Error(`${id} unavailable`);
      return { content: id };
    },
    async *stream(input) {
      seen.push(input);
      yield { kind: "model.stream.delta", content: fail ? "discard this draft" : id };
      if (fail) throw new Error(`${id} unavailable`);
      yield { kind: "model.stream.completed", response: { content: id } };
    }
  };
  return { provider, seen };
}

// The intersection keeps BASE type-compatible: before select exists, these tests fail by
// runtime assertion rather than by test collection or a missing import.
function selectedRouter(mode: Mode, options: OmegaModelRouterOptions & { readonly select: Select }): ModelProvider {
  return modelRouter({ ...options, id: "selector-router", streamLive: mode === "live-stream" });
}

async function call(router: ModelProvider, mode: Mode, input: ModelRequest, events: ModelStreamEvent[] = []) {
  return mode === "generate"
    ? router.generate(input)
    : collectModelStream(router.stream!(input), { onEvent: (event) => { events.push(event); } });
}

describe.each(["generate", "buffered-stream", "live-stream"] as const)("modelRouter select (%s)", (mode) => {
  it("selects by message count on every call, not just router construction", async () => {
    const short = route("short");
    const long = route("long");
    const select = vi.fn((input: ModelRequest, _context: SelectionContext) => input.messages.length > 2 ? "long" : "short");
    const router = selectedRouter(mode, { providers: [short.provider, long.provider], select });

    expect(select).not.toHaveBeenCalled();
    for (const count of [1, 3, 1]) {
      expect((await call(router, mode, request(count))).content).toBe(count > 2 ? "long" : "short");
    }
    expect(select).toHaveBeenCalledTimes(3);
    expect(select.mock.calls.map(([input, context]) => ({ count: input.messages.length, ...context }))).toEqual([
      { count: 1, routes: ["short", "long"], attempt: 1 },
      { count: 3, routes: ["short", "long"], attempt: 1 },
      { count: 1, routes: ["short", "long"], attempt: 1 }
    ]);
    expect(short.seen).toHaveLength(2);
    expect(long.seen).toHaveLength(1);
  });

  it.each(["missing", ""])("rejects unknown selected id %j without calling a provider", async (selected) => {
    const primary = route("primary");
    const backup = route("backup");
    const router = selectedRouter(mode, { providers: [primary.provider, backup.provider], select: () => selected });

    await expect(call(router, mode, request())).rejects.toThrow(`Model router selector-router selected unknown provider "${selected}"`);
    expect(primary.seen).toHaveLength(0);
    expect(backup.seen).toHaveLength(0);
  });

  it("calls the selector but preserves policy ordering when it returns undefined", async () => {
    const expensive = route("expensive");
    const cheap = route("cheap");
    const select = vi.fn((_input: ModelRequest, _context: SelectionContext) => undefined);
    const router = selectedRouter(mode, {
      providers: [{ provider: expensive.provider, cost: 10 }, { provider: cheap.provider, cost: 1 }],
      policy: "prefer-low-cost",
      select
    });

    const response = await call(router, mode, request());
    expect(select).toHaveBeenCalledTimes(1);
    expect(response.content).toBe("cheap");
    expect(response.raw).toMatchObject({ modelRouter: { rankedProviderIds: ["cheap", "expensive"], policyId: "prefer-low-cost" } });
    expect(expensive.seen).toHaveLength(0);
  });

  it("falls back to the next policy-ranked route after the selected route fails", async () => {
    const before = route("before");
    const selected = route("selected", true);
    const after = route("after");
    const select = vi.fn(() => "selected");
    const router = selectedRouter(mode, {
      providers: [{ provider: after.provider, cost: 3 }, { provider: before.provider, cost: 1 }, { provider: selected.provider, cost: 2 }],
      policy: "prefer-low-cost",
      select
    });
    const events: ModelStreamEvent[] = [];

    const response = await call(router, mode, request(), events);
    expect(response.content).toBe("after");
    expect(before.seen).toHaveLength(0);
    expect(select).toHaveBeenCalledTimes(1);
    expect(selected.seen[0]?.metadata?.modelRouter).toMatchObject({ providerId: "selected", attempt: 1 });
    expect(after.seen[0]?.metadata?.modelRouter).toMatchObject({ providerId: "after", attempt: 2 });
    expect(response.raw).toMatchObject({
      modelRouter: {
        providerId: "after",
        attempt: 2,
        rankedProviderIds: ["selected", "after", "before"],
        fallbackFailures: ["selected: selected unavailable"]
      }
    });
    if (mode === "live-stream") expect(events.some((event) => event.kind === "model.stream.retracted")).toBe(true);
    if (mode === "buffered-stream") expect(events.some((event) => event.content === "discard this draft")).toBe(false);
  });

  it("wraps fallback order without retrying the selected route", async () => {
    const first = route("first");
    const last = route("last", true);
    const router = selectedRouter(mode, { providers: [first.provider, last.provider], select: () => "last" });

    expect((await call(router, mode, request())).content).toBe("first");
    expect(last.seen).toHaveLength(1);
    expect(first.seen[0]?.metadata?.modelRouter).toMatchObject({ attempt: 2, rankedProviderIds: ["last", "first"] });
  });

  it("records the selected id in request, response and stream route evidence", async () => {
    const first = route("first");
    const selected = route("selected");
    const router = selectedRouter(mode, {
      providers: [first.provider, selected.provider],
      select: (input) => input.metadata?.plan === "standard" ? "selected" : undefined
    });
    const events: ModelStreamEvent[] = [];

    const response = await call(router, mode, request(), events);
    const evidence = { routerId: "selector-router", providerId: "selected", rankedProviderIds: ["selected", "first"], policyId: "ordered", attempt: 1 };
    expect(response.raw).toMatchObject({ modelRouter: evidence });
    expect(selected.seen[0]?.metadata?.modelRouter).toMatchObject(evidence);
    if (mode !== "generate") {
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) expect(event.metadata).toMatchObject({ providerId: "selected", rankedProviderIds: ["selected", "first"] });
    }
  });

  it("respects fallbackOnError false for the selected route", async () => {
    const first = route("first");
    const selected = route("selected", true);
    const router = selectedRouter(mode, { providers: [first.provider, selected.provider], select: () => "selected", fallbackOnError: false });

    await expect(call(router, mode, request())).rejects.toThrow("selected unavailable");
    expect(first.seen).toHaveLength(0);
    expect(selected.seen).toHaveLength(1);
  });

  it("propagates selector errors without silently falling back", async () => {
    const first = route("first");
    const failure = new Error("selector failed");
    const router = selectedRouter(mode, { providers: [first.provider], select: () => { throw failure; } });

    await expect(call(router, mode, request())).rejects.toBe(failure);
    expect(first.seen).toHaveLength(0);
  });

  it("rejects a selected route that cannot handle the request modalities", async () => {
    const textOnly = route("text-only");
    const imageCapable = route("image-capable");
    const router = selectedRouter(mode, {
      providers: [textOnly.provider, { ...imageCapable.provider, supports: ["text", "image"] }],
      select: () => "text-only"
    });
    const input: ModelRequest = {
      ...request(),
      messages: [{ role: "user", content: [imagePart("https://images.example/image.png")] }],
      modalities: ["text", "image"]
    };

    await expect(call(router, mode, input)).rejects.toThrow('selected provider "text-only" cannot handle required modalities');
    expect(textOnly.seen).toHaveLength(0);
    expect(imageCapable.seen).toHaveLength(0);
  });
});

it("retains selection when the router maps its physical providers", async () => {
  const first = route("first");
  const selected = route("selected");
  const select = vi.fn(() => "selected");
  const router = selectedRouter("generate", { providers: [first.provider, selected.provider], select });
  const mappedCalls: string[] = [];
  const mapped = router[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!((provider) => ({
    id: provider.id,
    supports: provider.supports,
    async generate(input) {
      mappedCalls.push(provider.id);
      return provider.generate(input);
    }
  }));

  expect((await mapped.generate(request())).content).toBe("selected");
  expect(mappedCalls).toEqual(["selected"]);
  expect(select).toHaveBeenCalledTimes(1);
  expect(first.seen).toHaveLength(0);
});

it("selects a generate-only route when called through stream", async () => {
  const first = route("first");
  const selected = route("selected");
  const provider: ModelProvider = { id: selected.provider.id, supports: selected.provider.supports, generate: selected.provider.generate };
  const router = selectedRouter("buffered-stream", { providers: [first.provider, provider], select: () => "selected" });
  const events: ModelStreamEvent[] = [];

  expect((await call(router, "buffered-stream", request(), events)).content).toBe("selected");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    kind: "model.stream.completed",
    metadata: { providerId: "selected", rankedProviderIds: ["selected", "first"] }
  });
  expect(first.seen).toHaveLength(0);
});

it("exports the selected id through existing runtime route telemetry and GenAI spans", async () => {
  const first = route("first");
  const selected = route("selected");
  const provider = selectedRouter("buffered-stream", { providers: [first.provider, selected.provider], select: () => "selected" });
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    agents: [agent({ id: "selector-agent", name: "Selector", instructions: "Answer.", model: provider.id, memory: false, sandbox: "none" })],
    providers: [provider],
    trace
  });

  await app.run("hello");
  expect(trace.events.find((event) => event.kind === "model.responded")?.data.modelRouter).toMatchObject({
    providerId: "selected",
    rankedProviderIds: ["selected", "first"]
  });
  expect(toOpenTelemetryGenAISpans(trace.events).find((span) => span.name.startsWith("chat "))?.attributes).toMatchObject({
    "gen_ai.response.model": "selected",
    "omega.model.route.ranked_provider_ids": ["selected", "first"]
  });
});
