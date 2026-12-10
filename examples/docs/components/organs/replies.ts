// The recorded model replies the organ examples run against: no key, no network. Each exchange
// states what its request must show the model, so a change to what a run sends fails the replay.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  id,
  toolCalls: [{ id: `call_${id}`, name, arguments: args }]
});

/** smallest-example.ts: a claim with no deploy, the refutation, the deploy, then a true claim. */
export const DEPLOY_CLAIM = "Done: billing 2.4.1 is live.";
export const DEPLOY_ANSWER = "billing 2.4.1 is deployed and live.";
export const SMALLEST: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: DEPLOY_CLAIM }, { tools: ["deploy"] }),
  replyExchange(MODELS.openai, call("02", "deploy", { service: "billing", version: "2.4.1" }), {
    userIncludes: ["[ADVERSARIAL-VERIFY]", "billing@2.4.1 is not live."]
  }),
  replyExchange(MODELS.openai, { id: "03", text: DEPLOY_ANSWER }, {
    toolResultIncludes: ['"deployed":"billing@2.4.1"']
  })
];

/** incident-desk.ts: two incidents, each a handoff from triage to the fixer. */
export const DB_REFUSAL = '{"approval":"rejected","reason":"Database restarts need the on-call lead."}';
export const PREMATURE = "The database restart was refused; checkout should recover on its own.";
export const FIXED = "Restarted checkout-cache; checkout p99 is back to 180 ms.";
// Next to triage, each agent is also offered the ask tools.
const FIXER_TOOLS = ["read_metrics", "restart_service", "ask_agent", "ask_agent_result"];

export function incidentExchanges(model: string = MODELS.openai): ReplayExchange[] {
  // Anthropic's own API adds its default server tools after the agent's tools.
  const withServer = (tools: string[]) => model.startsWith("anthropic:") ? [...tools, "web_search", "web_fetch"] : tools;
  const at = (id: string, name: string, args: Record<string, unknown>, expect = {}) =>
    replyExchange(model, call(id, name, args), { tools: withServer(FIXER_TOOLS), ...expect });
  const say = (id: string, text: string, expect = {}) =>
    replyExchange(model, { id, text }, { tools: withServer(FIXER_TOOLS), ...expect });
  const handoff = (id: string, reason: string) =>
    replyExchange(model, call(id, "omega_handoff", { agent: "fixer", reason }), {
      tools: ["ask_agent", "ask_agent_result", "omega_handoff"] // the triage agent lists no tools, so no server tool is sent; it can ask the fixer
    });
  const metrics = (window: string) => ({ service: "checkout", window });
  return [
    // inc-1: two timed-out metric reads, a refused database restart, a refuted claim, the fix.
    handoff("01", "checkout p99 is 900 ms"),
    at("02", "read_metrics", metrics("1h")),
    at("03", "read_metrics", metrics("1h"), { toolResultIncludes: ["metrics query timed out"] }),
    at("04", "read_metrics", metrics("5m")),
    at("05", "restart_service", { service: "checkout-db" }, { toolResultIncludes: ['"p99Ms":900'] }),
    say("06", PREMATURE, { toolResultIncludes: [DB_REFUSAL] }),
    at("07", "restart_service", { service: "checkout-cache" }, {
      userIncludes: ["[ADVERSARIAL-VERIFY]", "checkout p99 is still 900 ms."]
    }),
    say("08", FIXED, { toolResultIncludes: ['"restarted":true'] }),
    // inc-2: a new app, the same tool memory. The fixer reads the 5m window first.
    handoff("09", "checkout p99 is 850 ms again"),
    at("10", "read_metrics", metrics("5m")),
    at("11", "restart_service", { service: "checkout-cache" }, { toolResultIncludes: ['"p99Ms":850'] }),
    say("12", FIXED, { toolResultIncludes: ['"restarted":true'] })
  ];
}

/** body-cycle.ts: only the admitted turn reaches the model. */
export const PLAN = "Run the batch migration on shard 1 tonight, then compare row counts.";
export const BODY_CYCLE: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: PLAN }, {
    userIncludes: ["Try the batch migration on one shard."]
  })
];

/** team-learning.ts: the billing agent answers with the team's lesson in its instructions. */
export const GIFT_CARD_ANSWER =
  "Not to your card: gift cards bought abroad are refunded as store credit instead.";
export const TEAM_LEARNING: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: GIFT_CARD_ANSWER }, {
    system:
      "Answer refund questions. What the team learned:\n" +
      "- Gift cards bought abroad cannot be refunded to a card. issue store credit instead"
  })
];

/** profiles.ts: the agent's answer, then the full profile's verifier, on the same provider. */
export const SSO_ANSWER = "SSO is in the Business plan.";
export const PROFILES: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: SSO_ANSWER }, {
    userIncludes: ["Which plan includes SSO?"]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "VERDICT: CORRECT" }, {
    userIncludes: ["ADVERSARIAL VERIFIER", SSO_ANSWER]
  })
];
