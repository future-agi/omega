import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  agentStep,
  defineTool,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse
} from "./index.js";
import { captureOneKeyGatewayEvidence, startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import { OneKeyGatewayOutcomeUnknownError } from "./one-key-gateway-outcome.js";

// A graph workflow step with `retry` runs its tool or agent again after a failure. A step that may have sent a one-key
// model request (the gateway reported it as dispatched, unknown or final, or the request has no answer yet) runs once:
// another attempt could send that request a second time. A step's `retryOn` can only narrow this.
// Public synthetic fixtures only: the providers are in-process stubs, no endpoint is contacted, and every wait is zero.

type Retry = { maxAttempts?: number; backoffMs?: number; retryOn?: (error: unknown) => boolean };

/** A failed one-key model request carrying the evidence the one-key transport records, built the way the transport builds it. */
async function gatewayFailure(kind: "dispatched" | "final" | "not sent"): Promise<Error> {
  const headers: Record<string, string> = { "content-type": "application/json", "x-agentcc-dispatched": kind === "not sent" ? "false" : "true" };
  const response = new Response("{}", { status: 503, headers });
  captureOneKeyGatewayEvidence(response, kind === "final");
  return modelProviderHttpError("one-key", response);
}

/** A one-key request the gateway answered as sent, then a failure of the handler that carries no evidence. */
function sentThenPlainFailure(): never {
  startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
  throw new Error("lookup failed after the request");
}

/** A one-key request that succeeded (sent and settled), then a failure of the handler that carries no evidence. */
function succeededThenPlainFailure(): never {
  const request = startOneKeyGatewayAttempt((text) => text);
  request.response({ dispatched: true });
  request.settled(true);
  throw new Error("parsing the answer failed");
}

/** A one-key request with no answer yet, then a failure of the handler. */
function unansweredThenFailure(): never {
  startOneKeyGatewayAttempt((text) => text);
  throw new Error("lookup failed while the request was open");
}

/** A one-key request the gateway answered as not sent, then a failure of the handler. */
function notSentThenFailure(): never {
  startOneKeyGatewayAttempt((text) => text).response({ dispatched: false });
  throw new Error("lookup failed before the request was sent");
}

async function runToolStep(body: (call: number) => JsonValue | Promise<JsonValue>, retry: Retry = {}): Promise<{ calls: number; status: string }> {
  let calls = 0;
  const tool = defineTool({
    name: "one_key_lookup",
    description: "Calls a one-key model.",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async (_input: JsonObject): Promise<JsonValue> => {
      calls += 1;
      return body(calls);
    }
  });
  const workflow = defineWorkflow({
    id: "one-key-tool-flow",
    name: "One-key tool step",
    steps: [inputStep(), toolStep("work", tool, { retry: { maxAttempts: 3, backoffMs: 0, ...retry } }), outputStep("output")]
  }).workflow;
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools: new ToolRegistry().register(tool) }),
    journal: false
  });
  const run = await runner.run(workflow, { input: { go: true } });
  return { calls, status: run.status };
}

async function runAgentStep(generate: (call: number) => Promise<ModelResponse>, retry: Retry = {}): Promise<{ calls: number; status: string }> {
  let calls = 0;
  const provider: ModelProvider = {
    id: "one-key-stub-model",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      calls += 1;
      return generate(calls);
    }
  };
  const writer = agent({ id: "writer", name: "Writer", model: provider.id, instructions: "Answer.", memory: false });
  const flow = defineWorkflow({
    id: "one-key-agent-flow",
    name: "One-key agent step",
    steps: [agentStep("answer", writer, { retry: { maxAttempts: 3, backoffMs: 0, ...retry } })]
  });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() }),
    agents: flow.agents.map((item) => item.spec),
    journal: false
  });
  const run = await runner.run(flow.workflow, { input: "hello" });
  return { calls, status: run.status };
}

const policies: Array<[string, Retry]> = [
  ["the default retry", {}],
  ["a retryOn that accepts every error", { retryOn: () => true }]
];

for (const [name, policy] of policies) {
  describe(`graph workflow step retry and a one-key request that may have been sent, under ${name}`, () => {
    it("runs a tool step once when its one-key request was dispatched and failed", async () => {
      const failure = await gatewayFailure("dispatched");
      const { calls, status } = await runToolStep(() => { throw failure; }, policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs a tool step once when its one-key request failed with a final answer", async () => {
      const failure = await gatewayFailure("final");
      const { calls, status } = await runToolStep(() => { throw failure; }, policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs a tool step once when it sent a one-key request and then threw an error that carries no evidence", async () => {
      const { calls, status } = await runToolStep(() => sentThenPlainFailure(), policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs a tool step once when its one-key request succeeded and the step then threw", async () => {
      const { calls, status } = await runToolStep(() => succeededThenPlainFailure(), policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs a tool step once when its one-key request has no answer", async () => {
      const { calls, status } = await runToolStep(() => unansweredThenFailure(), policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs an agent step once when its model's one-key request was dispatched and failed", async () => {
      const failure = await gatewayFailure("dispatched");
      const { calls, status } = await runAgentStep(async () => { throw failure; }, policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs an agent step once when its model sent a one-key request and then threw an error that carries no evidence", async () => {
      const { calls, status } = await runAgentStep(async () => sentThenPlainFailure(), policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs an agent step once when its model's one-key request has an unknown outcome", async () => {
      const { calls, status } = await runAgentStep(async () => { throw new OneKeyGatewayOutcomeUnknownError(); }, policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });

    it("runs an agent step once when its model's one-key request has no answer", async () => {
      const { calls, status } = await runAgentStep(async () => unansweredThenFailure(), policy);
      expect(calls).toBe(1);
      expect(status).toBe("failed");
    });
  });

  describe(`graph workflow step retry controls, under ${name}`, () => {
    it("retries a tool step that throws a plain Error up to maxAttempts", async () => {
      const { calls, status } = await runToolStep(() => { throw new Error("busy"); }, policy);
      expect(calls).toBe(3);
      expect(status).toBe("failed");
    });

    it("retries a tool step until it succeeds after plain failures", async () => {
      const { calls, status } = await runToolStep((call) => {
        if (call < 3) throw new Error("busy");
        return { ok: true };
      }, policy);
      expect(calls).toBe(3);
      expect(status).toBe("succeeded");
    });

    it("retries a tool step whose one-key request the gateway reported as not sent", async () => {
      const failure = await gatewayFailure("not sent");
      const { calls, status } = await runToolStep(() => { throw failure; }, policy);
      expect(calls).toBe(3);
      expect(status).toBe("failed");
    });

    it("retries a tool step that started a one-key request answered as not sent and then threw", async () => {
      const { calls, status } = await runToolStep(() => notSentThenFailure(), policy);
      expect(calls).toBe(3);
      expect(status).toBe("failed");
    });

    it("retries an agent step whose model throws a plain Error up to maxAttempts", async () => {
      const { calls, status } = await runAgentStep(async () => { throw new Error("busy"); }, policy);
      expect(calls).toBe(3);
      expect(status).toBe("failed");
    });

    it("retries an agent step whose model's one-key request the gateway reported as not sent", async () => {
      const failure = await gatewayFailure("not sent");
      const { calls, status } = await runAgentStep(async () => { throw failure; }, policy);
      expect(calls).toBe(3);
      expect(status).toBe("failed");
    });
  });
}

describe("graph workflow step retry and a narrowing retryOn", () => {
  it("a retryOn that refuses an error stops a plain failure after one attempt", async () => {
    const { calls } = await runToolStep(() => { throw new Error("busy"); }, { retryOn: () => false });
    expect(calls).toBe(1);
  });

  it("a retryOn that refuses an error stops a not-sent one-key failure after one attempt", async () => {
    const failure = await gatewayFailure("not sent");
    const { calls } = await runToolStep(() => { throw failure; }, { retryOn: () => false });
    expect(calls).toBe(1);
  });
});
