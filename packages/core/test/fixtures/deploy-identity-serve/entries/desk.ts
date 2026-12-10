// The deploy-identity fixture's one entry (W1-OSS-DEPLOY-IDENTITY): input -> answer (agent) -> final.
//
// The agent looks the order up with `lookup_order` (annotated readOnly) and answers. A question that says
// "hold" calls `hold` instead, which waits DEPLOY_IDENTITY_HOLD_MS (default 60 s, at most 10 minutes): a run
// in flight for a test that stops the server mid-run. The model is a function model: deterministic,
// keyless, and it never leaves the machine. Tracing to Future AGI turns on from FI_* in the environment,
// stamped with OMEGA_DEPLOY_* when they are set; the app's own sink keeps nothing.
import { agent, agentStep, createOmega, defineWorkflow, inputStep, InMemoryTraceSink, outputStep, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const MODEL_ID = "deploy-identity-function-deterministic";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const model = functionModel({
  id: MODEL_ID,
  respond: (request) => {
    if (request.messages.some((message) => message.role === "tool")) return "Order A-1042 has shipped.";
    const hold = JSON.stringify(request.messages).includes("hold");
    return { content: "", toolCalls: [{ id: "call_1", name: hold ? "hold" : "lookup_order", arguments: { orderId: "A-1042" } }] };
  }
});

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const hold = tool({
  name: "hold",
  description: "Hold the order for a while, then return.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: async ({ orderId }: { orderId: string }) => {
    const ms = Math.max(0, Math.min(Number(process.env.DEPLOY_IDENTITY_HOLD_MS ?? 60_000) || 0, 600_000));
    await sleep(ms);
    return { orderId, held: ms };
  }
});

const desk = agent({ id: "desk", name: "Order desk", model: MODEL_ID, instructions: "Answer order questions.", tools: [lookupOrder, hold], memory: false });

export const workflow = defineWorkflow({
  id: "desk",
  name: "Order desk",
  steps: [inputStep("input"), agentStep("answer", desk), outputStep("final")]
});

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
