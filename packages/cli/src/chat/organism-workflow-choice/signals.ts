import { hasAny } from "./patterns.js";
import type { OrganismWorkflowSignalDefinition } from "./types.js";

function isNoCodeChangeInventory(text: string): boolean {
  return hasAny(text, /\b(without|no|not|do not|don't)\s+(?:fix(?:ing)?|changing|editing|modifying|writing|implementing|coding|making\s+(?:any\s+)?code changes?|code changes?|changes? to code)\b/iu) ||
    hasAny(text, /\bwithout\s+(?:any\s+)?code\s+changes?\b/iu) ||
    hasAny(text, /\bno\s+code\s+changes?\b/iu);
}

const CODE_CHANGE_VERB = /\b(?:implement|fix|build|edit|wire|change|add|refactor|rewrite|modify|update|patch|delete|remove|improve|optimi[sz]e|harden|coding)\b/iu;
const FOLLOW_ON_CODE_CHANGE = /\b(?:(?:and\s+)?then|after(?:wards)?|next)\s+(?:please\s+)?(?:go\s+ahead\s+and\s+)?(?:implement|fix|build|edit|wire|change|add|refactor|rewrite|modify|update|patch|delete|remove|improve|optimi[sz]e|harden|code)\b/iu;

function preserveExplicitFollowOn(clause: string): string {
  const followOn = clause.search(FOLLOW_ON_CODE_CHANGE);
  return followOn < 0 ? "" : clause.slice(followOn);
}

/**
 * Advice about a possible change is not authorization to make it. Remove explanatory clauses such
 * as "tell me what you would fix or change" before looking for execution verbs, while retaining a
 * later, explicit sequence such as "tell me what is wrong, then fix it".
 */
function withoutAdvisoryCodeChangeClauses(text: string): string {
  const introducedAdvice = text.replace(
    /\b(?:tell|show|explain|advise|recommend|suggest|identify|list|report|describe|outline|propose)\s+(?:me\s+)?(?:what|how|where|which|whether)\b[^.!?;]*/giu,
    preserveExplicitFollowOn,
  );
  return introducedAdvice.replace(
    /\b(?:what|how|where|which)\b[^.!?;]{0,240}\b(?:would|could|might)\b[^.!?;]*/giu,
    preserveExplicitFollowOn,
  );
}

function explicitlyRequestsCodeChanges(text: string): boolean {
  return hasAny(withoutAdvisoryCodeChangeClauses(text), CODE_CHANGE_VERB);
}

function isBroadRepositoryReviewScope(text: string): boolean {
  const reviewVerb = hasAny(
    text,
    /\b(?:explore|inspect|study|audit|map|inventory|catalog|discover|check|scan|read(?:\s+through)?|look\s+through|review|analy[sz]e|examine)\b/iu,
  );
  const broadScope = hasAny(
    text,
    /\b(?:all|every|lots?\s+of|a\s+lot\s+of|many|existing|built|added|local(?:ly)?|codebase|repo|repository)\b/iu,
  ) || hasAny(
    text,
    /\b(?:entire|whole|full)\s+(?:codebase|repo|repository|director(?:y|ies)|folder|files?|code)\b/iu,
  );
  const repositoryObject = hasAny(
    text,
    /\b(?:features?|components?|modules?|capabilit(?:y|ies)|surfaces?|layers?|code|files?|codebase|repo|repository|folders?|director(?:y|ies)|dir|local(?:ly)?)\b/iu,
  );
  return reviewVerb && broadScope && repositoryObject;
}

/** One shared semantic gate for broad local review phrasing and its per-turn tool floor. */
export function isBroadReadOnlyRepositoryReview(text: string): boolean {
  const readOnly = !explicitlyRequestsCodeChanges(text) || isNoCodeChangeInventory(text);
  return isBroadRepositoryReviewScope(text) && readOnly;
}

function hasStructuredMultiFocus(text: string): boolean {
  const focusClause = text.match(/\b(?:how|whether|across|among|between)\b([^.!?]{0,240})/iu)?.[1] ?? "";
  const commaCount = (focusClause.match(/,/gu) ?? []).length;
  const coordinatedList = commaCount >= 2 && /\b(?:and|or)\b/iu.test(focusClause);
  const perItemWork = /\b(?:for\s+each|each\s+(?:area|case|item|part|path|option)|respectively)\b/iu.test(text);
  const numberedWork = /(?:^|\s)(?:1[.)]|first\b)[^.!?]{0,180}(?:2[.)]|second\b)[^.!?]{0,180}(?:3[.)]|third\b)/iu.test(text);
  return (coordinatedList && perItemWork) || numberedWork;
}

function hasEvidenceBackedSynthesis(text: string): boolean {
  const investigation = /\b(?:analy[sz]e|audit|examine|inspect|investigate|map|trace)\b/iu.test(text);
  const grounding = /\b(?:citations?|evidence|file[- ]and[- ]line|line[- ]level|line\s+references?|receipts?|substantiate|trace\s+(?:the\s+)?(?:relevant\s+)?paths?|verify)\b/iu.test(text);
  const synthesis = /\b(?:compare|contrast|contradictions?|prioriti[sz]e|rank|reconcile|recommendations?|remedies|synthesi[sz]e|trade[- ]?offs?)\b/iu.test(text);
  return investigation && grounding && synthesis;
}

export const ORGANISM_WORKFLOW_SIGNAL_DEFINITIONS: readonly OrganismWorkflowSignalDefinition[] = [
  {
    id: "structured_multi_focus",
    label: "multiple independently verifiable focal areas",
    matches: hasStructuredMultiFocus,
  },
  {
    id: "evidence_backed_synthesis",
    label: "evidence-backed investigation and synthesis",
    matches: hasEvidenceBackedSynthesis,
  },
  {
    id: "multi_component",
    label: "multi-file or cross-component implementation",
    matches: (text) => hasAny(text, /\b(multi[- ]?file|multiple files?|cross[- ]?component|components?|compoents?|compoenents?|compoenets?|modules?|packages?|runtimes?|codebase|folder|directory|split(?:ting)?|break(?:ing)?\s+(?:it\s+)?(?:into|up)|monolith(?:ic)?|monotytic|reusable|wire|integrat(?:e|ed|ion|ing)?|intergt(?:e|ed|ion|ing)?|refactor|framework)\b/iu),
  },
  {
    id: "research_plus_coding",
    label: "research plus coding",
    matches: (text) =>
      !isNoCodeChangeInventory(text) &&
      hasAny(text, /\b(research|explore|inspect|study|investigat(?:e|ion)?|audit|read|review|analy[sz]e|examine)\b/iu) &&
      explicitlyRequestsCodeChanges(text),
  },
  {
    id: "verification_review",
    label: "tests, verification, or review",
    matches: (text) => hasAny(text, /\b(test|tests|verify|verification|review|acceptance|proof|typecheck|benchmark|ci|lint|regression)\b/iu),
  },
  {
    id: "dependent_phases",
    label: "dependent steps or phased rollout",
    matches: (text) => hasAny(text, /\b(dependent|dependency|blocked|unblocked|phase|phased|sequence|after|then|rollout|migration|incremental)\b/iu),
  },
  {
    id: "parallel_background",
    label: "parallel/backgroundable lanes",
    matches: (text) => hasAny(text, /\b(parallel|background|subagents?|sub-agents?|teams?|workers?|lanes?|split|break(?:ing)?\s+(?:it\s+)?(?:into|up)|distribut(?:e|ion)?|distirbut(?:e|ion)?|distirbution|fan[- ]?out|concurrent|(?:three|3)[- ]?lanes?|(?:all\s+)?(?:three|3)\s+(?:based\s+)?(?:breakdown|breadkdown|lanes?))\b/iu),
  },
  {
    id: "parallel_roadmap_benchmark_workstreams",
    label: "parallel roadmap and benchmark workstreams",
    matches: (text) =>
      hasAny(text, /\b(parallel|background|concurrent|same time|two things|2 things|workstreams?|tracks?|lanes?)\b/iu) &&
      hasAny(text, /\b(roadmap|roadmpa|milestone|plan|planning|docs?)\b/iu) &&
      hasAny(text, /\b(benchmark|benchmarks?|bench work|terminal\s+bench|run|progress|failure|parser)\b/iu),
  },
  {
    id: "distributed_team_workflow",
    label: "distributed subagent team/worktree workflow",
    matches: (text) =>
      hasAny(text, /\b(subagents?|sub-agents?|teams?|workers?|lanes?|distributed|parallel)\b/iu) &&
      hasAny(text, /\b(worktrees?|git[- ]?trees?|own tree|isolated|merge|merge[- ]?review|small goals?|incremental pieces?)\b/iu),
  },
  {
    id: "roadmap_handoff_acceptance",
    label: "roadmap, handoff, or acceptance-proof work",
    matches: (text) =>
      hasAny(text, /\b(roadmap|roadmpa|handoff|handover|acceptance|proof|release|ship|milestone)\b/iu) ||
      (
        hasAny(text, /\b(docs?|documentation|doc links?|links of docs?|handoff doc|handover doc|handoff package|handover package)\b/iu) &&
        hasAny(text, /\b(complete|links?|engineers?|continue|kept|keeping|editing|handoff|handover)\b/iu)
      ),
  },
  {
    id: "handoff_documentation",
    label: "handoff/documentation package",
    matches: (text) =>
      hasAny(text, /\b(handoff|handover|handoff doc|handover doc|handoff package|handover package|documentation package|doc links?|links of docs?|docs? links?)\b/iu) &&
      // Second clause must carry an INDEPENDENT documentation-completion context word — it deliberately
      // omits handoff/handover so a lone "handover" token can't self-satisfy both clauses (which would
      // misroute a trivial "remember my handover preference" memory write to a full task-tree organism).
      hasAny(text, /\b(complete|links?|engineers?|continue|kept|keeping|editing|roadmap|docs?|documentation)\b/iu),
  },
  {
    id: "organ_integration",
    label: "memory, tool, MCP, platform, or society integration",
    matches: (text) => hasAny(text, /\b(memory|tool|tools|mcp|connector|platform|societ(?:y|ies)?|socit(?:y|ies)|elastic|task[- ]?tree|organism|workflow|rsi|recursive[- ]?self[- ]?improvement|onboarding|setup flow|realtime|tui|terminal chat|chat layer)\b/iu),
  },
  {
    id: "onboarding_setup_flow",
    label: "onboarding/setup flow integration",
    matches: (text) =>
      hasAny(text, /\b(onboarding|setup flow|setup wizard|terminal setup|getstarted|quick[- ]?start|provider setup|model picker|guided setup)\b/iu) &&
      hasAny(text, /\b(settings?|configuration|configure|api keys?|providers?|models?|ask(?:s|ing)?|questions?|choices?|wizard|flow|easy setup|complete setup|non[- ]?tech|guided)\b/iu),
  },
  {
    id: "external_coding_bridge",
    label: "external coding bridge repair",
    matches: (text) =>
      hasAny(text, /\b(claude code|claw(?:[- ]?bot)?|openclaw|hermes|codex|external coding|coding agent|agent bridge|mcp bridge|bridge)\b/iu) &&
      hasAny(text, /\b(fix|repair|wire|integrat(?:e|ion|ing)?|connect|bridge|use|research|online|fast|quick)\b/iu),
  },
  {
    id: "recursive_self_improvement",
    label: "RSI or recursive self-improvement loop work",
    matches: (text) =>
      hasAny(text, /\b(rsi|recursive[- ]?self[- ]?improvement|self[- ]?improv(?:e|ement|ing)|improvement loop|rsi loop|agent spec|population approach|population[- ]?based)\b/iu),
  },
  {
    id: "minimum_organism_blueprint",
    label: "minimum viable organism blueprint",
    matches: (text) =>
      hasAny(text, /\b(organism|omega organism|chat[- ]?os)\b/iu) &&
      hasAny(text, /\b(minimum|minimal|mvp|smallest|fast|quick|minimum version|minimal version)\b/iu),
  },
  {
    id: "terminal_chat_layer_inventory",
    label: "terminal chat/TUI layer inventory",
    matches: (text) =>
      hasAny(text, /\b(tui|terminal ui|terminal chat|chat layer|tui layer|chat tui)\b/iu) &&
      hasAny(text, /\b(see|explore|inspect|check|study|look at|map|inventory|have|using|built)\b/iu),
  },
  {
    id: "feature_inventory",
    label: "local feature/component inventory",
    matches: isBroadRepositoryReviewScope,
  },
  {
    id: "frontier_chat_os",
    label: "frontier autonomous chat-system work",
    matches: (text) =>
      hasAny(text, /\b(chat[- ]?os|chat system|omega chat|agentic|autonom(?:ous|y|ously)|full capabilit(?:y|ies)|all features?|all components?|all compoenets?|any task|better than|beter than|tter than|5[- ]?years? ahead|five[- ]?years? ahead|frontier|next[- ]?gen|prefect|perfect)\b/iu) &&
      hasAny(text, /\b(chat|omega|agent|organism|system|capabilit(?:y|ies)|features?|components?|compoenets?|codex|hermes|claude|claw(?:[- ]?bot)?|autonom(?:ous|y|ously)|task)\b/iu),
  },
  {
    id: "long_running_safety",
    label: "long-running or safety-gated work",
    matches: (text) => hasAny(text, /\b(long[- ]?running|approval|safety|sandbox|permission|risk|merge|worktree|destructive|gated|guard)\b/iu),
  },
];

export const ORGANISM_WORKFLOW_COMPLEXITY_SIGNALS = ORGANISM_WORKFLOW_SIGNAL_DEFINITIONS.map((signal) => signal.label);
