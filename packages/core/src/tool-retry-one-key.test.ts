import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { toolRetryMiddleware } from "./prebuilt-retry.js";
import { captureOneKeyGatewayEvidence, startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, JsonValue, ModelResponse } from "./types.js";

// A tool attempt that may have sent a one-key model request is not retried by the registry's `toolRetry` or by
// `toolRetryMiddleware`, even when `retryOn` accepts the failure. Public synthetic fixtures only: in-process stubs, no
// endpoint is contacted.

const agent: AgentSpec = {
  id: "one-key-tool-retry", name: "One-key tool retry", instructions: "Help the caller.",
  model: "one-key-tool-retry-model", tools: ["lookup"], sandbox: { mode: "none" }
};
const responses: ModelResponse[] = [
  { content: "", toolCalls: [{ id: "lookup-1", name: "lookup", arguments: {} }] }, { content: "Done." }
];

async function gatewayFailure(): Promise<Error> {
  const response = new Response("{}", { status: 503, headers: { "content-type": "application/json", "x-agentcc-dispatched": "true" } });
  captureOneKeyGatewayEvidence(response);
  return modelProviderHttpError("one-key", response);
}

type Body = (call: number) => Promise<JsonValue>;
const bodies: Record<string, Body> = {
  "sends a one-key request, then fails": async () => {
    startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
    throw new Error("503 service unavailable after the request");
  },
  "throws a dispatched one-key failure": async () => { throw await gatewayFailure(); }
};

async function run(body: Body, retry: { middleware?: RuntimeMiddleware; toolRetry?: boolean; sleep?: () => Promise<void> }) {
  let calls = 0, turn = 0;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: agent.model, supports: ["text"],
      async generate() { return responses[Math.min(turn++, 1)]!; }
    }),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Calls a one-key model.", annotations: { readOnly: true },
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => body(++calls)
    })),
    ...(retry.middleware === undefined ? {} : { middleware: [retry.middleware] })
  });
  const output = await runtime.run(agent, { input: "Read." },
    retry.toolRetry === true ? { toolRetry: { maxRetries: 3, jitter: false, sleep: retry.sleep ?? (async () => undefined), retryOn: () => true } } : {});
  return { calls, result: output.toolResults[0] };
}

describe("registry toolRetry and a one-key request the tool attempt may have sent", () => {
  for (const [name, body] of Object.entries(bodies)) {
    it(`runs once when the tool ${name}, with a retryOn that accepts every error`, async () => {
      const { calls, result } = await run(body, { toolRetry: true });
      expect(calls).toBe(1);
      expect(result).toMatchObject({ ok: false });
    });
  }

  it("retries when the tool sent no one-key request (control)", async () => {
    const { calls, result } = await run(async (call) => {
      if (call < 3) throw new Error("503 service unavailable");
      return "recovered";
    }, { toolRetry: true });
    expect(calls).toBe(3);
    expect(result).toMatchObject({ ok: true, content: "recovered" });
  });
});

describe("toolRetryMiddleware and a one-key request the tool attempt may have sent", () => {
  it("runs once when the tool sends a one-key request, then fails, with a retryOn that accepts every result", async () => {
    let asked = 0;
    const { calls, result } = await run(bodies["sends a one-key request, then fails"]!, {
      middleware: toolRetryMiddleware({ maxAttempts: 4, retryOn: () => { asked += 1; return true; } })
    });
    expect(calls).toBe(1);
    expect(asked).toBe(0);
    expect(result).toMatchObject({ ok: false, metadata: { attempts: 1 } });
  });

  it("runs once when a retry sends a one-key request, then fails", async () => {
    const { calls, result } = await run(async (call) => {
      if (call === 1) throw new Error("503 service unavailable");
      startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
      throw new Error("503 service unavailable after the request");
    }, { middleware: toolRetryMiddleware({ maxAttempts: 4, retryOn: () => true }) });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: false, metadata: { attempts: 2 } });
  });

  it("retries when the tool sent no one-key request (control)", async () => {
    const { calls, result } = await run(async (call) => {
      if (call < 3) throw new Error("503 service unavailable");
      return "recovered";
    }, { middleware: toolRetryMiddleware({ maxAttempts: 4, retryOn: () => true }) });
    expect(calls).toBe(3);
    expect(result).toMatchObject({ ok: true, content: "recovered", metadata: { attempts: 3 } });
  });
});

// The failed attempt's child sends its one-key request while the retry waits: the record is read again after the wait.
describe("a one-key request a failed tool attempt's child sends during the retry wait", () => {
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const late: Body = async (call) => {
    if (call === 1) setTimeout(() => { startOneKeyGatewayAttempt((text) => text).response({ dispatched: true }); }, 30);
    throw new Error("503 service unavailable");
  };

  it("ends the registry toolRetry with one call", async () => {
    const { calls, result } = await run(late, { toolRetry: true, sleep: () => pause(120) });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ ok: false });
  });

  it("ends toolRetryMiddleware with one call", async () => {
    const { calls, result } = await run(late, { middleware: toolRetryMiddleware({ maxAttempts: 2, retryOn: () => true, backoffMs: () => 120 }) });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ ok: false, metadata: { attempts: 1 } });
  });
});
