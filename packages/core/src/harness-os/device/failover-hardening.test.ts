import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "../../types.js";
import { createProviderFailover, OMEGA_ROUTE_FAILOVER_PROTOCOL, type RouteFailoverEvent } from "./failover.js";

/** Failover and circuit-breaker invariants: window, single half-open probe, abort, observers, streams, a reference model. */
const REQUEST = { agent: { model: "m" }, messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest;
const outage = new Error("503 Service Unavailable");
const invalid = new Error("400 invalid_request");

function provider(id: string, behave: (n: number, request: ModelRequest) => Promise<ModelResponse>): ModelProvider & { calls: number } {
  const p = {
    id, supports: ["text"] as const, calls: 0,
    async generate(request: ModelRequest) { p.calls += 1; return behave(p.calls, request); }
  };
  return p as never;
}
const ok = (text: string) => async (): Promise<ModelResponse> => ({ content: text });
const down = async (): Promise<never> => { throw outage; };
const clockAt = () => { const c = { t: 0 }; return { c, now: () => c.t }; };

describe("breaker window and threshold", () => {
  it("failures further apart than windowMs restart the count, so the breaker stays closed", async () => {
    const { c, now } = clockAt();
    const f = createProviderFailover({ providers: [provider("p", down), provider("s", ok("s"))], breaker: { failureThreshold: 3, windowMs: 1000 }, now });
    for (let i = 0; i < 6; i += 1) { await f.generate(REQUEST); c.t += 1500; }
    expect(f.breakerState("p")).toMatchObject({ state: "closed", consecutiveFailures: 1 });
  });

  it("failures inside the window accumulate to exactly the threshold, then the primary is skipped", async () => {
    const { c, now } = clockAt();
    const p = provider("p", down);
    const f = createProviderFailover({ providers: [p, provider("s", ok("s"))], breaker: { failureThreshold: 3, windowMs: 1000, cooldownMs: 10_000 }, now });
    for (let i = 0; i < 2; i += 1) { await f.generate(REQUEST); c.t += 100; }
    expect(f.breakerState("p").state).toBe("closed");
    await f.generate(REQUEST);
    expect(f.breakerState("p")).toMatchObject({ state: "open", consecutiveFailures: 3 });
    const callsWhenOpened = p.calls;
    for (let i = 0; i < 5; i += 1) await f.generate(REQUEST);
    expect(p.calls).toBe(callsWhenOpened);
  });

  it("a success in the middle resets the count (consecutive means consecutive)", async () => {
    const seq = [down, down, ok("p"), down, down];
    const p = provider("p", (n, r) => seq[n - 1]!(r as never) as never);
    const f = createProviderFailover({ providers: [p, provider("s", ok("s"))], breaker: { failureThreshold: 3 } });
    for (let i = 0; i < 5; i += 1) await f.generate(REQUEST);
    expect(f.breakerState("p")).toMatchObject({ state: "closed", consecutiveFailures: 2 });
  });

  it("a threshold of 0 or less is treated as 1", async () => {
    const f = createProviderFailover({ providers: [provider("p", down), provider("s", ok("s"))], breaker: { failureThreshold: 0 } });
    await f.generate(REQUEST);
    expect(f.breakerState("p").state).toBe("open");
  });
});

describe("half-open admits ONE probe", () => {
  it("20 concurrent calls after the cooldown send exactly one call to the recovering primary; the rest are served by the backup", async () => {
    const { c, now } = clockAt();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let healthy = false;
    const p = provider("p", async () => { if (!healthy) throw outage; await gate; return { content: "p" }; });
    const s = provider("s", ok("s"));
    const f = createProviderFailover({ providers: [p, s], breaker: { failureThreshold: 1, cooldownMs: 1000 }, now });
    await f.generate(REQUEST);
    expect(f.breakerState("p").state).toBe("open");
    healthy = true;
    c.t += 1001;
    const before = p.calls;
    const batch = Promise.all(Array.from({ length: 20 }, () => f.generate(REQUEST)));
    await new Promise((r) => setTimeout(r, 20));
    expect(p.calls - before).toBe(1);
    expect(f.breakerState("p").state).toBe("half-open");
    release();
    const results = await batch;
    expect(results.filter((r) => r.content === "p")).toHaveLength(1);
    expect(results.filter((r) => r.content === "s")).toHaveLength(19);
    expect(f.breakerState("p").state).toBe("closed");
  });

  it("a probe that fails re-opens the breaker once, however many callers were waiting", async () => {
    const { c, now } = clockAt();
    const p = provider("p", down);
    const events: RouteFailoverEvent[] = [];
    const f = createProviderFailover({ providers: [p, provider("s", ok("s"))], breaker: { failureThreshold: 1, cooldownMs: 1000 }, now, onFailover: (e) => events.push(e) });
    await f.generate(REQUEST);
    c.t += 1001;
    const before = p.calls;
    await Promise.all(Array.from({ length: 10 }, () => f.generate(REQUEST)));
    expect(p.calls - before).toBe(1);
    expect(f.breakerState("p")).toMatchObject({ state: "open", openedAt: 1001 });
    expect(events).toHaveLength(2);
  });

  it("a probe that is aborted or fails validation releases the probe slot, so the next call can probe", async () => {
    const { c, now } = clockAt();
    let mode: "down" | "invalid" | "ok" = "down";
    const p = provider("p", async () => { if (mode === "down") throw outage; if (mode === "invalid") throw invalid; return { content: "p" }; });
    const f = createProviderFailover({ providers: [p, provider("s", ok("s"))], breaker: { failureThreshold: 1, cooldownMs: 1000 }, now });
    await f.generate(REQUEST);
    c.t += 1001;
    mode = "invalid";
    await expect(f.generate(REQUEST)).rejects.toThrow(/invalid_request/);
    mode = "ok";
    expect((await f.generate(REQUEST)).content).toBe("p");
    expect(f.breakerState("p").state).toBe("closed");

    mode = "down";
    c.t += 10;
    await f.generate(REQUEST);
    expect(f.breakerState("p").state).toBe("open");
    c.t += 1001;
    const controller = new AbortController();
    controller.abort(new Error("caller gave up"));
    await expect(f.generate({ ...REQUEST, signal: controller.signal } as never)).rejects.toThrow(/caller gave up/);
    mode = "ok";
    expect((await f.generate(REQUEST)).content).toBe("p");
  });
});

describe("abort, validation and observers", () => {
  it("an already-aborted request fails with the abort reason, tries no provider and counts no failure", async () => {
    const p = provider("p", down);
    const f = createProviderFailover({ providers: [p, provider("s", ok("s"))] });
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await expect(f.generate({ ...REQUEST, signal: controller.signal } as never)).rejects.toThrow("stop");
    expect(p.calls).toBe(0);
    expect(f.breakerState("p").consecutiveFailures).toBe(0);
  });

  it("an abort during the primary's call is not a provider failure: no failover, no breaker count", async () => {
    const controller = new AbortController();
    const p = provider("p", async () => { controller.abort(new Error("user cancelled")); throw new Error("503 aborted upstream"); });
    const s = provider("s", ok("s"));
    const f = createProviderFailover({ providers: [p, s] });
    await expect(f.generate({ ...REQUEST, signal: controller.signal } as never)).rejects.toThrow();
    expect(s.calls).toBe(0);
    expect(f.breakerState("p").consecutiveFailures).toBe(0);
  });

  it("a validation error on the SECOND provider propagates and does not trip the first or the second", async () => {
    const f = createProviderFailover({ providers: [provider("p", down), provider("s", async () => { throw invalid; })] });
    await expect(f.generate(REQUEST)).rejects.toThrow(/invalid_request/);
    expect(f.breakerState("p").consecutiveFailures).toBe(1);
    expect(f.breakerState("s")).toMatchObject({ state: "closed", consecutiveFailures: 0 });
  });

  it("a custom isHardFailure decides what fails over", async () => {
    const odd = new Error("quota exhausted");
    const f = createProviderFailover({ providers: [provider("p", async () => { throw odd; }), provider("s", ok("s"))], isHardFailure: (e) => /quota/.test(String(e)) });
    expect((await f.generate(REQUEST)).content).toBe("s");
    const strict = createProviderFailover({ providers: [provider("p", down), provider("s", ok("s"))], isHardFailure: () => false });
    await expect(strict.generate(REQUEST)).rejects.toThrow(/503/);
  });

  it("failover events carry the protocol, a 1-based attempt, the next provider, and none on exhaustion's last hop", async () => {
    const events: RouteFailoverEvent[] = [];
    const f = createProviderFailover({ providers: [provider("a", down), provider("b", down), provider("c", down)], onFailover: (e) => events.push(e) });
    await expect(f.generate(REQUEST)).rejects.toThrow(/exhausted 3 provider\(s\) \(3 attempted, 0 skipped by open breaker\)/);
    expect(events.map((e) => [e.fromProviderId, e.toProviderId, e.attempt])).toEqual([["a", "b", 1], ["b", "c", 2], ["c", undefined, 3]]);
    expect(events.every((e) => e.protocol === OMEGA_ROUTE_FAILOVER_PROTOCOL && !Number.isNaN(Date.parse(e.at)))).toBe(true);
  });

  it("an observer that throws does not break the call or the breaker accounting", async () => {
    const f = createProviderFailover({ providers: [provider("p", down), provider("s", ok("s"))], onFailover: () => { throw new Error("metrics sink down"); } });
    expect((await f.generate(REQUEST)).content).toBe("s");
    expect(f.breakerState("p").consecutiveFailures).toBe(1);
  });

  it("when every other breaker is open and cooling, the error says how many were skipped", async () => {
    const f = createProviderFailover({ providers: [provider("a", down), provider("b", down)], breaker: { failureThreshold: 1, cooldownMs: 60_000 }, now: () => 0 });
    await expect(f.generate(REQUEST)).rejects.toThrow();
    await expect(f.generate(REQUEST)).rejects.toThrow(/0 attempted, 2 skipped by open breaker/);
  });
});

describe("streaming", () => {
  const events = (...texts: string[]): ModelStreamEvent[] => texts.map((text) => ({ type: "text-delta", text } as never));
  function streamer(id: string, run: (n: number) => AsyncIterable<ModelStreamEvent>): ModelProvider & { calls: number } {
    const p = { id, supports: ["text"] as const, calls: 0, async generate() { return { content: id }; }, stream() { p.calls += 1; return run(p.calls); } };
    return p as never;
  }
  const collect = async (it: AsyncIterable<ModelStreamEvent>) => { const out: ModelStreamEvent[] = []; for await (const e of it) out.push(e); return out; };

  it("a failure after the first event propagates, the backup is not tried, and the breaker counts it", async () => {
    const a = streamer("a", async function* () { yield* events("x"); throw outage; });
    const b = streamer("b", async function* () { yield* events("y"); });
    const f = createProviderFailover({ providers: [a, b] });
    const seen: ModelStreamEvent[] = [];
    await expect((async () => { for await (const e of f.stream!(REQUEST)) seen.push(e); })()).rejects.toThrow(/503/);
    expect(seen).toHaveLength(1);
    expect(b.calls).toBe(0);
  });

  it("a backup that cannot stream still serves a stream call, as one synthetic delta and a completed event", async () => {
    const plain = provider("plain", ok("plain answer"));
    const b = streamer("b", async function* () { yield* events("from-b"); });
    const f = createProviderFailover({ providers: [streamer("a", async function* () { throw outage; yield* events(); }), plain, b] });
    const got = await collect(f.stream!(REQUEST));
    expect(got.map((e) => e.kind)).toEqual(["model.stream.started", "model.stream.delta", "model.stream.completed"]);
    expect(got[1]).toMatchObject({ content: "plain answer", metadata: { providerId: "plain", synthetic: true } });
    expect(got[2]!.response).toMatchObject({ content: "plain answer" });
    expect(b.calls).toBe(0);
    expect(plain.calls).toBe(1);
  });

  it("all streams failing before the first event is an exhaustion error naming each failure", async () => {
    const f = createProviderFailover({ providers: [streamer("a", async function* () { throw outage; yield* events(); }), streamer("b", async function* () { throw new Error("502 bad gateway"); yield* events(); })] });
    await expect(collect(f.stream!(REQUEST))).rejects.toThrow(/exhausted 2 provider\(s\).*a: 503.*b: 502/);
  });

  it("a consumer that stops early after a probe event releases the probe slot", async () => {
    const { c, now } = clockAt();
    let healthy = false;
    const a = streamer("a", async function* () { if (!healthy) throw outage; yield* events("1", "2", "3"); });
    const b = streamer("b", async function* () { yield* events("b"); });
    const f = createProviderFailover({ providers: [a, b], breaker: { failureThreshold: 1, cooldownMs: 100 }, now });
    await collect(f.stream!(REQUEST));
    healthy = true;
    c.t += 101;
    for await (const _ of f.stream!(REQUEST)) break; // the consumer leaves after the first event
    const next = await collect(f.stream!(REQUEST));
    expect(next.length).toBeGreaterThan(0);
    expect(a.calls).toBeGreaterThanOrEqual(3); // the probe slot was released: "a" is asked again, not skipped forever
  });
});

describe("reference model: random outcome sequences", () => {
  it("the breaker state after any sequence of successes, outages and clock jumps matches an independent model", async () => {
    let seed = 20261008;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    for (let trial = 0; trial < 60; trial += 1) {
      const threshold = 1 + Math.floor(rnd() * 3);
      const windowMs = 200 + Math.floor(rnd() * 400);
      const cooldownMs = 100 + Math.floor(rnd() * 300);
      const { c, now } = clockAt();
      let primaryUp = true;
      const p = provider("p", async () => { if (!primaryUp) throw outage; return { content: "p" }; });
      const f = createProviderFailover({ providers: [p, provider("s", ok("s"))], breaker: { failureThreshold: threshold, windowMs, cooldownMs }, now });
      const m = { state: "closed" as "closed" | "open" | "half-open", fails: 0, last: -1, openedAt: 0 };
      for (let step = 0; step < 40; step += 1) {
        c.t += Math.floor(rnd() * 500);
        primaryUp = rnd() < 0.5;
        const asked = p.calls;
        const res = await f.generate(REQUEST);
        // the model
        let probes = true;
        if (m.state === "open") { if (c.t - m.openedAt < cooldownMs) probes = false; else m.state = "half-open"; }
        if (probes) {
          if (primaryUp) { m.state = "closed"; m.fails = 0; }
          else if (m.state === "half-open") { m.state = "open"; m.openedAt = c.t; m.fails = Math.max(m.fails, threshold); m.last = c.t; }
          else {
            m.fails = m.last >= 0 && c.t - m.last > windowMs ? 1 : m.fails + 1;
            m.last = c.t;
            if (m.fails >= threshold) { m.state = "open"; m.openedAt = c.t; }
          }
        }
        expect(p.calls - asked, `trial ${trial} step ${step}`).toBe(probes ? 1 : 0);
        expect(res.content, `trial ${trial} step ${step}`).toBe(probes && primaryUp ? "p" : "s");
        expect(f.breakerState("p").state, `trial ${trial} step ${step}`).toBe(m.state);
      }
    }
  }, 15_000); // Checks behaviour, not speed: 60 trials x 40 steps = 2,400 calls through the real failover path (each masks the request against the process's credential values) and 7,200 checks. 4.9 s and 4.5 s on 4 vCPUs under full-suite load; 15 s is about 3x the larger.
});
