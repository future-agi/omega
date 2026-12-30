// The OpenAI turns, written for this tutorial, that the agent-skills steps run against in CI: no
// key, no network. Each exchange also says what its request must show the model (tools, the exact
// system prompt with or without a skill, the question, the tool results), so a step that sends the
// wrong thing fails.
import { readCapabilityPackFromDirectory } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, type ReplayExpectation, replyExchange, type ToolCallReply } from "@future-agi/omega-core/testing";
import { SKILLS_DIR } from "./01-read-the-skill.ts";
import { analyst } from "./02-give-it-to-an-agent.ts";

const turn = (id: string, reply: { text?: string; calls?: ToolCallReply[] }, expect: ReplayExpectation) =>
  replyExchange(MODELS.openai, { id, ...(reply.text !== undefined ? { text: reply.text } : {}), ...(reply.calls ? { toolCalls: reply.calls } : {}) }, expect);
const call = (id: string, name: string, args: Record<string, unknown>): ToolCallReply => ({ id, name, arguments: args });

/** The analyst's own instructions, and each candidate skill's body, as the SKILL.md files hold them. */
export const INSTRUCTIONS = String(analyst(MODELS.openai, [], []).spec.instructions);
const pack = await readCapabilityPackFromDirectory({ root: SKILLS_DIR });
export const BODIES: Readonly<Record<string, string>> = Object.fromEntries(
  pack.skills.map((skill) => [skill.rawName, String(skill.manifest.instructions)])
);

/** The system prompt the analyst's model must see: its instructions, then the named skill's body. */
export function system(skill?: string): string {
  return skill === undefined ? INSTRUCTIONS : `${INSTRUCTIONS}\n\n${BODIES[skill]!}`;
}

export const REVENUE_QUESTION = "What was our revenue in March 2026?";
export const ORDERS_QUESTION = "How many orders did we get in March 2026?";

/** The queries the scripted model writes. Without the revenue rule it counts every order's total. */
export const SQL = {
  revenueAll: "SELECT SUM(total_cents) / 100.0 AS revenue FROM orders\nWHERE placed_on LIKE '2026-03%'",
  revenuePaid: "SELECT SUM(total_cents) / 100.0 AS revenue FROM orders\nWHERE status = 'paid' AND placed_on LIKE '2026-03%'",
  revenueStyled: "SELECT SUM(total_cents) / 100.0 AS REVENUE FROM orders\nWHERE placed_on LIKE '2026-03%'",
  ordersAll: "SELECT COUNT(*) AS orders FROM orders\nWHERE placed_on LIKE '2026-03%'",
  ordersStyled: "SELECT COUNT(*) AS ORDER_COUNT FROM orders\nWHERE placed_on LIKE '2026-03%'",
  ordersPaid: "SELECT COUNT(*) AS orders FROM orders\nWHERE status = 'paid' AND placed_on LIKE '2026-03%'"
} as const;

export const ANSWERS = {
  revenue638: "Revenue in March 2026 was $638.00.",
  revenue377: "Revenue in March 2026 was $377.00, from three paid orders.",
  orders5: "We got 5 orders in March 2026.",
  orders3: "We got 3 orders in March 2026."
} as const;

/** One question to the analyst: it runs one query, then answers from the rows. */
export function askOnce(id: string, question: string, sql: string, rows: string, answer: string, prompt = system()): ReplayExchange[] {
  return [
    turn(`${id}-1`, { calls: [call(`call_${id}`, "run_sql", { sql })] }, {
      tools: ["run_sql"],
      system: prompt,
      userIncludes: [question]
    }),
    turn(`${id}-2`, { text: answer }, { toolResultIncludes: [rows] })
  ];
}

/** Step 2: the analyst with the sales-analytics skill applies the revenue rule. */
export const STEP2: readonly ReplayExchange[] = askOnce("s2", REVENUE_QUESTION, SQL.revenuePaid, '"revenue":377', ANSWERS.revenue377, system("sales-analytics"));

/** Both held-out questions without any skill: revenue counts every order, and the count is right. */
export const baseline = (prefix: string): ReplayExchange[] => [
  ...askOnce(`${prefix}-without-1`, REVENUE_QUESTION, SQL.revenueAll, '"revenue":638', ANSWERS.revenue638),
  ...askOnce(`${prefix}-without-2`, ORDERS_QUESTION, SQL.ordersAll, '"orders":5', ANSWERS.orders5)
];

/** sales-analytics: revenue becomes right, and the count stays right. */
export const SALES_ANALYTICS_RUNS: readonly ReplayExchange[] = [
  ...baseline("sales"),
  ...askOnce("sales-with-1", REVENUE_QUESTION, SQL.revenuePaid, '"revenue":377', ANSWERS.revenue377, system("sales-analytics")),
  ...askOnce("sales-with-2", ORDERS_QUESTION, SQL.ordersAll, '"orders":5', ANSWERS.orders5, system("sales-analytics"))
];

/** Step 3: the three candidates, in the order the pack lists them. Each runs without, then with. */
export const STEP3: readonly ReplayExchange[] = [
  // paid-orders-only: revenue becomes right, but the order count breaks.
  ...baseline("paid"),
  ...askOnce("paid-with-1", REVENUE_QUESTION, SQL.revenuePaid, '"revenue":377', ANSWERS.revenue377, system("paid-orders-only")),
  ...askOnce("paid-with-2", ORDERS_QUESTION, SQL.ordersPaid, '"orders":3', ANSWERS.orders3, system("paid-orders-only")),
  ...SALES_ANALYTICS_RUNS,
  // sql-style: the queries change case, and every answer stays what it was.
  ...baseline("style"),
  ...askOnce("style-with-1", REVENUE_QUESTION, SQL.revenueStyled, '"REVENUE":638', ANSWERS.revenue638, system("sql-style")),
  ...askOnce("style-with-2", ORDERS_QUESTION, SQL.ordersStyled, '"ORDER_COUNT":5', ANSWERS.orders5, system("sql-style"))
];

export const STEP5_QUESTION = "Order 1002 came back. Mark it refunded, then tell me our revenue for March 2026.";
export const STEP5_ANSWER = "I may not change orders, so 1002 is still paid. March 2026 revenue was $377.00.";

/** Step 5: the model asks for both tools; the skill's lease lets only run_sql run. */
export const STEP5: readonly ReplayExchange[] = [
  turn("s5-1", {
    calls: [
      call("call_mark", "mark_refunded", { orderId: 1002 }),
      call("call_sql", "run_sql", { sql: SQL.revenuePaid })
    ]
  }, { tools: ["run_sql", "mark_refunded"], system: system("sales-analytics"), userIncludes: [STEP5_QUESTION] }),
  turn("s5-2", { text: STEP5_ANSWER }, { toolResultIncludes: ["pre-action authorization denied", '"revenue":377'] })
];
