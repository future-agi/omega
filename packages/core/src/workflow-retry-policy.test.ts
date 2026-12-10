import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  type JsonObject,
  type JsonValue
} from "./index.js";

// A step's `retry` takes `backoffFactor` (default 1, a fixed wait), `maxIntervalMs` (default 30000), `jitter` and
// `retryOn`. `{ maxAttempts, backoffMs }` alone waits as before.

type Retry = { maxAttempts?: number; backoffMs?: number; backoffFactor?: number; maxIntervalMs?: number; jitter?: boolean; retryOn?: (error: unknown) => boolean };

function fixture(retry: Retry | object, failures: number, error: () => unknown = () => new Error("boom")) {
  const starts: number[] = [];
  const errors: unknown[] = [];
  const tool = defineTool({
    name: "flaky", description: "Fails the first calls.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: (_input: JsonObject): JsonValue => {
      starts.push(Date.now());
      if (starts.length <= failures) { const thrown = error(); errors.push(thrown); throw thrown; }
      return { ok: true, calls: starts.length };
    }
  });
  const build = () => defineWorkflow({
    id: "retry-flow", name: "Retry",
    steps: [inputStep(), toolStep("work", tool, { retry: retry as never }), outputStep("output")]
  }).workflow;
  const runner = () => new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools: new ToolRegistry().register(tool) })
  });
  const waits = () => starts.slice(1).map((at, index) => at - starts[index]!);
  return { build, runner, starts, errors, waits };
}

async function runWith(f: ReturnType<typeof fixture>, options: { signal?: AbortSignal } = {}) {
  const pending = f.runner().run(f.build(), { input: { go: true }, ...options });
  await vi.advanceTimersByTimeAsync(120_000);
  return pending;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "Date"] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("workflow step retry policy", () => {
  it("backoffFactor 2 doubles the wait: 100, 200, 400", async () => {
    const f = fixture({ maxAttempts: 4, backoffMs: 100, backoffFactor: 2, jitter: false }, 3);
    const run = await runWith(f);
    expect(run.status).toBe("succeeded");
    expect(f.waits()).toEqual([100, 200, 400]);
  });

  it("maxIntervalMs caps the wait", async () => {
    const f = fixture({ maxAttempts: 4, backoffMs: 100, backoffFactor: 2, maxIntervalMs: 250, jitter: false }, 3);
    await runWith(f);
    expect(f.waits()).toEqual([100, 200, 250]);
  });

  it("jitter scales each wait from zero to the computed wait", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const f = fixture({ maxAttempts: 4, backoffMs: 100, backoffFactor: 2, jitter: true }, 3);
    await runWith(f);
    expect(f.waits()).toEqual([50, 100, 200]);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const g = fixture({ maxAttempts: 3, backoffMs: 100, backoffFactor: 2, jitter: true }, 2);
    await runWith(g);
    expect(g.waits()).toEqual([0, 0]);
  });

  it("jitter is on when backoffFactor is set above 1 and jitter is not, and off without a factor", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const factor = fixture({ maxAttempts: 3, backoffMs: 100, backoffFactor: 2 }, 2);
    await runWith(factor);
    expect(factor.waits()).toEqual([50, 100]);
    const plain = fixture({ maxAttempts: 3, backoffMs: 100 }, 2);
    await runWith(plain);
    expect(plain.waits()).toEqual([100, 100]);
  });

  it("keeps the fixed wait of { maxAttempts, backoffMs } alone", async () => {
    const f = fixture({ maxAttempts: 3, backoffMs: 100 }, 2);
    const run = await runWith(f);
    expect(run.status).toBe("succeeded");
    expect(f.waits()).toEqual([100, 100]);
    const clamped = fixture({ maxAttempts: 2, backoffMs: 99_999 }, 1);
    await runWith(clamped);
    expect(clamped.waits()).toEqual([30_000]);
  });

  it("retryOn returning false stops after the first attempt and surfaces the error", async () => {
    const seen: unknown[] = [];
    const f = fixture({ maxAttempts: 4, backoffMs: 10, retryOn: (error: unknown) => { seen.push(error); return false; } }, 3);
    const run = await runWith(f);
    expect(f.starts).toHaveLength(1);
    expect(run.status).toBe("failed");
    expect(JSON.stringify(run)).toContain("boom");
    expect(seen).toHaveLength(1);
  });

  it("retryOn returning true retries, and sees each error", async () => {
    const seen: string[] = [];
    const f = fixture({ maxAttempts: 3, backoffMs: 10, retryOn: (error: unknown) => { seen.push((error as Error).message); return true; } }, 2);
    const run = await runWith(f);
    expect(run.status).toBe("succeeded");
    expect(f.starts).toHaveLength(3);
    expect(seen).toEqual(["boom", "boom"]);
  });

  it("a retryOn that throws stops the retries", async () => {
    const f = fixture({ maxAttempts: 4, backoffMs: 10, retryOn: () => { throw new Error("predicate failed"); } }, 3);
    const run = await runWith(f);
    expect(f.starts).toHaveLength(1);
    expect(run.status).toBe("failed");
  });

  it("a cancelled run is not retried even when retryOn returns true", async () => {
    const controller = new AbortController();
    const f = fixture({ maxAttempts: 4, backoffMs: 10, retryOn: () => true }, 3, () => { controller.abort(); return new Error("boom"); });
    const run = await runWith(f, { signal: controller.signal }).catch((error: unknown) => error);
    expect(f.starts).toHaveLength(1);
    expect(run).toBeDefined();
  });

  it("rejects a value it cannot use when the workflow is defined", () => {
    const build = (retry: object) => () => fixture(retry, 0).build();
    expect(build({ maxAttempts: 2, backoffFactor: 0.5 })).toThrow(/backoffFactor/);
    expect(build({ maxAttempts: 2, backoffFactor: "2" })).toThrow(/backoffFactor/);
    expect(build({ maxAttempts: 2, maxIntervalMs: -1 })).toThrow(/maxIntervalMs/);
    expect(build({ maxAttempts: 2, jitter: "yes" })).toThrow(/jitter/);
    expect(build({ maxAttempts: 2, retryOn: "always" })).toThrow(/retryOn/);
    expect(build({ maxAttempts: 2, backoffFactor: 2, jitter: true, maxIntervalMs: 5000, retryOn: () => true })).not.toThrow();
  });
});
