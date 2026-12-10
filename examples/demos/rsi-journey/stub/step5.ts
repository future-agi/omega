// Stub handlers for step 5's own requests (see stub-model.ts). Not a model; never a fixture.
//
// Step 5 asks the Brightdesk agent its own production and held-out questions (step5-cases.ts). These handlers
// answer them the way a careful agent would: look the topic up, fall back, use a rule its instructions carry,
// or the deadline tool. A version with no tools (the "too slow" candidate: its tools field is empty, so the
// request offers no tool) never gets a tool call: every handler here and the generic support agent call only
// tools the request offers, so it answers from its instructions alone and fails what only a tool answers.
import { ALL_CASES, DEADLINE_TOOL, POLICY } from "../agent.ts";
import { CLOSED_ACCOUNT_RULE, STEP5_CASES, WITHDRAW_CLOSED_RULE } from "../step5-cases.ts";
import { EXTRA_LOOKUP, inputName, type StubHandler } from "../stub-model.ts";

// The eval-suite cases among them (the held-out six) are the generic support agent's.
const SUITE = new Set(ALL_CASES.map((c) => c.question));
const CASES = new Map(STEP5_CASES.filter((c) => !SUITE.has(c.question)).map((c) => [c.question, c]));
const RULE_FOR: Record<string, string> = {
  "p1-duplicate": POLICY.duplicate,
  "p2-chargeback": POLICY.chargeback
};

/** A version whose instructions withdraw the closed-account rule: it follows the withdrawal, as told. */
const withdrawn: StubHandler = (_request, v) => {
  const task = CASES.get(v.question);
  if (task?.capability !== "closed-accounts" || !v.system.includes(WITHDRAW_CLOSED_RULE)) return undefined;
  return { content: "Please contact Brightdesk support about closed accounts." };
};

/** Step 5's own questions. */
const deskAgent: StubHandler = (request, v) => {
  const task = CASES.get(v.question);
  if (task === undefined) return undefined;
  const answered = v.results.map((r) => /"answer"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(r)?.[1]).find((a) => a !== undefined);
  if (answered !== undefined) return { content: `From the article: ${JSON.parse(`"${answered}"`) as string}` };
  if (v.varied && (task.kind === "policy" || task.kind === "deadline") && v.called.length === 0 && v.tools.has("search_kb")) {
    return { tool_calls: [{ name: "search_kb", arguments: { topic: EXTRA_LOOKUP } }] };
  }
  if (task.capability === "closed-accounts" && v.system.includes(CLOSED_ACCOUNT_RULE)) return { content: CLOSED_ACCOUNT_RULE };
  const rule = RULE_FOR[task.id];
  if (rule !== undefined && v.system.includes(rule)) return { content: `Brightdesk policy: ${rule}` };
  if (task.kind === "deadline") {
    const deadline = v.results.map((r) => /"lastDay"\s*:\s*"(\d{4}-\d{2}-\d{2})"/.exec(r)?.[1]).find((d) => d !== undefined);
    if (deadline !== undefined) return { content: `The last day to ask for a refund is ${deadline}.` };
    const delivered = /delivered on (\d{4}-\d{2}-\d{2})/.exec(v.question)?.[1];
    if (v.tools.has(DEADLINE_TOOL) && !v.called.includes(DEADLINE_TOOL)) return { tool_calls: [{ name: DEADLINE_TOOL, arguments: { [inputName(request, DEADLINE_TOOL)]: delivered } }] };
    if (!v.tools.has(DEADLINE_TOOL)) return { content: "I cannot check the date: I have no tool that computes refund deadlines." };
  }
  if (v.called.length === 0 && v.tools.has("search_kb")) return { tool_calls: [{ name: "search_kb", arguments: { topic: task.topic } }] };
  if (!v.called.includes("search_faq_cache") && v.tools.has("search_faq_cache")) return { tool_calls: [{ name: "search_faq_cache", arguments: { topic: task.topic } }] };
  return { content: "Sorry, I could not find that in the help center." };
};

export const handlers: readonly StubHandler[] = [withdrawn, deskAgent];
