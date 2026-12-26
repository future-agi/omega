import { describe, expect, it } from "vitest";
import {
  createWideResearchTool,
  runWideResearch,
  textOfContent,
  OMEGA_WIDE_RESEARCH_MAX_ITEMS,
  OMEGA_WIDE_RESEARCH_WORKER_AGENT_ID
} from "./wide-research.js";
import {
  OMEGA_FAN_OUT_DEFAULT_CONCURRENCY,
  OMEGA_FAN_OUT_MAX_CONCURRENCY
} from "../../fan-out-limits.js";
import {
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  spendBudgetLedgerForProvider
} from "../../spend-budget.js";
import type { ModelProvider, ModelRequest, ToolExecutionContext } from "../../types.js";

describe("runWideResearch — bounded fan-out", () => {
  it("runs every item, preserving input order, and aggregates the report", async () => {
    const report = await runWideResearch({
      items: [1, 2, 3, 4, 5],
      concurrency: 2,
      worker: async (n) => n * 10
    });
    expect(report.total).toBe(5);
    expect(report.succeeded).toBe(5);
    expect(report.failed).toBe(0);
    expect(report.results.map((r) => r.output)).toEqual([10, 20, 30, 40, 50]); // input order preserved
  });

  it("captures a single item's failure without aborting the rest (never throws)", async () => {
    const report = await runWideResearch({
      items: ["a", "boom", "c"],
      worker: async (s) => {
        if (s === "boom") throw new Error("kaboom");
        return s.toUpperCase();
      }
    });
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(1);
    const failed = report.results.find((r) => !r.ok);
    expect(failed?.item).toBe("boom");
    expect(failed?.error).toContain("kaboom");
    expect(report.results.filter((r) => r.ok).map((r) => r.output)).toEqual(["A", "C"]);
  });

  it("never exceeds the concurrency bound", async () => {
    let active = 0;
    let peak = 0;
    await runWideResearch({
      items: Array.from({ length: 20 }, (_, i) => i),
      concurrency: 4,
      worker: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => queueMicrotask(() => r(undefined)));
        active -= 1;
        return 0;
      }
    });
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("defaults to the fan-out contract's protective concurrency when none is given", async () => {
    let active = 0;
    let peak = 0;
    await runWideResearch({
      items: Array.from({ length: 20 }, (_, i) => i),
      worker: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => queueMicrotask(() => r(undefined)));
        active -= 1;
        return 0;
      }
    });
    expect(peak).toBeLessThanOrEqual(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
    expect(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY).toBe(4);
  });

  it("clamps a requested width to the fan-out contract's ceiling (a receipt can never promise 64)", async () => {
    let active = 0;
    let peak = 0;
    await runWideResearch({
      items: Array.from({ length: 60 }, (_, i) => i),
      concurrency: 64,
      worker: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => queueMicrotask(() => r(undefined)));
        active -= 1;
        return 0;
      }
    });
    expect(peak).toBeLessThanOrEqual(OMEGA_FAN_OUT_MAX_CONCURRENCY);
    expect(OMEGA_FAN_OUT_MAX_CONCURRENCY).toBe(32);
  });

  it("a pre-aborted signal short-circuits items to aborted failures", async () => {
    const controller = new AbortController();
    controller.abort();
    const report = await runWideResearch({
      items: [1, 2, 3],
      signal: controller.signal,
      worker: async (n) => n
    });
    expect(report.failed).toBe(3);
    expect(report.results.every((r) => r.error === "aborted")).toBe(true);
  });

  it("streams progress via onItemDone for every item", async () => {
    const seen: number[] = [];
    await runWideResearch({
      items: [1, 2, 3],
      worker: async (n) => n,
      onItemDone: (r) => seen.push(r.index)
    });
    expect(seen.sort()).toEqual([0, 1, 2]);
  });
});

describe("textOfContent", () => {
  it("passes a string through and joins content-part text", () => {
    expect(textOfContent("hello")).toBe("hello");
    expect(textOfContent([{ type: "text", text: "a" }, { type: "text", text: "b" }] as never)).toBe("ab");
  });
});

describe("createWideResearchTool — the mounted wide_research tool", () => {
  const noContext = {} as ToolExecutionContext;

  function recordingProvider(overrides: Partial<ModelProvider> = {}): {
    provider: ModelProvider;
    requests: ModelRequest[];
  } {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "fake-model",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        const message = request.messages[0]?.content;
        const item = typeof message === "string" ? message.split("Item: ").pop() : "?";
        if (item === "boom") throw new Error(`provider failed on ${item}`);
        return { content: `done:${item}`, usage: { inputTokens: 10, outputTokens: 5 } };
      },
      ...overrides
    };
    return { provider, requests };
  }

  it("fans out one model call per item and aggregates the ordered report with the real width", async () => {
    const { provider, requests } = recordingProvider();
    const tool = createWideResearchTool({ provider });
    const out = (await tool.execute(
      { items: ["a", "b", "c"], instruction: "Summarize", concurrency: 2 },
      noContext
    )) as { total: number; succeeded: number; failed: number; concurrency: number; results: { item: string; ok: boolean; output?: string }[] };

    expect(out.total).toBe(3);
    expect(out.succeeded).toBe(3);
    expect(out.failed).toBe(0);
    expect(out.concurrency).toBe(2); // the receipt states the width the sweep actually ran at
    expect(out.results.map((r) => r.output)).toEqual(["done:a", "done:b", "done:c"]); // input order
    expect(requests).toHaveLength(3);
    expect(requests[0]?.messages[0]?.content).toBe("Summarize\n\nItem: a");
  });

  it("captures one item's provider failure without aborting the sweep", async () => {
    const { provider } = recordingProvider();
    const tool = createWideResearchTool({ provider });
    const out = (await tool.execute(
      { items: ["a", "boom", "c"], instruction: "Summarize" },
      noContext
    )) as { succeeded: number; failed: number; results: { item: string; ok: boolean; error?: string }[] };

    expect(out.succeeded).toBe(2);
    expect(out.failed).toBe(1);
    const failed = out.results.find((r) => !r.ok);
    expect(failed?.item).toBe("boom");
    expect(failed?.error).toContain("provider failed on boom");
  });

  it("fails closed at construction when no model route is wired — never a fabricated report", () => {
    expect(() => createWideResearchTool({ provider: undefined as never })).toThrow(TypeError);
    expect(() => createWideResearchTool({ provider: { id: "no-generate" } as never })).toThrow(TypeError);
  });

  it("refuses an over-cap call loudly and dispatches nothing (no silent truncation)", async () => {
    const { provider, requests } = recordingProvider();
    const tool = createWideResearchTool({ provider, maxItems: 2 });
    const out = (await tool.execute(
      { items: ["a", "b", "c"], instruction: "Summarize" },
      noContext
    )) as { error?: string };

    expect(out.error).toContain("at most 2 items");
    expect(out.error).toContain("got 3");
    expect(requests).toHaveLength(0);
    expect(OMEGA_WIDE_RESEARCH_MAX_ITEMS).toBe(100);
  });

  it("clamps the model's concurrency argument to the contract and says so in the schema", async () => {
    const { provider } = recordingProvider();
    const tool = createWideResearchTool({ provider });
    const schema = tool.inputSchema as { properties: { concurrency: { description: string } } };
    expect(schema.properties.concurrency.description).toContain(`1-${OMEGA_FAN_OUT_MAX_CONCURRENCY}`);
    expect(schema.properties.concurrency.description).toContain(`Default ${OMEGA_FAN_OUT_DEFAULT_CONCURRENCY}`);

    const out = (await tool.execute(
      { items: ["a"], instruction: "Summarize", concurrency: 64 },
      noContext
    )) as { concurrency: number };
    expect(out.concurrency).toBe(OMEGA_FAN_OUT_MAX_CONCURRENCY); // 64 requested, 32 run, 32 reported
  });

  it("routes per-item calls as a focused no-tools worker spec on the bound provider's model route", async () => {
    const { provider, requests } = recordingProvider();
    const tool = createWideResearchTool({ provider });
    await tool.execute({ items: ["a"], instruction: "Summarize" }, noContext);

    expect(requests[0]?.agent.id).toBe(OMEGA_WIDE_RESEARCH_WORKER_AGENT_ID);
    expect(requests[0]?.agent.model).toBe(provider.id);
    expect(requests[0]?.tools).toEqual([]);
  });

  it("draws every per-item call from the SAME task-wide spend ledger bound to the provider", async () => {
    const { provider: base } = recordingProvider();
    const hardBudgetProvider: ModelProvider = {
      ...base,
      honorsMaxOutputTokens: true,
      billing: "free",
      hardBudget: { estimateInputTokens: () => 10 }
    };
    const ledger = createSpendBudgetLedger({
      id: "test-ledger",
      policy: { maxRunTokens: 1_000, reserveOutputTokens: 5 }
    });
    const budgeted = createSpendBudgetedModelProvider(hardBudgetProvider, ledger);
    expect(spendBudgetLedgerForProvider(budgeted)).toBe(ledger);

    const tool = createWideResearchTool({ provider: budgeted });
    const out = (await tool.execute(
      { items: ["a", "b", "c"], instruction: "Summarize", concurrency: 1 },
      noContext
    )) as { succeeded: number };

    expect(out.succeeded).toBe(3);
    // 3 items × (10 input + 5 output settled usage) — the ledger metered every per-item call.
    expect(ledger.snapshot().totalTokens).toBe(45);
  });

  it("an exhausted shared budget fails the remaining items honestly instead of aborting or pretending", async () => {
    const { provider: base } = recordingProvider();
    const hardBudgetProvider: ModelProvider = {
      ...base,
      honorsMaxOutputTokens: true,
      billing: "free",
      hardBudget: { estimateInputTokens: () => 10 }
    };
    // Room for exactly one 15-token item; every later reservation is refused.
    const ledger = createSpendBudgetLedger({
      id: "test-ledger-tight",
      policy: { maxRunTokens: 20, reserveOutputTokens: 5 }
    });
    const budgeted = createSpendBudgetedModelProvider(hardBudgetProvider, ledger);
    const tool = createWideResearchTool({ provider: budgeted });
    const out = (await tool.execute(
      { items: ["a", "b", "c"], instruction: "Summarize", concurrency: 1 },
      noContext
    )) as { succeeded: number; failed: number; results: { ok: boolean; error?: string }[] };

    expect(out.succeeded).toBe(1);
    expect(out.failed).toBe(2);
    expect(out.results.filter((r) => !r.ok).every((r) => typeof r.error === "string" && r.error.length > 0)).toBe(true);
    expect(ledger.snapshot().totalTokens).toBe(15);
  });

  it("a pre-aborted construction signal resolves items as aborted failures", async () => {
    const { provider, requests } = recordingProvider();
    const controller = new AbortController();
    controller.abort();
    const tool = createWideResearchTool({ provider, signal: controller.signal });
    const out = (await tool.execute(
      { items: ["a", "b"], instruction: "Summarize" },
      noContext
    )) as { failed: number; results: { error?: string }[] };

    expect(out.failed).toBe(2);
    expect(out.results.every((r) => r.error === "aborted")).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it("the CALLING run's signal stops the sweep too — an interactive Esc reaches the fan-out", async () => {
    // Interactive hosts build this tool once, with no construction signal; the only cancel they
    // have is the run's own signal on the execution context. It must reach the per-item calls.
    const { provider, requests } = recordingProvider();
    const tool = createWideResearchTool({ provider });
    const controller = new AbortController();
    controller.abort();
    const out = (await tool.execute(
      { items: ["a", "b", "c"], instruction: "Summarize" },
      { signal: controller.signal } as ToolExecutionContext
    )) as { failed: number; results: { error?: string }[] };

    expect(out.failed).toBe(3);
    expect(out.results.every((r) => r.error === "aborted")).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it("forwards the calling run's signal to every per-item model call", async () => {
    const { provider, requests } = recordingProvider();
    const tool = createWideResearchTool({ provider });
    const controller = new AbortController();
    await tool.execute(
      { items: ["a", "b"], instruction: "Summarize" },
      { signal: controller.signal } as ToolExecutionContext
    );
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.signal === controller.signal)).toBe(true);
  });

  it("still refuses an empty items array or instruction", async () => {
    const { provider } = recordingProvider();
    const tool = createWideResearchTool({ provider });
    expect(((await tool.execute({ items: [], instruction: "x" }, noContext)) as { error?: string }).error).toBeDefined();
    expect(((await tool.execute({ items: ["a"], instruction: " " }, noContext)) as { error?: string }).error).toBeDefined();
  });
});

describe("runWideResearch — edge cases and invariants", () => {
  it("an empty item list resolves to an empty report without calling the worker", async () => {
    let calls = 0;
    const report = await runWideResearch({ items: [], worker: async () => { calls += 1; return 1; } });
    expect(report).toEqual({ total: 0, succeeded: 0, failed: 0, results: [] });
    expect(calls).toBe(0);
  });

  it("invariants hold over generated failure patterns: order, counts, indexes, one call per item", async () => {
    let seed = 11;
    const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let run = 0; run < 40; run++) {
      const n = rnd(25);
      const failing = new Set(Array.from({ length: n }, (_, i) => i).filter(() => rnd(3) === 0));
      const calls = new Array<number>(n).fill(0);
      const report = await runWideResearch({
        items: Array.from({ length: n }, (_, i) => i),
        concurrency: 1 + rnd(8),
        worker: async (item, index) => {
          calls[index]! += 1;
          await new Promise((r) => setTimeout(r, rnd(3)));
          if (failing.has(item)) throw new Error(`bad ${item}`);
          return item * 2;
        },
      });
      expect(report.total).toBe(n);
      expect(report.failed).toBe(failing.size);
      expect(report.succeeded + report.failed).toBe(n);
      expect(calls.every((c) => c === 1)).toBe(true);
      report.results.forEach((r, i) => {
        expect(r.index).toBe(i);
        expect(r.item).toBe(i);
        expect(r.ok).toBe(!failing.has(i));
        if (r.ok) expect(r.output).toBe(i * 2); else expect(r.error).toBe(`bad ${i}`);
      });
    }
  });

  it("stringifies a non-Error throw", async () => {
    const report = await runWideResearch({ items: [1], worker: async () => { throw "plain string"; } });
    expect(report.results[0]).toMatchObject({ ok: false, error: "plain string" });
  });

  it("a throwing onItemDone callback never breaks the sweep", async () => {
    const report = await runWideResearch({
      items: [1, 2, 3], worker: async (n) => n,
      onItemDone: () => { throw new Error("progress sink broke"); },
    });
    expect(report.succeeded).toBe(3);
  });

  it("an abort in the middle fails the not-yet-started items as aborted and keeps finished ones", async () => {
    const controller = new AbortController();
    const report = await runWideResearch({
      items: [0, 1, 2, 3, 4], concurrency: 1, signal: controller.signal,
      worker: async (n) => { if (n === 1) controller.abort(); return n; },
    });
    expect(report.results.map((r) => r.ok)).toEqual([true, true, false, false, false]);
    expect(report.results[3]).toMatchObject({ error: "aborted" });
    expect(report.failed).toBe(3);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -3, 0.2])("a concurrency of %s still completes every item", async (concurrency) => {
    const report = await runWideResearch({ items: [1, 2, 3], concurrency, worker: async (n) => n });
    expect(report.succeeded).toBe(3);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])("a non-finite concurrency (%s) falls back to the DEFAULT width, not the maximum", async (concurrency) => {
    let live = 0, peak = 0;
    const n = OMEGA_FAN_OUT_MAX_CONCURRENCY + 8;
    await runWideResearch({
      items: Array.from({ length: n }, (_, i) => i), concurrency,
      worker: async () => { live += 1; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live -= 1; },
    });
    expect(peak).toBe(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
  });
});

describe("wide_research tool — input handling", () => {
  const echo: ModelProvider = {
    id: "echo", supports: ["text"] as const,
    async generate(request) {
      const last = request.messages.at(-1)!;
      return { content: `echo:${String(last.content).split("Item: ").pop()}` };
    },
  };
  const exec = (tool: ReturnType<typeof createWideResearchTool>, input: unknown) =>
    tool.execute(input as never, {} as ToolExecutionContext) as Promise<Record<string, unknown>>;

  it("drops non-string items but still sweeps the strings", async () => {
    const r = await exec(createWideResearchTool({ provider: echo }), { items: ["a", 4, null, "b"], instruction: "do" });
    expect(r.total).toBe(2);
    expect((r.results as Array<{ output: string }>).map((x) => x.output)).toEqual(["echo:a", "echo:b"]);
  });

  it("refuses when every item is a non-string, a non-array, or the instruction is whitespace", async () => {
    const tool = createWideResearchTool({ provider: echo });
    for (const input of [{ items: [1, 2], instruction: "x" }, { items: "a", instruction: "x" }, { items: ["a"], instruction: "  " }, { items: ["a"] }, {}]) {
      expect(await exec(tool, input)).toHaveProperty("error");
    }
  });

  it("accepts exactly maxItems and refuses maxItems + 1 without calling the model", async () => {
    let calls = 0;
    const counting: ModelProvider = { id: "c", supports: ["text"] as const, async generate() { calls += 1; return { content: "ok" }; } };
    const tool = createWideResearchTool({ provider: counting, maxItems: 3 });
    expect((await exec(tool, { items: ["1", "2", "3"], instruction: "x" })).total).toBe(3);
    expect(calls).toBe(3);
    expect(await exec(tool, { items: ["1", "2", "3", "4"], instruction: "x" })).toHaveProperty("error");
    expect(calls).toBe(3);
  });

  it("reports partial failures per item with the error text and the real width", async () => {
    const flaky: ModelProvider = {
      id: "flaky", supports: ["text"] as const,
      async generate(request) {
        if (String(request.messages.at(-1)!.content).endsWith("Item: bad")) throw new Error("upstream 500");
        return { content: "fine" };
      },
    };
    const r = await exec(createWideResearchTool({ provider: flaky, defaultConcurrency: 2 }), { items: ["ok", "bad", "ok2"], instruction: "x" });
    expect(r).toMatchObject({ total: 3, succeeded: 2, failed: 1, concurrency: 2 });
    expect((r.results as Array<Record<string, unknown>>)[1]).toEqual({ item: "bad", ok: false, error: "upstream 500" });
  });

  it("includes the instruction and the item in each prompt", async () => {
    const prompts: string[] = [];
    const spy: ModelProvider = { id: "s", supports: ["text"] as const, async generate(request) { prompts.push(String(request.messages[0]!.content)); return { content: "x" }; } };
    await exec(createWideResearchTool({ provider: spy }), { items: ["acme"], instruction: "Summarise the company." });
    expect(prompts).toEqual(["Summarise the company.\n\nItem: acme"]);
  });

  it("an empty model reply is an invalid item, never successful empty output", async () => {
    const empty: ModelProvider = { id: "e", supports: ["text"] as const, async generate() { return { content: [] }; } };
    const r = await exec(createWideResearchTool({ provider: empty }), { items: ["a"], instruction: "x" });
    expect(r).toMatchObject({ total: 1, succeeded: 0, failed: 1 });
    expect((r.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      item: "a", ok: false, error: expect.stringContaining("no visible text")
    });
    expect((r.results as Array<Record<string, unknown>>)[0]).not.toHaveProperty("output");
  });
});

describe("wide_research says that it looks nothing up", () => {
  const CAUTION = "I answer from memory and have not checked this against a source.";
  const provider: ModelProvider = {
    id: "p",
    supports: ["text"],
    generate: async () => ({ content: `${"A laptop. ".repeat(800)}${CAUTION}` })
  };

  it("in its description, before a model chooses it", () => {
    const { description } = createWideResearchTool({ provider });
    expect(description).toContain("nothing is looked up, no search, no web page, no file");
    expect(description).toContain("use web_search and web_fetch, or helpers that have them");
    expect(description).not.toMatch(/research N companies|summarize N docs/u);
  });

  it("at the beginning of its report, with each worker's own caution whole", async () => {
    const report = (await createWideResearchTool({ provider }).execute(
      { items: ["one", "two"], instruction: "Name a good laptop." },
      {} as never
    )) as { results: { output: string }[] };
    expect(JSON.stringify(report)).toMatch(
      /^\{"note":"Nothing was looked up: no page was opened\. Do not name sources as if they had been read\./u
    );
    for (const { output } of report.results) expect(output.endsWith(CAUTION)).toBe(true);
  });

  it("in the same bytes each time, so that the tools in a prompt stay as they are", () => {
    const told = (): string => {
      const { name, description, inputSchema } = createWideResearchTool({ provider });
      return JSON.stringify({ name, description, inputSchema });
    };
    expect(told()).toBe(told());
  });
});
