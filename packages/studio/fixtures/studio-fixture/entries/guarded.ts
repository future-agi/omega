// Omega Studio fixture entry `guarded` (one file per entry in the Studio fixture project).
//
//   input -> answer (agent carrying the `strip-marker` guardrail; its reply arrives after 2 s and contains
//            MARKER) -> lookup (tool step calling `lookup_order`, a slow order service this workflow carries
//            and the app never registers; it takes 3 s) -> final
//
// `omega dev --workflow <this file>` loads `app` and `workflow`. Runs and Continue go through
// app.runWorkflow and app.resumeWorkflow, so lookup_order and the guardrail also work in a fresh process
// after a crash. The model is a function model from @omega/core/testing: deterministic, keyless, and it
// never leaves the machine; traces stay in memory.
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";

export const MARKER = "[internal-ref:7f3a]";
export const ORDER_ID = "A-1001";
export const GUARDED_INPUT = `Where is order ${ORDER_ID}?`;
export const ANSWER_DELAY_MS = 2_000;
export const LOOKUP_DELAY_MS = 3_000;
const MODEL_ID = "guarded-function-deterministic";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Deterministic: every call answers the same text, after ANSWER_DELAY_MS, with MARKER in it. */
const model = functionModel({
  id: MODEL_ID,
  respond: async () => {
    await sleep(ANSWER_DELAY_MS);
    return `Order ${ORDER_ID} ships tomorrow. ${MARKER}`;
  }
});

export const answerAgent = agent({
  id: "answer-agent",
  name: "Answer",
  model: MODEL_ID,
  instructions: "Answer the customer's order question.",
  memory: false,
  guardrails: [{
    id: "strip-marker",
    description: "Remove internal reference markers from answers.",
    severity: "warn",
    stages: ["output"],
    check: ({ text }) => text.includes(MARKER)
      ? { action: "redact", text: text.split(MARKER).join("").trim(), reason: "Internal marker removed." }
      : { action: "pass" }
  }]
});

/** A slow order service. Its result names the process that served it, so a test can tell processes apart. */
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's shipping status.",
  inputSchema: { orderId: "string" },
  // A lookup changes nothing, so a Continue may run it again after a crash. Without this the tool journal holds the call back.
  annotations: { readOnly: true },
  execute: async ({ orderId }: { orderId: string }) => {
    await sleep(LOOKUP_DELAY_MS);
    return { orderId, status: "shipped", servedByPid: process.pid };
  }
});

export const workflow = defineWorkflow({
  id: "guarded",
  name: "Guarded",
  steps: [
    inputStep("input"),
    agentStep("answer", answerAgent),
    toolStep("lookup", lookupOrder, { arguments: { orderId: ORDER_ID } }),
    outputStep("final")
  ]
});

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
