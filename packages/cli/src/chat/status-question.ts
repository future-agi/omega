/** Words that give work when they begin a sentence or follow "and", "then" or "can you". */
const WORK =
  "(?:re-?)?(?:run|start|build|deploy|install|test|try|write|make|create|open|load|name|order|place|format|generate)|" +
  "(?:add|begin|bump|change|clean|close|commit|convert|debug|delete|document|drop|edit|execute|extend|find|fix|implement|improve|" +
  "investigate|kill|merge|migrate|move|optimi[sz]e|port|publish|push|refactor|release|remove|repair|replace|resolve|retry|revert|" +
  "roll|set|ship|solve|split|stop|update(?!\\s+(?:me|us)\\b)|upgrade|use|wire)";
const GIVES_WORK = new RegExp(
  `(?:\\b(?:and|then|also|please|so|but)|[,:])\\s+(?:(?:then|also|please|just|now)\\s+)*(?:${WORK})\\b|` +
    `\\b(?:can|could|would|will|shall|should|must|let)\\s+(?:you|we|i|us)\\s+(?:(?:please|also|just|now)\\s+)*(?:${WORK})\\b`,
  "iu",
);
const FILLER =
  /^(?:(?:please|ok(?:ay)?|hey|hi|hello|so|and|or|but|well|now|also|just|then)\b[\s,]*|(?:can|could|would|will)\s+you\s+)+/iu;
const HOW_IT_STANDS = "(?:status|progress|state of|updates?|news)";
const ASKS = [
  /^(?:what|how|where|when|why|who|which|whether|is|are|was|were|am|did|does|do|has|have|had|should|can|could|will|would|any)(?:'s|\u2019s|'re|\u2019re)?\b/iu,
  new RegExp(
    `^(?:(?:the|a|an|any|current|latest|quick)\\s+)*${HOW_IT_STANDS}(?:\\s+(?:update|report|check|please|now|so far))*(?:\\s+(?:of|on|for|about|with)\\b.*)?$`,
    "iu",
  ),
  // "show me the progress of the run", not "show the progress of each task as a bar" and not "give me a script that prints the status".
  new RegExp(
    `^(?:show|give|tell|send|get|check|report|update)(?:\\s+(?:me|us|on|back))*(?:\\s+(?:with|about))?(?:\\s+(?:the|a|an|any|your|our|current|latest|quick|short))*\\s+${HOW_IT_STANDS}\\b(?!.*\\b(?:as|in|into|to|using)\\s+an?\\b)`,
    "iu",
  ),
  // "inspect the current task status": looking changes nothing, so a few more words may stand between.
  new RegExp(
    `^(?:inspect|check|review|report|summari[sz]e)(?:\\s+[\\w'-]+){0,3}\\s+${HOW_IT_STANDS}\\b`,
    "iu",
  ),
  /^(?:tell|show)\s+(?:me|us)\s+(?:what|which|whether|if|where|when|why|who|how(?!\s+to\b))\b/iu,
  /^(?:update|tell)\s+(?:me|us)(?:\s+on\b.*)?$/iu,
  /^i(?:'d|\u2019d|\s+would)?\s+(?:want|need|like)\s+to\s+(?:know|see|hear)\b/iu,
  /^(?:wait|pause|hold on)(?:\s+(?:here|now|(?:for\s+)?(?:the|this|that|all)\b.*\b(?:runs?|tasks?|work|benchmarks?|queue)(?:\s+to\s+(?:complete|finish|end))?))?$/iu,
];
/** Words that ask only with a question mark: "still running?". */
const ASKS_WITH_MARK = /^(?:still|running|done|finished|completed?|ready|stuck|all|everything)\b/iu;

/**
 * Whether a message only asks how the work stands. A message that also gives work, or that is not clearly such a question, is
 * none: what follows from a yes forbids the model to start anything, so a doubt has to count as a request for work.
 */
export function onlyAsksForStatus(text: string): boolean {
  const sentences = text
    .split(/(?<=[.!?;])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part !== "");
  return (
    sentences.length > 0 &&
    sentences.every((sentence) => {
      const words = sentence.replace(/(?<![\s.!?;])[\s.!?;]+$/u, "").replace(FILLER, "");
      if (words === "") return true; // "ok." or "please?" gives no work
      return (
        !GIVES_WORK.test(sentence) &&
        (ASKS.some((asks) => asks.test(words)) ||
          (sentence.endsWith("?") && ASKS_WITH_MARK.test(words)))
      );
    })
  );
}
