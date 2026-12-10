// DEVELOPMENT ONLY (demo.ts --from=<n>): the state the journey would hand to step <n>, so one step can be
// run on its own against the stub. A real run never uses this: every step gets the state the steps
// before it produced. The deadline tool here is a hand-written stand-in for the tool step 4 forges.
import { tool } from "@omega/core";
import { BASE_INSTRUCTIONS, DEADLINE_TOOL, HELD_OUT, POLICY_INSTRUCTIONS, baselineSpec } from "./agent.ts";
import type { JourneyState } from "./journey.ts";

const devDeadline = tool({
  name: DEADLINE_TOOL,
  description: "DEV STAND-IN: the last day a refund can be asked for, from the delivery date (YYYY-MM-DD).",
  inputSchema: { deliveredOn: { type: "string" } },
  execute: ({ deliveredOn }: { deliveredOn: string }) => {
    const day = new Date(`${deliveredOn}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + 30);
    const dow = day.getUTCDay();
    if (dow === 6) day.setUTCDate(day.getUTCDate() + 2);
    if (dow === 0) day.setUTCDate(day.getUTCDate() + 1);
    return { deliveredOn, lastDay: day.toISOString().slice(0, 10) };
  }
});

export function seedState(step: number, model: string): JourneyState {
  const pass = (ids: string[]) => Object.fromEntries(HELD_OUT.map((c) => [c.id, { passed: ids.includes(c.id) }]));
  const state: JourneyState = { spec: baselineSpec(model), extraTools: [], heldOut: {}, scores: [], gates: [] };
  if (step >= 2) {
    state.heldOut = pass(["change-email"]);
    state.scores.push({ step: 1, score: "1/6" });
  }
  if (step >= 3) {
    state.spec = { ...state.spec, tools: ["search_kb", "search_faq_cache"] };
    state.heldOut = pass(["change-email", "proration", "failed-payment"]);
    state.scores.push({ step: 2, score: "3/6" });
    state.gates.push({ step: 2, gate: "held-out gate", decision: "passed" });
  }
  if (step >= 4) {
    state.spec = { ...state.spec, instructions: `${BASE_INSTRUCTIONS} ${POLICY_INSTRUCTIONS}` };
    state.heldOut = pass(["change-email", "proration", "failed-payment", "unused-seats", "bank-transfer"]);
    state.scores.push({ step: 3, score: "5/6" });
    state.gates.push({ step: 3, gate: "optimize bar", decision: "passed" });
  }
  if (step >= 5) {
    state.spec = { ...state.spec, tools: [...state.spec.tools!, DEADLINE_TOOL] };
    state.extraTools = [devDeadline];
    state.heldOut = pass(HELD_OUT.map((c) => c.id));
    state.scores.push({ step: 4, score: "6/6" });
    state.gates.push({ step: 4, gate: "forge tests", decision: "passed" });
  }
  return state;
}
