/**
 * When does a chat's question have to be answered from the notes?
 *
 * A chat keeps what was said as notes and recalls the nearest ones before every turn. For a question about the person or
 * their work the model is told to answer from those notes only, and to say openly when they hold nothing. For any other
 * question that order does harm: "why is the sky blue?" is then answered with "not in memory". Two things tell them apart.
 *
 * - {@link whatItTells}: only what the person told is evidence. A question or a request that was typed before shares its
 *   words with the next one like it, and proves nothing.
 * - {@link asksForAdvice}: "how do i clean my shoes?" is about something of the person's, but asks for know-how.
 *
 * Both only decide about the order. The notes stay in the request either way, so a doubtful case is decided against the
 * order: the model still reads them.
 */

/** "What is", "how do", "who's": without a question mark a bare "do" or "will" may open a statement. */
const ASKS_RE =
  /^(?:what|who|where|when|why|how|which|whose)(?:['’]?s\b|\s+(?:is|are|was|were|do|does|did|can|could|would|will|should|has|have|had|many|much|long|old|to)\b)/iu;
/** A request for a text, an explanation or a list. "Use tabs" and "remember that" are no such request: they tell. */
const REQUESTS_RE =
  /^(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:write|rewrite|draft|compose|explain|describe|translate|summari[sz]e|suggest|recommend|compare|list|plan|draw|design|brainstorm|give\s+me|tell\s+me|show\s+me|help\s+me|teach\s+me|find\s+me)\b/iu;
const OPENING_RE =
  /^(?:(?:and|but|so|ok|okay|hey|hi|please|now|then|thanks|thank\s+you)\b[\s,!.]*)+/iu;
const TELLS_INSIDE_RE = /\b(?:is\s+now|changed\s+to|remember\s+that|note\s+that)\b/iu;

/** The sentences of a note that tell something, without those that only ask: of "Tomas is allergic to nuts. What can i cook?" the first. */
export function whatItTells(text: string): string {
  return text
    .split(/(?<=[.!?])\s+|\r?\n+/u)
    .filter((part) => {
      const sentence = part.trim().replace(OPENING_RE, "");
      if (sentence.length === 0) return false;
      if (TELLS_INSIDE_RE.test(sentence)) return true;
      return !sentence.endsWith("?") && !ASKS_RE.test(sentence) && !REQUESTS_RE.test(sentence);
    })
    .join("\n");
}

/** Whoever asks for what was said wants the notes, however the question opens: "how do you remember my name?", "can you tell me who my landlord is?". */
const ASKS_FOR_NOTES_RE =
  /\b(?:remember|recall|remind|memor(?:y|ies)|told|said|mentioned|discussed|earlier|previous(?:ly)?|last\s+time)\b|^(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:tell|say|name|repeat|look)\b/iu;
/** "How do i like my coffee?" and "how do we usually ship?" ask for a habit, which only the notes know. */
const ASKS_FOR_HABIT_RE = /\b(?:usually|normally|always|prefer|like)\b/iu;
const ADVICE_RE =
  /^(?:how\s+(?:do|does|can|could|should|would|to)\b|why\s+(?:is|are|am|do|does|can|could|would|should|won|isn|aren|don|doesn)\b|(?:can|could|should|would|may|must)\b|what\s+(?:should|can|could|would|to)\b|what(?:['’]?s|\s+is)\s+(?:wrong|the\s+(?:best|right|easiest|fastest|cheapest)\s+way)\b)/iu;

/** Does this question ask for know-how or advice, whoever's things it names? */
export function asksForAdvice(question: string): boolean {
  const text = question.trim().replace(OPENING_RE, "");
  return ADVICE_RE.test(text) && !ASKS_FOR_NOTES_RE.test(text) && !ASKS_FOR_HABIT_RE.test(text);
}

/** Opens the order in a chat that did not ask for it by setting: the model decides what neither rule above has caught. */
export const ORDER_IS_FOR_NOTES_ONLY =
  "This contract is for a question about the person, their work or what was said before. " +
  "Answer any other question as usual, from what you know.";
