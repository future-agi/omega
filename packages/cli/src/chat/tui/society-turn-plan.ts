// biome-ignore-all format: the lines stand as they stood in live-controller.ts
/**
 * How a turn with a team is split: the labels it shows, how many tool calls each part may use, and which tools a pass gets.
 */
import type { ModelToolChoice } from "@omega/core";
import type { SocietyTree } from "../../society/contract.js";
import type { SocietyRoute } from "../../society/engagement-gate.js";
import type { AnswerContractTaskShape } from "../answer-contract-audit.js";
import { SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL, type SocietyCandidateResolutionReceipt } from "../../society/candidate-reconciliation.js";
import type { CandidateResolutionMandatoryAxisCoverage } from "../candidate-resolution.js";
import type { TuiSocietyRoutingMode } from "./types.js";

function describeSocietyRoutingMode(modeOn: boolean, autoMode: boolean, elasticMode: boolean): TuiSocietyRoutingMode {
  if (elasticMode) { return "elastic"; }
  if (autoMode) { return "auto"; }
  if (modeOn) { return "on"; }
  return "off";
}

function societyRouteFromDecision(route: SocietyRoute): "fixed" | "elastic" {
  return route === "elastic" ? "elastic" : "fixed";
}

/**
 * Plain-verb working-indicator label for a routed turn. This is the FIRST live feedback after Enter,
 * so it names the work ("thinking", "planning the work", "assembling agents") — never the
 * dispatcher's internals (route overrides, task-tree taxonomy, classifier candidates).
 */
function plainWorkingLabelForRoute(
  routeMode: "auto" | "direct" | "organism" | "society" | "elastic",
  classifierRoute: string,
): string {
  switch (routeMode) {
    case "auto":
      return classifierRoute === "organism" ? "planning the work" : "thinking";
    case "direct":
      return "thinking";
    case "organism":
      return "breaking this into tasks";
    case "society":
    case "elastic":
      return "assembling agents";
  }
}

/**
 * A live status label for an in-progress society run — "society: N of M done" once members exist. Returns
 * undefined until the first member appears, so the initial "forming teams"/"ELASTIC" label stands (a frozen
 * "forming teams" while members are actually working reads as stuck). The tree panel shows the per-agent detail.
 */
function societyLiveProgressLabel(tree: SocietyTree): string | undefined {
  const total = tree.totalAgents;
  if (total <= 0) {
    return undefined;
  }
  let done = 0;
  for (const node of tree.nodes.values()) {
    for (const agent of node.agents) {
      if (agent.status !== "running") {
        done += 1;
      }
    }
  }
  return `agents working — ${done} of ${total} done`;
}

const DETERMINISTIC_SYNTHESIS_TASK_PATTERNS: readonly RegExp[] = [
  /\bhow many\b/iu,
  /\bwhat percent(?:age)?\b/iu,
  /\b(?:difference|delta)\s+(?:in|between|of)\b/iu,
  /\brounded?\s+(?:to|up|down)\b/iu,
  // M10K-004 — do NOT match bare `total`/`sum`/`maximum`/`minimum`/`median`/`average`, which appear
  // routinely in normal coding & refactoring prompts ("total cents/dollars", "maximum retries",
  // "minimum length"). Require statistical/aggregation query phrasing, matching the `mean` rule below.
  /\b(?:what(?:'s|\s+is|\s+was|\s+are|\s+were)|compute|calculate|find|determine|report|return|give)\s+(?:the\s+)?(?:maximum|minimum|median|average|sum|total)\b/iu,
  /\b(?:maximum|minimum|median|average|sum|total)\s+(?:of|across|over|between|from)\b/iu,
  /\b(?:median|average)\s*(?:,|\/|\s(?:and|or))\s*(?:mean|median|mode|standard|std|variance|max(?:imum)?|min(?:imum)?|range)\b/iu,
  // `mean` is also a VERB, and "what does this mean?" is one of the commonest questions in chat: read
  // bare, it forced a conversational answer through the exact-answer evidence pass and then withheld
  // it. Only the statistic counts — a determiner, statistic adjective or compute verb before it, or a statistic continuation after it.
  /\b(?:the|its|their|arithmetic|geometric|harmonic|weighted|sample|population|overall|annual|monthly|weekly|daily|yearly|compute|calculate|find|report|return|give)\s+mean\b/iu,
  /\bmean\s+(?:of|values?|per|across|over)\b/iu,
  /\bmean\s*(?:,|\/|\s(?:and|or))\s*(?:median|mode|standard|std|variance|max(?:imum)?|min(?:imum)?|range)\b/iu,
  /\bfor every\s+(?:year|month|week|day|row|record|item)\b/iu,
];

/**
 * Detect requests whose final synthesis needs enough room for deterministic aggregation or
 * arithmetic. These are task-shape phrases, not source/task identities. Deliberately avoid broad
 * words such as `counting`, `table`, `spreadsheet`, and `number`: benchmark/user guidance often
 * mentions those hypothetically even when the concrete request does not require computation.
 */
const EXPLICIT_NO_TOOLS_RE = /\b(?:no\s+tools|without\s+(?:using\s+)?(?:any\s+)?tools|do\s+not\s+use\s+(?:any\s+)?tools|don't\s+use\s+(?:any\s+)?tools)\b/iu;
// The instruction clause after a keyword reads to the next `.`/newline in one atomic step (`(?=(…))\1`, JS has no
// possessive quantifier). Without it `[^.\n]*` inside the repeated group can split " return x return x …" in
// exponentially many ways, and a non-matching task text froze the TUI. The accepted language is unchanged.
const TRIVIAL_INLINE_BINARY_ARITHMETIC_RE = /^(?:please\s+)?(?:compute|calculate|find|what(?:'s|\s+is)|give|return)\s+(?:the\s+)?(?:sum|product|difference|quotient)\s+of\s+-?\d+(?:\.\d+)?\s+and\s+-?\d+(?:\.\d+)?(?:\s*[.,;!]|\s+(?:return|give|reply|respond|answer)\b(?=([^.\n]*))\1)*\.?\s*$/iu;

export function deterministicSynthesisCapacityRequired(taskText: string): boolean {
  const text = String(taskText ?? "").trim();
  if (text.length === 0) return false;
  if (EXPLICIT_NO_TOOLS_RE.test(text)) return false;
  if (TRIVIAL_INLINE_BINARY_ARITHMETIC_RE.test(text)) return false;
  return DETERMINISTIC_SYNTHESIS_TASK_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Preserve enough of a strict outer-turn cap for evidence/final synthesis after society members
 * finish. Ordinary tasks retain the measured quarter capped at eight. Exact aggregation and
 * arithmetic requests retain three eighths capped at twelve, leaving 20/32 calls for fan-out while
 * giving the direct lane room to inspect saved artifacts and execute one deterministic computation.
 */
export function societyFinalizationToolReserve(limit: number, taskText = ""): number {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("Society finalization reserve needs a non-negative safe integer limit.");
  }
  if (limit === 0) return 0;
  const ordinaryReserve = Math.min(8, Math.max(1, Math.floor(limit / 4)));
  if (!deterministicSynthesisCapacityRequired(taskText)) return ordinaryReserve;
  return Math.min(12, Math.max(ordinaryReserve, Math.ceil((limit * 3) / 8)));
}

/**
 * Preserve a bounded slice of the same strict outer ledger for evidence finalization. This is a
 * view over the existing turn budget, never a second allowance: initial research cannot consume
 * the slice, post-answer remediation may consume all but the final typed submission slot, and the
 * terminal candidate-resolution pass receives whatever genuinely remains.
 */
export function candidateResolutionFinalizationToolReserve(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("Candidate-resolution finalization reserve needs a non-negative safe integer limit.");
  }
  if (limit === 0) return 0;
  return Math.min(8, Math.max(2, Math.ceil(limit / 4)), limit);
}

export interface CandidateResolutionRemediationPlanInput {
  readonly contract: Pick<AnswerContractTaskShape,
    | "sourceRepresentation"
    | "completePeriodPanel"
    | "collectionCardinality"
    | "coherentRatioGranularity"
  >;
  readonly blockers: readonly {
    readonly resultId: string;
    readonly toolName: string;
    readonly kind: "source" | "coverage" | "contract" | "compute";
    readonly index: number;
  }[];
  readonly validationReasons: readonly string[];
  readonly mandatoryAxisCoverage?: CandidateResolutionMandatoryAxisCoverage;
}

/**
 * One source-neutral host plan for the bounded remediation pass. The plan carries runtime facts and
 * ordering only; it cannot select a candidate or waive the terminal semantic validator.
 */
export function candidateResolutionRemediationPlan(
  input: CandidateResolutionRemediationPlanInput,
): string {
  const priority = { source: 0, coverage: 1, contract: 2, compute: 3 } as const;
  const blockers = [...input.blockers]
    .sort((left, right) => priority[left.kind] - priority[right.kind] || left.index - right.index)
    .map(({ resultId, toolName, kind }) => ({ resultId, toolName, kind }));
  const computationRequired = input.contract.collectionCardinality
    || input.contract.completePeriodPanel
    || input.contract.coherentRatioGranularity
    || blockers.some(({ kind }) => kind === "compute");
  const minimumDistinctSuccessfulComputationReceipts = input.contract.collectionCardinality
    ? 2
    : computationRequired
      ? 1
      : 0;
  return JSON.stringify({
    protocol: "omega-candidate-remediation-plan/v1",
    minimumDistinctSuccessfulComputationReceipts,
    order: [
      {
        phase: "source-and-vintage",
        required: input.contract.sourceRepresentation || input.contract.completePeriodPanel
          || blockers.some(({ kind }) => kind === "source"),
      },
      {
        phase: "collection-coverage",
        required: input.contract.collectionCardinality || input.contract.completePeriodPanel
          || blockers.some(({ kind }) => kind === "coverage" || kind === "contract")
          || input.mandatoryAxisCoverage?.exact === false,
      },
      {
        phase: "candidate-independent-computation",
        required: computationRequired,
      },
      { phase: "typed-terminal-submission", required: true },
    ],
    blockers,
    ...(input.mandatoryAxisCoverage !== undefined
      ? { mandatoryAxisCoverage: input.mandatoryAxisCoverage }
      : {}),
    validationReasons: [...input.validationReasons],
  });
}

/** Strict research uses one executor plus at most two corroborators; wider discovery races waste the ledger. */
export function strictEvidenceSocietyMaxMembers(options: {
  readonly strictTaskToolCap: boolean;
  readonly plannedMembers: number;
  readonly toolNames: ReadonlySet<string>;
}): number {
  const planned = Math.max(1, Math.floor(options.plannedMembers));
  if (!options.strictTaskToolCap) return planned;
  const evidenceToolsPresent = [...options.toolNames].some((name) =>
    name === "web_search"
    || name === "web_fetch"
    || name === "web_fetch_many"
    || name.startsWith("browser_")
  );
  return evidenceToolsPresent ? Math.min(3, planned) : planned;
}

/** Allocate child admission views on the one outer ledger, keeping most member capacity with the executor. */
export function societyLaneToolAdmissionLimit(options: {
  readonly limit: number;
  readonly reservedRemaining: number;
  readonly memberCount: number;
  readonly laneRole: "primary" | "corroborator";
}): number {
  const capacity = Math.max(0, options.limit - options.reservedRemaining);
  const members = Math.max(1, Math.floor(options.memberCount));
  if (members === 1 || options.laneRole === "primary") {
    const corroboratorShare = members > 1 ? Math.max(1, Math.floor(capacity / 5)) : 0;
    return Math.max(0, capacity - corroboratorShare * (members - 1));
  }
  return Math.max(1, Math.floor(capacity / 5));
}

const DETERMINISTIC_SYNTHESIS_CONTINUATION_INSTRUCTION =
  "This request requires an exact count, filter, comparison, or rounded calculation. First extract the answer contract from the original wording, including whether it asks for an exact literal phrase, one collection aggregate or a per-item vector, a requested unit or scale, a signed percentage-point gap or an explicitly relative percent change, and the required rounding and terminal format. Then call the directly available `terminal_exec` or `shell` tool and make it print the final numerical value by deterministically aggregating/calculating from the completed saved artifacts and society evidence. Reuse saved artifacts instead of refetching them; do not estimate or manually count. Count an exact multiword phrase as that phrase, not related single words. If the question asks one `how many times` value across a collection, aggregate per-item counts to one value unless it explicitly requests the vector. For an entity required to qualify in every period, require non-null data and strict predicate success in every requested period, exclude aggregate/non-entity rows, and print the period count plus minimum/maximum or first failure before the final list. When it asks how many thousands, millions, or other scaled units, convert the rounded base quantity into that requested unit before formatting. When a ratio is available at multiple rounded granularities, use a numerator and denominator stated in the same record at one coherent granularity instead of mixing independently rounded totals; prefer a same-record per-unit pair over combining a rounded group total with a per-unit-derived denominator. When a percentage composition is compared with a percentage standard, subtract the percentage values and report the signed percentage-point gap unless the task explicitly asks for relative percent increase/decrease. The executor's printed value is the required evidence for the final answer.";

// When a deterministic society turn stops without an integrated deliverable, the direct lane is
// not another research lane: the member evidence is already on disk and the reserved calls exist
// to synthesize it. Keep the local artifact/computation schemas directly visible and hide discovery,
// retrieval, and mutation-specific surfaces. This prevents a model from spending the finalization
// reserve asking `tool_search` how to invoke a command it could have executed immediately. An
// accepted but single-source society draft does NOT use this allowlist; its evidence-finalization
// handoff still needs the normal web surface to obtain an independent source.
const DETERMINISTIC_SYNTHESIS_CONTINUATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "terminal_exec",
  "shell",
]);

// Candidate remediation is an evidence/computation pass, not a second orchestration root. Keep
// only source-neutral acquisition, inspection, and deterministic-compute surfaces visible so a
// bounded audit cannot recursively start background/society/task-tree lanes whose provisional
// drafts would escape the owning turn's terminal authority boundary.
const CANDIDATE_RESOLUTION_REMEDIATION_TOOL_RE = /(?:^|:)(?:web_search|web_fetch(?:_many)?|fetch_url|tool_search|file_(?:list|read|search)|read_file|find_files|grep|extract_(?:pdf|spreadsheet)|browser_(?:open|click|type|fill_form|snapshot|dom_query|table_aggregate|read_record|links|scroll|press_key|hover|select|wait|navigate)|view_image|shell|terminal_exec|python|code(?:_execute|_interpreter)?|local_executor)$/iu;

export function candidateResolutionEvidenceToolNames(
  registeredToolNames: Iterable<string>,
): ReadonlySet<string> {
  return new Set(
    [...registeredToolNames].filter((name) => CANDIDATE_RESOLUTION_REMEDIATION_TOOL_RE.test(name)),
  );
}

function intersectToolNameAllowlists(
  first: ReadonlySet<string> | undefined,
  second: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return new Set([...first].filter((name) => second.has(name)));
}

export function dispatchToolNamesForPass(options: {
  readonly baseToolNames: readonly string[] | undefined;
  readonly allowedToolNames: ReadonlySet<string> | undefined;
  readonly registeredToolNames: readonly string[];
  readonly initialToolChoice: ModelToolChoice | undefined;
  readonly toolsDisabled: boolean;
}): string[] | undefined {
  if (options.toolsDisabled) return [];
  if (options.allowedToolNames === undefined) {
    return options.baseToolNames === undefined ? undefined : [...options.baseToolNames];
  }
  const baseAllowed = (options.baseToolNames ?? []).filter((name) => options.allowedToolNames!.has(name));
  if (options.initialToolChoice !== "required") return baseAllowed;
  return [...new Set([
    ...baseAllowed,
    ...options.registeredToolNames.filter((name) => options.allowedToolNames!.has(name)),
  ])];
}

/**
 * A high-risk answer is never authoritative merely because the previous turn had a supported
 * receipt. Publish this turn-bound unresolved receipt before execution, then replace it only after
 * the terminal candidate has been host-validated and durably persisted.
 */
function pendingCandidateResolutionReceipt(
  shape: AnswerContractTaskShape,
): SocietyCandidateResolutionReceipt {
  return {
    protocol: SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
    status: "unresolved",
    contract: {
      sourceRepresentation: shape.sourceRepresentation,
      completePeriodPanel: shape.completePeriodPanel,
      collectionCardinality: shape.collectionCardinality,
      ...(shape.collectionOutputMode !== undefined
        ? { collectionOutputMode: shape.collectionOutputMode }
        : {}),
      coherentRatioGranularity: shape.coherentRatioGranularity,
      ...(shape.expectedCollectionArity !== undefined
        ? { expectedCollectionArity: shape.expectedCollectionArity }
        : {}),
      ...(shape.expectedPeriodCount !== undefined
        ? { expectedPeriodCount: shape.expectedPeriodCount }
        : {}),
    },
    reason: "candidate resolution pending",
  };
}

export {
  describeSocietyRoutingMode, societyRouteFromDecision, plainWorkingLabelForRoute, societyLiveProgressLabel, DETERMINISTIC_SYNTHESIS_CONTINUATION_INSTRUCTION,
  DETERMINISTIC_SYNTHESIS_CONTINUATION_TOOL_NAMES, intersectToolNameAllowlists, pendingCandidateResolutionReceipt,
};
