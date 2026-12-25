/**
 * What the model is told when a person asks what the chat costs. Omega counts the tokens, knows the price and who pays;
 * the model knows none of it and answered "I can't see your billing". The facts go out with that one message only and
 * are not stored with it.
 */
import type { ModelProvider } from "@omega/core";
import { routeBilling } from "../providers/resolve-selection.js";
import {
  CHAT_GATEWAY_NO_COST_REASON,
  CHAT_LOCAL_REASON,
  CHAT_PLAN_BILLED_REASON,
  isLocalRoute,
  type ChatSessionCost,
} from "./turn-cost.js";

/** A question longer than this is about more than what the chat costs. */
const LONGEST_QUESTION = 160;
/** So short that the word alone is the question: "cost?", "token usage". */
const SHORT_QUESTION = 30;
const COST_WORDS =
  /\b(?:costs?|costing|pric(?:e|es|ey|ing)|expensive|cheap(?:er)?|free|money|spen[dt]|spending|bill(?:s|ed|ing)?|pay(?:s|ing)?|paid|charged?|charging|tokens|usage|credits?|subscription|how much (?:is|was|are|did|does|do|have|has|will)|(?:on|in|under|from) my plan)\b/iu;
const COST_ALONE = /\bhow much \$|\b(?:costs?|tokens used|usage|spent|spending|price|billing)\b/iu;
const QUESTION =
  /\?\s*$|^\W*(?:how|what|am|is|are|do|does|did|will|would|can|why|who|which|tell|show)\b/iu;
/** What such a question is about: the person, the chat or Omega. `fix the price in this file` is no question. */
const ABOUT_THIS_CHAT =
  /\b(?:i|i'm|me|my|we|us|you|your|this|it|that|omega|chat|session|conversation|so far)\b/iu;
/** The same in other languages, where the word for "costs" is mostly the question itself. */
const COST_QUESTIONS =
  /\b(?:kostet|gekostet|kosten|wie teuer|co[uû]te|combien|cuesta|cu[aá]nto|custa|quanto|kitna|kitne|kharcha)|стоит|стоимость|сколько|费用|費用|多少钱|料金|いくら|얼마/iu;

/** Whether a message asks what this chat costs or uses. One too many only sends the facts along. */
function asksAboutCost(message: string): boolean {
  const text = message.trim();
  if (text.length > LONGEST_QUESTION) return false;
  if (COST_QUESTIONS.test(text)) return true;
  if (
    text.length <= SHORT_QUESTION &&
    COST_ALONE.test(text) &&
    !/^(?:add|change|fix|make|move|remove|rename|set|update|use|write)\b/iu.test(text)
  )
    return true;
  return COST_WORDS.test(text) && QUESTION.test(text) && ABOUT_THIS_CHAT.test(text);
}

export interface ChatCostFacts {
  readonly cost: Pick<
    ChatSessionCost,
    "inputTokens" | "outputTokens" | "usd" | "priced" | "unpricedTurns" | "unpricedReasons"
  >;
  readonly model: string;
  /** The route the active provider declares; it says who is billed before a first answer has been counted. */
  readonly route?: ModelProvider["route"];
}

/** The note for the turn that answers `message`, or undefined when it does not ask about money or use. */
export function costFactsForQuestion(message: string, facts: ChatCostFacts): string | undefined {
  if (!asksAboutCost(message)) return undefined;
  const { cost } = facts;
  const used =
    cost.inputTokens + cost.outputTokens > 0
      ? `${count(cost.inputTokens)} tokens in and ${count(cost.outputTokens)} tokens out so far, without the answer you are writing.`
      : "nothing counted yet.";
  return [
    "# What this chat costs",
    "If the person asks what Omega, this chat or its model costs or uses, answer with these facts in a sentence or two, and say " +
      "that `/cost` shows them at any time. For a question about another price they mean nothing.",
    `- Used: ${used} Model now: ${facts.model}.`,
    `- Cost so far: ${soFar(cost)}`,
    `- Who pays from here on: ${payer(facts.route)}`,
  ].join("\n");
}

/** The sum of the answers with a price, and why the others have none. They can be of a model or a sign-in used before. */
function soFar(cost: ChatCostFacts["cost"]): string {
  const without = (cost.unpricedReasons ?? []).map(withoutPrice);
  if (!cost.priced) return without.length === 0 ? "nothing." : `no sum: ${without.join(", ")}.`;
  const answers = cost.unpricedTurns ?? 0;
  const rest =
    answers === 0
      ? ""
      : ` ${answers} more ${answers === 1 ? "answer has" : "answers have"} no sum: ${without.join(", ")}.`;
  return `${dollars(cost.usd)}, by the price of each model.${rest}`;
}

function withoutPrice(reason: string): string {
  if (reason === CHAT_PLAN_BILLED_REASON) return "the person's subscription covered it";
  if (reason === CHAT_LOCAL_REASON) return "a local model answered, which bills nothing";
  if (reason === CHAT_GATEWAY_NO_COST_REASON) return "the server named no price";
  return "Omega does not know the price of that model, its provider's price page has it";
}

/** Read from the route in use, not from what was paid before: `/model` can change who pays. */
function payer(route: ModelProvider["route"] | undefined): string {
  if (routeBilling(route) === "plan")
    return "the person's subscription; nothing is billed per token.";
  if (isLocalRoute(route)) return "nobody; the model runs locally.";
  return "the API key in use, if the provider or server behind it bills at all.";
}

function dollars(usd: number): string {
  return usd < 0.01 ? "less than one cent" : `about $${usd.toFixed(2)}`;
}

function count(tokens: number): string {
  return tokens.toLocaleString("en-US");
}
