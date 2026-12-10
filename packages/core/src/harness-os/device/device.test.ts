import { describe, expect, it } from "vitest";

import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "../../types.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "../../spend-budget.js";
import { createDeviceRegistry, deviceSearch } from "./registry.js";
import { createProviderFailover, OMEGA_ROUTE_FAILOVER_PROTOCOL, type RouteFailoverEvent } from "./failover.js";
import { OMEGA_DEVICE_PROTOCOL, type DeviceChangeEvent } from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A fixed, deterministic clock: registry `nowIso` + failover `now` both derive from `clock`. */
function fixtureClock(): { clock: number; now: () => number; nowIso: () => string; advance: (ms: number) => void } {
  const state = { clock: 0 };
  return {
    get clock() {
      return state.clock;
    },
    now: () => state.clock,
    nowIso: () => new Date(state.clock).toISOString(),
    advance: (ms: number) => {
      state.clock += ms;
    }
  };
}

const REQUEST = { agent: { model: "m" }, messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest;

/** A provider whose behavior is a mutable function, so a test can flip it from failing to recovering. */
function mutableProvider(id: string, initial: () => Promise<ModelResponse>): {
  provider: ModelProvider;
  calls: number;
  set: (fn: () => Promise<ModelResponse>) => void;
} {
  const box = { fn: initial, calls: 0 };
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      box.calls += 1;
      return box.fn();
    }
  };
  return {
    provider,
    get calls() {
      return box.calls;
    },
    set: (fn) => {
      box.fn = fn;
    }
  };
}

const outage = (): Promise<never> => Promise.reject(new Error("503 Service Unavailable"));
const answer = (text: string) => (): Promise<ModelResponse> => Promise.resolve({ content: text });

// ---------------------------------------------------------------------------
// DeviceRegistry — mount / unmount / list / get / health
// ---------------------------------------------------------------------------

describe("createDeviceRegistry — lifecycle", () => {
  it("mounts, gets, lists in order, and unmounts", () => {
    const registry = createDeviceRegistry();
    const a = registry.mount({ id: "tool:web", class: "tool", name: "web_search" });
    registry.mount({ id: "model:vertex", class: "model", name: "gemini" });

    expect(a.health).toBe("up");
    expect(registry.get("tool:web")?.name).toBe("web_search");
    expect(registry.list().map((n) => n.id)).toEqual(["tool:web", "model:vertex"]);

    expect(registry.unmount("tool:web")).toBe(true);
    expect(registry.get("tool:web")).toBeUndefined();
    expect(registry.unmount("tool:web")).toBe(false); // idempotent
    expect(registry.list().map((n) => n.id)).toEqual(["model:vertex"]);
  });

  it("rejects a duplicate live mount (the tool-registry invariant, generalized)", () => {
    const registry = createDeviceRegistry();
    registry.mount({ id: "model:a", class: "model", name: "a" });
    expect(() => registry.mount({ id: "model:a", class: "model", name: "a" })).toThrow(/already mounted/);
    // re-mounting after unmount is allowed (hotplug).
    expect(registry.unmount("model:a")).toBe(true);
    expect(() => registry.mount({ id: "model:a", class: "model", name: "a" })).not.toThrow();
  });

  it("filters list by class, health, and exact attributes", () => {
    const registry = createDeviceRegistry();
    registry.mount({ id: "m:1", class: "model", name: "flash", attributes: { vendor: "vertex", streaming: true } });
    registry.mount({ id: "m:2", class: "model", name: "pro", attributes: { vendor: "vertex", streaming: false } });
    registry.mount({ id: "s:1", class: "sandbox", name: "docker", attributes: { backend: "docker" } });
    registry.setHealth("m:2", "down");

    expect(registry.list({ class: "model" }).map((n) => n.id)).toEqual(["m:1", "m:2"]);
    expect(registry.list({ class: "model", attributes: { streaming: true } }).map((n) => n.id)).toEqual(["m:1"]);
    expect(registry.list({ health: "down" }).map((n) => n.id)).toEqual(["m:2"]);
    expect(registry.list({ class: "sandbox" }).map((n) => n.id)).toEqual(["s:1"]);
  });

  it("setHealth transitions health and returns the new node; unknown id yields undefined", () => {
    const registry = createDeviceRegistry();
    registry.mount({ id: "m:1", class: "model", name: "flash" });
    const next = registry.setHealth("m:1", "degraded");
    expect(next?.health).toBe("degraded");
    expect(registry.get("m:1")?.health).toBe("degraded");
    expect(registry.setHealth("nope", "down")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// DeviceRegistry — hotplug event stream
// ---------------------------------------------------------------------------

describe("createDeviceRegistry — hotplug events", () => {
  it("emits mount / unmount / health events with the right shape", () => {
    const clock = fixtureClock();
    const registry = createDeviceRegistry({ nowIso: clock.nowIso });
    const events: DeviceChangeEvent[] = [];
    registry.onChange((e) => events.push(e));

    registry.mount({ id: "m:1", class: "model", name: "flash" });
    registry.setHealth("m:1", "down");
    registry.unmount("m:1");

    expect(events.map((e) => e.kind)).toEqual(["mount", "health", "unmount"]);
    expect(events.every((e) => e.protocol === OMEGA_DEVICE_PROTOCOL)).toBe(true);
    expect(events[1].previousHealth).toBe("up");
    expect(events[1].node.health).toBe("down");
    expect(events[2].node.id).toBe("m:1");
  });

  it("does not emit for a no-op setHealth (unchanged value)", () => {
    const registry = createDeviceRegistry();
    registry.mount({ id: "m:1", class: "model", name: "flash", health: "up" });
    const events: DeviceChangeEvent[] = [];
    registry.onChange((e) => events.push(e));
    const same = registry.setHealth("m:1", "up");
    expect(same?.health).toBe("up");
    expect(events).toHaveLength(0);
  });

  it("unsubscribe stops delivery and is idempotent", () => {
    const registry = createDeviceRegistry();
    const events: DeviceChangeEvent[] = [];
    const off = registry.onChange((e) => events.push(e));
    registry.mount({ id: "m:1", class: "model", name: "a" });
    off();
    off(); // idempotent
    registry.mount({ id: "m:2", class: "model", name: "b" });
    expect(events.map((e) => e.node.id)).toEqual(["m:1"]);
  });

  it("is fail-soft: a throwing listener never wedges the bus or state", () => {
    const registry = createDeviceRegistry();
    const seen: string[] = [];
    registry.onChange(() => {
      throw new Error("bad listener");
    });
    registry.onChange((e) => seen.push(e.node.id));
    expect(() => registry.mount({ id: "m:1", class: "model", name: "a" })).not.toThrow();
    expect(seen).toEqual(["m:1"]); // the healthy listener still fired
    expect(registry.get("m:1")?.id).toBe("m:1"); // state intact
  });
});

// ---------------------------------------------------------------------------
// deviceSearch — structured, beats lexical
// ---------------------------------------------------------------------------

describe("deviceSearch", () => {
  const registry = createDeviceRegistry({
    seed: [
      { id: "model:flash", class: "model", name: "gemini flash", attributes: { vendor: "vertex", streaming: true } },
      { id: "model:pro", class: "model", name: "gemini pro", attributes: { vendor: "vertex", streaming: false } },
      { id: "tool:flash", class: "tool", name: "flash_report", attributes: { kind: "report" } },
      { id: "browser:1", class: "browser", name: "chromium", attributes: { headless: true } }
    ]
  });

  it("hard-filters by class so a lexical name collision in another class is excluded", () => {
    // "flash" matches both model:flash and tool:flash lexically; class:model excludes the tool.
    const results = deviceSearch(registry, "flash", { class: "model" });
    expect(results.map((r) => r.node.id)).toEqual(["model:flash"]);
  });

  it("ranks an exact attribute match above a pure lexical match", () => {
    const results = deviceSearch(registry, "gemini", { class: "model", attributes: { streaming: true } });
    expect(results[0].node.id).toBe("model:flash"); // streaming:true exact-match boost wins
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("supports a structured-only query (no text) via class + attributes", () => {
    const results = deviceSearch(registry, "", { class: "model", attributes: { vendor: "vertex" } });
    expect(results.map((r) => r.node.id).sort()).toEqual(["model:flash", "model:pro"]);
  });

  it("accepts a raw node array and honors the limit", () => {
    const results = deviceSearch(registry.list(), "gemini", { limit: 1 });
    expect(results).toHaveLength(1);
  });

  it("returns [] for an empty free-text query with no structured facets", () => {
    expect(deviceSearch(registry, "")).toEqual([]);
    expect(deviceSearch(registry, "gemini", { limit: 0 })).toEqual([]);
  });

  it("breaks ties toward healthier devices", () => {
    const reg = createDeviceRegistry({
      seed: [
        { id: "a", class: "model", name: "twin", health: "down" },
        { id: "b", class: "model", name: "twin", health: "up" }
      ]
    });
    const results = deviceSearch(reg, "twin");
    expect(results[0].node.id).toBe("b"); // equal lexical score → the up device ranks first
  });
});

// ---------------------------------------------------------------------------
// createProviderFailover — the reliability payoff
// ---------------------------------------------------------------------------

describe("createProviderFailover", () => {
  it("advertises only tool-result media supported by every failover route", () => {
    const primary = mutableProvider("primary", answer("primary ok")).provider;
    const secondary = mutableProvider("secondary", answer("secondary ok")).provider;
    const imagePrimary: ModelProvider = {
      ...primary,
      supports: ["text", "image"],
      toolResultMedia: ["image"]
    };
    const imageSecondary: ModelProvider = {
      ...secondary,
      supports: ["text", "image"],
      toolResultMedia: ["image"]
    };

    expect(createProviderFailover({ providers: [imagePrimary, imageSecondary] }).toolResultMedia).toEqual(["image"]);
    expect(createProviderFailover({ providers: [imagePrimary, secondary] }).toolResultMedia).toBeUndefined();
  });

  it("re-projects against a fallback that downgrades during the failed primary attempt", async () => {
    let fallbackCapable = true;
    let fallbackRequest: ModelRequest | undefined;
    const primary: ModelProvider = {
      id: "media-primary",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      async generate() {
        fallbackCapable = false;
        throw new Error("503 primary became unavailable");
      }
    };
    const fallback: ModelProvider = {
      id: "media-fallback",
      supports: ["text", "image"],
      get toolResultMedia() { return fallbackCapable ? ["image"] as const : undefined; },
      async generate(request) {
        fallbackRequest = request;
        return { content: "safe fallback" };
      }
    };
    const failover = createProviderFailover({ providers: [primary, fallback] });

    await failover.generate({
      agent: { id: "failover-race", name: "Failover race", instructions: "Continue.", model: failover.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "failover-race-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,FAILOVER_RACE_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View an image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text", "image"]
    });

    expect(failover.toolResultMedia).toBeUndefined();
    expect(fallbackRequest?.messages[0]).toMatchObject({
      role: "tool",
      toolCallId: "failover-race-view",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(fallbackRequest?.tools).toEqual([]);
    expect(JSON.stringify(fallbackRequest)).not.toContain("FAILOVER_RACE_SECRET");
  });

  it("uses the primary when it is up (secondary untouched, breaker closed)", async () => {
    const primary = mutableProvider("primary", answer("primary ok"));
    const secondary = mutableProvider("secondary", answer("secondary ok"));
    const failover = createProviderFailover({ providers: [primary.provider, secondary.provider] });

    const response = await failover.generate(REQUEST);
    expect(response.content).toBe("primary ok");
    expect(secondary.calls).toBe(0);
    expect(failover.breakerState("primary").state).toBe("closed");
    expect(failover.id).toBe("primary"); // drops into the routing path as the primary
  });

  it("fails over on a hard outage, trips the breaker after the threshold, and marks the device down", async () => {
    const clock = fixtureClock();
    const registry = createDeviceRegistry({ nowIso: clock.nowIso });
    registry.mount({ id: "primary", class: "model", name: "primary" });
    registry.mount({ id: "secondary", class: "model", name: "secondary" });

    const primary = mutableProvider("primary", outage);
    const secondary = mutableProvider("secondary", answer("secondary ok"));
    const events: RouteFailoverEvent[] = [];
    const failover = createProviderFailover({
      providers: [primary.provider, secondary.provider],
      registry,
      breaker: { failureThreshold: 2, cooldownMs: 1000, windowMs: 60_000 },
      now: clock.now,
      onFailover: (e) => events.push(e)
    });

    // Call 1: primary 503 → fail over to secondary; breaker still closed (1 < 2).
    const r1 = await failover.generate(REQUEST);
    expect(r1.content).toBe("secondary ok");
    expect(failover.breakerState("primary").state).toBe("closed");
    expect(registry.get("primary")?.health).toBe("up");

    // Call 2: primary 503 again → 2nd consecutive → breaker OPENS → device health down.
    const r2 = await failover.generate(REQUEST);
    expect(r2.content).toBe("secondary ok");
    expect(failover.breakerState("primary").state).toBe("open");
    expect(registry.get("primary")?.health).toBe("down");

    // route-failover events were recorded, from primary → secondary.
    expect(events).toHaveLength(2);
    expect(events[0].protocol).toBe(OMEGA_ROUTE_FAILOVER_PROTOCOL);
    expect(events[0].fromProviderId).toBe("primary");
    expect(events[0].toProviderId).toBe("secondary");
    expect(events[1].fromBreakerState).toBe("open");

    // Call 3: breaker open → primary is SKIPPED entirely (not even attempted); secondary serves.
    const before = primary.calls;
    const r3 = await failover.generate(REQUEST);
    expect(r3.content).toBe("secondary ok");
    expect(primary.calls).toBe(before); // skipped, not called
  });

  it("REGRESSION (shared-breaker hazard): two providers sharing an id collapse onto ONE breaker — the daemon MUST give the fallback a distinct id", async () => {
    // The critical bug: primary + fallback with the SAME id share a breaker, so a sustained primary outage
    // OPENS the shared record and then SKIPS both providers — the healthy fallback is starved. This test proves
    // the hazard (same id) AND the fix (distinct id lets the healthy fallback keep serving).
    const sameIdPrimary = mutableProvider("vertex:model", outage);
    const sameIdFallback = mutableProvider("vertex:model", answer("fallback ok")); // SAME id (the bug)
    const shared = createProviderFailover({
      providers: [sameIdPrimary.provider, sameIdFallback.provider],
      breaker: { failureThreshold: 1, cooldownMs: 100_000, windowMs: 60_000 }
    });
    // Even starker than expected: the primary's failure OPENS the shared breaker, and the same-id fallback is
    // then skipped on the SAME call — the healthy fallback is starved from the very first request. It never runs.
    await expect(shared.generate(REQUEST)).rejects.toThrow(/exhausted/i);
    expect(sameIdFallback.calls).toBe(0); // healthy fallback never even attempted — the bug

    // THE FIX: distinct ids ⇒ distinct breakers ⇒ the primary's open breaker never blocks the healthy fallback.
    const distinctPrimary = mutableProvider("vertex:model", outage);
    const distinctFallback = mutableProvider("vertex:model@us-central1", answer("fallback ok"));
    const fixed = createProviderFailover({
      providers: [distinctPrimary.provider, distinctFallback.provider],
      breaker: { failureThreshold: 1, cooldownMs: 100_000, windowMs: 60_000 }
    });
    await fixed.generate(REQUEST); // primary breaker opens
    // Even with the primary breaker permanently open, the distinct-id fallback keeps serving every call.
    const r = await fixed.generate(REQUEST);
    expect(r.content).toBe("fallback ok");
    expect(fixed.breakerState("vertex:model").state).toBe("open");
    expect(fixed.breakerState("vertex:model@us-central1").state).toBe("closed");
  });

  it("does NOT trip the breaker or fail over on a validation error (propagates immediately)", async () => {
    const primary = mutableProvider("primary", () => Promise.reject(new Error("400 invalid_request: bad tool schema")));
    const secondary = mutableProvider("secondary", answer("secondary ok"));
    const failover = createProviderFailover({ providers: [primary.provider, secondary.provider] });

    await expect(failover.generate(REQUEST)).rejects.toThrow(/invalid_request/);
    expect(secondary.calls).toBe(0); // no failover — a 400 fails identically everywhere
    expect(failover.breakerState("primary").consecutiveFailures).toBe(0);
    expect(failover.breakerState("primary").state).toBe("closed");
  });

  it("recovers via a half-open probe after the cooldown", async () => {
    const clock = fixtureClock();
    const registry = createDeviceRegistry({ nowIso: clock.nowIso });
    registry.mount({ id: "primary", class: "model", name: "primary" });

    const primary = mutableProvider("primary", outage);
    const secondary = mutableProvider("secondary", answer("secondary ok"));
    const failover = createProviderFailover({
      providers: [primary.provider, secondary.provider],
      registry,
      breaker: { failureThreshold: 2, cooldownMs: 1000, windowMs: 60_000 },
      now: clock.now
    });

    // Open the breaker with 2 consecutive failures.
    await failover.generate(REQUEST);
    await failover.generate(REQUEST);
    expect(failover.breakerState("primary").state).toBe("open");
    expect(registry.get("primary")?.health).toBe("down");

    // Before cooldown: primary stays skipped even though it has recovered.
    primary.set(answer("primary healed"));
    clock.advance(500);
    const stillSecondary = await failover.generate(REQUEST);
    expect(stillSecondary.content).toBe("secondary ok");
    expect(failover.breakerState("primary").state).toBe("open");

    // After cooldown: a half-open probe hits the (now healthy) primary → closes → device health up.
    clock.advance(600); // total 1100 > cooldown 1000
    const healed = await failover.generate(REQUEST);
    expect(healed.content).toBe("primary healed");
    expect(failover.breakerState("primary").state).toBe("closed");
    expect(registry.get("primary")?.health).toBe("up");
  });

  it("a failed half-open probe re-opens the breaker and restarts the cooldown", async () => {
    const clock = fixtureClock();
    const primary = mutableProvider("primary", outage);
    const secondary = mutableProvider("secondary", answer("secondary ok"));
    const failover = createProviderFailover({
      providers: [primary.provider, secondary.provider],
      breaker: { failureThreshold: 2, cooldownMs: 1000 },
      now: clock.now
    });
    await failover.generate(REQUEST);
    await failover.generate(REQUEST);
    expect(failover.breakerState("primary").state).toBe("open");

    clock.advance(1001); // cooldown elapsed → next call probes (half-open) → still failing → re-open
    await failover.generate(REQUEST);
    expect(failover.breakerState("primary").state).toBe("open");
    expect(failover.breakerState("primary").openedAt).toBe(1001);
  });

  it("throws an aggregate error when every provider is exhausted", async () => {
    const only = mutableProvider("only", outage);
    const failover = createProviderFailover({ providers: [only.provider] });
    await expect(failover.generate(REQUEST)).rejects.toThrow(/exhausted 1 provider/);
  });

  it("end-to-end: primary always 503, secondary answers — the managed call survives the outage", async () => {
    const primary = mutableProvider("primary", outage);
    const secondary = mutableProvider("secondary", answer("live answer from secondary"));
    const events: RouteFailoverEvent[] = [];
    const failover = createProviderFailover({
      providers: [primary.provider, secondary.provider],
      onFailover: (e) => events.push(e)
    });
    for (let i = 0; i < 5; i += 1) {
      const r = await failover.generate(REQUEST);
      expect(r.content).toBe("live answer from secondary");
    }
    expect(events.length).toBeGreaterThan(0);
    expect(failover.breakers().find((b) => b.providerId === "primary")?.state).toBe("open");
  });

  it("preserves hard capabilities and charges the failed primary before a physical fallback", async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    const primary: ModelProvider = {
      id: "budget-primary",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async () => {
        primaryCalls += 1;
        throw new Error("503 Service Unavailable");
      }
    };
    const fallback: ModelProvider = {
      id: "budget-fallback",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 7 },
      generate: async () => {
        fallbackCalls += 1;
        return { content: "fallback", usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } };
      }
    };
    const failover = createProviderFailover({ providers: [primary, fallback] });
    expect(failover.honorsMaxOutputTokens).toBe(true);
    expect(failover.billing).toBe("free");
    expect(failover.hardBudget?.estimateInputTokens(REQUEST)).toBe(7);

    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 40, reserveOutputTokens: 10 } });
    const budgeted = createSpendBudgetedModelProvider(failover, ledger);
    await expect(budgeted.generate(REQUEST)).resolves.toMatchObject({ content: "fallback" });
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
    // Failed primary reserves 5+10; successful fallback settles to 7+2.
    expect(ledger.snapshot().totalTokens).toBe(24);
  });

  it("throws if constructed with no providers", () => {
    expect(() => createProviderFailover({ providers: [] })).toThrow(/at least one provider/);
  });
});

// ---------------------------------------------------------------------------
// createProviderFailover — streaming path (connection-time failover)
// ---------------------------------------------------------------------------

describe("createProviderFailover — stream", () => {
  function streamingProvider(
    id: string,
    behavior: () => AsyncIterable<ModelStreamEvent>
  ): ModelProvider {
    return {
      id,
      supports: ["text"],
      generate: () => Promise.resolve({ content: "" }),
      stream: () => behavior()
    };
  }

  it("fails over when the primary stream throws before yielding", async () => {
    const primary = streamingProvider("primary", async function* () {
      throw new Error("503 overloaded"); // connection-time failure, no event yielded
    });
    const secondary = streamingProvider("secondary", async function* () {
      yield { kind: "model.stream.completed", response: { content: "streamed ok" } } as ModelStreamEvent;
    });
    const failover = createProviderFailover({ providers: [primary, secondary] });
    expect(typeof failover.stream).toBe("function");

    const events: ModelStreamEvent[] = [];
    for await (const e of failover.stream!(REQUEST)) {
      events.push(e);
    }
    expect(events).toHaveLength(1);
    expect((events[0].response as ModelResponse).content).toBe("streamed ok");
  });

  it("re-projects a streaming fallback that downgrades during the primary connection failure", async () => {
    let fallbackCapable = true;
    let fallbackRequest: ModelRequest | undefined;
    const primary: ModelProvider = {
      id: "stream-media-primary",
      supports: ["text", "image"],
      toolResultMedia: ["image"],
      async generate() { return { content: "unreachable" }; },
      async *stream() {
        fallbackCapable = false;
        throw new Error("503 primary stream unavailable");
      }
    };
    const fallback: ModelProvider = {
      id: "stream-media-fallback",
      supports: ["text", "image"],
      get toolResultMedia() { return fallbackCapable ? ["image"] as const : undefined; },
      async generate() { return { content: "unreachable" }; },
      async *stream(request) {
        fallbackRequest = request;
        yield { kind: "model.stream.completed", response: { content: "safe stream" } };
      }
    };
    const failover = createProviderFailover({ providers: [primary, fallback] });
    const request: ModelRequest = {
      agent: { id: "stream-failover", name: "Stream failover", instructions: "Continue.", model: failover.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "stream-failover-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,STREAM_FAILOVER_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View an image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text", "image"]
    };

    const events: ModelStreamEvent[] = [];
    for await (const event of failover.stream!(request)) events.push(event);

    expect(events).toHaveLength(1);
    expect(fallbackRequest?.messages[0]).toMatchObject({
      role: "tool",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(fallbackRequest?.tools).toEqual([]);
    expect(JSON.stringify(fallbackRequest)).not.toContain("STREAM_FAILOVER_SECRET");
  });

  it("does not expose stream when the primary does not stream", () => {
    const nonStreaming: ModelProvider = { id: "p", supports: ["text"], generate: answer("ok") };
    const failover = createProviderFailover({ providers: [nonStreaming] });
    expect(failover.stream).toBeUndefined();
  });
});
