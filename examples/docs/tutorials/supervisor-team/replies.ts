// The recorded OpenAI turns the supervisor-team steps run against in CI: no key, no network.
// Steps 1 and 6 are one agent at a time, so their turns are an ordered list, and each turn says what
// its request must show the model. In steps 2 to 5 a society's members run at the same time, so each
// request is answered by what it shows: a member's system prompt names its lane, the planner's
// message starts with "Society goal:", the request that proposes a team's roles starts with "GOAL:",
// and everything else is the lead.
import { MODELS } from "../../_shared/models.ts";
import {
  type ErrorReply,
  type ModelRequestView,
  type ReplayExchange,
  type ReplayExpectation,
  replyExchange,
  type ReplyOptions,
  type Responder,
  type ToolCallReply
} from "@future-agi/omega-core/testing";
import { GOAL } from "./02-delegate-to-a-society.ts";
import { QUOTES } from "./01-route-to-a-specialist.ts";
import { DEADLINE_DAYS } from "./05-teams-of-teams.ts";

export const MODEL = MODELS.openai;

const turn = (id: string, reply: { text?: string; calls?: ToolCallReply[] }, expect: ReplayExpectation = {}) =>
  replyExchange(MODEL, { id, ...(reply.text !== undefined ? { text: reply.text } : {}), ...(reply.calls ? { toolCalls: reply.calls } : {}) }, expect);
const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });
const handoff = (id: string, agent: string, reason: string) => call(id, "omega_handoff", { agent, reason });

/** The goal of a role-proposal request (the society asks for its roles before it forms), else undefined. */
export const roleGoalOf = (view: ModelRequestView) => view.system.startsWith("You design the team for one goal")
  ? /^GOAL: (.*)$/m.exec(view.messages.filter((m) => m.role === "user").at(-1)?.text ?? "")?.[1]
  : undefined;

// ---------------------------------------------------------------------------------------------
// Step 1: the lead routes each question to one specialist.
// ---------------------------------------------------------------------------------------------

export const ACME_PRICE = "Acme charges $12.50 for one widget.";
export const BOLT_DAYS = "Bolt needs 21 days to deliver.";

export const STEP1: readonly ReplayExchange[] = [
  turn("r1", { calls: [handoff("h1", "pricing", "A price question about Acme.")] }, {
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"],
    userIncludes: ["What does Acme charge for one widget?"]
  }),
  turn("r2", { calls: [call("c1", "unit_price", { supplier: "Acme" })] }, {
    tools: ["unit_price", "ask_agent", "ask_agent_result"],
    userIncludes: ["Continue this task. Handoff context: A price question about Acme."]
  }),
  turn("r3", { text: ACME_PRICE }, { toolResultIncludes: ['"unitUsd":12.5'] }),
  turn("r4", { calls: [handoff("h2", "shipping", "A delivery question about Bolt.")] }, {
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"],
    userIncludes: ["How many days does Bolt need to deliver?"]
  }),
  turn("r5", { calls: [call("c2", "lead_time", { supplier: "Bolt" })] }, { tools: ["lead_time", "ask_agent", "ask_agent_result"] }),
  turn("r6", { text: BOLT_DAYS }, { toolResultIncludes: ['"leadDays":21'] })
];

// ---------------------------------------------------------------------------------------------
// Steps 2 and 4: the lead delegates once; the planner splits the goal; three members run the lanes.
// ---------------------------------------------------------------------------------------------

/** The plan the model writes when the society asks it to split the goal. */
export const PLAN = {
  mode: "society",
  rationale: "Price and schedule are independent; the pick needs both.",
  subtasks: [
    {
      id: "cost",
      objective: "Work out the total price of 500 widgets from Acme ($12.50 each) and from Bolt ($11.00 each)",
      role: "explore",
      dependsOn: [],
      successCriterion: "a total for each supplier"
    },
    {
      id: "schedule",
      objective: "Check each supplier's lead time (Acme 9 days, Bolt 21 days) against the 14-day deadline",
      role: "test",
      dependsOn: [],
      successCriterion: "meets or misses, for each supplier"
    },
    {
      id: "pick",
      objective: "Recommend the cheapest supplier that meets the deadline",
      role: "review",
      dependsOn: ["cost", "schedule"],
      successCriterion: "one supplier named"
    }
  ]
};

export const LANE_ANSWERS: Readonly<Record<string, string>> = {
  cost: "COST Acme $6,250.00; Bolt $5,500.00",
  schedule: "SCHEDULE Acme 9 days, meets 14; Bolt 21 days, misses 14",
  pick: "PICK Acme at $6,250.00: Bolt is cheaper but misses the deadline"
};

/** The roles the model proposes for the purchasing goal when the delegated society forms. */
export const TEAM_ROLES = {
  roles: [
    { name: "cost analyst", description: "Works out the total price of the order from each supplier", required: true },
    { name: "schedule checker", description: "Checks each supplier's lead time against the deadline", required: true },
    { name: "buyer", description: "Recommends the supplier to order from", required: true }
  ]
};

export const LEAD_ANSWER = "Acme: $6,250.00 for 500 widgets in 9 days. Bolt costs less but misses the deadline.";
export const LEAD_UNFINISHED = "The team did not finish, so I cannot recommend a supplier yet.";

/** The lane a member's request is for, from its system prompt. */
export const laneOf = (view: ModelRequestView) => /Complete subtask (\S+):/.exec(view.system)?.[1];
/** The goal a planner request is for, from its message. */
export const goalOf = (view: ModelRequestView) =>
  /^Society goal: (.*)$/m.exec(view.messages.filter((m) => m.role === "user").at(-1)?.text ?? "")?.[1];

/** Steps 2 and 4. `failLane` makes that member's model call fail with a 429. */
export function delegationResponder(failLane?: string): Responder {
  return (view): ReplyOptions | ErrorReply => {
    const lane = laneOf(view);
    if (lane !== undefined) {
      if (lane === failLane) return { status: 429, message: "rate limited" };
      const text = LANE_ANSWERS[lane];
      if (text === undefined) throw new Error(`no recorded answer for lane ${lane}`);
      return { text };
    }
    if (roleGoalOf(view) !== undefined) return { text: JSON.stringify(TEAM_ROLES) };
    if (goalOf(view) !== undefined) return { text: JSON.stringify(PLAN) };
    if (view.toolResults.length === 0) {
      return { toolCalls: [call("call_delegate", "delegate_to_society", { task: GOAL })] };
    }
    const delegation = JSON.parse(view.toolResults[0]!.output) as { executionSucceeded?: boolean };
    return { text: delegation.executionSucceeded === true ? LEAD_ANSWER : LEAD_UNFINISHED };
  };
}

// ---------------------------------------------------------------------------------------------
// Step 3: the lead's model names the lanes. It sends five proposals, one per turn.
// ---------------------------------------------------------------------------------------------

/** One lane of a proposal, as the lead's model writes it. */
export const lane = (id: string, goal: string, extra: Record<string, unknown> = {}) => ({
  id,
  goal,
  role: "explore",
  independent: true,
  scope: [`quotes/${id}.json`],
  successCriterion: `exactly "quotes/${id}.json"`,
  ...extra
});

const ACME = lane("acme", "Price 500 widgets from Acme at $12.50 each");
const BOLT = lane("bolt", "Price 500 widgets from Bolt at $11.00 each");

export const PROPOSALS = [
  { task: GOAL, children: [ACME] },
  { task: GOAL, children: [{ ...ACME, role: "buyer" }, BOLT] },
  { task: GOAL, children: [{ ...ACME, successCriterion: "a fair price" }, BOLT] },
  { task: GOAL, children: [ACME, BOLT] },
  { task: GOAL, children: [ACME, BOLT] }
];

// Each answer names the file its lane read: the lane's criterion, `exactly "quotes/<id>.json"`, is checked
// against the member's answer by default, so an answer that left the file out would not be confirmed.
export const ADMITTED_ANSWERS: Readonly<Record<string, string>> = {
  acme: "TOTAL acme $6,250.00 (quotes/acme.json)",
  bolt: "TOTAL bolt $5,500.00 (quotes/bolt.json)"
};
export const ADMISSION_ANSWER = "500 widgets cost $6,250.00 from Acme and $5,500.00 from Bolt.";

export function admissionResponder(): Responder {
  return (view) => {
    const member = laneOf(view);
    if (member !== undefined) return { text: ADMITTED_ANSWERS[member] ?? `no answer for ${member}` };
    const k = view.toolResults.length;
    const proposal = PROPOSALS[k];
    if (proposal !== undefined) return { toolCalls: [call(`call_${k + 1}`, "delegate_to_society", proposal)] };
    return { text: ADMISSION_ANSWER };
  };
}

// ---------------------------------------------------------------------------------------------
// Step 5: the tree. The planner splits each node's goal; members answer from what they are sent.
// ---------------------------------------------------------------------------------------------

/** The plan for one node: a supplier team quotes and checks; the root tabulates and picks. */
export function treePlan(goal: string) {
  const supplier = /^Quote supplier (\w+)/.exec(goal)?.[1];
  const subtasks = supplier !== undefined
    ? [
        { id: "subtask-1", objective: `Collect the unit price and lead time quoted by ${supplier}`, role: "explore", dependsOn: [], successCriterion: `a QUOTE line for ${supplier}` },
        { id: "subtask-2", objective: `Check the ${supplier} quote against the price list`, role: "review", dependsOn: ["subtask-1"], successCriterion: `a CHECKED line for ${supplier}` }
      ]
    : [
        { id: "subtask-1", objective: "Tabulate every supplier quote", role: "explore", dependsOn: [], successCriterion: "one QUOTE line per supplier" },
        { id: "subtask-2", objective: `Recommend one supplier. Goal: ${goal}`, role: "review", dependsOn: ["subtask-1"], successCriterion: "one PICK line" }
      ];
  return { mode: "society", rationale: "gather, then decide", subtasks };
}

const quoteLine = (name: string) => `QUOTE ${name} unit=$${QUOTES[name]!.unitUsd.toFixed(2)} lead=${QUOTES[name]!.leadDays}d`;
const QUOTE_LINE = /QUOTE (\w+) unit=\$([\d.]+) lead=(\d+)d/g;
export const quotesIn = (text: string) =>
  [...new Map([...text.matchAll(QUOTE_LINE)].map((m) => [m[1]!, { name: m[1]!, unitUsd: Number(m[2]), leadDays: Number(m[3]) }])).values()];

/**
 * Step 5. A member reads its objective from the first line of its message, and the rest as context:
 * the teams' handed-back quotes, or the subtask it depends on. The recorded recommender makes a
 * plausible mistake: it picks the cheapest quote and ignores the deadline, until a rejection reaches
 * it through its goal ("verification failed: ...").
 */
export function treeResponder(): Responder {
  return (view) => {
    const user = view.messages.filter((m) => m.role === "user").at(-1)?.text ?? "";
    // The recorded model proposes no roles for a team, so every team keeps the fixed researcher,
    // implementer and critic roles; step 2 shows roles proposed from the goal.
    if (roleGoalOf(view) !== undefined) return { text: JSON.stringify({ roles: [] }) };
    const goal = goalOf(view);
    if (goal !== undefined) return { text: JSON.stringify(treePlan(goal)) };
    const [objective = "", ...rest] = user.split("\n");
    const context = rest.join("\n");
    let match: RegExpExecArray | null;
    if ((match = /^Collect the unit price and lead time quoted by (\w+)/.exec(objective))) return { text: quoteLine(match[1]!) };
    if ((match = /^Check the (\w+) quote/.exec(objective))) return { text: `CHECKED ${match[1]} matches the price list` };
    if (objective.startsWith("Tabulate every supplier quote")) {
      const seen = quotesIn(context);
      return { text: (seen.length > 0 ? seen.map((q) => q.name) : Object.keys(QUOTES)).map(quoteLine).join("\n") };
    }
    if (objective.startsWith("Recommend one supplier")) {
      const told = /verification failed/.test(objective);
      const pick = quotesIn(context)
        .filter((q) => !told || q.leadDays <= DEADLINE_DAYS)
        .sort((a, b) => a.unitUsd - b.unitUsd)[0];
      return { text: pick ? `PICK ${pick.name} unit=$${pick.unitUsd.toFixed(2)} lead=${pick.leadDays}d` : "NO SUPPLIER FITS" };
    }
    throw new Error(`no recorded answer for: ${objective.slice(0, 80)}`);
  };
}

// ---------------------------------------------------------------------------------------------
// Step 6: the lead visits pricing and shipping; each route brings the specialist's answer back.
// ---------------------------------------------------------------------------------------------

export const SUPERVISED_ANSWER =
  "Acme: $6,250.00 for 500 widgets, delivered in 9 days. Bolt costs $5,500.00 but needs 21 days.";

export const STEP6: readonly ReplayExchange[] = [
  turn("s1", { calls: [handoff("h1", "pricing", "Unit prices for Acme and Bolt.")] }, {
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"],
    userIncludes: ["Which supplier, Acme or Bolt, can deliver 500 widgets within 14 days, and at what cost?"]
  }),
  turn("s2", { calls: [call("p1", "unit_price", { supplier: "Acme" }), call("p2", "unit_price", { supplier: "Bolt" })] }, {
    tools: ["unit_price", "ask_agent", "ask_agent_result"],
    userIncludes: ["Continue this task. Handoff context: Unit prices for Acme and Bolt."]
  }),
  turn("s3", { text: "Acme $12.50 and Bolt $11.00 a widget." }, {
    toolResultIncludes: ['"unitUsd":12.5', '"unitUsd":11']
  }),
  turn("s4", { calls: [handoff("h2", "shipping", "Lead times for Acme and Bolt.")] }, {
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"],
    userIncludes: ["The pricing agent answered:", "Acme $12.50 and Bolt $11.00 a widget."]
  }),
  turn("s5", { calls: [call("l1", "lead_time", { supplier: "Acme" }), call("l2", "lead_time", { supplier: "Bolt" })] }, {
    tools: ["lead_time", "ask_agent", "ask_agent_result"]
  }),
  turn("s6", { text: "Acme delivers in 9 days, Bolt in 21." }, {
    toolResultIncludes: ['"leadDays":9', '"leadDays":21']
  }),
  turn("s7", { text: SUPERVISED_ANSWER }, {
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"],
    userIncludes: ["The shipping agent answered:", "Acme delivers in 9 days, Bolt in 21."]
  })
];
