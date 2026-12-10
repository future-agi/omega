import { describe, expect, it } from "vitest";
import { runAgent, tool } from "./framework.js";
import {
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  OmegaSpendBudgetExceededError,
  type OmegaSpendBudgetPolicy,
  type OmegaSpendLedgerEvent
} from "./spend-budget.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "./types.js";

/**
 * Budget exhaustion mid-run and accounting accuracy: the ledger's committed spend must equal the sum of
 * the usage the provider reported, a call that does not fit must never reach the provider, a failing or
 * aborted call must not leak a reservation, and concurrent callers must never be admitted past the cap.
 */

const req = (text = "go"): ModelRequest => ({ model: "m", messages: [{ role: "user", content: text }] });

function provider(usages: Array<ModelUsage | Error>, extra: Partial<ModelProvider> = {}): ModelProvider & { calls: number; seen: ModelRequest[] } {
  const p = {
    id: "free-m",
    supports: ["text", "tools"] as const,
    billing: "free" as const,
    honorsMaxOutputTokens: true as const,
    hardBudget: { estimateInputTokens: () => 5 },
    calls: 0,
    seen: [] as ModelRequest[],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const next = usages[p.calls] ?? usages[usages.length - 1]!;
      p.calls += 1;
      p.seen.push(request);
      if (next instanceof Error) throw next;
      return { content: "ok", usage: clamp(next, request) };
    },
    ...extra
  };
  return p as ModelProvider & { calls: number; seen: ModelRequest[] };
}
/** A well-behaved vendor honours maxOutputTokens, so it never reports more output than it was allowed. */
function clamp(usage: ModelUsage, request: ModelRequest): ModelUsage {
  const output = Math.min(usage.outputTokens ?? 0, request.maxOutputTokens ?? Number.MAX_SAFE_INTEGER);
  return { inputTokens: usage.inputTokens ?? 0, outputTokens: output, totalTokens: (usage.inputTokens ?? 0) + output };
}
const u = (i: number, o: number): ModelUsage => ({ inputTokens: i, outputTokens: o, totalTokens: i + o });

describe("ledger accounting accuracy", () => {
  it("committed spend equals the sum of reported usage over many calls, and nothing stays reserved", async () => {
    const usages: ModelUsage[] = Array.from({ length: 25 }, (_, i) => u(1 + (i % 4), 1 + (i % 3)));
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, reserveOutputTokens: 10 } });
    const p = createSpendBudgetedModelProvider(provider(usages), ledger);
    for (let i = 0; i < usages.length; i += 1) await p.generate(req());
    const sum = usages.reduce((a, x) => ({ i: a.i + x.inputTokens!, o: a.o + x.outputTokens! }), { i: 0, o: 0 });
    expect(ledger.snapshot()).toMatchObject({ inputTokens: sum.i, outputTokens: sum.o, totalTokens: sum.i + sum.o });
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
  });

  it("a priced model's USD equals tokens x price exactly", async () => {
    const policy: OmegaSpendBudgetPolicy = { maxRunUsd: 10, priceTable: { "paid-m": { inputPerMillionUsd: 2, outputPerMillionUsd: 8 } }, reserveOutputTokens: 1_000 };
    const ledger = createSpendBudgetLedger({ policy });
    const paid = provider([u(1_000, 500), u(2_000, 250)], { id: "paid-m", billing: "paid" as const });
    const p = createSpendBudgetedModelProvider(paid, ledger);
    await p.generate(req());
    await p.generate(req());
    const expected = (3_000 * 2 + 750 * 8) / 1_000_000;
    expect(ledger.snapshot()).toMatchObject({ inputTokens: 3_000, outputTokens: 750 });
    expect(ledger.snapshot().usd).toBeCloseTo(expected, 10);
  });

  it("a response keeps the usage the vendor reported and adds the charge as costUsd; the ledger charges hidden tokens as output", async () => {
    // Gemini's OpenAI-compatible route leaves thinking tokens out of completion_tokens and inside total_tokens;
    // Gemini's native route reports them as reasoningTokens. Either way they are billed at the output rate.
    const policy: OmegaSpendBudgetPolicy = { maxRunUsd: 10, priceTable: { "paid-m": { inputPerMillionUsd: 2, outputPerMillionUsd: 8 } }, reserveOutputTokens: 1_000 };
    const reported: ModelUsage[] = [
      { inputTokens: 10, outputTokens: 2, totalTokens: 30 },
      { inputTokens: 10, outputTokens: 2, reasoningTokens: 18, totalTokens: 30 }
    ];
    for (const usage of reported) {
      const ledger = createSpendBudgetLedger({ policy });
      const p = createSpendBudgetedModelProvider(provider([], { id: "paid-m", billing: "paid" as const, generate: async () => ({ content: "ok", usage }) }), ledger);
      const response = await p.generate(req());
      const charge = (10 * 2 + 20 * 8) / 1_000_000;
      expect({ ...response.usage, costUsd: undefined }).toEqual({ ...usage, costUsd: undefined });
      expect(response.usage?.costUsd).toBeCloseTo(charge, 12);
      expect(ledger.snapshot()).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
      expect(ledger.snapshot().usd).toBeCloseTo(charge, 12);
    }
  });

  it("a vendor that leaves totalTokens out (Anthropic) gets the charged total beside its own counts", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 50 } });
    const usage: ModelUsage = { inputTokens: 100, outputTokens: 20 };
    const p = createSpendBudgetedModelProvider(provider([], { generate: async () => ({ content: "ok", usage }) }), ledger);
    expect((await p.generate(req())).usage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0 });
  });

  it("a partly malformed usage report keeps only its well-formed counts on the response, and the charge stays positive", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 9 } });
    const usage = { inputTokens: 12, outputTokens: "x", totalTokens: 13, reasoningTokens: -1 } as unknown as ModelUsage;
    const p = createSpendBudgetedModelProvider(provider([], { generate: async () => ({ content: "ok", usage }) }), ledger);
    const response = await p.generate(req());
    expect(response.usage).toEqual({ inputTokens: 12, totalTokens: 13, costUsd: 0 });
    expect(ledger.snapshot().inputTokens).toBe(12);
    expect(ledger.snapshot().totalTokens).toBeGreaterThanOrEqual(13);
  });

  it("every reserved event is followed by exactly one settled event for the same reservation", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 10_000, reserveOutputTokens: 10 } });
    const events: OmegaSpendLedgerEvent[] = [];
    ledger.subscribe((e) => void events.push(e));
    const p = createSpendBudgetedModelProvider(provider([u(2, 2), new Error("vendor 500"), u(3, 3)]), ledger);
    await p.generate(req());
    await expect(p.generate(req())).rejects.toThrow("vendor 500");
    await p.generate(req());
    const reserved = events.filter((e) => e.kind === "reserved").map((e) => (e as { reservation: { id: string } }).reservation.id);
    const settled = events.filter((e) => e.kind === "settled").map((e) => (e as { settlement: { reservation: { id: string } } }).settlement.reservation.id);
    expect(reserved).toHaveLength(3);
    expect(settled.sort()).toEqual([...reserved].sort());
  });

  it("a failing provider call is charged conservatively (never free) and releases its reservation", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 10_000, reserveOutputTokens: 50 } });
    const p = createSpendBudgetedModelProvider(provider([new Error("boom")]), ledger);
    await expect(p.generate(req())).rejects.toThrow("boom");
    expect(ledger.snapshot().totalTokens).toBeGreaterThan(0);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
  });

  it("settling a reservation twice, or an unknown one, is refused instead of double charging", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 10 } });
    const reservation = await ledger.reserve(provider([u(1, 1)]), req());
    await ledger.settle(reservation, "completed", u(1, 1));
    await expect(ledger.settle(reservation, "completed", u(1, 1))).rejects.toThrow(/not active/);
    expect(ledger.snapshot().totalTokens).toBe(2);
  });

  it("a not_dispatched attempt charges nothing", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 10 } });
    const reservation = await ledger.reserve(provider([u(1, 1)]), req());
    await ledger.settle(reservation, "not_dispatched");
    expect(ledger.snapshot().totalTokens).toBe(0);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
  });

  it("initialSpend carries over and counts toward the cap", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100, reserveOutputTokens: 10 }, initialSpend: { inputTokens: 98, outputTokens: 0, totalTokens: 98, usd: 0 } });
    const inner = provider([u(1, 1)]);
    await expect(createSpendBudgetedModelProvider(inner, ledger).generate(req())).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(inner.calls).toBe(0);
  });

  it("rejects nonsense policies and starting spends instead of enforcing them", () => {
    for (const bad of [{ maxRunTokens: -1 }, { maxRunTokens: Number.NaN }, { maxRunUsd: -5 }, { maxRunTokens: 100, reserveOutputTokens: -1 }, {}]) {
      expect(() => createSpendBudgetLedger({ policy: bad as OmegaSpendBudgetPolicy })).toThrow();
    }
    expect(() => createSpendBudgetLedger({ policy: { maxRunTokens: 10 }, initialSpend: { inputTokens: -1, outputTokens: 0, totalTokens: -1, usd: 0 } })).toThrow();
  });
});

describe("exhaustion", () => {
  it("N concurrent callers: never more admitted than the cap allows, the rest are refused before dispatch", async () => {
    // Each call reserves 5 input + 5 output = 10 tokens; cap 55 admits at most 5.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inner = provider([u(5, 5)], { generate: async () => { inner.calls += 1; await gate; return { content: "ok", usage: u(5, 5) }; } });
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 55, reserveOutputTokens: 5 } });
    const p = createSpendBudgetedModelProvider(inner, ledger);
    const attempts = Array.from({ length: 12 }, () => p.generate(req()).then(() => "ok", (e: unknown) => (e instanceof OmegaSpendBudgetExceededError ? "blocked" : "other")));
    await new Promise((r) => setTimeout(r, 20));
    release();
    const results = await Promise.all(attempts);
    expect(results.filter((r) => r === "ok").length).toBe(5);
    expect(results.filter((r) => r === "other")).toEqual([]);
    expect(inner.calls).toBe(results.filter((r) => r === "ok").length);
    expect(ledger.snapshot().totalTokens).toBeLessThanOrEqual(55);
  });

  it("provider output is capped by the remaining envelope on every call, shrinking as spend accrues", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 150, reserveOutputTokens: 100 } });
    const inner = provider([u(30, 40)]);
    const p = createSpendBudgetedModelProvider(inner, ledger);
    await p.generate(req());
    await p.generate(req());
    const [first, second] = inner.seen.map((r) => r.maxOutputTokens!);
    expect(first).toBe(100);
    expect(second).toBeLessThan(first!);
    expect(second).toBe(150 - 70 - 5); // the 70 tokens the first call really used come off the next call's allowance, less the input estimate
  });

  it("a mid-run agent loop is stopped at the call that no longer fits, with earlier tool work kept and the model not called again", async () => {
    let toolRuns = 0;
    const lookup = tool({ name: "lookup", description: "d", inputSchema: { q: "string" }, execute: () => { toolRuns += 1; return { v: toolRuns }; } });
    const inner = provider([u(5, 5)], {
      hardBudget: { estimateInputTokens: () => 40 }, // honest estimator: the model really reads 40 tokens
      generate: async (request) => {
        inner.calls += 1;
        return { content: "", toolCalls: [{ id: `c${String(inner.calls)}`, name: "lookup", arguments: { q: "x" } }], usage: clamp(u(40, 40), request) };
      }
    });
    await expect(
      runAgent({ name: "A", instructions: "i", model: inner.id, tools: [lookup] }, "go", {
        providers: [inner],
        spendBudget: { maxRunTokens: 200, reserveOutputTokens: 20 },
        maxTurns: 10
      })
    ).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    // 80 tokens reported per call; the 4th call's 60-token reservation no longer fits 200 - 3*80: exactly 3 calls.
    expect(inner.calls).toBe(3);
    expect(toolRuns).toBe(3); // each answered call's tool ran; the blocked call ran nothing
  });

  it("a hard ledger refuses warn mode outright: an advisory budget has no reservation envelope", () => {
    expect(() => createSpendBudgetLedger({ policy: { maxRunTokens: 1, mode: "warn" } })).toThrow(/block mode/);
  });

  it("an already-aborted signal rejects the call, dispatches nothing and charges nothing", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 10 } });
    const inner = provider([u(1, 1)]);
    const ctl = new AbortController();
    ctl.abort();
    const p = createSpendBudgetedModelProvider(inner, ledger, { signal: ctl.signal });
    await expect(p.generate(req())).rejects.toThrow();
    expect(inner.calls).toBe(0);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    expect(ledger.snapshot().totalTokens).toBe(0);
  });

  it("an already-aborted signal on the stream rejects it, dispatches nothing and charges nothing", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 10 } });
    let streams = 0;
    const inner = provider([u(1, 1)], {
      stream: async function* () {
        streams += 1;
        yield { kind: "model.stream.completed", response: { content: "ok", usage: u(1, 1) } } as never;
      }
    });
    const ctl = new AbortController();
    ctl.abort();
    const p = createSpendBudgetedModelProvider(inner, ledger, { signal: ctl.signal });
    await expect((async () => { for await (const _ of p.stream!(req())) { /* drain */ } })()).rejects.toThrow();
    expect(streams).toBe(0);
    expect(ledger.snapshot().totalTokens).toBe(0);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
  });

  it("an abort that lands between reserve and dispatch settles the reservation as not dispatched, charged 0", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 10 } });
    const ctl = new AbortController();
    const abortAfterReserve = Object.create(ledger, { reserve: { value: async (...args: Parameters<typeof ledger.reserve>) => { const r = await ledger.reserve(...args); ctl.abort(); return r; } } });
    const inner = provider([u(1, 1)]);
    const p = createSpendBudgetedModelProvider(inner, abortAfterReserve as typeof ledger, { signal: ctl.signal });
    await expect(p.generate(req())).rejects.toThrow();
    expect(inner.calls).toBe(0);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    expect(ledger.snapshot().totalTokens).toBe(0);
  });

  it("a provider that reports MORE than its reserved cap is rejected, not silently accepted", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100, reserveOutputTokens: 10 } });
    const p = createSpendBudgetedModelProvider(provider([u(500, 500)]), ledger);
    await expect(p.generate(req())).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(ledger.snapshot().totalTokens).toBeGreaterThan(100); // the overrun is still recorded, never dropped
  });
});
