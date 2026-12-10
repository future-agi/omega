// Injected transport only, not live-provider evidence.
import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  createInternalReviewModelProvider, createMetacognitionFromProvider, modelCapabilitySetFrom,
  type AgentSpec, type ModelProvider, type ModelRequest,
} from "./index.js";
import { createProviderFailover } from "./harness-os/device/failover.js";

const JUDGE: AgentSpec = { id: "review", name: "Review", instructions: "Assess.", model: "fixture" };
const CONTEXT = { admitted: ["checked"], lastAction: "check" };
const MAIN: ModelRequest = { agent: JUDGE, messages: [{ role: "user", content: "Main turn" }], tools: [], modalities: ["text"] };
const ANSWER = { confidence: 0.9, rationale: "checked" };
function leaf(id: string, effort: "yes" | "unknown" = "yes", enforcing = true, streams = false) {
  const requests: ModelRequest[] = [];
  const bodies: Record<string, unknown>[] = [];
  const state = { down: false, gate: undefined as Promise<void> | undefined };
  const transport = new ChatCompletionsCompatibleProvider({
    id, model: "fixture-model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (state.down) return Response.json({ error: { message: "unavailable" } }, { status: 503 });
      await state.gate;
      return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(ANSWER) }, finish_reason: "stop" }] });
    },
  });
  const provider = Object.create(transport, {
    honorsMaxOutputTokens: { value: enforcing },
    capabilities: { value: modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint") },
    generate: { value: (request: ModelRequest) => { requests.push(request); return transport.generate(request); } },
    // A leaf that also streams: its stream records the request when the stream is first pulled, then answers
    // through the same transport call. A leaf that replaces only generate is reached through generate instead.
    ...(streams ? { stream: { value: async function* (request: ModelRequest) {
      requests.push(request);
      yield { kind: "model.stream.completed" as const, response: await transport.generate(request) };
    } } } : {}),
  }) as ModelProvider;
  return { provider, requests, bodies, state };
}
function checkCaps(route: ReturnType<typeof leaf>, caps: Array<number | undefined>) {
  expect(route.requests.map(r => r.maxOutputTokens)).toEqual(caps);
  expect(route.bodies.map(b => b["max_tokens"])).toEqual(caps);
}
const assess = (port: ReturnType<typeof createMetacognitionFromProvider>) => port.assessConfidence("Check", CONTEXT);

// Shared operational state must survive projection, not merely survive in a cached clone.
describe("C25-FIX2 shared failover review state", () => {
  for (const enforcing of [true, false]) {
    it(`A1 respects an already-open supplied primary (enforcing=${enforcing})`, async () => {
      const primary = leaf("primary", "yes", enforcing);
      const backup = leaf("backup", "unknown", enforcing);
      primary.state.down = true;
      const supplied = createProviderFailover({ providers: [primary.provider, backup.provider], breaker: { failureThreshold: 1, cooldownMs: 1000 }, now: () => 0 });
      await supplied.generate(MAIN);
      expect(supplied.breakerState("primary").state).toBe("open");
      const port = createMetacognitionFromProvider(supplied, JUDGE);
      expect(await assess(port)).toEqual(ANSWER);
      expect(await assess(port)).toEqual(ANSWER);
      checkCaps(backup, [undefined, enforcing ? 16384 : undefined, enforcing ? 16384 : undefined]);
      expect(primary.requests).toHaveLength(1);
      checkCaps(primary, [undefined]);
    });
  }

  it("A2 consecutive review failures reach the supplied threshold and govern main turns", async () => {
    const primary = leaf("primary");
    const backup = leaf("backup", "unknown");
    primary.state.down = true;
    const supplied = createProviderFailover({ providers: [primary.provider, backup.provider], breaker: { failureThreshold: 3, cooldownMs: 1000 }, now: () => 0 });
    const port = createMetacognitionFromProvider(supplied, JUDGE);
    for (let i = 0; i < 3; i += 1) expect(await assess(port)).toEqual(ANSWER);
    checkCaps(primary, [4096, 4096, 4096]);
    checkCaps(backup, [16384, 16384, 16384]);
    expect(supplied.breakerState("primary")).toMatchObject({ state: "open", consecutiveFailures: 3 });
    await assess(port);
    await supplied.generate(MAIN);
    expect(primary.requests).toHaveLength(3);
    checkCaps(backup, [16384, 16384, 16384, 16384, undefined]);
  });

  it("A3 concurrent reviews and a main turn share one half-open probe", async () => {
    const primary = leaf("primary");
    const backup = leaf("backup", "unknown");
    let now = 0;
    primary.state.down = true;
    const supplied = createProviderFailover({ providers: [primary.provider, backup.provider], breaker: { failureThreshold: 1, cooldownMs: 1000 }, now: () => now });
    await supplied.generate(MAIN);
    primary.state.down = false;
    now = 1001;
    let release!: () => void;
    primary.state.gate = new Promise<void>(resolve => { release = resolve; });
    const port = createMetacognitionFromProvider(supplied, JUDGE);
    const first = assess(port);
    const second = assess(port);
    // A review streams, so its admission waits for the stream's first pull: let both reviews reach admission
    // (no timer runs on that path) before the main turn asks, while the probe is still held at the gate.
    await new Promise<void>(resolve => { setImmediate(resolve); });
    const main = supplied.generate(MAIN);
    // Request capture happens at admission, before the fake fetch awaits its gate.
    const callsWhileProbeHeld = primary.requests.length;
    const sharedStateWhileHeld = supplied.breakerState("primary").state;
    release();
    expect(await first).toEqual(ANSWER);
    expect(await second).toEqual(ANSWER);
    await main;
    expect(callsWhileProbeHeld).toBe(2); // original failed main + ONE review probe
    expect(sharedStateWhileHeld).toBe("half-open");
    expect(supplied.breakerState("primary").state).toBe("closed");
    checkCaps(primary, [undefined, 4096]);
    checkCaps(backup, [undefined, 16384, undefined]);
  });

  it("A3b in the same tick, the main turn asks before the streamed reviews reach admission, so it is the probe", async () => {
    // Leaves that stream: a review over leaves that replace only generate is called through generate and admitted
    // at once (generateViaStream), so only streaming leaves keep the review's admission behind its first pull.
    const primary = leaf("primary", "yes", true, true);
    const backup = leaf("backup", "unknown", true, true);
    let now = 0;
    primary.state.down = true;
    const supplied = createProviderFailover({ providers: [primary.provider, backup.provider], breaker: { failureThreshold: 1, cooldownMs: 1000 }, now: () => now });
    await supplied.generate(MAIN);
    primary.state.down = false;
    now = 1001;
    let release!: () => void;
    primary.state.gate = new Promise<void>(resolve => { release = resolve; });
    const port = createMetacognitionFromProvider(supplied, JUDGE);
    const first = assess(port);
    const second = assess(port);
    // No yield here: a review's admission waits for its stream's first pull, while the main turn's generate is
    // admitted at once, so the main turn takes the one probe and both reviews are routed around the held primary.
    const main = supplied.generate(MAIN);
    const callsWhileProbeHeld = primary.requests.length;
    const sharedStateWhileHeld = supplied.breakerState("primary").state;
    // The backup is not gated: both reviews settle while the probe is still held, then the main turn is released.
    expect(await first).toEqual(ANSWER);
    expect(await second).toEqual(ANSWER);
    release();
    await main;
    expect(callsWhileProbeHeld).toBe(2); // original failed main + the main turn's probe
    expect(sharedStateWhileHeld).toBe("half-open");
    expect(supplied.breakerState("primary").state).toBe("closed");
    checkCaps(primary, [undefined, undefined]);
    checkCaps(backup, [undefined, 16384, 16384]);
  });

  it("A4 mixed physical attempts keep separate allowances and share their failure counters", async () => {
    const known = leaf("known");
    const unknown = leaf("unknown", "unknown");
    const unsupported = leaf("unsupported", "yes", false);
    known.state.down = unknown.state.down = true;
    const supplied = createProviderFailover({ providers: [known.provider, unknown.provider, unsupported.provider], breaker: { failureThreshold: 2 }, now: () => 0 });
    const port = createMetacognitionFromProvider(supplied, JUDGE);
    expect(await assess(port)).toEqual(ANSWER);
    checkCaps(known, [4096]);
    checkCaps(unknown, [16384]);
    checkCaps(unsupported, [undefined]);
    expect(unsupported.requests[0]).not.toHaveProperty("maxOutputTokens");
    expect(supplied.breakerState("known").consecutiveFailures).toBe(1);
    expect(supplied.breakerState("unknown").consecutiveFailures).toBe(1);
  });

  it("A5 a live provider-object swap uses the new route and its already-open breaker", async () => {
    const old = leaf("old");
    const down = leaf("new-down");
    const replacement = leaf("replacement", "unknown");
    down.state.down = true;
    const next = createProviderFailover({ providers: [down.provider, replacement.provider], breaker: { failureThreshold: 1 }, now: () => 0 });
    await next.generate(MAIN);
    let current: ModelProvider = createProviderFailover({ providers: [old.provider] });
    const live: ModelProvider = {
      get id() { return current.id; }, get supports() { return current.supports; },
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: map => map(current),
      generate: request => current.generate(request),
    };
    const port = createMetacognitionFromProvider(live, JUDGE);
    expect(await assess(port)).toEqual(ANSWER);
    current = next;
    expect(await assess(port)).toEqual(ANSWER);
    checkCaps(old, [4096]);
    checkCaps(replacement, [undefined, 16384]);
    expect(down.requests).toHaveLength(1);
  });

  it("uncapped-main control: review projection never changes the supplied provider", async () => {
    const route = leaf("main");
    const supplied = createProviderFailover({ providers: [route.provider] });
    const port = createMetacognitionFromProvider(supplied, JUDGE);
    await supplied.generate(MAIN);
    await assess(port);
    await supplied.generate(MAIN);
    expect(route.requests).toHaveLength(3);
    for (const index of [0, 2]) {
      expect(route.requests[index]).not.toHaveProperty("maxOutputTokens");
      expect(route.bodies[index]).not.toHaveProperty("max_tokens");
    }
  });

  it("non-enforcing control: review projection invents no request or wire field", async () => {
    const route = leaf("unsupported", "unknown", false);
    await assess(createMetacognitionFromProvider(createProviderFailover({ providers: [route.provider] }), JUDGE));
    checkCaps(route, [undefined]);
    expect(route.requests[0]).not.toHaveProperty("maxOutputTokens");
    expect(route.bodies[0]).not.toHaveProperty("max_tokens");
  });

  it("a persistent review helper follows live route rebinding and shares new state", async () => {
    const first = leaf("first");
    const second = leaf("second", "unknown");
    const down = leaf("down");
    down.state.down = true;
    const next = createProviderFailover({ providers: [down.provider, second.provider], breaker: { failureThreshold: 1 }, now: () => 0 });
    await next.generate(MAIN);
    let current: ModelProvider = first.provider;
    const live: ModelProvider = {
      get id() { return current.id; }, get supports() { return current.supports; },
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: map => map(current),
      generate: request => current.generate(request),
    };
    const review = createInternalReviewModelProvider(live);
    await review.generate(MAIN);
    current = next;
    await review.generate(MAIN);
    checkCaps(first, [4096]);
    checkCaps(second, [undefined, 16384]);
    expect(down.requests).toHaveLength(1);
  });
});
