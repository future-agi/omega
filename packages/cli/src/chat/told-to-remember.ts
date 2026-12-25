import type { ToolResult } from "@omega/core";
import { KnownCredentialMemoryWriteRefusedError } from "./known-credential-memory.js";
import { CHAT_MEMORY_POISON_REFUSAL } from "./learning-workflow.js";
import type { rememberVerifiedUserFact } from "./memory-operator.js";

/** Longer than this is a piece of work, not a fact. */
const LONGEST = 500;

/** The plain form of a verb: "always use tabs" is an order, "always returns null" is a complaint. */
const VERB =
  "(?:use|answer|reply|respond|write|run|ask|show|keep|add|put|start|end(?! up)|commit|format|prefer|check|test|explain|include|give|make|do|say|name|sort|call|speak|avoid|leave|tell)";
/** "Remember that file you wrote": a thing of the work at hand, and no fact follows. */
const THING =
  "(?:file|bug|thing|time|day|issue|error|test|commit|function|page|one|moment|place|problem|change|question|idea|code|line|message|button|branch|pr|ticket)";
const ORDERS = [
  new RegExp(
    `^remember\\s+that\\s+(?!${THING}\\b|\\S+\\s+(?:you|we|i|where|when|which|that)\\b)\\S+\\s+\\S`,
    "iu",
  ),
  /^remember\s+to\s(?=.*\b(?:each|every|always|whenever|next time|before you)\b)/iu,
  /^remember\s*[:,]\s*(?!remember)\S/iu,
  new RegExp(`^(?:always|never)\\s+${VERB}\\s`, "iu"),
  new RegExp(
    `^(?:from now on|going forward)\\s*,?\\s+(?:(?:please|you|we|i|want|should|must|will|always|never|only|just|do not|don't|to)\\s+)*(?:${VERB}|be)\\s`,
    "iu",
  ),
];
/** "..., fix it": the message is about the work at hand. */
const WORK_NOW =
  /(?:[,;:]|\b(?:and|then|so))\s*(?:(?:and|then|now|please|so)\s+)*(?:fix|repair|correct|write|make|bring|change|delete|remove|revert|review|update|rename|look|find|debug|undo|add)\b/iu;
const LEAD = /^(?:remember|from now on|going forward)\s*[,:]?\s*/iu;
const GREETING = /^(?:(?:ok|okay|hey|hi|please|pls)[,!.\s]+)+/iu;
/** The end of a sentence, and not the dot of "Mr." or "a.m.". */
const SENTENCE_END = /(?<=[\p{L}\p{N})"]{4}[.!])(?<!\b(?:prof|dept|approx|incl)\.)\s/iu;

/** A line break that does not begin the next item of a list. */
const NEXT_LINE = /\n(?!\s*(?:[-*•]|\d+[.)])\s)/u;

/**
 * What a message orders Omega to keep: "remember that ...", "always use ...", "from now on answer ...", when the whole
 * message is that order. Undefined for everything else: then the model decides, as for every other message. A missed fact
 * can be said again, a wrong one is read in every later chat.
 */
export function toldToRemember(message: string): string | undefined {
  const whole = message.trim();
  if (whole.length > LONGEST || whole.includes("?")) return undefined;
  const told = whole.replace(GREETING, "");
  if (NEXT_LINE.test(told) || SENTENCE_END.test(told) || WORK_NOW.test(told.replace(LEAD, "")))
    return undefined;
  if (!ORDERS.some((order) => order.test(told))) return undefined;
  return told.replace(/^remember(?:\s+that\b|\s*[:,])\s*/iu, "");
}

/** Whether the model tried its own `remember` in this turn. Saved, declined or refused: that decided it. */
export const decidedByModel = (results: readonly ToolResult[]): boolean =>
  results.some(({ name }) => name === "remember");

type Remembered = Awaited<ReturnType<typeof rememberVerifiedUserFact>>;

const holdsKey = (error: unknown): boolean =>
  error instanceof KnownCredentialMemoryWriteRefusedError ||
  (error instanceof Error &&
    Object.getOwnPropertyDescriptor(error, "code")?.value === "MEMORY_WRITE_BLOCKED");

export const PLAN_MODE_KEEPS_NOTHING = "Plan mode saves nothing. /remember keeps it.";

/** The one line about it: what is kept, for where and how to remove it; the first time also how to keep it everywhere. */
export function rememberedLine(
  saved: Remembered,
  { wasSaved = false, isFirst = false } = {},
): string {
  if (!saved.ok) {
    const refusal =
      saved.failure === "poison-blocked"
        ? CHAT_MEMORY_POISON_REFUSAL
        : holdsKey(saved.error)
          ? "it looks like a key or a password, and Omega keeps none in its memory."
          : saved.reason;
    return `Not saved for later chats: ${refusal ?? "the write was not confirmed. Try /remember <fact>."}`;
  }
  const fact = `${saved.content}${/[.!…]$/u.test(saved.content) ? "" : "."}`;
  return `✓ ${wasSaved ? "Already saved" : "Saved"} for this project: ${fact} /forget removes it.${isFirst ? " For every project, write it in the AGENTS.md of your Omega home." : ""}`;
}
