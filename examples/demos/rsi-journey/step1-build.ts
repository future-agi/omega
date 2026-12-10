// STEP 1 of 5 - Build: the Brightdesk support agent, its knowledge-base tool and its 14-case
// eval suite (8 fit, 6 held-out). The agent runs on the held-out cases: the baseline score.
import { NEEDS_TOOL } from "./step5-cases.ts";
import { FAQ_CACHE, FIT, HELD_OUT, KB_ERROR, TOPICS, failing, measure, passCount, score, searchKb } from "./agent.ts";
import type { RunOutput } from "@omega/core";
import type { StepContext, StepReport } from "./journey.ts";
import { factInATool } from "./step2-learn.ts";
import type { EvalCase } from "./agent.ts";

/** What a case set holds, counted by kind, e.g. "1 account question, 2 payment questions, ...". */
const KIND_WORDS: Record<string, string> = { account: "account", payment: "payment", policy: "Brightdesk policy", deadline: "refund-deadline" };
export function mix(cases: readonly EvalCase[]): string {
  const counts = new Map<string, number>();
  for (const c of cases) counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
  return [...counts].map(([kind, n]) => `${n} ${KIND_WORDS[kind] ?? kind} question${n === 1 ? "" : "s"}`).join(", ");
}

export async function run(ctx: StepContext): Promise<StepReport> {
  const { spec } = ctx.state;
  await ctx.say(`the support agent (${spec.id}) has one lookup tool: [${spec.tools!.join(", ")}]`);
  await ctx.say(`its eval suite has ${FIT.length + HELD_OUT.length} cases: ${FIT.length} fit cases (to learn from) and ${HELD_OUT.length} held-out cases (to gate on)`);
  await ctx.say(`held-out mix: ${mix(HELD_OUT)}`);
  // The held-out cases whose fact only a tool gives (NEEDS_TOOL, step5-cases.ts).
  const needTool = HELD_OUT.filter((c) => NEEDS_TOOL.has(c.kind));
  await ctx.say(`${needTool.length} of the ${HELD_OUT.length} held-out cases need a tool`);
  await ctx.say("a case passes when the answer carries its fact");
  const base = await measure(ctx.relay, "s1-baseline-heldout", spec, HELD_OUT);
  const passed = passCount(base.results);
  // The outage is on the payment ARTICLES, whichever case looks one up: a model may also look up a payment
  // article for a policy or deadline question. So the check is on the article, not on the case.
  const outageRuns = base.runs.filter((run) => run.output.toolResults.some((r) => r.name === "search_kb" && !r.ok && String(r.error ?? "").includes(KB_ERROR)));
  const paymentCases = HELD_OUT.filter((c) => c.kind === "payment");
  const paymentFailed = paymentCases.every((c) => base.results[c.id]?.passed === false);
  await ctx.say(`ran the support agent on the ${HELD_OUT.length} held-out cases: ${score(base.results)} passed`);
  await ctx.say(`failing: ${failing(base.results).join(", ")}`);
  await ctx.say(`search_kb errored in ${outageRuns.length} of the ${HELD_OUT.length} runs (it timed out each time); ` +
    `the ${paymentCases.length} payment questions ${paymentFailed ? "both failed" : "did NOT both fail"}`);
  // Why, from the tool's source and the runs themselves: search_kb (agent.ts) throws KB_ERROR for every topic
  // that is a payment article (a FAQ_CACHE key) and for no other; each errored run is named with the topics it looked up.
  // A case whose own fact is in no tool is marked, so step 2's "the fact is in no tool" for it says the same thing.
  const errored = outageRuns.map((run) => `case ${run.task.id} -> article ${failedTopics(run.output).join(", ")}` +
    (factInATool(run.task.expect) ? "" : " (its own fact is in no tool)"));
  await ctx.say(`why: search_kb is built to time out on this demo's ${Object.keys(FAQ_CACHE).length} payment articles. This is a planted outage.`);
  await ctx.say(`it times out on ${Object.keys(FAQ_CACHE).join(", ")}, and on no other topic`);
  await ctx.say(`each run that errored had looked up a payment article: ${errored.join("; ") || "none"}`);
  ctx.state.heldOut = base.results;
  ctx.state.scores.push({ step: 1, score: score(base.results) });
  const checks = {
    measured: Object.keys(base.results).length === HELD_OUT.length,
    roomToImprove: passed < HELD_OUT.length,
    kbOutageOnBillingArticlesOnly: outageOnlyOnBillingArticles(),
    // Every errored run looked up a payment article: the cause the "why" line names.
    outageRunsLookedUpBillingArticles: outageRuns.every((run) => failedTopics(run.output).length > 0 && failedTopics(run.output).every((t) => FAQ_CACHE[t] !== undefined)),
    paymentCasesFailed: paymentFailed
  };
  return {
    ok: Object.values(checks).every(Boolean),
    result: `baseline: ${score(base.results)} held-out cases passed`,
    next: "in step 2 the same search_kb failure, seen on the fit cases, gets a fallback tool",
    checks,
    data: { heldOut: base.results, passed, kbOutageRuns: outageRuns.length, kbOutageTopics: Object.fromEntries(outageRuns.map((run) => [run.task.id, failedTopics(run.output)])) }
  };
}

/** The topics of a run's search_kb calls that came back with the outage error (the call's arguments, by its id). */
function failedTopics(output: RunOutput): string[] {
  const calls = new Map(output.messages.flatMap((m) => m.toolCalls ?? []).map((call) => [call.id, call]));
  const topics = output.toolResults
    .filter((r) => r.name === "search_kb" && !r.ok && String(r.error ?? "").includes(KB_ERROR))
    .map((r) => String(calls.get(r.id)?.arguments["topic"] ?? "?"));
  return [...new Set(topics)];
}

/**
 * The knowledge base's outage, probed on the tool itself rather than read from a model's choices: search_kb
 * times out on every payment article and on nothing else, so every outage error in a run came from a
 * payment-article lookup, whichever case made it.
 */
function outageOnlyOnBillingArticles(): boolean {
  return TOPICS.every((topic) => {
    let outage = false;
    try {
      // search_kb's execute is synchronous and reads only its input.
      void searchKb.execute({ topic }, {} as never);
    } catch (error) {
      outage = error instanceof Error && error.message === KB_ERROR;
    }
    return outage === (FAQ_CACHE[topic] !== undefined);
  });
}
