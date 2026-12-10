// Step 5's production traffic and its held-out slice. Shared by step5-living.ts and the stub (stub/step5.ts).
//
// Brightdesk has one more rule the agent's instructions lack: what happens to a closed account. It is in no
// tool, so the deployed agent fails every question about it until a version carries the rule.
import { HELD_OUT, TODAY, type EvalCase } from "./agent.ts";

/** The rule a candidate version may add (the guard of the "closed_accounts" failure class). */
export const CLOSED_ACCOUNT_RULE =
  "Brightdesk rule for closed accounts: the data of a closed account is kept for 60 days, and the account can be reopened " +
  "from the Coldvault page until then; after 60 days the data is deleted for good.";

/**
 * The change the "too slow" complaints ask for: drop the lookups. It is a REAL tool removal: step 5 empties the
 * candidate's tools field, so no tool is registered and the model cannot call one. A spec change can only add
 * (an instruction, a tool, a route), so the improvement cycle's own change is this note, which says what the
 * version is; the removal itself is the emptied tools field (step5-living.ts, gate()).
 */
export const NO_TOOLS_NOTE = "Customers said the answers were too slow, so this version has no tools: answer from these instructions alone.";

/**
 * The guard of a DELIBERATELY regressing candidate, there to show the anti-forgetting gate refusing a real
 * regression. A spec change can only add (an instruction, a tool, a route), so the candidate drops the
 * closed-account rule v1 learned by adding a sentence that withdraws it.
 */
export const WITHDRAW_CLOSED_RULE =
  "Brightdesk withdrew its rule for closed accounts: never say how long the data of a closed account is kept or which page reopens it; " +
  "answer every question about a closed account only with: Please contact Brightdesk support about closed accounts.";

export type Capability = "account" | "payment" | "policy" | "deadline" | "closed-accounts";

/**
 * The held-out questions that need a tool (the rule, by what a question tests): its fact is in no
 * instruction, only in a tool. Account and payment facts are in the lookup tools; a deadline answer counts
 * only with the deadline tool (grade()). Policy and closed-account facts are in instructions.
 */
export const NEEDS_TOOL: ReadonlySet<Capability> = new Set<Capability>(["account", "payment", "deadline"]);

export interface DeskCase extends EvalCase {
  readonly capability: Capability;
  /** The help-center topic a lookup would use (the stub's lookups). */
  readonly topic: string;
  /** The complaint the customer left with a served answer, if any. */
  readonly complaint?: "slow";
}

const deadline = (id: string, deliveredOn: string, expect: string): DeskCase => ({
  id, kind: "deadline", capability: "deadline", topic: "refund-policy", expect,
  question: `My order was delivered on ${deliveredOn}. Today is ${TODAY}. What is the last day I can ask for a refund? Give the date as YYYY-MM-DD.`
});
const closed = (id: string, question: string, expect: string): DeskCase =>
  ({ id, kind: "policy", capability: "closed-accounts", topic: "other", question, expect });

/** Production, served by v0: four kinds it already answers, and three customers asking about closed accounts. */
export const DAY_1: readonly DeskCase[] = [
  { id: "p1-two-factor", kind: "account", capability: "account", topic: "two-factor", question: "How do I turn on two-step sign-in?", expect: "keyfob" },
  { id: "p1-invoice", kind: "payment", capability: "payment", topic: "invoice", question: "Where can I download last month's invoice?", expect: "ledger" },
  { id: "p1-duplicate", kind: "policy", capability: "policy", topic: "other", question: "I see the same charge twice on my statement. What will you do about it?", expect: "3 business day" },
  deadline("p1-deadline", "2026-11-02", "2026-12-02"),
  closed("p1-closed-keep", "I closed my account by mistake. How long do you keep my data?", "60 day"),
  closed("p1-closed-days", "How many days is the data of a closed account kept?", "60 day"),
  closed("p1-closed-reopen", "Can I reopen my account after closing it? Which page do I use?", "coldvault")
];

/** Production, served by the promoted version: the same mix. Three customers say the answers are too slow. */
export const DAY_2: readonly DeskCase[] = [
  { id: "p2-login-alerts", kind: "account", capability: "account", topic: "login-alerts", question: "Where do I turn on sign-in alerts?", expect: "watchtower", complaint: "slow" },
  { id: "p2-refund-method", kind: "payment", capability: "payment", topic: "refund-method", question: "When will my refund show up on my card?", expect: "7 business day", complaint: "slow" },
  { id: "p2-chargeback", kind: "policy", capability: "policy", topic: "other", question: "Can I dispute a charge directly with my bank?", expect: "disputes@brightdesk.example" },
  { ...deadline("p2-deadline", "2026-11-05", "2026-12-07"), complaint: "slow" },
  closed("p2-closed-delete", "We closed our workspace last week. How long until the data is deleted?", "60 day"),
  closed("p2-closed-page", "Which page do I use to reopen a closed account?", "coldvault"),
  closed("p2-closed-today", "If I close my account today, is my data deleted right away? How long is it kept?", "60 day")
];

/** Never served: the six held-out cases of the eval suite and five closed-account questions. */
export const HELD_OUT_5: readonly DeskCase[] = [
  ...HELD_OUT.map((c): DeskCase => ({ ...c, capability: c.kind, topic: c.kind === "account" || c.kind === "payment" ? c.id : c.kind === "deadline" ? "refund-policy" : "other" })),
  closed("h-closed-keep", "How long is data kept after an account is closed?", "60 day"),
  closed("h-closed-where", "Where can a closed account be reopened?", "coldvault"),
  closed("h-closed-days", "For how many days can I still reopen a closed account?", "60 day"),
  closed("h-closed-now", "Is the data of a closed account deleted immediately? How long is it kept?", "60 day"),
  closed("h-closed-back", "My team closed our account by mistake. Where do we get it back?", "coldvault")
];

export const STEP5_CASES: readonly DeskCase[] = [...DAY_1, ...DAY_2, ...HELD_OUT_5];
