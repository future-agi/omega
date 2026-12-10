import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, EchoModelProvider, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, type AgentWorkflow, type JsonValue } from "./index.js";
import { captureOneKeyGatewayEvidence, startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";
import { modelProviderHttpError } from "./model-provider-http-error.js";

// A graph workflow step with `retry` whose attempt timed out keeps running in the background. A one-key request that attempt
// sends before the next attempt starts ends the retrying. A tool error the registry rethrows (toolErrors "raise") is read
// like one it returns as a failed result. Public synthetic fixtures only: in-process stubs, no endpoint is contacted.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function gatewayFailure(kind: "dispatched" | "final"): Promise<Error> {
  const response = new Response("{}", { status: 503, headers: { "content-type": "application/json", "x-agentcc-dispatched": "true" } });
  captureOneKeyGatewayEvidence(response, kind === "final");
  return modelProviderHttpError("one-key", response);
}

function flow(retry: Record<string, unknown>, timeout?: number): AgentWorkflow {
  return {
    id: "one-key-late", name: "One-key late send", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "work", kind: "tool", config: { tool: "one_key_lookup", ...(timeout === undefined ? {} : { timeout }), retry } },
      { id: "final", kind: "output" }
    ],
    edges: [{ id: "a", source: "input", target: "work" }, { id: "b", source: "work", target: "final" }]
  } as AgentWorkflow;
}

async function run(body: (call: number) => Promise<JsonValue>, workflow: AgentWorkflow, options: { raise?: boolean; retryOn?: (error: unknown) => boolean } = {}) {
  let calls = 0;
  const tool = defineTool({
    name: "one_key_lookup", description: "Calls a one-key model.", inputSchema: { type: "object", additionalProperties: true },
    execute: async () => body(++calls)
  });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools: new ToolRegistry(options.raise === true ? { toolErrors: "raise" } : {}).register(tool) }),
    journal: false
  });
  const graph = options.retryOn === undefined ? workflow
    : { ...workflow, nodes: workflow.nodes.map((node) => node.id === "work" ? { ...node, retryOn: options.retryOn } : node) } as AgentWorkflow;
  const result = await runner.run(graph, { input: { go: true } });
  return { calls: () => calls, status: result.status };
}

describe("a timed-out step attempt that sends a one-key request before the next attempt", () => {
  it("runs once: the request is sent once", async () => {
    const sends: number[] = [];
    const result = await run(async (call) => {
      await sleep(80); // the body does not stop at the step timeout
      sends.push(call);
      startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
      throw new Error("model failed after the request");
    }, flow({ maxAttempts: 2, backoffMs: 150 }, 40));
    await sleep(200);
    expect(result.status).toBe("failed");
    expect(sends).toEqual([1]);
    expect(result.calls()).toBe(1);
  });

  it("still retries when the timed-out attempt sent nothing (control)", async () => {
    const result = await run(async (call) => {
      if (call === 1) await sleep(80);
      return { ok: call };
    }, flow({ maxAttempts: 2, backoffMs: 150 }, 40));
    await sleep(100);
    expect(result.status).toBe("succeeded");
    expect(result.calls()).toBe(2);
  });
});

describe("a tool step whose registry rethrows the tool's error", () => {
  for (const [name, retryOn] of [["the default retry", undefined], ["a retryOn that accepts every error", () => true]] as const) {
    for (const kind of ["dispatched", "final"] as const) {
      it(`runs once when the tool threw a ${kind} one-key failure, under ${name}`, async () => {
        const result = await run(async () => { throw await gatewayFailure(kind); }, flow({ maxAttempts: 3, backoffMs: 0 }), { raise: true, ...(retryOn === undefined ? {} : { retryOn }) });
        expect(result.status).toBe("failed");
        expect(result.calls()).toBe(1);
      });
    }
    it(`still retries a plain error, under ${name}`, async () => {
      const result = await run(async () => { throw new Error("plain"); }, flow({ maxAttempts: 3, backoffMs: 0 }), { raise: true, ...(retryOn === undefined ? {} : { retryOn }) });
      expect(result.status).toBe("failed");
      expect(result.calls()).toBe(3);
    });
  }
});
