export {
  CHANGED_LINES_HEADING,
  ChatTurnPrompts,
  DEFAULT_LIVING_BRIEF_MARKER,
  DETAILED_SECTION_HEADING,
  OF_THIS_RUN_SYMBOL,
  keepsOneSystemPrompt,
  type ChatTurnPrompt,
  type ChatTurnPromptInput,
  type ChatTurnPromptsOptions,
  type KeepsOneSystemPromptOptions,
} from "./stable-prompt.js";
export {
  DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION,
  FOLDED_CHAT_NOTICE,
  chatPromptCacheOptions,
  deriveStickyPromptCacheKey,
  foldedHistory,
  isContextWindowFullError,
  mayFoldAndAskAgain,
  tokensAllowed,
  type FoldedRetryTurnState,
  type PromptCachePolicyOptions,
  type StickyPromptCacheOptions,
} from "./prompt-cache-options.js";
export {
  ANTI_STALE_SUMMARY_FRAMING,
  AUTO_COMPACT_CONSENT_PCT,
  AUTO_COMPACT_FORECAST_PCT,
  COMPACT_SUMMARY_FENCE_HEADER,
  COMPACT_SUMMARY_HEADER,
  contextLeft,
  contextLeftOf,
  contextShare,
  createAutoCompactionMonitor,
  formatAutoCompactAutoRunIntro,
  formatAutoCompactConsentPrompt,
  formatAutoCompactFailedNote,
  formatAutoCompactForecastIntro,
  formatAutoCompactForecastLine,
  formatAutoCompactHeldInputNote,
  formatAutoCompactLandedAfterReleaseNote,
  formatAutoCompactReleasedNote,
  formatAutoCompactStoppedNote,
  hasSavedAutoCompactOptIn,
  isAutoCompactEnabledForArgs,
  mergeAutoCompactPreference,
  readableCompactSummary,
  resolveAutoCompactOptIn,
  resolveAutoCompactionThresholds,
  type AutoCompactAutoRunIntroOptions,
  type AutoCompactConsentPromptOptions,
  type AutoCompactionAction,
  type AutoCompactionMonitor,
  type AutoCompactionPressure,
  type AutoCompactionThresholdSettings,
  type AutoCompactionThresholds,
} from "./auto-compaction.js";
export {
  createTurnToolCallBudget,
  type TurnToolCallBudget,
  type TurnToolCallBudgetSnapshot,
} from "./turn-tool-call-budget.js";

/** Stable guidance for one-shot engineering work. */
export const HEADLESS_ENGINEERING_GUIDANCE =
  "For engineering work, inspect nearby conventions, callers, defaults and compatibility before editing. " +
  "Keep a short requirement checklist through compaction. Check for unrelated edits. " +
  "Before finishing, reopen produced files or configs, run binaries or query service endpoints in a fresh process " +
  "to confirm the requested format and final state. Report what you could not check.";
