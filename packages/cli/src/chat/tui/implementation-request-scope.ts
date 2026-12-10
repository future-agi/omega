/**
 * How many behaviors an implementation request names — one concern: whether one reproducer can
 * witness the whole request. A request that lists several behaviors (on separate lines, as joined
 * imperatives, or as added clauses) keeps the row-by-row completion audit, because
 * "baseline-failing evidence for one row cannot satisfy another" (turn-progress-guard.ts).
 */

/** An imperative clause led by an implementation verb ("fix it", "and add a --verbose flag"). */
const ACTION_CLAUSE_LEAD = /^(?:(?:and|also|then|plus|please|to)\s+)*(?:add|build|change|create|debug|fix|implement|migrate|modify|patch|refactor|remove|repair|replace|update|write)\b/iu;

/**
 * How many implementation-verb-led clauses the request has, counted across sentences, commas,
 * semicolons and conjunctions — so "Fix the parser and add a --strict flag" is two behaviors even
 * on one line, while "Run it, find the bug, fix it, and rerun the test" is one.
 */
export function implementationActionClauseCount(task: string): number {
  return task
    .split(/[.!?;]+(?=\s|$)|,|\r?\n|\s(?=(?:and|also|then|plus)\s)/iu)
    .map((clause) => clause.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?/u, "").trim())
    .filter((clause) => ACTION_CLAUSE_LEAD.test(clause))
    .length;
}

/** Clause leads that ADD a behavior to the one the action clause names ("and also …", "must also …"). */
const ADDITIONAL_BEHAVIOR_LEAD = /^(?:(?:and|but)\s+)?(?:(?:it|this|that|they|the\s+\w+)\s+)?(?:(?:must|should|needs?\s+to|has\s+to|will)\s+)?(?:also|additionally|as\s+well)\b|\b(?:too|as\s+well)\s*$/iu;
/** A clause that DESCRIBES the fixed behavior ("so it handles unicode", "it must accept …"). */
const DESCRIBING_LEAD = /^(?:(?:and|but)\s+)?(?:so(?:\s+that)?|such\s+that|(?:it|this|that|they)\s+(?:must|should|needs?\s+to|has\s+to|will))\b/iu;
/** A clause led by a behavior verb ("and reject trailing commas"). */
const BEHAVIOR_VERB_LEAD = /^(?:(?:and|but|then|or)\s+)?(?:accept|reject|handle|support|return|preserve|keep|allow|ignore|raise|throw|emit|print|ensure|respect|treat|include|exclude|skip|output|produce|validate|parse|sort|round|trim|escape|display|show|log|report|work)s?\b/iu;
/** "…and make sure the test passes", "…so the test passes", "and rerun the test": verification, not a behavior. */
const VERIFICATION_CLAUSE = /\b(?:tests?|suite|specs?|build|ci|checks?)\b[^,;]*\b(?:pass(?:es)?|green|succeeds?|works?)\b|^(?:(?:and|then)\s+)?(?:re-?run|run|verify|check)\b/iu;

/**
 * How many behaviors a request names beyond its first action clause: every clause that adds one
 * ("and also empty strings", "it must also accept …"), every behavior-verb clause after the first
 * ("and reject trailing commas"), every `;` clause that states one, and every describing clause
 * after the first ("so it handles X", then "so that it keeps Y"). One action plus one describing
 * clause ("Fix the parser so it handles unicode input") is one behavior.
 */
export function implementationBehaviorClauseCount(task: string): number {
  let behaviors = 0;
  let described = false;
  let acted = false;
  for (const sentence of task.split(/[.!?]+(?=\s|$)|\r?\n/u)) {
    sentence.split(/;/u).forEach((part, index) => {
      const clauses = part
        .split(/,|:(?=\s)|\s(?=(?:and|also|then|plus|but)\s)|\s(?=so\s+(?:that|it|they|this)\b)|\s(?=such\s+that\b)/iu)
        .map((clause) => clause.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?/u, "").trim())
        .filter((clause) => clause.length > 0 && !/^(?:and|also|then|plus|but)$/iu.test(clause));
      clauses.forEach((clause, position) => {
        if (ACTION_CLAUSE_LEAD.test(clause)) {
          behaviors += acted ? 1 : 0;
          acted = true;
          return;
        }
        if (!acted || VERIFICATION_CLAUSE.test(clause)) return;
        if (ADDITIONAL_BEHAVIOR_LEAD.test(clause) || BEHAVIOR_VERB_LEAD.test(clause)) behaviors += 1;
        else if (DESCRIBING_LEAD.test(clause)) {
          behaviors += described ? 1 : 0;
          described = true;
        } else if (index > 0 && position === 0 && BEHAVIOR_SIGNAL.test(clause)) behaviors += 1;
      });
    });
  }
  return acted ? behaviors + 1 : behaviors;
}

const BEHAVIOR_SIGNAL = /\b(?:add|change|correct|ensure|fix|implement|modify|must|preserve|remove|replace|return|should|simplif\w*|support|update)\b|\b(?:is|has|can)_[a-z0-9_]+\b/iu;
const NON_BEHAVIOR_LINE = /^(?:important\b|use the harness\b|the harness\b|run relevant\b|do not search\b|when running\b)/iu;

export function implementationBehaviorObligations(task: string): readonly string[] {
  const obligations: string[] = [];
  const seen = new Set<string>();
  let admittedChars = 0;
  for (const rawLine of task.split(/\r?\n/u)) {
    const line = rawLine
      .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?/u, "")
      .replace(/^```\w*\s*$/u, "")
      .replace(/\s+/gu, " ")
      .trim();
    if (
      line.length < 8 ||
      line.length > 240 ||
      NON_BEHAVIOR_LINE.test(line) ||
      !BEHAVIOR_SIGNAL.test(line)
    ) {
      continue;
    }
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    if (obligations.length >= 6 || admittedChars + line.length > 1_000) break;
    seen.add(key);
    obligations.push(line);
    admittedChars += line.length;
  }
  return obligations;
}
