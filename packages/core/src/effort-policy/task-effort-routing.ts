import { ownField, regExpMatchAll, regExpTest } from "../own-fields.js";

/**
 * Cheap, conservative per-turn task sizing for interactive and autonomous agent surfaces.
 *
 * This is deliberately a policy hint, not a second planner: explicit orchestration and an explicit
 * `/effort` choice always win. A quick classification only lowers the first model request and keeps
 * automatic audit work to one bounded pass; it never disables verification or changes tool safety.
 */

export type ChatTaskEffortTier = "quick" | "standard" | "deep" | "manual";
/** Task planning posture inferred for per-turn effort routing. */
export type ChatTaskPlanning = "direct" | "normal";

/** Per-turn effort routing plan recommending a tier and reasoning rationale. */
export interface ChatTaskEffortPlan {
  readonly tier: ChatTaskEffortTier;
  readonly planning: ChatTaskPlanning;
  readonly reasoningEffort?: "low";
  readonly maxAutomaticAuditCalls: 1 | 2;
  readonly reason: string;
}

/** Options configuring per-turn task effort classification. */
export interface ChatTaskEffortOptions {
  /** An explicit `/effort` or launch setting must not be silently replaced by auto-sizing. */
  readonly explicitEffort?: boolean;
  /** Explicit organism/task-tree requests remain authoritative even for short prompts. */
  readonly explicitOrchestration?: boolean;
}

const QUICK_ACTION =
  /\b(?:add|change|create|delete|fix|format|rename|remove|replace|update|write)\b/iu;
const QUICK_SUBJECT =
  /\b(?:file|function|class|method|module|line|typo|import|constant|variable|readme|test)\b/iu;
// Debugging, implementing and refactoring are real work whatever the prompt's length: never "quick".
const DEEP_SIGNAL =
  /\b(?:all|architecture|audit|background|benchmark|browser|bugs?|compare|crash(?:es|ing)?|database|deadlocks?|debug(?:ging)?|deploy|every|implement(?:ing)?|investigate|leaks?|migrate|multiple|organ(?:ism|ize)|parallel|production|race|refactor(?:ing)?|research|review|security|several|society|task[ -]?tree|then|throughout|web|whole|workflow)\b/iu;
/** Mechanical edits only; anything that needs diagnosis or design is a {@link DEEP_SIGNAL}. */
const MECHANICAL_ACTION = /\b(?:add|change|create|fix|remove|rename|replace|update)\b/iu;
const PATH_TOKEN =
  /(?:^|[\s`"'(])(?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)+|\b[\w.-]+\.(?:c|cc|cpp|css|go|h|html|java|js|json|md|py|rb|rs|sql|tsx?|vue|yaml|yml)\b/giu;
const MAX_QUICK_CHARS = 220;

function pathCount(text: string): number {
  const unique = new Set<string>();
  for (const match of regExpMatchAll(text, PATH_TOKEN)) {
    if (typeof match[0] === "string") {
      unique.add(match[0]);
    }
  }
  return unique.size;
}

/** Classify only the obvious small cases; everything uncertain keeps the normal path. */
export function classifyChatTaskEffort(
  text: string,
  options: ChatTaskEffortOptions = {},
): ChatTaskEffortPlan {
  const normalized = text.trim();
  const explicitEffort = ownField(options, "explicitEffort") === true;
  if (explicitEffort) {
    return {
      tier: "manual",
      planning: "normal",
      maxAutomaticAuditCalls: 2,
      reason: "explicit effort choice",
    };
  }
  const explicitOrchestration = ownField(options, "explicitOrchestration") === true;
  if (explicitOrchestration || regExpTest(DEEP_SIGNAL, normalized)) {
    return {
      tier: "deep",
      planning: "normal",
      maxAutomaticAuditCalls: 2,
      reason: explicitOrchestration ? "explicit orchestration request" : "complexity signal",
    };
  }
  const paths = pathCount(normalized);
  const shortScopedTask =
    normalized.length <= MAX_QUICK_CHARS &&
    paths <= 2 &&
    paths > 0 &&
    (regExpTest(MECHANICAL_ACTION, normalized) ||
      (regExpTest(QUICK_ACTION, normalized) && regExpTest(QUICK_SUBJECT, normalized)));
  if (shortScopedTask) {
    return {
      tier: "quick",
      planning: "direct",
      reasoningEffort: "low",
      maxAutomaticAuditCalls: 1,
      reason: "short, scoped request",
    };
  }
  return {
    tier: "standard",
    planning: "normal",
    maxAutomaticAuditCalls: 2,
    reason: normalized.length === 0 ? "empty request" : "no safe small-task match",
  };
}
