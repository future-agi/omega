// The order desk both living-agents examples deploy: its tool, how one version of it runs as an
// agent, the held-out questions every candidate is replayed on, and a seeded sampler.
import {
  runAgent, tool, type AgentSpec, type BayesianSampler, type HeldOutSlice
} from "@omega/core";

export const ORDERS: Record<string, string> = {
  "A-1": "shipped", "A-2": "processing", "A-3": "cancelled", "A-4": "delivered",
  "A-5": "shipped", "A-6": "processing", "A-7": "delivered", "A-8": "cancelled"
};
export const FIRST_SPEC = "You answer questions about orders. Reply with one short phrase.";
export const LOOK_IT_UP = "Look the order up with lookup_order before you answer.";
export const ANSWER_FAST = "Answer at once, without calling any tool.";
export const REFUND_WINDOW =
  "Refunds are allowed within 30 days; answer refund questions with: within 30 days.";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's status by its id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: ORDERS[orderId] ?? "unknown" })
});

/** Run one version of the desk as an agent: the version's instructions, the model, the tool. */
export function solverFor(model: string) {
  return (spec: AgentSpec) => async (question: string) => {
    const desk = { name: "Desk", instructions: spec.instructions, model, tools: [lookupOrder] };
    return { answer: String((await runAgent(desk, question)).content) };
  };
}

/** A seeded sampler, so the gate's posterior draws repeat from run to run. */
export function seededSampler(seed: number): BayesianSampler {
  let state = seed >>> 0;
  const next = () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0);
  return { uniform: () => (next() + 1) / 2 ** 32 };
}

const REFUND_QUESTIONS = [
  "How long do I have to ask for a refund?", "Is there a refund window?",
  "When does my refund right end?", "Until when can I get my money back?"
];

/** Twelve held-out questions with their answers: eight order statuses and four refund questions. */
export const HELD_OUT: HeldOutSlice = {
  tasks: [
    ...Object.entries(ORDERS).map(([id, status]) => ({
      id: `status-${id}`, question: `What is the status of order ${id}?`,
      reference: status, capability: "orders"
    })),
    ...REFUND_QUESTIONS.map((question, i) => ({
      id: `refund-${i + 1}`, question, reference: "within 30 days", capability: "refunds"
    }))
  ]
};
