import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

const agent: AgentSpec = { id: "retry", name: "Retry", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 2, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };

function fixture(store: runs.DurableRunStore, generate: ModelProvider["generate"], defaults = {}, runtimeOptions: Pick<OmegaRuntimeOptions, "guardrailChecks"> = {}) {
  const trace = new InMemoryTraceSink();
  const lookup = vi.fn(async () => "recorded value");
  const runtime = new OmegaRuntime({
    ...runtimeOptions, trace,
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Read a value.", inputSchema: { type: "object", properties: {} }, execute: lookup
    }))
  });
  return { runs: new runs.DurableRunController({ store, runtime, trace, ...defaults }), lookup };
}

describe.each(["memory", "file"] as const)("durable run retries (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-retry-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("resumes at the committed tool turn on attempt two across workers", async () => {
    const calls: string[] = [];
    const generate: ModelProvider["generate"] = async (request) => {
      if (!request.messages.some((message) => message.role === "tool")) {
        calls.push("lookup");
        return { content: "", toolCalls: [{ id: "read", name: "lookup", arguments: {} }] };
      }
      calls.push("answer");
      if (calls.filter((call) => call === "answer").length === 1) throw new runs.Retryable("connection reset");
      return { content: "value confirmed" };
    };
    const first = fixture(reopen(), generate);
    const queued = await first.runs.start({ ...agent, tools: ["lookup"] }, { input: "Read the value." }, { retry });
    expect(calls).toEqual(["lookup", "answer"]);
    expect(queued).toMatchObject({ status: "queued", metadata: { durableRunRetry: { attempt: 2, notBefore: new Date(epoch + 100).toISOString() } } });
    const next = fixture(reopen(), generate);
    vi.setSystemTime(epoch + 99);
    expect(await next.runs.dispatchNext()).toBeUndefined();
    vi.setSystemTime(epoch + 100);
    expect(await next.runs.dispatchNext()).toMatchObject({ id: queued.id, status: "succeeded", output: { content: "value confirmed" } });
    expect(calls).toEqual(["lookup", "answer", "answer"]);
    expect(first.lookup).toHaveBeenCalledTimes(1);
    expect(next.lookup).not.toHaveBeenCalled();
  });

  it("multiplies and caps successive delays and stops exactly at maxAttempts", async () => {
    const fail = vi.fn(async () => { throw new runs.Retryable("connection reset"); });
    const worker = fixture(reopen(), fail, { retry: { ...retry, maxAttempts: 4 } }).runs;
    const job = await worker.submit(agent, { input: "go" });
    let now = epoch;
    for (const [i, delay] of [100, 200, 250].entries()) {
      expect(await worker.dispatchNext()).toMatchObject({ id: job.id, status: "queued", metadata: { durableRunRetry: {
        attempt: i + 2, notBefore: new Date(now + delay).toISOString()
      } } });
      now += delay;
      vi.setSystemTime(now - 1);
      expect(await worker.dispatchNext()).toBeUndefined();
      expect(fail).toHaveBeenCalledTimes(i + 1);
      vi.setSystemTime(now);
    }
    expect(await worker.dispatchNext()).toMatchObject({ id: job.id, status: "failed", error: "connection reset" });
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(fail).toHaveBeenCalledTimes(4);
  });

  it("does not replace a parked retry's input or checkpoints before its eligibility time", async () => {
    const run = fixture(reopen(), async () => { throw new runs.Retryable("connection reset"); }).runs;
    const queued = await run.start(agent, { input: "Original" }, { retry });
    const parked = await run.pause(queued.id);
    await expect(run.resume(queued.id, { input: { input: "Replacement" } })).rejects.toThrow();
    expect(await reopen().get(queued.id)).toEqual(parked);
  });

  it("rechecks the original input against guardrails when retrying a committed tool turn", async () => {
    const asked = "Read the value.";
    let failOnce = true;
    const seen: string[] = [];
    const run = fixture(reopen(), async request => {
      if (!request.messages.some(m => m.role === "tool")) return { content: "", toolCalls: [{ id: "read", name: "lookup", arguments: {} }] };
      if (failOnce) { failOnce = false; throw new runs.Retryable("connection reset"); }
      return { content: "confirmed" };
    }, {}, { guardrailChecks: [{ id: "request", stages: ["input"], check: ({ text }) => {
      seen.push(text);
      return text === asked ? { action: "pass" } : { action: "block", reason: "different request" };
    } }] }).runs;
    const job = await run.start({ ...agent, tools: ["lookup"], guardrails: [{ id: "request", description: "Check request", severity: "block" }] }, { input: asked }, { retry });
    expect(job.status).toBe("queued");
    vi.setSystemTime(epoch + 100);
    expect(await run.dispatchNext()).toMatchObject({ status: "succeeded", output: { content: "confirmed" } });
    expect(seen).toEqual([asked, asked]);
  });

  it("fails a NonRetryable error at once despite the retry policy", async () => {
    expect(Object.hasOwn(runs, "NonRetryable")).toBe(true);
    const fail = vi.fn(async () => { throw new runs.NonRetryable("invalid job"); });
    const worker = fixture(reopen(), fail).runs;
    expect(await worker.start(agent, { input: "go" }, { retry })).toMatchObject({ status: "failed", error: "invalid job" });
    vi.setSystemTime(epoch + 10_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it("honours the provider's Retry-After even when it exceeds the configured cap", async () => {
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockRejectedValueOnce(new ModelProviderHttpError("busy", 429, 2_000))
      .mockResolvedValue({ content: "done" });
    const worker = fixture(reopen(), generate).runs;
    const queued = await worker.start(agent, { input: "go" }, { retry });
    expect(queued).toMatchObject({ status: "queued", metadata: { durableRunRetry: { notBefore: new Date(epoch + 2_000).toISOString() } } });
    vi.setSystemTime(epoch + 1_999);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    vi.setSystemTime(epoch + 2_000);
    expect(await worker.dispatchNext()).toMatchObject({ id: queued.id, status: "succeeded" });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("retains single-dispatch failure without a retry option or a committed turn", async () => {
    const fail = vi.fn(async () => { throw new Error("connection reset"); });
    const worker = fixture(reopen(), fail).runs;
    const job = await worker.submit(agent, { input: "go" });
    expect(job.checkpoints).toEqual([]);
    expect(await worker.dispatchNext()).toMatchObject({ id: job.id, status: "failed", error: "connection reset" });
    vi.setSystemTime(epoch + 10_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(fail).toHaveBeenCalledTimes(1);
  });
});

// `omega run --durable --no-mcp` stores omegaRunMcpMode "off" on the record, and the `omega worker` that claims the run
// starts no MCP server for it (packages/cli/src/run-mcp.ts). Like durableRunRetry, the key is reserved: caller metadata
// on submit or on a claim cannot set it to any other value, so it cannot turn the servers back on for such a run.
describe("the omegaRunMcpMode metadata key is reserved", () => {
  const MODE_KEY = "omegaRunMcpMode";
  const answer = () => vi.fn<ModelProvider["generate"]>(async () => ({ content: "done" }));

  it("refuses caller metadata that sets it to a value other than off, on submit and on a claim", async () => {
    const store = new runs.InMemoryDurableRunStore();
    const generate = answer();
    const { runs: controller } = fixture(store, generate);
    for (const value of ["auto", "config", "on", null, 1]) {
      await expect(controller.submit(agent, { input: "Answer." }, { metadata: { [MODE_KEY]: value } })).rejects.toThrow(`${MODE_KEY} is reserved`);
    }
    expect(await store.list()).toEqual([]);
    const queued = await controller.submit(agent, { input: "Answer." }, { metadata: { [MODE_KEY]: "off" } });
    await expect(controller.dispatch(queued.id, { metadata: { [MODE_KEY]: "auto" } })).rejects.toThrow(`${MODE_KEY} is reserved`);
    await expect(new runs.DurableRunWorker({ controller, maxRuns: 1, idleTimeoutMs: 0, metadata: { [MODE_KEY]: "config" } }).run()).rejects.toThrow(`${MODE_KEY} is reserved`);
    expect(await store.get(queued.id)).toMatchObject({ status: "queued", metadata: { [MODE_KEY]: "off" } });
    expect(generate).not.toHaveBeenCalled();
    expect(await controller.dispatch(queued.id, { metadata: { [MODE_KEY]: "off" } })).toMatchObject({ status: "succeeded", metadata: { [MODE_KEY]: "off" } });
  });
});
