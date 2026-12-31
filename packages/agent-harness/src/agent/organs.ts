// Cognitive organ construction — one concern: profile OrganToggles → the runtime's organ options.
//
// Mirrors the CLI's flagship wiring (packages/cli/src/chat/omega-runtime.ts:90-196) — the only other
// "all organs on" composition — with the bench-economics caps pinned by the profile (audited costs:
// metacognition ≤1 bounded model call on a trouble turn past engageMinTokens; adversarial verify +1
// per terminal candidate and ≤maxRetries extra loop re-entries; forge ≤4 codegen iterations ×
// maxForgesPerRun; foraging ≤maxForagesPerRun searches). Organ sub-agents (metacognition monitor,
// forge codegen, relevance judge, skeptic verifier) all run over the SAME injected provider — one
// model, many roles.

import {
  ContextAdmissionGate,
  RuntimeContextManager,
  RuntimeCuriosity,
  RuntimeForaging,
  RuntimePressure,
  RuntimeToolForge,
  RuntimeToolSkill,
  createContextRotDetector,
  createDiagnoseFromProvider,
  createEmbodiedToolLoop,
  createEmbodimentProfile,
  createIterativeCodegenFromProvider,
  createInternalReviewModelProvider,
  createMetacognitionFromProvider,
  createModelAdversarialVerifier,
  createHttpWebFetchPort,
  createRelevanceJudgeFromProvider,
  generateViaStream,
  modelContextWindow,
  resolveSearchProvider,
  type AdversarialVerifyRuntimeOptions,
  type AgentSpec,
  type EmbodiedToolLoop,
  type EmbodimentAgentProfile,
  type MetacognitionPort,
  type ModelProvider,
  type RotDetector,
  type SearchFetch, type TranscriptSummarizer
} from "@omega/core";
import { DEFAULT_SIDE_CALL_CACHING, HARNESS_MONITOR_THRESHOLDS, type OrganToggles } from "./profiles.js";
import { createSideCalls, type SideCallLedger, type SideCalls } from "./side-calls.js";

/** The cognitive slice of OmegaRuntimeOptions the composer spreads in (all fields optional = default-off). */
export interface OrganWiring {
  readonly contextManager?: RuntimeContextManager;
  readonly curiosity?: RuntimeCuriosity;
  readonly toolSkill?: RuntimeToolSkill;
  readonly toolForge?: EmbodiedToolLoop;
  readonly toolForgeEngine?: RuntimeToolForge;
  readonly foraging?: RuntimeForaging;
  readonly pressure?: RuntimePressure;
  readonly embodiment?: EmbodimentAgentProfile;
  readonly rotDetector?: RotDetector;
  readonly adversarialVerify?: AdversarialVerifyRuntimeOptions;
  /** Core's `compactTurnHints`, passed on from the profile (present unless the profile sets it to false). */
  readonly compactTurnHints?: boolean;
  /** Counts of the side calls sent and refused, present only with `organs.sideCallCaching`. */
  readonly sideCalls?: SideCallLedger;
}

export interface BuildOrgansOptions {
  /** Which benchmark-agent modules to build, and their settings. */
  readonly organs: OrganToggles;
  /** The model the modules call, the same one the agent runs on. */
  readonly provider: ModelProvider;
  /** Where web research looks up its search engine and its key. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** The HTTP function web research uses for searches and pages. Defaults to global `fetch`. */
  readonly fetchImpl?: SearchFetch;
  /**
   * A restatement of `organs.adversarialVerify.isolationUnavailable`, for a caller that asserts the
   * policy it expects. A value that contradicts it throws instead of overriding it, so no caller can
   * turn a verifier that refuses to run without isolation into one that runs anyway.
   */
  readonly executedVerificationIsolationPolicy?: "abstain" | "block";
  /**
   * The ids of the agents the modules run as, shown on their model requests and in traces. Default
   * `"harness-*"`. Pass your own to keep the ids that an existing deployment's dashboards and logs
   * already use: each module that runs a model call uses the id named for it here, and the default
   * id otherwise.
   */
  readonly agentIds?: {
    readonly metacognition?: string;
    readonly forgeCodegen?: string;
    readonly forageRelevance?: string;
    readonly skeptic?: string;
  };
  /** When true, skip metacognition model calls whose FOK score is unread (`lowConfidence === undefined`). */
  readonly skipUnreadMetacognition?: boolean;
  /** When true, emit only caution hints from `RuntimeToolSkill` (suppressing per-turn reliability churn). */
  readonly toolSkillCautionsOnly?: boolean;
}

/**
 * An organ sub-agent spec whose `.model` TRACKS `provider.id` live (a getter, not a snapshot). This
 * matters when `provider` is itself a dynamic wrapper (e.g. the CLI's `createDynamicChatModelProvider`,
 * whose `.id` getter reflects whatever the user has switched to) — the sub-agent's declared model then
 * stays truthful across a provider switch instead of freezing the id observed at composition time. For
 * a static provider (the harness/managed case) `provider.id` never changes, so this is byte-identical.
 */
function organAgentSpec(id: string, instructions: string, provider: ModelProvider): AgentSpec {
  return {
    id,
    name: id,
    instructions,
    get model() {
      return provider.id;
    }
  };
}

/** Bare prompt→text generate over the injected provider (what the skeptic verifier consumes). */
function generateTextFn(provider: ModelProvider, spec: AgentSpec, sideCalls?: SideCalls, compactVerdict = false): (prompt: string) => Promise<string> {
  return async (prompt) => {
    if (sideCalls !== undefined && !sideCalls.admit("skeptic")) throw new Error("the side-call budget is spent");
    const response = await generateViaStream(provider, {
      agent: spec,
      ...skepticRequestFields(spec, prompt, provider, compactVerdict),
      tools: [],
      modalities: ["text"],
      ...(sideCalls !== undefined ? sideCalls.requestFields("skeptic", provider) : {})
    });
    return typeof response.content === "string" ? response.content : JSON.stringify(response.content);
  };
}

/** The monitor, with its model calls counted against the side-call budget; a refused call reads as low confidence, as a failed one does. */
function withSideCallBudget(port: MetacognitionPort, sideCalls: SideCalls | undefined): MetacognitionPort {
  if (sideCalls === undefined) return port;
  return {
    id: port.id,
    assessConfidence: async (goal, context) => sideCalls.admit("metacognition")
      ? port.assessConfidence(goal, context)
      : { confidence: 0.1, rationale: "side-call budget spent: defaulting to low confidence" }
  };
}

export function buildOrgans(options: BuildOrgansOptions): OrganWiring {
  const { organs, provider } = options;
  const reviewProvider = createInternalReviewModelProvider(provider);
  const sideCalls = createSideCalls(organs.sideCallCaching ?? DEFAULT_SIDE_CALL_CACHING);
  const ids = options.agentIds ?? {};
  const env = (options.env ?? process.env) as Record<string, string | undefined>;
  const wiring: {
    -readonly [K in keyof OrganWiring]: OrganWiring[K];
  } = {};
  if (sideCalls !== undefined) wiring.sideCalls = sideCalls.ledger;

  if (organs.contextManager !== false) {
    const cfg = organs.contextManager;
    const largeWindow = cfg.windowMax === undefined && modelContextWindow(provider).tokens >= 500_000;
    wiring.contextManager = new RuntimeContextManager({
      thresholds: options.transcriptSummarizer === undefined ? HARNESS_MONITOR_THRESHOLDS : { ...HARNESS_MONITOR_THRESHOLDS, compactAtTokenFraction: largeWindow ? HARNESS_MONITOR_THRESHOLDS.compactAtTokenFraction : SUMMARIZE_AT_TOKEN_FRACTION }, windowBudget: true,
      model: provider, ...(options.transcriptSummarizer !== undefined ? { transcriptSummarizer: options.transcriptSummarizer } : {}),
      ...(cfg.windowMax !== undefined ? { windowMax: cfg.windowMax } : {}),
      ...(largeWindow ? { admitTokenFraction: 0.78 } : {}),
      ...(cfg.metacognition
        ? {
            metacognition: withSideCallBudget(createMetacognitionFromProvider(
              reviewProvider,
              organAgentSpec(ids.metacognition ?? "harness-metacognition", "Assess the agent's calibrated confidence (feeling-of-knowing) for the current goal.", provider),
              sideCalls !== undefined ? sideCalls.requestFields("metacognition", provider) : {}
            ), sideCalls),
            engageMinTokens: cfg.engageMinTokens,
            ...(options.skipUnreadMetacognition === true ? { skipUnreadMetacognition: true } : {})
          }
        : {}),
      // Cap huge tool outputs (head+tail + `expand` pointer) so a long tool-heavy turn can't balloon
      // the request into an oversized `fetch failed`. Opt-in (chat on, bench arms verbatim).
      ...(cfg.admitToolResults
        ? { admissionGate: new ContextAdmissionGate({ admitFullMaxChars: 4000, headChars: 1600, tailChars: 400 }) }
        : {})
    });
  }

  if (organs.curiosity !== false) {
    wiring.curiosity = new RuntimeCuriosity({ baseSeed: organs.curiosity.baseSeed });
  }

  if (organs.toolSkill) {
    wiring.toolSkill = new RuntimeToolSkill(
      options.toolSkillCautionsOnly === true ? { cautionsOnly: true } : undefined
    );
  }

  if (organs.toolForgeHints && organs.toolForgeEngine !== false) {
    wiring.toolForge = createEmbodiedToolLoop([]);
  }

  if (organs.toolForgeEngine !== false) {
    const forgeSpec = organAgentSpec(ids.forgeCodegen ?? "harness-forge-codegen", "Synthesize a parameterized, self-tested tool for the requested capability.", provider);
    wiring.toolForgeEngine = new RuntimeToolForge({
      codegen: createIterativeCodegenFromProvider(provider, forgeSpec),
      diagnose: createDiagnoseFromProvider(provider, forgeSpec),
      maxForgesPerRun: organs.toolForgeEngine.maxForgesPerRun
    });
  }

  if (organs.foraging !== false) {
    const cfg = organs.foraging;
    const search = resolveSearchProvider({ env, ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}) });
    if (search.port !== null) {
      wiring.foraging = new RuntimeForaging({
        searchPort: search.port,
        fetchPort: createHttpWebFetchPort(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        forageBelowFok: 0.35,
        maxForagesPerRun: cfg.maxForagesPerRun,
        ...(cfg.relevanceJudge
          ? {
              relevanceJudge: createRelevanceJudgeFromProvider(
                provider,
                organAgentSpec(ids.forageRelevance ?? "harness-forage-relevance", "Judge how relevant a search result is to the agent's current goal (information scent).", provider)
              )
            }
          : {})
      });
    }
    // No resolvable search port ⇒ foraging silently absent (fail-soft, matching the CLI's null-port path).
  }

  if (organs.pressure) {
    wiring.pressure = new RuntimePressure({});
  }

  if (organs.embodiment) {
    const profile = createEmbodimentProfile({
      enabled: true,
      // Stall detector: default-off inside createEmbodimentProfile unless a config is passed. Zero
      // extra model calls — a pure ranking over progress signals the runtime already computes and
      // feeds via TurnOutcome.progress (runtime.ts's afterTurn call sites).
      ...(organs.embodiedCuriosity ? { curiosity: { stallWindowTurns: 3, noProgressThreshold: 0.1 } } : {})
    });
    if (profile !== undefined) wiring.embodiment = profile;
  }

  if (organs.rotDetector) {
    wiring.rotDetector = createContextRotDetector({
      interactive: false,
      dispositions: { empty_result_consumed: "continue_logged" }
    });
  }

  if (organs.adversarialVerify !== false) {
    const adversarialVerify = organs.adversarialVerify;
    wiring.adversarialVerify = adversarialVerify.mode === "executed_spec"
      ? {
          mode: "executed_spec",
          maxRetries: adversarialVerify.maxRetries,
          ...(adversarialVerify.onError !== undefined
            ? { onError: adversarialVerify.onError }
            : {}), ...(adversarialVerify.exhaustion !== undefined ? { exhaustion: adversarialVerify.exhaustion } : {}),
          // The organ declaration owns the fail-open/fail-closed posture. A caller may restate it,
          // but a caller that CONTRADICTS it is refused rather than silently winning: that is how the
          // safety gate used to be flipped by a rename.
          isolationUnavailable: assertDeclaredIsolationPolicy(
            adversarialVerify.isolationUnavailable,
            options.executedVerificationIsolationPolicy
          )
        }
      : {
          verifier: withSkepticEligibility(createModelAdversarialVerifier({
            generate: generateTextFn(
              reviewProvider,
              organAgentSpec(ids.skeptic ?? "harness-skeptic", skepticInstructions(skepticCompactVerdict(adversarialVerify, sideCalls)), provider),
              sideCalls, skepticCompactVerdict(adversarialVerify, sideCalls)
            ),
            onError: "block"
          }), adversarialVerify.eligibility ?? "auto", adversarialVerify.phantomCheck === true),
          maxRetries: adversarialVerify.maxRetries,
          // A model skeptic's refutation is an opinion, not an executed check, so by default it caveats
          // the answer rather than destroying it (see ModelSkepticAdversarialVerifyConfig.exhaustion).
          exhaustion: adversarialVerify.exhaustion ?? "deliver_refuted",
          // Passed on only when declared. Unset, core's default applies: on, `{ maxContinuations: 2 }` (off under an
          // explicit `maxRetries: 0`), as profiles.ts documents; `false` or `{ maxContinuations: 0 }` turns it off.
          ...(adversarialVerify.continueOnRefutation !== undefined
            ? { continueOnRefutation: adversarialVerify.continueOnRefutation }
            : {})
        };
  }

  return wiring;
}

/**
 * The declared executed-verifier isolation policy wins; a contradicting restatement is a hard error.
 *
 * Shared by `buildOrgans` and the runtime composition so both surfaces agree that the DECLARATION is
 * the authority. Before this, the policy was inferred from a profile-id string comparison, which made
 * a rename a silent safety change.
 */
export function assertDeclaredIsolationPolicy(
  declared: "abstain" | "block",
  supplied: "abstain" | "block" | undefined
): "abstain" | "block" {
  if (supplied !== undefined && supplied !== declared) {
    throw new Error(
      `executed-verification isolation policy is declared "${declared}"; refusing a contradicting "${supplied}"`
    );
  }
  return declared;
}

// ── Model-skeptic eligibility and compact verdict ─────────────────────────────────────────────────────────────────────
// Declared at the end of the file so that no line the docs cite above moves.

import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  agentAnswerRefusesTask,
  agentAnswerRequestsUserInput,
  type AdversarialVerifier,
  type AdversarialVerifyInput,
  type AdversarialVerifyResult,
  type ModelRequest
} from "@omega/core";
import type { ModelSkepticAdversarialVerifyConfig } from "./profiles.js";

/** The skeptic's role line, its system instruction. */
const SKEPTIC_ROLE_INSTRUCTION =
  "You are an independent skeptic verifier. Try to refute the claimed solution with a concrete flaw.";
/**
 * The compact verdict contract: the two lines core's verdict parser reads (`VERDICT:`, and `FLAW:` when
 * the verdict is not CORRECT) and nothing else. The same wording as the interactive chat skeptic's.
 */
const SKEPTIC_COMPACT_VERDICT_INSTRUCTION =
  "Reply with at most two lines: the VERDICT line, then, only when the verdict is not CORRECT, one FLAW line naming the flaw in a single sentence. No other text.";

/** The skeptic's system instruction: the role line, plus the compact verdict contract when it applies. */
function skepticInstructions(compactVerdict: boolean): string {
  return compactVerdict ? `${SKEPTIC_ROLE_INSTRUCTION}\n${SKEPTIC_COMPACT_VERDICT_INSTRUCTION}` : SKEPTIC_ROLE_INSTRUCTION;
}

/** `compactVerdict` as declared, else on exactly when side-call caching is on (the default). */
function skepticCompactVerdict(config: ModelSkepticAdversarialVerifyConfig, sideCalls: SideCalls | undefined): boolean {
  return config.compactVerdict ?? sideCalls !== undefined;
}

/**
 * The skeptic request's messages and effort. Without the compact verdict: the prompt as the one user
 * message. With it: the skeptic's instructions as a system message before the prompt, and `"low"`
 * reasoning effort on a route known to accept it.
 */
function skepticRequestFields(
  spec: AgentSpec,
  prompt: string,
  provider: ModelProvider,
  compactVerdict: boolean
): Pick<ModelRequest, "messages" | "reasoningEffort"> {
  if (!compactVerdict) return { messages: [{ role: "user", content: prompt }] };
  return {
    messages: [
      { role: "system", content: spec.instructions },
      { role: "user", content: prompt }
    ],
    ...(supportsLowReasoningEffort(provider) ? { reasoningEffort: "low" } : {})
  };
}

/**
 * True when the provider declares reasoning-effort support, or its id names a model family known to
 * accept `"low"` reasoning effort. A provider that declares no support, and an unknown id, get none.
 */
function supportsLowReasoningEffort(provider: ModelProvider): boolean {
  if (provider.capabilities?.reasoningEffort?.value === "yes") return true;
  if (provider.capabilities?.reasoningEffort?.value === "no") return false;
  const label = provider.id.toLowerCase();
  if (/\becho\b|\bomega-default\b/.test(label)) return false;
  if (/\bgemini-(?:2\.5|3(?:\.\d+)?)(?:[\s/:_-]|$)/.test(label)) return true;
  if (/\bgpt-[56](?:[.-][a-z0-9]+)*\b|\bgpt-oss\b/.test(label)) return true;
  if (/(?:^|[\s/:_-])o[134](?:[\s/:_-]|$)/.test(label)) return true;
  if (/\bclaude\b/.test(label)) {
    const named = /claude-(?:opus|sonnet|haiku)-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?/.exec(label);
    const legacy = /claude-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?-(?:opus|sonnet|haiku)/.exec(label);
    const match = named ?? legacy;
    if (match === null) return false;
    const major = Number(match[1]);
    const minor = match[2] === undefined ? 0 : Number(match[2]);
    return major > 4 || (major === 4 && minor >= 6);
  }
  return false;
}

/**
 * True when the run dispatched at least one state-changing tool not fully blocked by host approval.
 * When the toolkit explicitly marks state-changing tools (`toolkitDeclaresMutating`), only calls whose
 * tool declares `mutating: true` count, so a neutral helper that declares neither `readOnly` nor
 * `mutating` is not an effect; otherwise every call not declared read-only counts. A run with no
 * dispatch record (`toolCalls` absent) is treated as effectful, so it is verified.
 */
function runClaimsEffects(input: AdversarialVerifyInput): boolean {
  const { toolCalls, approvalRejections, toolkitDeclaresMutating } = input;
  if (toolCalls === undefined) return true;
  const effects = toolkitDeclaresMutating === true
    ? toolCalls.filter((call) => call.mutating === true)
    : toolCalls.filter((call) => !call.readOnly);
  if (effects.length === 0) return false;
  // A failed call can still have changed state; only the host's approval-rejection census proves it did not run.
  if (effects.some((call) => call.ok !== false) || approvalRejections === undefined) return true;
  const attemptedByName = new Map<string, number>();
  const rejectedByName = new Map<string, number>();
  for (const call of effects) attemptedByName.set(call.name, (attemptedByName.get(call.name) ?? 0) + 1);
  for (const rejected of approvalRejections) rejectedByName.set(rejected.toolName, (rejectedByName.get(rejected.toolName) ?? 0) + 1);
  return [...attemptedByName].some(([name, count]) => rejectedByName.get(name) !== count);
}

/** A typed abstention: the skeptic was not consulted, so the answer is unverified, not verified. */
function skepticAbstention(capability: "declined_task" | "verifiable_contract" | "effectful_work"): AdversarialVerifyResult {
  return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain", accept: true, verificationUnavailable: capability };
}

/**
 * The model skeptic, judging only the terminal turns its `eligibility` admits (see
 * `ModelSkepticAdversarialVerifyConfig.eligibility`). An ineligible turn gets a typed abstention and
 * no model call; every other turn is judged by `inner` as without the gate.
 */
function withSkepticEligibility(
  inner: AdversarialVerifier,
  eligibility: NonNullable<ModelSkepticAdversarialVerifyConfig["eligibility"]>, phantomCheck = false
): AdversarialVerifier {
  if (eligibility === "all") return inner;
  return {
    ...inner,
    verify: async (input) => {
      if (agentAnswerRefusesTask(input.claimedSolution)) return skepticAbstention("declined_task");
      if (!runClaimsEffects(input)) {
        if (eligibility === "effectful") return skepticAbstention("effectful_work");
        // English requests for details or confirmation only: a reply the detector cannot read is judged.
        if (agentAnswerRequestsUserInput(input.claimedSolution)) return skepticAbstention("verifiable_contract");
        if (input.hasPriorHistory === true && !(phantomCheck && agentAnswerClaimsStateChange(input.claimedSolution) && !priorTranscriptRanMutation(input))) return skepticAbstention("effectful_work");
      }
      return inner.verify(input);
    }
  };
}

// ── Opt-in phantom-completion check ───────────────────────────────────────────────────────────────────────────────────
// Declared at the end of the file so that no line the docs cite above moves.

import { agentAnswerClaimsStateChange, type AdversarialVerifyPriorTurns } from "@omega/core";

/**
 * True when an earlier turn of the conversation dispatched a state-changing tool call, by the same rule
 * {@link runClaimsEffects} applies to this run's calls: when the toolkit declares `mutating`, only a call
 * whose tool declares `mutating: true` counts; otherwise every call whose tool is not declared read-only.
 * An input with no record of the earlier turns (`priorHistoryToolCalls` absent) is treated as one that
 * ran a mutation, so the opt-in check leaves that turn's abstention in place.
 */
function priorTranscriptRanMutation(input: AdversarialVerifyInput & AdversarialVerifyPriorTurns): boolean {
  const { priorHistoryToolCalls, toolkitDeclaresMutating } = input;
  if (priorHistoryToolCalls === undefined) return true;
  return toolkitDeclaresMutating === true
    ? priorHistoryToolCalls.some((call) => call.mutating === true)
    : priorHistoryToolCalls.some((call) => !call.readOnly);
}

/**
 * With a summarizer, the transcript is summarized at this share of the window. It is below the 0.6 at which the working
 * set starts to leave older turns out of a request, so the summary is written while the model could still read them.
 * A window of 500,000 tokens or more keeps the usual 0.7, because its working set only starts to leave turns out at 0.78.
 */
const SUMMARIZE_AT_TOKEN_FRACTION = 0.55;

// Declared last (interfaces merge) so the line numbers the docs cite above are unchanged.
export interface BuildOrgansOptions {
  /**
   * Writes the summary that replaces older turns when the transcript nears the model's window. Absent, older turns
   * are only left out of a request that would not fit, and nothing is summarized.
   */
  readonly transcriptSummarizer?: TranscriptSummarizer;
}
