import { VENDOR_PROFILES, isCodexBackend, vendorEnvApiKey, vendorForBackend } from "../connect/backend.js";
import { rememberedLocalServerModels } from "../connect/local-server-probe.js";
import { codexOfferedModels } from "../connect/codex-models.js";
import { canonicalizeModelAlias, modelAliasNames } from "../connect/model-aliases.js";
import { catalogModelIdsForVendor } from "../connect/models-dev.js";
import type { ConnectVendor } from "../connect/store.js";
import { HARD_MODEL_OF_SIGN_IN_IN_192, hardModelOfSignIn, cheapestOf, hasEnded, isDearer, newestOfLine } from "./auto-model-newest.js";
import { asksOwnServer } from "./config.js";
import type { PersonAutoChoice } from "./unnamed-model.js";

export type AutoModelTier = "fast" | "balanced" | "frontier" | "multimodal";

export interface AutoModelCandidate {
  readonly vendor: string;
  readonly configured: boolean;
  readonly defaultModel: string;
  readonly models?: readonly string[];
  readonly authMode?: "oauth" | "apiKey";
  /** It asks a server at an address of the person's own, which has its own models. */
  readonly ownServer?: boolean;
  /** The default model that ranks it among the providers, when that is not `defaultModel`. */
  readonly rankedDefault?: string;
}

export interface AutoModelTaskClassification {
  readonly tier: AutoModelTier;
  readonly reason: string;
}

export interface AutoModelTurnSelection {
  readonly vendor: string;
  readonly model: string;
  readonly tier: AutoModelTier;
  readonly reason: string;
  readonly switched: boolean;
  /** Set when `model` is the newest of its line: the older one to go on with when the account can not use it. */
  readonly before?: string;
  /** The account was refused `model` and every other one that costs no more: the person has to choose. */
  readonly noneLeft?: true;
}

export type AutoModelOutcomeKind =
  | "success"
  | "failed-verify"
  | "tool-error-loop"
  | "user-correction"
  | "failed";

export interface AutoModelPerformance {
  readonly vendor: string;
  readonly model: string;
  readonly turns: number;
  readonly successes: number;
  readonly failedVerifications: number;
  readonly toolErrorLoops: number;
  readonly userCorrections: number;
  readonly failures: number;
  readonly retries: number;
  readonly successRate: number;
  readonly failedVerifyRate: number;
  readonly retryRate: number;
}

export interface AutoModelEscalation {
  readonly fromModel: string;
  readonly fromTier: AutoModelTier;
  readonly minimumTier: AutoModelTier;
  /**
   * The model to skip next turn: set only when the escalation moves to a stronger tier. On the top
   * tier the next turn stays on an equal model instead of falling to a weaker one.
   */
  readonly excludeModel?: string;
  readonly reason: string;
}

export interface AutoModelOutcomeTracker {
  readonly noteSelection: (selection: AutoModelTurnSelection) => void;
  readonly noteUserCorrection: (prompt: string) => AutoModelEscalation | undefined;
  readonly takeEscalation: () => AutoModelEscalation | undefined;
  readonly record: (input: {
    readonly selection: AutoModelTurnSelection;
    readonly outcome: AutoModelOutcomeKind;
  }) => void;
  readonly performance: () => readonly AutoModelPerformance[];
}

export type AutoModelCommandAction =
  { readonly action: "on" } | { readonly action: "off" } | { readonly action: "status" };

const IMAGE_MENTION_RE = /(?:^|\s|@)[^\s]+\.(?:png|jpe?g|webp|gif|bmp|tiff)\b/iu;
const COMPLEX_PROMPT_RE =
  /\b(?:architect(?:ure)?|refactor|debug|root[- ]?cause|race[- ]?condition|deadlock|security|vulnerab(?:ility|le)|audit|algorithm|prove|formal(?:ly)?|verify|migration|multi-?file|concurrency|distributed|benchmark)\b/iu;
const FAST_PROMPT_RE =
  /^(?:hi|hello|hey|thanks|thank you|ok|yes|no|what is|what's|define|list|show|when|who|where)\b/iu;
const USER_CORRECTION_RE =
  /^(?:no[,.]?\s*)?(?:that(?:'s| is)|this is|you(?:'re| are))\s+(?:wrong|incorrect|not right)\b|\b(?:your|the)\s+(?:answer|result|solution)\s+is\s+(?:wrong|incorrect)\b/iu;

const AUTO_MODEL_TIER_ORDER: readonly AutoModelTier[] = ["fast", "balanced", "frontier", "multimodal"];
/** What a failed turn escalates through. Multimodal is a capability, not a stronger route than frontier. */
const AUTO_MODEL_ESCALATION_LADDER: readonly AutoModelTier[] = ["fast", "balanced", "frontier"];

function tierRank(tier: AutoModelTier): number {
  return AUTO_MODEL_TIER_ORDER.indexOf(tier);
}

function maxTier(a: AutoModelTier, b: AutoModelTier): AutoModelTier {
  return tierRank(a) >= tierRank(b) ? a : b;
}

export function nextAutoModelTier(tier: AutoModelTier): AutoModelTier {
  const rung = AUTO_MODEL_ESCALATION_LADDER.indexOf(tier);
  return rung < 0 || rung === AUTO_MODEL_ESCALATION_LADDER.length - 1 ? tier : AUTO_MODEL_ESCALATION_LADDER[rung + 1]!;
}

/** Whether a failed turn on `tier` has a stronger route to escalate to. */
export function autoModelCanEscalate(tier: AutoModelTier): boolean {
  return nextAutoModelTier(tier) !== tier;
}

export function isAutoModelUserCorrection(prompt: string): boolean {
  return USER_CORRECTION_RE.test(prompt.trim());
}

function escalationFor(selection: AutoModelTurnSelection, reason: string): AutoModelEscalation {
  const minimumTier = nextAutoModelTier(selection.tier);
  return {
    fromModel: selection.model,
    fromTier: selection.tier,
    minimumTier,
    ...(tierRank(minimumTier) > tierRank(selection.tier) ? { excludeModel: selection.model } : {}),
    reason,
  };
}

export function createAutoModelOutcomeTracker(maxRecent = 100): AutoModelOutcomeTracker {
  const records: Array<{
    readonly selection: AutoModelTurnSelection;
    readonly outcome: AutoModelOutcomeKind;
  }> = [];
  let lastSelection: AutoModelTurnSelection | undefined;
  let pendingEscalation: AutoModelEscalation | undefined;

  const queueEscalation = (selection: AutoModelTurnSelection, reason: string): AutoModelEscalation => {
    const next = escalationFor(selection, reason);
    pendingEscalation = pendingEscalation === undefined
      ? next
      : {
          ...next,
          minimumTier: maxTier(pendingEscalation.minimumTier, next.minimumTier),
          reason: `${pendingEscalation.reason}; ${reason}`,
        };
    return pendingEscalation;
  };

  return {
    noteSelection(selection) {
      lastSelection = selection;
    },
    noteUserCorrection(prompt) {
      if (!isAutoModelUserCorrection(prompt) || lastSelection === undefined) {
        return undefined;
      }
      const escalation = queueEscalation(lastSelection, "the user reported the previous answer was wrong");
      records.push({ selection: lastSelection, outcome: "user-correction" });
      if (records.length > maxRecent) records.splice(0, records.length - maxRecent);
      return escalation;
    },
    takeEscalation() {
      const escalation = pendingEscalation;
      pendingEscalation = undefined;
      return escalation;
    },
    record({ selection, outcome }) {
      lastSelection = selection;
      records.push({ selection, outcome });
      if (records.length > maxRecent) records.splice(0, records.length - maxRecent);
      if (outcome !== "success") {
        queueEscalation(selection, outcome === "failed-verify"
          ? "verification failed"
          : outcome === "tool-error-loop"
            ? "the same tool failed repeatedly"
            : outcome === "failed"
              ? "the model turn failed"
              : "the user reported the previous answer was wrong");
      }
    },
    performance() {
      const grouped = new Map<string, {
        vendor: string;
        model: string;
        turns: number;
        successes: number;
        failedVerifications: number;
        toolErrorLoops: number;
        userCorrections: number;
        failures: number;
        retries: number;
      }>();
      for (const record of records) {
        const key = `${record.selection.vendor}\u0000${record.selection.model}`;
        const current = grouped.get(key) ?? {
          vendor: record.selection.vendor,
          model: record.selection.model,
          turns: 0,
          successes: 0,
          failedVerifications: 0,
          toolErrorLoops: 0,
          userCorrections: 0,
          failures: 0,
          retries: 0,
        };
        current.turns += 1;
        if (record.outcome === "success") current.successes += 1;
        if (record.outcome === "failed-verify") current.failedVerifications += 1;
        if (record.outcome === "tool-error-loop") current.toolErrorLoops += 1;
        if (record.outcome === "user-correction") current.userCorrections += 1;
        if (record.outcome === "failed") current.failures += 1;
        if (record.outcome !== "success") current.retries += 1;
        grouped.set(key, current);
      }
      return [...grouped.values()].map((row) => ({
        ...row,
        successRate: row.turns === 0 ? 0 : Math.round((row.successes / row.turns) * 100),
        failedVerifyRate: row.turns === 0 ? 0 : Math.round((row.failedVerifications / row.turns) * 100),
        retryRate: row.turns === 0 ? 0 : Math.round((row.retries / row.turns) * 100),
      }));
    },
  };
}
/** Models that make pictures, video, speech or embeddings, by their names: they do not answer a chat. */
const NOT_FOR_CHAT_RE = /(?:^|[/-])(?:image|imagine|video|tts|whisper|embed|embedding)(?:$|[/-])/iu;
/** OpenAI's pro editions cost six times as much as the model they belong to or more: only a person chooses one. */
const PRO_EDITION_RE = /(?:^|\/)gpt-[\d.]+-pro(?:$|-)/iu;

function isConnectVendorName(vendor: string): vendor is ConnectVendor {
  return Object.hasOwn(VENDOR_PROFILES, vendor);
}

/**
 * Parse `/model auto [on|off|status]` targets. Returns `undefined` when the target does not address
 * automatic model selection.
 */
export function parseAutoModelArgument(
  rawTarget: string | undefined,
): AutoModelCommandAction | undefined {
  const tokens = (rawTarget ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0 || tokens[0]!.toLowerCase() !== "auto") {
    return undefined;
  }
  if (tokens.length === 1) {
    return { action: "on" };
  }
  const sub = tokens[1]!.toLowerCase();
  if (tokens.length === 2 && (sub === "on" || sub === "enable")) {
    return { action: "on" };
  }
  if (tokens.length === 2 && (sub === "off" || sub === "disable")) {
    return { action: "off" };
  }
  if (tokens.length === 2 && sub === "status") {
    return { action: "status" };
  }
  return undefined;
}

/**
 * Pure, deterministic classification of a single turn into a routing tier with a human explanation.
 */
export function classifyAutoModelTask(input: {
  readonly prompt: string;
  readonly hasImages?: boolean;
}): AutoModelTaskClassification {
  const trimmed = input.prompt.trim();
  if (input.hasImages === true || IMAGE_MENTION_RE.test(trimmed)) {
    return {
      tier: "multimodal",
      reason: "multimodal/image input detected",
    };
  }
  const hasCodeFence = trimmed.includes("```");
  if (COMPLEX_PROMPT_RE.test(trimmed) || hasCodeFence || trimmed.length >= 320) {
    return {
      tier: "frontier",
      reason: hasCodeFence
        ? "code-heavy prompt routed to frontier tier"
        : trimmed.length >= 320
          ? "long multi-constraint prompt routed to frontier tier"
          : "complex coding/reasoning prompt routed to frontier tier",
    };
  }
  if (
    trimmed.length > 0 &&
    trimmed.length <= 80 &&
    !trimmed.includes("\n") &&
    (FAST_PROMPT_RE.test(trimmed) || trimmed.length <= 36)
  ) {
    return {
      tier: "fast",
      reason: "short lightweight query routed to fast tier",
    };
  }
  return {
    tier: "balanced",
    reason: "general turn routed to balanced tier",
  };
}

export function classifyAutoModelOutcome(input: {
  readonly verifyVerdict?: string;
  readonly toolResults?: readonly { readonly name: string; readonly ok: boolean; readonly error?: string }[];
  readonly turnFailed?: boolean;
}): AutoModelOutcomeKind {
  if (input.verifyVerdict === "fail") {
    return "failed-verify";
  }
  const failedTools = (input.toolResults ?? []).filter((result) => !result.ok);
  const repeatedFailure = failedTools.some((result, index) =>
    failedTools.slice(0, index).some((prior) => prior.name === result.name && prior.error === result.error),
  );
  if (repeatedFailure || failedTools.length >= 3) {
    return "tool-error-loop";
  }
  return input.turnFailed === true ? "failed" : "success";
}

function candidateModels(candidate: AutoModelCandidate): readonly string[] {
  if (candidate.models !== undefined && candidate.models.length > 0) {
    return [...new Set([candidate.defaultModel, ...candidate.models].filter((m) => m.length > 0))];
  }
  if (isConnectVendorName(candidate.vendor)) {
    const vendor = candidate.vendor as ConnectVendor;
    if (isCodexBackend(vendor, candidate.authMode)) {
      return [
        ...new Set([candidate.defaultModel, ...codexOfferedModels()].filter((m) => m.length > 0)),
      ];
    }
    const aliasIds = modelAliasNames(vendor).map((alias) => canonicalizeModelAlias(vendor, alias));
    return [
      ...new Set(
        [
          candidate.defaultModel,
          VENDOR_PROFILES[vendor].defaultModel,
          ...aliasIds,
          ...catalogModelIdsForVendor(vendor),
        ].filter((m) => m.length > 0),
      ),
    ];
  }
  return candidate.defaultModel.length > 0 ? [candidate.defaultModel] : [];
}

function scoreModelForTier(
  vendor: string,
  modelId: string,
  defaultModel: string,
  tier: AutoModelTier,
  isCurrentVendor: boolean,
): number {
  const id = modelId.toLowerCase();
  const isMiniOrNano =
    /\b(?:haiku|flash|mini|nano|lite|instant|small)\b|(?:^|[\/-])(?:haiku|flash|mini|nano|lite|instant|fast)(?:$|[\/-]|\d)/iu.test(
      id,
    );
  const isFrontier =
    /\b(?:opus|o3|o4|reasoner)\b|opus-4|gpt-5\.[45]|gpt-5(?!-mini|-nano)|gemini-2\.5-pro|gemini-3(?![\d.]*-flash)/iu.test(
      id,
    );
  const isBalanced = /\b(?:sonnet|gpt-4o|gpt-5-mini|gemini-\d+(?:\.\d+)?-flash|deepseek-chat)\b/iu.test(id);
  const isMultimodal =
    /gemini-2\.5|gemini-3|gpt-4o|gpt-5(?!-nano)|claude-(?:opus|sonnet)|vision|-vl\b/iu.test(id);

  let score = modelId === defaultModel ? 8 : 0;
  if (isCurrentVendor) {
    score += 4;
  }

  switch (tier) {
    case "fast": {
      if (isMiniOrNano) score += 60;
      if (/flash|haiku|mini|nano/iu.test(id)) score += 15;
      if (isFrontier) score -= 25;
      if (vendor === "groq" || vendor === "cerebras" || vendor === "google") score += 6;
      break;
    }
    case "frontier": {
      if (isFrontier) score += 65;
      if (/opus-4|gpt-5\.[45]|gemini-2\.5-pro|o3|o4/iu.test(id)) score += 15;
      if (isBalanced) score += 20;
      if (isMiniOrNano) score -= 20;
      if (vendor === "anthropic" || vendor === "openai" || vendor === "google") score += 6;
      break;
    }
    case "multimodal": {
      if (isMultimodal) score += 60;
      if (/gemini-2\.5-pro|gpt-5|gpt-4o|claude-(?:sonnet|opus)/iu.test(id)) score += 15;
      if (vendor === "google" || vendor === "openai" || vendor === "anthropic") score += 6;
      break;
    }
    case "balanced": {
      if (isBalanced) score += 55;
      if (modelId === defaultModel) score += 20;
      if (isFrontier) score += 15;
      if (/nano|lite/iu.test(id)) score -= 10;
      if (vendor === "anthropic" || vendor === "openai" || vendor === "google") score += 4;
      break;
    }
  }
  return score;
}

/**
 * Choose `(vendor, model)` for the upcoming turn across configured candidates with ZERO side effects.
 * Never mutates files, credentials, or network state.
 */
export function selectAutoModelForTurn(input: {
  readonly prompt: string;
  /** Pictures go along, and they decide the kind of the question. */
  readonly hasImages?: boolean;
  /** Set when pictures go along: which models they can be sent to (`pictureReaders`). By itself it moves no question to another provider. */
  readonly readsPictures?: (vendor: string, model: string) => boolean;
  readonly candidates: readonly AutoModelCandidate[];
  readonly currentVendor?: string;
  readonly currentModel: string;
  /** The provider in use, where a chat knows it better than `currentVendor` does. */
  readonly providerInUse?: string | undefined;
  /** The chat only started at `currentVendor`: nobody named it, and no question has moved the chat yet. */
  readonly onlyStarted?: boolean;
  readonly pinnedVendor?: string;
  /** Minimum tier requested by closed-loop feedback from the previous turn. */
  readonly minimumTier?: AutoModelTier;
  /** Avoid retrying the exact model that just failed when an alternative is configured. */
  readonly excludeModel?: string;
  /** What a provider refused for this account, as `<vendor>:<model>`: never chosen again. */
  readonly refused?: ReadonlySet<string>;
  /** Whether the managed settings allow a newer model in place of the one chosen here. */
  readonly isAllowed?: (vendor: string, model: string) => boolean;
}): AutoModelTurnSelection {
  const classification = classifyAutoModelTask({
    prompt: input.prompt,
    ...(input.hasImages !== undefined ? { hasImages: input.hasImages } : {}),
  });
  const tier = input.minimumTier === undefined ? classification.tier : maxTier(classification.tier, input.minimumTier);
  const escalationReason = input.minimumTier !== undefined && tier !== classification.tier
    ? `; escalated to ${tier} after ${input.minimumTier} feedback`
    : input.minimumTier !== undefined
      ? `; retained ${tier} after feedback (no stronger tier available)`
      : "";

  const configuredNonEcho = input.candidates.filter(
    (c) => c.configured && c.vendor.trim().toLowerCase() !== "echo",
  );
  const normalizedPin = input.pinnedVendor?.trim();
  const pool = (() => {
    if (
      normalizedPin !== undefined &&
      normalizedPin.length > 0 &&
      normalizedPin.toLowerCase() !== "auto"
    ) {
      const resolvedPin = (vendorForBackend(normalizedPin) ?? normalizedPin).toLowerCase();
      return configuredNonEcho.filter((c) => c.vendor.toLowerCase() === resolvedPin);
    }
    return configuredNonEcho;
  })();

  if (pool.length === 0) {
    const fallbackVendor = input.currentVendor ?? "echo";
    return {
      vendor: fallbackVendor,
      model: input.currentModel,
      tier,
      reason: `${classification.reason}${escalationReason}; kept active model (no alternate configured route)`,
      switched: false,
    };
  }

  // The chat so far goes along with every question, so a short one stays with the provider in use.
  const inUse = (tier === "fast" ? [input.providerInUse, input.currentVendor] : [])
    .map((name) => pool.filter((candidate) => candidate.vendor.toLowerCase() === name?.toLowerCase()))
    .find((found) => found.length > 0);
  /** Whether pictures go along that can not be sent to `model`. */
  const isBlind = ({ vendor, ownServer }: AutoModelCandidate, model: string): boolean =>
    ownServer !== true && input.readsPictures?.(vendor, model) === false;
  /** Whether this account can take `model`, and it is not the one that just failed. */
  const isUsable = ({ vendor }: AutoModelCandidate, model: string): boolean =>
    model !== input.excludeModel &&
    input.refused?.has(`${vendor}:${model}`) !== true &&
    input.isAllowed?.(vendor, model) !== false;
  const isRefused = ({ vendor }: AutoModelCandidate, model: string): boolean =>
    input.refused?.has(`${vendor}:${model}`) === true;
  // On a ChatGPT sign-in one model stands where 1.9.2's choice for a hard question stood, which has ended there.
  const signIn = pool.find(
    ({ vendor, authMode, ownServer }) => ownServer !== true && isCodexBackend(vendor as ConnectVendor, authMode),
  );
  const hardOfSignIn = signIn && hardModelOfSignIn((model) => isUsable(signIn, model));
  const isHardOfSignIn = (candidate: AutoModelCandidate, model: string): boolean =>
    candidate === signIn && model === hardOfSignIn;
  const choose = (
    from: readonly AutoModelCandidate[],
    amongProviders: boolean,
    isOut: (candidate: AutoModelCandidate, model: string) => boolean = () => false,
    prefersCurrent = true,
  ) => {
    let best: { candidate: AutoModelCandidate; vendor: string; model: string; score: number } | undefined;
    for (const candidate of from) {
      // Once the provider refused today's default, the one before it has its place.
      const earlier = !amongProviders && isRefused(candidate, candidate.defaultModel) ? olderDefault(candidate) : undefined;
      const preferred = amongProviders ? defaultAmongProviders(candidate) : (earlier ?? candidate.defaultModel);
      const isCurrentVendor =
        prefersCurrent &&
        input.currentVendor !== undefined &&
        candidate.vendor.toLowerCase() === input.currentVendor.toLowerCase();
      for (const modelId of new Set([...candidateModels(candidate), ...(earlier !== undefined ? [earlier] : [])])) {
        if (isOut(candidate, modelId)) continue;
        const isDefault = modelId === candidate.defaultModel;
        if (!isDefault && NOT_FOR_CHAT_RE.test(modelId)) continue;
        if (!isDefault && !amongProviders && PRO_EDITION_RE.test(modelId)) continue;
        // Inside its provider, today's default stands where the default of 1.9.2 stood, and as itself.
        const names: string[] = !isDefault
          ? [modelId]
          : amongProviders
            ? [...namesIn192(candidate)]
            : [preferred, ...(candidate.ownServer === true ? [] : [defaultIn192(candidate)])];
        // The model of a failed answer is out. A ChatGPT sign-in has more, so the names it had in 1.9.2 still count for the provider.
        if (modelId === input.excludeModel && (!amongProviders || names.length === 1)) continue;
        if (!amongProviders && !isDefault && isHardOfSignIn(candidate, modelId)) names.push(HARD_MODEL_OF_SIGN_IN_IN_192);
        const score = Math.max(
          ...names.map((name) =>
            scoreModelForTier(candidate.vendor, name, isDefault && !amongProviders ? name : preferred, tier, isCurrentVendor),
          ),
        );
        if (best === undefined || score > best.score)
          best = { candidate, vendor: candidate.vendor, model: modelId, score };
      }
    }
    return best;
  };
  // First the provider, by the default models of 1.9.2, then the model inside it.
  const chosen = choose(inUse ?? pool, inUse === undefined)?.candidate;
  // Where the chat only started, a key takes no question from a sign-in that is first without it, if the sign-in can get the pictures.
  const first =
    input.onlyStarted === true && inUse === undefined && chosen?.authMode !== "oauth"
      ? choose(pool, true, undefined, false)?.candidate
      : undefined;
  const isSignInFirst = first?.authMode === "oauth" && candidateModels(first).some((id) => !isBlind(first, id));
  const provider = isSignInFirst ? first : chosen;
  let best = provider === undefined ? undefined : choose([provider], false);
  // Where the company's rules forbid today's default, the one before it has its place, as at a start.
  if (best !== undefined && best.model === best.candidate.defaultModel && input.isAllowed?.(best.vendor, best.model) === false) {
    const { candidate } = best;
    // A ChatGPT sign-in goes on as after a refusal: the default before today's has ended there.
    const older = candidate === signIn ? NEXT_CHATGPT_MODELS.find((id) => isUsable(candidate, id)) : olderDefault(candidate);
    if (older !== undefined && isUsable(candidate, older)) best = { ...best, model: older };
  }
  // The account was refused it. The next one costs at most what this question cost before, so that nobody pays more unasked.
  let noneLeft = false;
  if (
    provider !== undefined &&
    best !== undefined &&
    isRefused(provider, provider === signIn && best.model !== hardOfSignIn ? provider.defaultModel : best.model)
  ) {
    const older = olderDefault(provider);
    const costBefore = [best.model, ...(best.model === provider.defaultModel && older !== undefined ? [older] : [])];
    // A ChatGPT sign-in goes on as at a start.
    const next = NEXT_CHATGPT_MODELS.find((id) => isUsable(provider, id));
    const other = choose([provider], false, (candidate, id) =>
      candidate === signIn
        ? id !== next
        : isRefused(candidate, id) || (!costBefore.includes(id) && isDearer(candidate.vendor, id, costBefore)),
    );
    noneLeft = other === undefined;
    best = other ?? best;
  }
  // The chosen model takes no pictures. Another one of the same provider does, where there is one: one that costs no more, or else
  // the cheapest. A sign-in has models of its own, so its choice stays; a ChatGPT sign-in has a list of them.
  let blind = "";
  if (best !== undefined && isBlind(best.candidate, best.model) && (best.candidate.authMode !== "oauth" || best.candidate === signIn)) {
    const { candidate, model } = best;
    const readers = new Set(
      candidateModels(candidate).filter(
        (id) =>
          isUsable(candidate, id) && !NOT_FOR_CHAT_RE.test(id) && !PRO_EDITION_RE.test(id) && !isBlind(candidate, id),
      ),
    );
    const among = (isIn: (id: string) => boolean) =>
      choose([candidate], false, (_, id) => !readers.has(id) || !isIn(id));
    const cheapest = cheapestOf(candidate.vendor, [...readers]);
    const priced = cheapestOf(candidate.vendor, [model]) !== undefined;
    const other =
      among((id) => priced && !isDearer(candidate.vendor, id, [model])) ??
      among((id) => cheapest === undefined || id === cheapest);
    if (other !== undefined) {
      best = other;
      blind = `; ${model} takes no pictures`;
    }
  }

  // The names scored above grow old. The model goes on to the newest of its own line and size, at the same provider.
  let chosenModel = best?.model ?? input.currentModel;
  let before: string | undefined;
  if (best !== undefined && best.model !== best.candidate.defaultModel && isHardOfSignIn(best.candidate, best.model)) {
    const { candidate, model } = best;
    before = [candidate.defaultModel, ...NEXT_CHATGPT_MODELS].find((id) => id !== model && isUsable(candidate, id));
  } else if (best !== undefined && best.model !== best.candidate.defaultModel && best.candidate.ownServer !== true) {
    const { vendor, model, candidate } = best;
    const allows = (id: string): boolean => input.isAllowed?.(vendor, id) !== false;
    const newest = newestOfLine(vendor, model, candidate.models ?? candidateModels(candidate));
    // The provider's default stands in for a model that the provider ends.
    const takes = (id: string): boolean => isUsable(candidate, id) && !isBlind(candidate, id);
    const older = hasEnded(vendor, model) && takes(candidate.defaultModel) ? candidate.defaultModel : model;
    chosenModel = newest !== undefined && takes(newest) ? newest : older;
    if (older !== chosenModel && allows(older)) before = older;
  }

  const chosenVendor = best?.vendor ?? input.currentVendor ?? pool[0]!.vendor;
  const switched = chosenVendor !== input.currentVendor || chosenModel !== input.currentModel;

  return {
    vendor: chosenVendor,
    model: chosenModel,
    tier,
    reason: `${classification.reason}${escalationReason}${blind}`,
    switched,
    ...(before !== undefined ? { before } : {}),
    ...(noneLeft ? { noneLeft: true as const } : {}),
  };
}

/**
 * Build per-turn auto-model candidates for line-mode chat. Keyless local servers (Ollama, LM Studio)
 * only count as configured when they are the active/pinned backend or have been probed with installed
 * models, matching the TUI picker behavior.
 */
export function buildLineModeAutoModelCandidates(input: {
  readonly storeCreds: Record<string, { readonly authMode?: "oauth" | "apiKey" } | undefined>;
  readonly env: NodeJS.ProcessEnv;
  readonly activeVendor?: string;
  readonly pinnedVendor?: string;
  /** What the person at this terminal saved and refused (`personAutoChoice`); absent for a script. */
  readonly own?: PersonAutoChoice;
  readonly canChatOn: (vendor: ConnectVendor, credential: { readonly authMode?: "oauth" | "apiKey" }) => boolean;
  readonly catalogModelsForVendor: (
    vendor: string,
    authMode?: "oauth" | "apiKey",
  ) => readonly string[];
}): readonly AutoModelCandidate[] {
  const pinnedRaw = input.pinnedVendor?.trim();
  const resolvedPinned =
    pinnedRaw !== undefined && pinnedRaw.length > 0 && pinnedRaw.toLowerCase() !== "auto"
      ? (vendorForBackend(pinnedRaw) ?? pinnedRaw).toLowerCase()
      : undefined;
  const activeRaw = input.activeVendor?.trim();
  const resolvedActive =
    activeRaw !== undefined && activeRaw.length > 0
      ? (vendorForBackend(activeRaw) ?? activeRaw).toLowerCase()
      : undefined;
  return (Object.keys(VENDOR_PROFILES) as ConnectVendor[]).map((vendor) => {
    const profile = VENDOR_PROFILES[vendor];
    const cred = Object.hasOwn(input.storeCreds, vendor) ? input.storeCreds[vendor] : undefined;
    const authMode = cred?.authMode ?? input.own?.saved.get(vendor);
    const hasCred =
      (cred !== undefined && input.canChatOn(vendor, cred)) ||
      input.own?.saved.has(vendor) === true;
    // A stored account goes before the key in the environment, also an account the chat cannot run on.
    const hasEnv =
      (cred === undefined || hasCred) &&
      (Boolean(profile.apiKeyEnv && input.env[profile.apiKeyEnv]?.trim()) || ((resolvedPinned ?? resolvedActive) === vendor && vendorEnvApiKey(vendor, input.env) !== undefined)) &&
      input.own?.refused.has(vendor) !== true;
    const probedLocalModels =
      profile.keyless === true
        ? rememberedLocalServerModels(vendor, profile.defaultModel)
        : undefined;
    const isCurrentOrPinnedKeyless =
      profile.keyless === true &&
      (resolvedActive === vendor.toLowerCase() || resolvedPinned === vendor.toLowerCase());
    const configured =
      hasCred ||
      hasEnv ||
      (profile.keyless === true && (isCurrentOrPinnedKeyless || probedLocalModels !== undefined));
    return {
      vendor,
      configured,
      defaultModel: probedLocalModels?.[0] ?? defaultModelForVendor(vendor, authMode),
      ...(probedLocalModels === undefined ? { rankedDefault: profile.defaultModel } : {}),
      ...(authMode !== undefined ? { authMode } : {}),
      ...(asksOwnServer(vendor, input.env) ? { ownServer: true } : {}),
      models: probedLocalModels ?? input.catalogModelsForVendor(vendor, authMode),
    };
  });
}

/** What a chat says when `noneLeft` is set. The refused model is asked once more: that costs nothing, and its answer says why. */
export function noModelLeftLine(vendor: string): string {
  const label = isConnectVendorName(vendor) ? VENDOR_PROFILES[vendor].label : vendor;
  return `This ${label} account has no other model at this price. To choose one yourself: /model, or --model at the start`;
}

export function formatAutoModelTurnReceipt(selection: AutoModelTurnSelection): string {
  return `auto model: ${selection.model} (${selection.vendor}) — ${selection.reason}`;
}

/** The providers that got a newer default model after 1.9.2. */
const NEW_DEFAULT_SINCE_192: ReadonlySet<string> = new Set([
  "anthropic", "apertis", "doubleword", "github-copilot", "openai", "openai-chatgpt", "openrouter", "poe", "qwen", "zai",
]);

/**
 * The name under which a provider's default model competes with the other providers: the default of 1.9.2, so a newer default
 * does not move a question, and the chat with it, to another provider. A line chat ranks a ChatGPT sign-in by the default of a
 * key, as in 1.9.2 (`rankedDefault`): by its own, which scores lower, the question would go to a provider that bills it.
 */
function defaultAmongProviders(candidate: AutoModelCandidate): string {
  return defaultIn192(candidate, candidate.rankedDefault);
}

/** The default model of 1.9.2 for `model`, today's default: the one that the candidate starts on, unless given. */
function defaultIn192({ vendor, authMode, defaultModel }: AutoModelCandidate, model = defaultModel): string {
  const backends = isCodexBackend(vendor as ConnectVendor, authMode) ? ["openai-chatgpt", vendor] : [vendor];
  const known = backends.find((id) => NEW_DEFAULT_SINCE_192.has(id) && isOmegaDefaultModel(id, model));
  return (known === undefined ? undefined : defaultModelIn190(known)) ?? model; // these ten had the same default in both
}

/** The default model before today's, while the provider still has it. */
function olderDefault(candidate: AutoModelCandidate): string | undefined {
  const name = defaultIn192(candidate);
  return name === candidate.defaultModel || oldDefaultModel(candidate.vendor, name)?.ended === true ? undefined : name;
}

/** That name, and for a ChatGPT sign-in also gpt-5.5: it got the hard questions there in 1.9.2, and OpenAI has ended it for sign-ins. */
function namesIn192(candidate: AutoModelCandidate): readonly string[] {
  const name = defaultAmongProviders(candidate);
  return isCodexBackend(candidate.vendor as ConnectVendor, candidate.authMode) ? [name, "gpt-5.5"] : [name];
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { defaultModelForVendor } from "../connect/backend.js";
import { defaultModelIn190, isOmegaDefaultModel, oldDefaultModel } from "./old-default-models.js";
import { NEXT_CHATGPT_MODELS } from "./previous-default-model.js";
