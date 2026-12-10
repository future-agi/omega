import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelCallLimitMiddleware, toolCallLimitMiddleware } from "./call-limit-middleware.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelRequest, ModelResponse } from "./types.js";

// A run's model-call and tool-call limits count per runtime.run, so each durable attempt would start them again from 0.
// Attempt 1 checkpoints a tool turn and then fails with a retryable 429; under such a limit the durable run ends there
// instead of granting a second attempt with fresh counts. Deterministic fixtures only (scripted provider, fake Date).

const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const agent = (tool: string): AgentSpec => ({
  id: "limits", name: "Limits", instructions: "Answer.", model: "script", tools: [tool], sandbox: { mode: "none" }
});
const toolResults = (request: ModelRequest): number => request.messages.filter((message) => message.role === "tool").length;

/**
 * A model that asks for `tool` until it has seen two results, then answers. Its second request fails once with a
 * retryable 429, after the first tool turn has been checkpointed.
 */
function script(tool: string) {
  const counts = { sent: 0 };
  let busyOnce = true;
  const generate = async (request: ModelRequest): Promise<ModelResponse> => {
    counts.sent += 1;
    const seen = toolResults(request);
    if (seen === 1 && busyOnce) {
      busyOnce = false;
      throw new ModelProviderHttpError("busy", 429, 100);
    }
    if (seen < 2) return { content: "", toolCalls: [{ id: `call-${seen}`, name: tool, arguments: {} }] };
    return { content: "done" };
  };
  return { counts, generate };
}

function controller(store: runs.DurableRunStore, tool: { name: string; readOnly: boolean }, options: Partial<OmegaRuntimeOptions>) {
  const { counts, generate } = script(tool.name);
  const execute = vi.fn(async () => "ok");
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    trace, maxTurns: 10,
    providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }),
    tools: new ToolRegistry().register(defineTool({
      name: tool.name, description: "Use the tool.", inputSchema: { type: "object", properties: {} },
      ...(tool.readOnly ? { annotations: { readOnly: true } } : {}), execute
    })),
    ...options
  });
  return { worker: new runs.DurableRunController({ store, runtime, trace }), counts, execute };
}

function retryState(record: runs.DurableRunRecord | undefined): Record<string, unknown> {
  return (record?.metadata?.durableRunRetry ?? {}) as Record<string, unknown>;
}

describe.each(["memory", "file"] as const)("durable run retry under per-run call limits (%s)", (kind) => {
  let dir: string | undefined;
  let reopen: () => runs.DurableRunStore;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
    if (kind === "memory") {
      const store = new runs.InMemoryDurableRunStore();
      reopen = () => store;
    } else {
      dir = await mkdtemp(join(tmpdir(), "omega-retry-call-limits-"));
      const file = join(dir, "runs.json");
      reopen = () => new runs.FileDurableRunStore(file);
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Starts the run and drives every later attempt the controller grants. */
  async function drive(worker: runs.DurableRunController, tool: string): Promise<runs.DurableRunRecord> {
    let record = await worker.start(agent(tool), { input: "go" }, { retry });
    for (let step = 1; step <= retry.maxAttempts && record.status === "queued"; step += 1) {
      vi.setSystemTime(epoch + step * 3_600_000);
      record = (await worker.dispatchNext()) ?? record;
    }
    expect(await worker.dispatchNext()).toBeUndefined();
    return record;
  }

  it("runs a side-effecting tool limited by toolCallLimits to 1 call at most once over the durable run", async () => {
    const { worker, execute } = controller(reopen(), { name: "charge", readOnly: false }, { toolCallLimits: { charge: 1 } });
    const record = await drive(worker, "charge");
    expect(execute.mock.calls.length).toBeLessThanOrEqual(1);
    expect(record.status).toBe("failed");
    const state = retryState(await reopen().get(record.id));
    expect(state.notBefore).toBeUndefined();
    expect(state.limitRetryRefused).toContain("toolCallLimits");
  });

  it("sends at most maxModelCalls model requests over the durable run", async () => {
    const { worker, counts } = controller(reopen(), { name: "lookup", readOnly: true }, { maxModelCalls: 2 });
    const record = await drive(worker, "lookup");
    expect(counts.sent).toBeLessThanOrEqual(2);
    expect(record.status).toBe("failed");
    expect(retryState(await reopen().get(record.id)).limitRetryRefused).toContain("maxModelCalls 2");
  });

  it("sends at most a modelCallLimitMiddleware runLimit of model requests over the durable run", async () => {
    const { worker, counts } = controller(reopen(), { name: "lookup", readOnly: true }, {
      middleware: [modelCallLimitMiddleware({ runLimit: 2, exitBehavior: "error" })]
    });
    const record = await drive(worker, "lookup");
    expect(counts.sent).toBeLessThanOrEqual(2);
    expect(record.status).toBe("failed");
    expect(retryState(await reopen().get(record.id)).limitRetryRefused).toContain("model-call-limit");
  });

  it("runs a side-effecting tool limited by a toolCallLimitMiddleware runLimit of 1 at most once over the durable run", async () => {
    const { worker, execute } = controller(reopen(), { name: "charge", readOnly: false }, {
      middleware: [toolCallLimitMiddleware({ runLimit: 1, toolName: "charge", exitBehavior: "error" })]
    });
    const record = await drive(worker, "charge");
    expect(execute.mock.calls.length).toBeLessThanOrEqual(1);
    expect(record.status).toBe("failed");
    expect(retryState(await reopen().get(record.id)).limitRetryRefused).toContain("tool-call-limit");
  });

  it("still retries the same failure when the runtime enforces no per-run call limit", async () => {
    const { worker, counts, execute } = controller(reopen(), { name: "charge", readOnly: false }, {});
    const record = await drive(worker, "charge");
    expect(record.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(counts.sent).toBe(4);
    expect(retryState(await reopen().get(record.id)).limitRetryRefused).toBeUndefined();
  });
});
