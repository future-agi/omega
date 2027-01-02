/**
 * Model-aware reasoning effort and speed tiers: which `/effort` levels a model takes, whether its route
 * offers a fast tier, what engineering Pareto defaults and cost/timeout warnings apply, and what a
 * session's settings resolve to on it.
 *
 * ONE table drives both the `/effort` menu and the request: the levels a picker offers are exactly the
 * levels the reasoning-effort wrapper sends, so a menu can never offer a level the wire then drops.
 *
 * Sources, most specific first:
 *   1. Host-supplied Codex catalog row (when provided for OpenAI OAuth routes): the row's
 *      `levels`, `defaultLevel`, and `fastTier`.
 *   2. The family table below, written from each vendor's published API surface and calibrated with
 *      engineering Pareto defaults:
 *      - Anthropic adaptive thinking takes `output_config.effort`: Claude 4.6 offers low/medium/high/max,
 *        4.7 and later add xhigh. Earlier models take a thinking budget, not an effort level.
 *        Engineering/swarm default for Claude Opus 4.6 / 4.7 / 4.8 / 5.6 is `high`, with explicit
 *        cost/timeout warning metadata when `max` is selected.
 *        Fast mode (`speed: "fast"`) runs on api.anthropic.com for claude-opus-5-5, claude-fable-5-2 and
 *        claude-mythos-5-2.
 *      - OpenAI `reasoning.effort`: gpt-5, gpt-5.1, o-series and gpt-oss take low/medium/high, gpt-5.2 and
 *        later full-size models add xhigh, and the gpt-6 family goes up to max. Engineering/swarm default
 *        for `gpt-6.3-astra` and `gpt-6.2-sol` is `high` with opt-in `xhigh`. Priority processing
 *        (`service_tier: "priority"`) is the fast tier on api.openai.com, for every model there and only
 *        when it is asked for, and on the ChatGPT-account backend for the models that list it.
 *      - Gemini 2.5 (thinking budget) and Gemini 3 (thinking level) take low/medium/high, except
 *        gemini-3-pro-preview (low and high only); Gemini 4 takes low/medium/high and, never sent a level
 *        before, keeps its own default until one is picked.
 *   3. Anything else takes no effort setting, and says so.
 *
 * The fast tier is decided apart from the levels: a model with no effort setting can still have one.
 */
import { ownField, regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import {
  CHAT_NATIVE_REASONING_EFFORTS,
  canonicalChatEffortMode,
  canonicalChatEffortSetting,
  normalizeChatEffortMode,
  type ChatEffortMode,
  type ChatNativeReasoningEffort,
} from "./operator-effort.js";

/** Reasoning effort levels an overlay model can declare, lowest first. */
export type EffortOverlayReasoningLevel = "none" | ChatNativeReasoningEffort;

/** Wire field name declared by a custom model overlay. */
export type EffortOverlayReasoningField = "reasoning_effort" | "reasoning" | "none";

/** Minimal structural subset of a model overlay's capability metadata needed for effort resolution. */
export interface ChatEffortOverlayCapabilities {
  /** `true` (reasons, levels not stated), `false`, or the effort levels it takes (`["low","high","max"]`). */
  readonly reasoning?: boolean | readonly EffortOverlayReasoningLevel[];
  readonly reasoningField?: EffortOverlayReasoningField;
}

/** Minimal structural subset of a model overlay entry needed for effort resolution. */
export interface ChatEffortOverlayModel {
  readonly id: string;
  readonly provider: string;
  readonly capabilities?: ChatEffortOverlayCapabilities;
  readonly defaultEffort?: EffortOverlayReasoningLevel;
}

/** Codex model catalog facts supplied by hosts that read a local Codex cache. */
export interface ChatEffortCodexCatalogRow {
  /** The efforts the row lists, lowercased, in the row's order (unknown spellings included; filtered here). */
  readonly levels: readonly string[];
  /** The row's default effort, when it names one of {@link levels}. */
  readonly defaultLevel?: string;
  /** True when the row offers a fast tier. */
  readonly fastTier: boolean;
}

/** Optional callback for looking up a model's Codex catalog row on OpenAI OAuth routes. */
export type ChatEffortCodexCatalogLookup = (model: string) => ChatEffortCodexCatalogRow | undefined;

/** Optional host hooks for {@link chatModelEffortProfile} and helpers that compute profiles. */
export interface ChatModelEffortProfileOptions {
  /** Explicit manual choices may opt in to max. */
  readonly automated?: boolean;
  readonly lookupCodexCatalog?: ChatEffortCodexCatalogLookup;
}

/** The route a model is served on, including its explicit capability override. */
export interface ChatEffortRoute {
  readonly overlay?: ChatEffortOverlayModel;
  readonly customProvider?: boolean;
  readonly model: string;
  /** The provider id the request is routed by (often the model id itself). */
  readonly providerId?: string;
  /** The Connect vendor (`anthropic`, `openai`, `google`, `openrouter`, ...), when known. */
  readonly vendor?: string;
  /** How the route authenticates: OpenAI `oauth` is the ChatGPT-account backend. */
  readonly authMode?: "oauth" | "apiKey" | "unknown";
  /** True when `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` points the vendor at a proxy or another server. */
  readonly customBaseUrl?: boolean;
  /** Pre-resolved Codex catalog row for OpenAI OAuth routes when supplied by the host. */
  readonly codexCatalog?: ChatEffortCodexCatalogRow;
}

/**
 * Engineering cost/timeout advisory attached to an opt-in effort level on a model profile.
 *
 * Strictly an engineering Pareto guardrail (cost, latency, and turn timeout risk); it makes no
 * cross-model statistical superiority claim.
 */
export interface ChatEffortLevelWarning {
  readonly level: ChatNativeReasoningEffort;
  readonly code: "cost-and-timeout-risk" | "opt-in-cost-increase";
  readonly severity: "warning" | "info";
  /** Compact badge text for status bars and launch cards. */
  readonly short: string;
  /** Plain-language explanation of the cost/timeout trade-off relative to the recommended default. */
  readonly message: string;
  /** Recommended engineering Pareto default level for this model. */
  readonly recommendedLevel: ChatNativeReasoningEffort;
}

/** Canonical provider-scoped model memory key (`<provider>/<id>`). */
export function effortModelKey(provider: string, id: string): string {
  return `${provider.toLowerCase()}/${id}`;
}

/**
 * The OpenAI auth route a built provider serves, read off its route identity: the `codex` endpoint is the
 * subscription backend, `api` is OpenAI's API (an API key from the environment, a key file or the store alike).
 * Undefined for any other provider, or one with no route identity.
 */
export function openAiAuthModeFromProvider(
  provider:
    | { readonly route?: { readonly providerId: string; readonly endpointId: string } }
    | undefined,
): "oauth" | "apiKey" | undefined {
  if (provider === undefined) return undefined;
  const route = ownField(provider, "route");
  if (route === undefined || typeof route !== "object" || route === null) return undefined;
  const providerId = ownField(route, "providerId");
  if (providerId !== "openai") return undefined;
  const endpointId = ownField(route, "endpointId");
  return endpointId === "codex" ? "oauth" : endpointId === "api" ? "apiKey" : undefined;
}

/**
 * True for the offline echo route (and its `omega-default` alias): no model runs there, so the effort commands
 * keep their model-agnostic receipts instead of describing a model.
 */
export function isEchoEffortRoute(route: Pick<ChatEffortRoute, "model" | "providerId">): boolean {
  const model = readStringField(route, "model") ?? "";
  const providerId = readStringField(route, "providerId");
  return regExpTest(
    /\becho\b|\bomega-default\b/,
    routeLabel({
      model,
      ...(providerId !== undefined ? { providerId } : {}),
    }),
  );
}

/** A faster, higher-priced tier the route offers, with the one-line trade-off the operator reads before turning it on. */
export interface ChatFastTier {
  readonly kind: "anthropic-fast-mode" | "openai-priority" | "codex-fast";
  /** What the vendor calls it. */
  readonly label: string;
  /** One line: what it buys and what it costs. */
  readonly tradeoff: string;
  /** True when the route already sends this tier when nothing asks for a speed. No built-in route does. */
  readonly defaultOn: boolean;
}

/** Resolved effort ladder, defaults, fast-tier support, and warnings for a model route. */
export interface ChatModelEffortProfile {
  readonly model: string;
  /** The levels the model takes, lowest first. Empty: the model takes no effort setting. */
  readonly levels: readonly ChatNativeReasoningEffort[];
  /** The model's default effort when a request names none (shown in menus; updated with engineering Pareto defaults). */
  readonly modelDefault?: ChatNativeReasoningEffort;
  /**
   * Recommended Pareto engineering/swarm default level for this model (for example `high` for
   * `claude-opus-5-6` / `claude-opus-4-6` / `claude-opus-4-7` and `gpt-6.3-astra` / `gpt-6.2-sol`).
   * Undefined when the model takes no effort levels or reasoning is disabled by overlay.
   */
  readonly engineeringDefault?: ChatNativeReasoningEffort;
  /** Higher-effort opt-in levels above {@link engineeringDefault} offered on this route. */
  readonly optInLevels?: readonly ChatNativeReasoningEffort[];
  /** Per-level engineering cost/timeout advisory metadata (for example `max` on Claude Opus). */
  readonly levelWarnings?: Readonly<
    Partial<Record<ChatNativeReasoningEffort, ChatEffortLevelWarning>>
  >;
  /**
   * False when the route has always run on the model's own default: nothing is sent until the operator picks
   * a level, so a session that never touches `/effort` keeps the request it always sent.
   */
  readonly sendsWhenUnset: boolean;
  /** A short family name for receipts (`Claude 4.6`, `GPT-5.5`, `Gemini 3`). */
  readonly family: string;
  readonly source: "codex-catalog" | "builtin" | "registry";
  readonly configuredDefault?: ChatNativeReasoningEffort | "off";
  readonly memoryKey?: string;
  /** True only for a first-party native vendor route matching its own model family; prevents bare-key cross-provider leakage. */
  readonly legacyBareKeyAllowed?: boolean;
  readonly sendsNone?: boolean;
  /** The fast tier this route offers, when it offers one. */
  readonly fast?: ChatFastTier;
  /** Why there are no levels, in words an operator can act on. Set exactly when `levels` is empty. */
  readonly noLevelsReason?: string;
}

/** After the name of a model that cannot be told how much to think. */
export const NO_LEVELS = "has no effort levels";

const LADDER: readonly ChatNativeReasoningEffort[] = ["minimal", ...CHAT_NATIVE_REASONING_EFFORTS];
const BASIC: readonly ChatNativeReasoningEffort[] = ["low", "medium", "high"];
const WITH_XHIGH: readonly ChatNativeReasoningEffort[] = ["low", "medium", "high", "xhigh"];
const WITH_MAX_NO_XHIGH: readonly ChatNativeReasoningEffort[] = ["low", "medium", "high", "max"];
const FULL: readonly ChatNativeReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

/** Claude models whose fast mode is generally available on the Messages API (no beta flag). */
const ANTHROPIC_FAST_MODE_MODELS: ReadonlySet<string> = new Set([
  "claude-opus-5-5",
  "claude-fable-5-2",
  "claude-mythos-5-2",
]);

/** Those of them that every account can use, for a person on another Claude model who asks for fast mode. */
const ANTHROPIC_FAST_MODE_OFFER = "claude-opus-5-5 or claude-fable-5-2";

const ANTHROPIC_FAST: ChatFastTier = Object.freeze({
  kind: "anthropic-fast-mode",
  label: "fast mode",
  tradeoff: "up to 2.5x faster output at 2x the token price, on its own rate limit",
  defaultOn: false,
});
const OPENAI_PRIORITY: ChatFastTier = Object.freeze({
  kind: "openai-priority",
  label: "priority processing",
  tradeoff: "faster, steadier responses billed at OpenAI's higher priority rate",
  defaultOn: false,
});
const CODEX_FAST: ChatFastTier = Object.freeze({
  kind: "codex-fast",
  label: "Fast tier",
  tradeoff: "about 1.5x faster, and it uses your ChatGPT plan's limits 2x-2.5x faster",
  defaultOn: false,
});

const MAX_COST_TIMEOUT_WARNING: ChatEffortLevelWarning = Object.freeze({
  level: "max",
  code: "cost-and-timeout-risk",
  severity: "warning",
  short: "higher cost & timeout risk vs high",
  message:
    "max effort substantially increases reasoning token cost and turn timeout risk compared to the high engineering Pareto default; opt in only when you need maximum single-turn depth.",
  recommendedLevel: "high",
});

const OPT_IN_XHIGH_WARNING: ChatEffortLevelWarning = Object.freeze({
  level: "xhigh",
  code: "opt-in-cost-increase",
  severity: "info",
  short: "opt-in deeper tier; higher cost vs high",
  message:
    "xhigh is an opt-in tier that increases reasoning token spend compared to the high engineering Pareto default.",
  recommendedLevel: "high",
});

function readStringField(obj: object, key: string): string | undefined {
  const value = ownField(obj, key);
  return typeof value === "string" ? value : undefined;
}

function readBooleanField(obj: object, key: string): boolean | undefined {
  const value = ownField(obj, key);
  return typeof value === "boolean" ? value : undefined;
}

function filterWarningsForLevels(
  warnings:
    | Readonly<Partial<Record<ChatNativeReasoningEffort, ChatEffortLevelWarning>>>
    | undefined,
  levels: readonly ChatNativeReasoningEffort[],
): Readonly<Partial<Record<ChatNativeReasoningEffort, ChatEffortLevelWarning>>> | undefined {
  if (warnings === undefined || levels.length === 0) return undefined;
  const kept: Partial<Record<ChatNativeReasoningEffort, ChatEffortLevelWarning>> = {};
  let count = 0;
  for (const level of levels) {
    const entry = ownField(warnings, level);
    if (entry !== undefined) {
      kept[level] = entry;
      count += 1;
    }
  }
  return count > 0 ? Object.freeze(kept) : undefined;
}

function filterOptInLevels(
  optInLevels: readonly ChatNativeReasoningEffort[] | undefined,
  levels: readonly ChatNativeReasoningEffort[],
): readonly ChatNativeReasoningEffort[] | undefined {
  if (optInLevels === undefined || levels.length === 0) return undefined;
  const kept = optInLevels.filter((level) => levels.includes(level));
  return kept.length > 0 ? kept : undefined;
}

/** True for a level name on the native ladder. */
export function isChatNativeEffortLevel(value: string): value is ChatNativeReasoningEffort {
  return (LADDER as readonly string[]).includes(value);
}

function routeLabel(route: ChatEffortRoute): string {
  const providerId = readStringField(route, "providerId") ?? "";
  const model = readStringField(route, "model") ?? "";
  return `${providerId} ${model}`.toLowerCase();
}

function bareModel(model: string): string {
  const trimmed = model.trim().toLowerCase();
  return trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
}

/** `{ major, minor }` of a Claude model name, or undefined for a name with no version (an alias, a test double). */
function claudeVersion(
  label: string,
): { readonly major: number; readonly minor: number } | undefined {
  const named = regExpExec(
    /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?/,
    label,
  );
  const legacy = regExpExec(
    /claude-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?-(?:opus|sonnet|haiku)/,
    label,
  );
  const match = named ?? legacy;
  if (match === null) return undefined;
  return { major: Number(match[1]), minor: match[2] === undefined ? 0 : Number(match[2]) };
}

/** The vendor a route belongs to: the Connect vendor when given, else undefined. */
function routeVendor(route: ChatEffortRoute): string | undefined {
  const raw = readStringField(route, "vendor");
  const vendor = raw?.trim().toLowerCase();
  if (vendor !== undefined && vendor.length > 0) return vendor;
  return undefined;
}

/** True when requests go to the vendor's own API: no proxy base URL, no aggregator in between. */
function firstPartyRoute(route: ChatEffortRoute, vendor: string): boolean {
  return routeVendor(route) === vendor && readBooleanField(route, "customBaseUrl") !== true;
}

/** The models with a fast tier that the vendor of `route` has, when the model of the route has none. */
export function modelsWithFastTier(route: ChatEffortRoute): string | undefined {
  return firstPartyRoute(route, "anthropic") ? ANTHROPIC_FAST_MODE_OFFER : undefined;
}

/** Levels a route can actually carry: aggregators and compatible servers stop at xhigh. */
function forRoute(
  route: ChatEffortRoute,
  levels: readonly ChatNativeReasoningEffort[],
  firstPartyVendor: string,
): readonly ChatNativeReasoningEffort[] {
  const vendor = routeVendor(route);
  if (vendor === undefined || vendor === firstPartyVendor) return levels;
  return levels.filter((level) => level !== "max" && level !== "ultra");
}

function noLevels(model: string, family: string, reason: string): ChatModelEffortProfile {
  return {
    model,
    levels: [],
    sendsWhenUnset: true,
    family,
    source: "builtin",
    noLevelsReason: reason,
  };
}

function claudeProfile(route: ChatEffortRoute, label: string): ChatModelEffortProfile {
  const model = readStringField(route, "model") ?? "";
  const version = claudeVersion(label);
  const bare = bareModel(model);
  const fast =
    firstPartyRoute(route, "anthropic") && ANTHROPIC_FAST_MODE_MODELS.has(bare)
      ? ANTHROPIC_FAST
      : undefined;
  if (version === undefined) {
    // A Claude name with no version (a gateway alias, a test double) keeps the ladder it always had.
    return {
      model,
      levels: WITH_XHIGH,
      engineeringDefault: "medium",
      sendsWhenUnset: true,
      family: "Claude",
      source: "builtin",
      ...(fast !== undefined ? { fast } : {}),
    };
  }
  const family = `Claude ${version.major}${version.minor > 0 ? `.${version.minor}` : ""}`;
  if (version.major < 4 || (version.major === 4 && version.minor < 6)) {
    return noLevels(
      model,
      family,
      `${model} takes a thinking budget, not an effort level, so /effort has nothing to set on it`,
    );
  }
  // api.poe.com/v1/models: `supports_reasoning_effort: false` on each Claude model that has the field.
  if (routeVendor(route) === "poe") {
    return noLevels(
      model,
      family,
      "Poe lists no effort levels for its Claude models, so /effort has nothing to set on them",
    );
  }
  const rawLevels = version.major === 4 && version.minor === 6 ? WITH_MAX_NO_XHIGH : FULL;
  const levels = forRoute(route, rawLevels, "anthropic");
  const isOpus = regExpTest(/\bclaude-(?:opus-\d{1,2}|\d{1,2}(?:[.-]\d{1,2})?-opus)\b/, label);
  // Engineering Pareto default: high on Opus 4.6 / 4.7 / 4.8 / 5.6;
  // vendor default remains medium on Fable 5.2, the 5.5 models, and Sonnet/Haiku 5.6.
  const isMediumDefault = regExpTest(
    /claude-(?:opus|sonnet|haiku)-5[.-]5|claude-(?:sonnet|haiku)-5[.-]6|claude-fable-5[.-]2/,
    label,
  );
  const modelDefault: ChatNativeReasoningEffort = isMediumDefault ? "medium" : "high";
  const engineeringDefault: ChatNativeReasoningEffort =
    fitEffortToProfile("high", { levels })?.level ?? modelDefault;
  const levelWarnings = isOpus
    ? filterWarningsForLevels({ max: MAX_COST_TIMEOUT_WARNING }, levels)
    : undefined;
  const optInLevels = isOpus ? filterOptInLevels(["xhigh", "max"], levels) : undefined;
  return {
    model,
    levels,
    modelDefault,
    engineeringDefault,
    ...(optInLevels !== undefined ? { optInLevels } : {}),
    ...(levelWarnings !== undefined ? { levelWarnings } : {}),
    sendsWhenUnset: true,
    family,
    source: "builtin",
    ...(fast !== undefined ? { fast } : {}),
  };
}

/** The fast tier an OpenAI route offers for `model`. */
function openAiFastTier(
  route: ChatEffortRoute,
  label: string,
  catalogFast: boolean | undefined,
): ChatFastTier | undefined {
  if (!firstPartyRoute(route, "openai")) return undefined;
  const authMode = readStringField(route, "authMode");
  if (authMode === "oauth") {
    // The ChatGPT-account backend: its catalog row decides; with no row, the current model families have it.
    const fast =
      catalogFast ??
      regExpTest(/\bgpt-(?:6(?:[.-][a-z0-9]+)*|5\.(?:[4-9]|\d{2,})(?:-[a-z0-9]+)*)\b/, label);
    return fast ? CODEX_FAST : undefined;
  }
  // api.openai.com: the Responses provider sends priority when the request asks for the fast tier.
  return authMode === "apiKey" ? OPENAI_PRIORITY : undefined;
}

function gptFiveLevels(label: string): {
  readonly levels: readonly ChatNativeReasoningEffort[];
  readonly family: string;
} {
  const match = regExpExec(/\bgpt-5(?:\.(\d+))?((?:-[a-z0-9]+)*)\b/, label);
  const minor = match?.[1] === undefined ? 0 : Number(match[1]);
  const suffix = match?.[2] ?? "";
  const family = `GPT-5${minor > 0 ? `.${minor}` : ""}`;
  if (regExpTest(/-codex-max\b/, suffix)) return { levels: WITH_XHIGH, family };
  if (minor < 2 || regExpTest(/-(?:mini|nano)\b/, suffix)) return { levels: BASIC, family };
  return { levels: WITH_XHIGH, family };
}

function resolveCodexCatalog(
  route: ChatEffortRoute,
  options: ChatModelEffortProfileOptions | undefined,
): ChatEffortCodexCatalogRow | undefined {
  const direct = ownField(route, "codexCatalog");
  if (direct !== undefined && typeof direct === "object" && direct !== null) {
    return direct as ChatEffortCodexCatalogRow;
  }
  const lookup = options === undefined ? undefined : ownField(options, "lookupCodexCatalog");
  if (typeof lookup !== "function") return undefined;
  const model = readStringField(route, "model") ?? "";
  return lookup(model);
}

function openAiProfile(
  route: ChatEffortRoute,
  label: string,
  options: ChatModelEffortProfileOptions | undefined,
): ChatModelEffortProfile | undefined {
  const model = readStringField(route, "model") ?? "";
  const gpt6 = regExpTest(/\bgpt-6(?:[.-][a-z0-9]+)*\b/, label);
  const gpt5 = regExpTest(/\bgpt-5(?:[.-][a-z0-9]+)*\b/, label);
  const oSeries = regExpTest(/(^|[\s/:_-])o\d+(?:[\s/:_-]|$)/, label);
  const oss = regExpTest(/\bgpt-oss\b/, label);
  if (!gpt6 && !gpt5 && !oSeries && !oss) return undefined;
  const isParetoGpt6 = regExpTest(/\bgpt-6[.-](?:3-astra|2-sol)\b/, label);
  const codexRoute =
    routeVendor(route) === "openai" && readStringField(route, "authMode") === "oauth";
  const catalog = codexRoute ? resolveCodexCatalog(route, options) : undefined;
  const catalogFast = catalog === undefined ? undefined : readBooleanField(catalog, "fastTier");
  const fast = openAiFastTier(route, label, catalogFast);
  if (catalog !== undefined) {
    const rawLevels = ownField(catalog, "levels");
    const catalogLevels = Array.isArray(rawLevels) ? rawLevels : [];
    const levels = LADDER.filter((level) => catalogLevels.includes(level));
    if (levels.length > 0) {
      const rawDefault = readStringField(catalog, "defaultLevel");
      const catalogDefault =
        rawDefault !== undefined && isChatNativeEffortLevel(rawDefault) ? rawDefault : undefined;
      const modelDefault =
        catalogDefault ?? (isParetoGpt6 && levels.includes("high") ? "high" : undefined);
      const engineeringDefault = isParetoGpt6
        ? fitEffortToProfile("high", { levels })?.level
        : (modelDefault ?? fitEffortToProfile("medium", { levels })?.level);
      const optInLevels = isParetoGpt6 ? filterOptInLevels(["xhigh", "max"], levels) : undefined;
      const levelWarnings = isParetoGpt6
        ? filterWarningsForLevels(
            { xhigh: OPT_IN_XHIGH_WARNING, max: MAX_COST_TIMEOUT_WARNING },
            levels,
          )
        : undefined;
      return {
        model,
        levels,
        ...(modelDefault !== undefined ? { modelDefault } : {}),
        ...(engineeringDefault !== undefined ? { engineeringDefault } : {}),
        ...(optInLevels !== undefined ? { optInLevels } : {}),
        ...(levelWarnings !== undefined ? { levelWarnings } : {}),
        sendsWhenUnset: !gpt6,
        family: gpt6 ? "GPT-6" : "Codex",
        source: "codex-catalog",
        ...(fast !== undefined ? { fast } : {}),
      };
    }
  }
  if (gpt6) {
    // The gpt-6 family takes low…max, while interactive chat leaves it unset until the operator picks a level.
    // Engineering/swarm surfaces use the Pareto default (`high` with opt-in `xhigh`) on gpt-6.3-astra and gpt-6.2-sol.
    const levels = forRoute(route, isParetoGpt6 ? [...FULL, "ultra"] : FULL, "openai");
    const modelDefault = isParetoGpt6 && levels.includes("high") ? ("high" as const) : undefined;
    const engineeringDefault = isParetoGpt6
      ? fitEffortToProfile("high", { levels })?.level
      : fitEffortToProfile("medium", { levels })?.level;
    const optInLevels = isParetoGpt6 ? filterOptInLevels(["xhigh", "max"], levels) : undefined;
    const levelWarnings = isParetoGpt6
      ? filterWarningsForLevels(
          { xhigh: OPT_IN_XHIGH_WARNING, max: MAX_COST_TIMEOUT_WARNING },
          levels,
        )
      : undefined;
    return {
      model,
      levels,
      ...(modelDefault !== undefined ? { modelDefault } : {}),
      ...(engineeringDefault !== undefined ? { engineeringDefault } : {}),
      ...(optInLevels !== undefined ? { optInLevels } : {}),
      ...(levelWarnings !== undefined ? { levelWarnings } : {}),
      sendsWhenUnset: false,
      family: "GPT-6",
      source: "builtin",
      ...(fast !== undefined ? { fast } : {}),
    };
  }
  const { levels, family } = gpt5
    ? gptFiveLevels(label)
    : { levels: BASIC, family: oss ? "gpt-oss" : "o-series" };
  return {
    model,
    levels,
    modelDefault: "medium",
    engineeringDefault: "medium",
    sendsWhenUnset: true,
    family,
    source: "builtin",
    ...(fast !== undefined ? { fast } : {}),
  };
}

/**
 * The effort profile of the model a route serves. Pure (optional Codex catalog lookup is injected via `options`
 * or `route.codexCatalog`).
 */
export function chatModelEffortProfile(
  route: ChatEffortRoute,
  options?: ChatModelEffortProfileOptions,
): ChatModelEffortProfile {
  const model = readStringField(route, "model") ?? "";
  const label = routeLabel(route);
  if (regExpTest(/\becho\b|\bomega-default\b/, label)) {
    return noLevels(
      model,
      "test route",
      "the echo route answers without a model, so it has no reasoning to set",
    );
  }
  const profile = registryProfile(route, levelsProfile(route, label, options));
  if (profile.fast !== undefined) return profile;
  // OpenAI's API takes priority for every model, reasoning or not, so the tier is the route's whether or not the
  // model takes an effort level.
  const fast =
    firstPartyRoute(route, "openai") && readStringField(route, "authMode") === "apiKey"
      ? OPENAI_PRIORITY
      : undefined;
  return fast === undefined ? profile : { ...profile, fast };
}

/** A proxy can serve a different model under the same id. Only narrow a native provider's known ladder. */
function isFirstPartyModelForVendor(vendor: string | undefined, model: string): boolean {
  if (vendor === undefined) return false;
  const v = vendor.trim().toLowerCase();
  const m = bareModel(model).trim().toLowerCase();
  if (v === "anthropic") return m.startsWith("claude");
  if (v === "openai" || v === "openai-chatgpt")
    return regExpTest(/^(?:gpt-|o[134](?:$|[-.])|codex)/u, m);
  if (v === "google") return m.startsWith("gemini");
  if (v === "xai") return m.startsWith("grok");
  if (v === "deepseek") return m.startsWith("deepseek");
  if (v === "moonshot") return m.startsWith("kimi");
  if (v === "qwen") return m.startsWith("qwen");
  if (v === "zai") return m.startsWith("glm");
  return false;
}

function registryProfile(
  route: ChatEffortRoute,
  base: ChatModelEffortProfile,
): ChatModelEffortProfile {
  const model = readStringField(route, "model") ?? "";
  const vendor = readStringField(route, "vendor");
  const rawOverlay = ownField(route, "overlay");
  const entry =
    rawOverlay !== undefined && typeof rawOverlay === "object" && rawOverlay !== null
      ? (rawOverlay as ChatEffortOverlayModel)
      : undefined;
  const customProvider = readBooleanField(route, "customProvider") === true;
  const customBaseUrl = readBooleanField(route, "customBaseUrl") === true;
  const proxy = customProvider || customBaseUrl;
  if (!entry && !proxy) {
    return vendor === undefined
      ? base
      : {
          ...base,
          memoryKey: effortModelKey(vendor, model),
          ...(isFirstPartyModelForVendor(vendor, model) ? { legacyBareKeyAllowed: true } : {}),
        };
  }
  const entryProvider = entry === undefined ? undefined : readStringField(entry, "provider");
  const entryId = entry === undefined ? undefined : readStringField(entry, "id");
  const providerName = entryProvider ?? vendor ?? "custom";
  const memoryKey = effortModelKey(providerName, entryId ?? model);
  const rawCapabilities = entry === undefined ? undefined : ownField(entry, "capabilities");
  const capabilities =
    rawCapabilities !== undefined && typeof rawCapabilities === "object" && rawCapabilities !== null
      ? (rawCapabilities as ChatEffortOverlayCapabilities)
      : undefined;
  const declared = capabilities === undefined ? undefined : ownField(capabilities, "reasoning");
  const reasoningField =
    capabilities === undefined ? undefined : readStringField(capabilities, "reasoningField");
  const rawDefaultEffort =
    entry === undefined ? undefined : readStringField(entry, "defaultEffort");
  const entryDefaultEffort: EffortOverlayReasoningLevel | undefined =
    rawDefaultEffort === "none" ||
    (rawDefaultEffort !== undefined && isChatNativeEffortLevel(rawDefaultEffort))
      ? rawDefaultEffort
      : undefined;
  const disabled = declared === false || reasoningField === "none";
  let levels = base.levels;
  if (disabled) levels = [];
  else if (Array.isArray(declared)) {
    levels = LADDER.filter(
      (level) => declared.includes(level) && (proxy || base.levels.includes(level)),
    );
  } else if (proxy && !levels.length) {
    if (declared === true) levels = BASIC;
    else if (entryDefaultEffort !== undefined && entryDefaultEffort !== "none")
      levels = [entryDefaultEffort];
    else if (customProvider && !regExpTest(FAMILIES_WITHOUT_EFFORT, bareModel(model))) {
      // User-configured custom proxies can route arbitrary model ids to reasoning backends;
      // offer the standard ladder opt-in (nothing is sent until the operator picks /effort).
      levels = BASIC;
    }
  }
  const sendsNone = !disabled && proxy && Array.isArray(declared) && declared.includes("none");
  const configuredDefault: ChatNativeReasoningEffort | "off" | undefined =
    disabled || entryDefaultEffort === "none" ? "off" : entryDefaultEffort;
  if (levels.length === 0) {
    return {
      ...noLevels(model, base.family, base.noLevelsReason ?? noLevelsOf(model)),
      ...(proxy ? { sendsWhenUnset: false } : {}),
      memoryKey,
      sendsNone,
      ...(configuredDefault === "off" ? { configuredDefault } : {}),
    };
  }
  const modelDefault =
    base.modelDefault !== undefined && levels.includes(base.modelDefault)
      ? base.modelDefault
      : undefined;
  const engineeringDefault =
    configuredDefault === "off"
      ? undefined
      : configuredDefault !== undefined
        ? fitEffortToProfile(configuredDefault, { levels })?.level
        : base.engineeringDefault !== undefined
          ? fitEffortToProfile(base.engineeringDefault, { levels })?.level
          : fitEffortToProfile(modelDefault ?? "medium", { levels })?.level;
  const optInLevels = filterOptInLevels(base.optInLevels, levels);
  const levelWarnings = filterWarningsForLevels(base.levelWarnings, levels);
  return {
    model,
    family: base.family === "model" ? providerName : base.family,
    source: entry !== undefined ? "registry" : base.source,
    memoryKey,
    sendsNone,
    levels,
    // Custom proxies and custom base URLs never send effort/adaptive thinking before the operator
    // explicitly picks an effort (or configures a defaultEffort in models.json), even when the
    // model id resembles a built-in family.
    sendsWhenUnset:
      (configuredDefault !== undefined && configuredDefault !== "off") ||
      (!proxy && !Array.isArray(declared) && base.sendsWhenUnset && base.levels.length > 0),
    ...(base.fast !== undefined ? { fast: base.fast } : {}),
    ...(configuredDefault !== undefined ? { configuredDefault } : {}),
    ...(modelDefault !== undefined ? { modelDefault } : {}),
    ...(engineeringDefault !== undefined ? { engineeringDefault } : {}),
    ...(optInLevels !== undefined ? { optInLevels } : {}),
    ...(levelWarnings !== undefined ? { levelWarnings } : {}),
  };
}

/** Built-in effort profile for gateway/hybrid reasoning families; stays unset until the operator chooses a level. */
function gatewayReasoningProfile(
  route: ChatEffortRoute,
  label: string,
): ChatModelEffortProfile | undefined {
  if (
    !regExpTest(
      /(?:deepseek[-/]deepseek-v4|deepseek-v4|deepseek-reasoner|qwen\/qwen3|moonshotai\/kimi-k(?:2\.[5-9]|3)|z-ai\/glm-(?:[5-9]|4\.[6-9]))/,
      label,
    )
  ) {
    return undefined;
  }
  const family = regExpTest(/deepseek/, label)
    ? "DeepSeek"
    : regExpTest(/qwen/, label)
      ? "Qwen"
      : regExpTest(/kimi/, label)
        ? "Kimi"
        : "GLM";
  return {
    model: readStringField(route, "model") ?? "",
    levels: BASIC,
    modelDefault: "high",
    engineeringDefault: "high",
    sendsWhenUnset: false,
    family,
    source: "builtin",
  };
}

/** The profile from the model's family (and the Codex catalog on the ChatGPT-account backend). */
function levelsProfile(
  route: ChatEffortRoute,
  label: string,
  options: ChatModelEffortProfileOptions | undefined,
): ChatModelEffortProfile {
  if (regExpTest(/\bclaude\b/, label)) return claudeProfile(route, label);
  const openAi = openAiProfile(route, label, options);
  if (openAi !== undefined) return openAi;
  const gemini = geminiProfile(route, label);
  if (gemini !== undefined) return gemini;
  if (regExpTest(/\bgrok-4[.](?:7|20)\b/, label)) {
    return { model: route.model, levels: BASIC, engineeringDefault: "high", sendsWhenUnset: false,
      family: "Grok", source: "builtin" };
  }
  const gatewayReasoning = gatewayReasoningProfile(route, label);
  if (gatewayReasoning !== undefined) return gatewayReasoning;
  const model = readStringField(route, "model") ?? "";
  return noLevels(model, "model", noLevelsOf(model));
}

const GEMINI_HIGH_LOW: readonly ChatNativeReasoningEffort[] = ["low", "high"];

/**
 * Gemini's thinking levels. 2.5 takes a thinking budget (sent for low/medium/high); 3 takes `thinkingLevel`, where
 * gemini-3-pro-preview has no medium — so, with the session default medium out of reach, it keeps its own default
 * (high) until a level is picked. The 3.5-and-later Flash models default to medium, Flash-Lite to minimal (below
 * this ladder), the rest to high. Gemini 4 takes low/medium/high and was never sent a level, so it too keeps its
 * own default until one is picked.
 */
function geminiProfile(route: ChatEffortRoute, label: string): ChatModelEffortProfile | undefined {
  const match = regExpExec(/\bgemini-(2\.5|[34](?:\.\d+)?)((?:-[a-z0-9]+)*)(?=[\s/:_]|$)/, label);
  if (match === null) return undefined;
  const model = readStringField(route, "model") ?? "";
  const version = match[1]!;
  const suffix = match[2] ?? "";
  const major = Number(version.split(".")[0]);
  const minor = Number(version.split(".")[1] ?? "0");
  const base = { model, source: "builtin" as const };
  if (major === 2) {
    return {
      ...base,
      levels: BASIC,
      engineeringDefault: "medium",
      sendsWhenUnset: true,
      family: "Gemini 2.5",
    };
  }
  if (major === 4) {
    return {
      ...base,
      levels: BASIC,
      engineeringDefault: "medium",
      sendsWhenUnset: false,
      family: "Gemini 4",
    };
  }
  const family = `Gemini ${version}`;
  if (minor === 0 && regExpTest(/^-pro\b/, suffix)) {
    return {
      ...base,
      levels: GEMINI_HIGH_LOW,
      modelDefault: "high",
      engineeringDefault: "high",
      sendsWhenUnset: false,
      family,
    };
  }
  const lite = regExpTest(/-lite\b/, suffix);
  const modelDefault: ChatNativeReasoningEffort | undefined = lite
    ? undefined
    : minor >= 5 && regExpTest(/^-flash\b/, suffix)
      ? "medium"
      : "high";
  return {
    ...base,
    levels: BASIC,
    ...(modelDefault !== undefined ? { modelDefault } : {}),
    engineeringDefault: modelDefault ?? "low",
    sendsWhenUnset: true,
    family,
  };
}

/** Fallback mapping recorded when a requested effort level is adjusted to fit a model ladder. */
export interface ChatEffortFallback {
  /** The level sent. */
  readonly level: ChatNativeReasoningEffort;
  /** False when `requested` is not one of the model's levels and `level` stands in for it. */
  readonly exact: boolean;
}

/**
 * Fit a requested level to a model's levels: the level itself when the model takes it, else the closest
 * lower level it takes (`xhigh` -> `high` on Claude 4.6), else its lowest. Undefined when it takes none.
 */
export function fitEffortToProfile(
  requested: ChatNativeReasoningEffort,
  profile: Pick<ChatModelEffortProfile, "levels">,
): ChatEffortFallback | undefined {
  const rawLevels = ownField(profile, "levels");
  const levels = Array.isArray(rawLevels)
    ? (rawLevels as readonly ChatNativeReasoningEffort[])
    : [];
  if (levels.length === 0) return undefined;
  if (levels.includes(requested)) return { level: requested, exact: true };
  const rank = LADDER.indexOf(requested);
  const lower = [...levels].reverse().find((level) => LADDER.indexOf(level) < rank);
  return { level: lower ?? levels[0]!, exact: false };
}

/** The effort fields of the session state this module reads. */
export interface ChatEffortSettings {
  readonly effort: ChatEffortMode;
  /** The legacy low-effort steering `/fast on` turns on where no fast tier exists. */
  readonly fastMode: boolean;
  /** The level last set per model, keyed by {@link effortMemoryKey}; `off` explicitly disables reasoning. */
  readonly effortByModel?: Readonly<Record<string, ChatNativeReasoningEffort | "off">>;
  /** True once the operator (or a launch flag) has chosen an effort this session. */
  readonly effortChosen?: boolean;
  /** The fast-tier choice: `true`/`false` once the operator has said; absent keeps the route's default. */
  readonly fastTier?: boolean;
  /**
   * True while `/fast` (or `/config thinking=off`) holds the session at low effort on a route with no fast tier:
   * every model then runs at low. A `low` picked with `/effort low` is that model's own level instead, so it never
   * overrides another model's remembered one.
   */
  readonly fastSteering?: boolean;
}

/** The per-model memory key: the bare, lowercased model id. */
export function effortMemoryKey(model: string): string {
  return model.trim().toLowerCase();
}

/** Final resolved effort level, provider bindings, and any fallback or warning metadata. */
export interface ResolvedChatEffort {
  readonly profile: ChatModelEffortProfile;
  /** The level the session's settings ask for on this model, or `off` to disable reasoning. */
  readonly requested: ChatNativeReasoningEffort | "off";
  /** The level sent, or undefined when nothing is sent (no levels, or the model's own default). */
  readonly level: ChatNativeReasoningEffort | undefined;
  /** True when `level` stands in for a `requested` level the model lacks. */
  readonly fellBack: boolean;
  /** True when the level came from this model's own memory. */
  readonly remembered: boolean;
  /** True when nothing is sent because the model runs on its own default until a level is picked. */
  readonly modelDecides: boolean;
  /** Cost/timeout advisory metadata when the resolved level is an opt-in high-cost tier (e.g. `max` on Opus). */
  readonly warning?: ChatEffortLevelWarning;
}

/** Result of resolving an engineering/swarm effort selection with Pareto defaults and warning metadata. */
export interface ResolvedEngineeringEffort {
  readonly profile: ChatModelEffortProfile;
  /** The requested level (or the engineering Pareto default when omitted), or `off` when disabled. */
  readonly requested: ChatNativeReasoningEffort | "off" | undefined;
  /** The fitted level to send on the wire, or `undefined` when reasoning is disabled or unsupported. */
  readonly level: ChatNativeReasoningEffort | undefined;
  /** True when `level` fell back to a lower rung supported by the model. */
  readonly fellBack: boolean;
  /** True when the engineering Pareto default was used rather than an explicit override. */
  readonly usedDefault: boolean;
  /** Cost/timeout advisory metadata when the resolved level is an opt-in tier (e.g. `max` on Opus). */
  readonly warning?: ChatEffortLevelWarning;
}

function isEffortProfile(
  value: ChatEffortRoute | ChatModelEffortProfile,
): value is ChatModelEffortProfile {
  return Array.isArray(ownField(value, "levels")) && typeof ownField(value, "family") === "string";
}

function warningForLevel(
  profile: ChatModelEffortProfile,
  level: ChatNativeReasoningEffort | undefined,
): ChatEffortLevelWarning | undefined {
  if (level === undefined) return undefined;
  const warnings = ownField(profile, "levelWarnings");
  if (warnings === undefined || typeof warnings !== "object" || warnings === null) return undefined;
  const warning = ownField(warnings, level);
  return warning !== undefined && typeof warning === "object"
    ? (warning as ChatEffortLevelWarning)
    : undefined;
}

/**
 * The recommended engineering/swarm Pareto default effort level for a route or profile
 * (for example `"high"` for `claude-opus-5-6` / `claude-opus-4-6` / `claude-opus-4-7` and
 * `gpt-6.3-astra` / `gpt-6.2-sol`), or `undefined` when the model takes no effort levels.
 */
export function engineeringEffortDefault(
  routeOrProfile: ChatEffortRoute | ChatModelEffortProfile,
  options?: ChatModelEffortProfileOptions,
): ChatNativeReasoningEffort | undefined {
  const profile = isEffortProfile(routeOrProfile)
    ? routeOrProfile
    : chatModelEffortProfile(routeOrProfile, options);
  const level = readStringField(profile, "engineeringDefault");
  return level !== undefined && isChatNativeEffortLevel(level) ? level : undefined;
}

/**
 * Explicit engineering cost/timeout warning metadata for selecting `level` on `routeOrProfile`,
 * or `undefined` when no warning applies (for example at the `"high"` Pareto default).
 */
export function effortLevelWarning(
  level: ChatNativeReasoningEffort | "off" | undefined,
  routeOrProfile: ChatEffortRoute | ChatModelEffortProfile,
  options?: ChatModelEffortProfileOptions,
): ChatEffortLevelWarning | undefined {
  if (level === undefined || level === "off") return undefined;
  const profile = isEffortProfile(routeOrProfile)
    ? routeOrProfile
    : chatModelEffortProfile(routeOrProfile, options);
  return warningForLevel(profile, level);
}

/**
 * Resolve an effort setting for an autonomous engineering or swarm worker: uses the model's Pareto
 * `engineeringDefault` when `requested` is omitted, fits explicit choices (including aliases
 * `fast|balanced|deep|auto|ultracode|off`) to the model's ladder, and attaches explicit cost/timeout
 * warning metadata when an opt-in tier such as `"max"` is selected.
 */
export function resolveEngineeringEffort(
  route: ChatEffortRoute,
  requested?: ChatEffortMode | string,
  options?: ChatModelEffortProfileOptions,
): ResolvedEngineeringEffort {
  const profile = chatModelEffortProfile(route, options);
  const normalized = typeof requested === "string" ? normalizeChatEffortMode(requested) : undefined;
  if (normalized === "off") {
    return {
      profile,
      requested: "off",
      level: undefined,
      fellBack: false,
      usedDefault: false,
    };
  }
  if (normalized === undefined) {
    const defaultLevel = engineeringEffortDefault(profile);
    if (defaultLevel === undefined) {
      return {
        profile,
        requested: undefined,
        level: undefined,
        fellBack: false,
        usedDefault: true,
      };
    }
    const warning = warningForLevel(profile, defaultLevel);
    return {
      profile,
      requested: defaultLevel,
      level: defaultLevel,
      fellBack: false,
      usedDefault: true,
      ...(warning !== undefined ? { warning } : {}),
    };
  }
  const automated = options?.automated === true;
  const target = (automated && normalized === "max") ||
    (normalized === "ultra" && !profile.levels.includes("ultra") && (options?.automated !== false || !profile.family.startsWith("Claude")))
    ? "xhigh" : normalized;
  const fitted = fitEffortToProfile(target, automated ? { levels: profile.levels.filter(level => level !== "max") } : profile);
  if (fitted === undefined) {
    return {
      profile,
      requested: normalized,
      level: undefined,
      fellBack: false,
      usedDefault: false,
    };
  }
  const warning = warningForLevel(profile, fitted.level);
  return {
    profile,
    requested: normalized,
    level: fitted.level,
    fellBack: fitted.level !== normalized,
    usedDefault: false,
    ...(warning !== undefined ? { warning } : {}),
  };
}

function readRememberedEffort(
  effortByModel: Readonly<Record<string, ChatNativeReasoningEffort | "off">> | undefined,
  key: string,
  legacyKey: string,
  legacyBareKeyAllowed: boolean,
): ChatNativeReasoningEffort | "off" | undefined {
  if (effortByModel === undefined || typeof effortByModel !== "object" || effortByModel === null) {
    return undefined;
  }
  const direct = ownField(effortByModel, key);
  if (typeof direct === "string") {
    const parsed = normalizeChatEffortMode(direct);
    if (parsed !== undefined) return parsed;
  }
  if (
    key !== legacyKey &&
    legacyBareKeyAllowed &&
    !Object.keys(effortByModel).some(
      (existing) => existing !== key && existing.endsWith(`/${legacyKey}`),
    )
  ) {
    const legacy = ownField(effortByModel, legacyKey);
    if (typeof legacy === "string") {
      const parsed = normalizeChatEffortMode(legacy);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

/** What a session's effort settings resolve to on `profile`'s model. */
export function resolveChatEffort(
  settings: ChatEffortSettings,
  profile: ChatModelEffortProfile,
): ResolvedChatEffort {
  const model = readStringField(profile, "model") ?? "";
  const key = readStringField(profile, "memoryKey") ?? effortMemoryKey(model);
  const legacyKey = effortMemoryKey(model);
  const rawEffortByModel = ownField(settings, "effortByModel");
  const effortByModel =
    rawEffortByModel !== undefined &&
    typeof rawEffortByModel === "object" &&
    rawEffortByModel !== null
      ? (rawEffortByModel as Readonly<Record<string, ChatNativeReasoningEffort | "off">>)
      : undefined;
  const legacyBareKeyAllowed = readBooleanField(profile, "legacyBareKeyAllowed") === true;
  const remembered = readRememberedEffort(effortByModel, key, legacyKey, legacyBareKeyAllowed);
  const effortChosen = readBooleanField(settings, "effortChosen") === true;
  const rawConfigured = readStringField(profile, "configuredDefault");
  const configuredDefault: ChatNativeReasoningEffort | "off" | undefined =
    rawConfigured === "off" ||
    (rawConfigured !== undefined && isChatNativeEffortLevel(rawConfigured))
      ? rawConfigured
      : undefined;
  // A launch flag overrides defaults until the first in-chat selection, which starts per-model memory.
  const preferred = effortChosen && effortByModel === undefined ? undefined : configuredDefault;
  const fastSteering = readBooleanField(settings, "fastSteering") === true;
  const fastMode = readBooleanField(settings, "fastMode") === true;
  // Low-effort steering wins over every model's memory; the legacy `fastMode` flag (also set by `/effort low`) only
  // where this model remembers nothing of its own.
  const steering =
    fastSteering || (fastMode && remembered === undefined && preferred === undefined);
  const rawEffort = readStringField(settings, "effort") ?? "medium";
  const requested: ChatNativeReasoningEffort | "off" = steering
    ? "low"
    : (remembered ?? preferred ?? canonicalChatEffortSetting(rawEffort));
  const base = { profile, requested, remembered: remembered !== undefined && !steering };
  if (requested === "off" || profile.levels.length === 0) {
    return { ...base, level: undefined, fellBack: false, modelDecides: false };
  }
  const sendsWhenUnset = readBooleanField(profile, "sendsWhenUnset") === true;
  if (!sendsWhenUnset && remembered === undefined && !effortChosen && !steering) {
    return { ...base, level: undefined, fellBack: false, modelDecides: true };
  }
  const fitted = fitEffortToProfile(requested, profile)!;
  const warning = warningForLevel(profile, fitted.level);
  return {
    ...base,
    level: fitted.level,
    fellBack: !fitted.exact,
    modelDecides: false,
    ...(warning !== undefined ? { warning } : {}),
  };
}

/** Whether the route's fast tier is on: the operator's choice, else the route's own default. False with no tier. */
export function chatFastTierOn(
  settings: Pick<ChatEffortSettings, "fastTier">,
  profile: Pick<ChatModelEffortProfile, "fast">,
): boolean {
  const fast = ownField(profile, "fast");
  if (fast === undefined || typeof fast !== "object" || fast === null) return false;
  const fastTier = readBooleanField(settings, "fastTier");
  return fastTier ?? readBooleanField(fast, "defaultOn") === true;
}

/** The speed of a chat on its model, for the card of `/fast`, the list of models and the row at the bottom. */
export interface ChatSpeed {
  readonly on: boolean;
  /** One sentence: what Fast does on this model. */
  readonly says: string;
  /** The same in a few words, beside "Fast". */
  readonly short: string;
  /** Other models of the same service that it can serve faster, when it cannot serve this one faster. */
  readonly fasterModels?: string;
}

const FAST_IN_SHORT: Readonly<Record<ChatFastTier["kind"], string>> = Object.freeze({
  "anthropic-fast-mode": "faster, at 2x the price",
  "openai-priority": "faster, at a higher price",
  "codex-fast": "faster, uses more of your plan",
});

/**
 * Speed is a switch of its own, apart from the levels of thinking, and every model has it. Where the service can serve the model
 * faster, Fast asks for that; elsewhere it lowers the thinking, and where that cannot be set it changes nothing and says so.
 */
export function chatSpeed(
  settings: Pick<ChatEffortSettings, "fastTier" | "fastSteering">,
  profile: ChatModelEffortProfile,
  route: ChatEffortRoute,
): ChatSpeed {
  const fast = ownField(profile, "fast");
  if (fast !== undefined && typeof fast === "object" && fast !== null) {
    const kind = (fast as ChatFastTier).kind;
    const short = ownField(FAST_IN_SHORT, kind) ?? "faster";
    return {
      on: chatFastTierOn(settings, profile),
      says: `Fast: ${(fast as ChatFastTier).tradeoff}.`,
      short,
    };
  }
  const on = readBooleanField(settings, "fastSteering") === true;
  const models = modelsWithFastTier(route);
  const fasterModels = models === undefined ? {} : { fasterModels: models };
  if (profile.levels.length === 0) {
    return {
      on,
      says: `${profile.model} has one speed only. Fast then counts for the next model you change to.`,
      short: "this model has one speed",
      ...fasterModels,
    };
  }
  return {
    on,
    says: `${profile.model} has no faster service. Fast lets it think less, so answers come sooner.`,
    short: "thinks less, so answers come sooner",
    ...fasterModels,
  };
}

/**
 * The request `speed` for the route: undefined (the provider's own default) until the operator chooses, then
 * `"fast"` or `"standard"`. Never set on a route without a fast tier.
 */
export function chatRequestSpeed(
  settings: Pick<ChatEffortSettings, "fastTier">,
  profile: Pick<ChatModelEffortProfile, "fast">,
): "fast" | "standard" | undefined {
  const fast = ownField(profile, "fast");
  const fastTier = readBooleanField(settings, "fastTier");
  if (fast === undefined || fastTier === undefined) return undefined;
  return fastTier ? "fast" : "standard";
}

/**
 * What the operator-effort provider wrapper reads for a live session: the level the settings resolve to
 * on the route's model (its own memory first), whether a level has been picked, the route, and the speed
 * tier. `settings` and `route` are read on every request, so a `/model` switch, an `/effort` or a `/fast`
 * lands on the next call.
 */
export function chatEffortProviderBindings(
  settings: ChatEffortSettings,
  route: () => ChatEffortRoute,
  options?: ChatModelEffortProfileOptions,
): {
  readonly getEffort: () => string;
  readonly getEffortChosen: () => boolean;
  readonly getRoute: () => Omit<ChatEffortRoute, "model" | "providerId">;
  readonly getSpeed: () => "fast" | "standard" | undefined;
} {
  const resolved = (): ResolvedChatEffort =>
    resolveChatEffort(settings, chatModelEffortProfile(route(), options));
  return {
    getEffort: () => {
      const current = resolved();
      return current.level ?? current.requested;
    },
    getEffortChosen: () => !resolved().modelDecides,
    getRoute: () => {
      const { model: _model, providerId: _providerId, ...rest } = route();
      return rest;
    },
    getSpeed: () => chatRequestSpeed(settings, chatModelEffortProfile(route(), options)),
  };
}

/** Plain words for each level, shown beside it in the `/effort` menu. */
const LEVEL_GLOSS: Readonly<Record<ChatNativeReasoningEffort, string>> = Object.freeze({
  minimal: "the smallest thinking budget",
  low: "quickest answers, least thinking",
  medium: "balanced thinking",
  high: "deeper thinking for harder work",
  xhigh: "much more thinking, for long tasks",
  ultra: "extended reasoning on supported models",
  max: "the most thinking the model allows, slowest and costliest",
});

/** The plain-words gloss of a level, as the `/effort` menu shows it. */
export function chatEffortLevelGloss(level: ChatNativeReasoningEffort): string {
  return ownField(LEVEL_GLOSS, level) ?? "";
}

/** Interactive menu entry representing one selectable effort option for a model. */
export interface ChatEffortMenuChoice {
  readonly value: string;
  readonly summary: string;
  /** Optional engineering cost/timeout advisory for opt-in higher levels. */
  readonly warning?: ChatEffortLevelWarning;
}

/**
 * The `/effort` menu rows for a model: its levels, the one in use marked and the model's own default named. Speed is not a
 * level: it has its own switch (`/fast`). A model with no levels gets no rows; `/effort` then says why.
 */
export function chatEffortMenuChoices(
  settings: ChatEffortSettings,
  profile: ChatModelEffortProfile,
): readonly ChatEffortMenuChoice[] {
  const resolved = resolveChatEffort(settings, profile);
  return [
    {
      value: profile.sendsNone ? "none" : "off",
      summary: `${resolved.requested === "off" ? "in use · " : ""}${profile.sendsNone ? "disable reasoning" : "no reasoning; send no effort setting"}`,
    },
    ...profile.levels.map((level) => {
      const marks = [
        ...(level === resolved.level ? ["in use"] : []),
        ...(level === profile.modelDefault ? ["model default"] : []),
      ];
      const warning = warningForLevel(profile, level);
      return {
        value: level,
        summary: `${marks.length > 0 ? `${marks.join(", ")} · ` : ""}${chatEffortLevelGloss(level)}`,
        ...(warning !== undefined ? { warning } : {}),
      };
    }),
  ];
}

/** The levels line: `low · medium · [high] · max`, the level in use bracketed. */
export function formatEffortLadder(
  profile: ChatModelEffortProfile,
  inUse: ChatNativeReasoningEffort | undefined,
): string {
  return profile.levels.map((level) => (level === inUse ? `[${level}]` : level)).join(" · ");
}

/** The human `/effort` card for the current model: the levels it takes and the one in use. Speed is named in one line, with its own command. */
export function formatChatEffortCard(
  settings: ChatEffortSettings,
  profile: ChatModelEffortProfile,
  kept: string,
): string {
  const resolved = resolveChatEffort(settings, profile);
  const effortChosen = readBooleanField(settings, "effortChosen") === true;
  if (profile.levels.length === 0) {
    const waits =
      effortChosen && resolved.requested !== "off"
        ? [`Your choice, ${resolved.requested}, counts again on a model that has them.`]
        : [];
    const rows = [
      resolved.requested === "off"
        ? `Thinking is off for ${profile.model}.`
        : `${profile.noLevelsReason ?? noLevelsOf(profile.model)}.`,
      ...waits,
      "/model picks one that has levels, from low to max.",
      ...(profile.fast === undefined ? [] : [speedLine(settings, profile)]),
    ];
    return `\n${rows.map((row) => `  ${row}`).join("\n")}\n`;
  }
  const lines = [
    `  effort · ${profile.model}`,
    `    ${formatEffortLadder(profile, resolved.level)}`,
    `    ${describeResolvedEffort(resolved, kept)}`,
  ];
  if (profile.fast !== undefined) lines.push(`    ${speedLine(settings, profile)}`);
  lines.push("    /effort <level> to change · alt+, and alt+. step one level");
  return `\n${lines.join("\n")}\n`;
}

function speedLine(settings: ChatEffortSettings, profile: ChatModelEffortProfile): string {
  const on = chatFastTierOn(settings, profile);
  return `speed is set apart from this: ${on ? "fast" : "standard"} now, /fast ${on ? "off" : "on"} changes it`;
}

/** Whether there is a level to choose; an unknown route counts as one that has them. */
export const hasEffortLevels = (
  route: ChatEffortRoute | undefined,
  options?: ChatModelEffortProfileOptions,
): boolean => route === undefined || chatModelEffortProfile(route, options).levels.length > 0;

/** Why a model has nothing to choose, where its profile has no words of its own. */
export const noLevelsOf = (model: string): string =>
  `${model} ${NO_LEVELS}, so there is nothing to choose`;

/** One line on what is sent: the level, why (remembered, fallback), or that the model decides. */
export function describeResolvedEffort(resolved: ResolvedChatEffort, kept: string): string {
  if (resolved.requested === "off") {
    return resolved.profile.sendsNone
      ? `reasoning off: sending none to ${resolved.profile.model}`
      : `reasoning off: no effort is sent to ${resolved.profile.model}`;
  }
  if (resolved.level === undefined) {
    if (resolved.modelDecides) {
      return `${resolved.profile.model} decides itself how much it thinks, until you pick a level`;
    }
    return `${resolved.profile.model} ${NO_LEVELS}`;
  }
  if (resolved.fellBack) {
    return `${resolved.level} in use: ${resolved.profile.model} has no ${resolved.requested}, so its closest lower level is sent`;
  }
  return `${resolved.level} in use${resolved.remembered ? ` · ${kept}` : ""}`;
}

/**
 * The notice to show when the session moves onto a model (a `/model` switch, a picker choice, a failover):
 * only when something the operator set does not carry over as it was — an effort level the model lacks, a model
 * with no effort setting at all, or a fast tier the new route does not offer. Undefined when everything carries.
 */
export function chatEffortSwitchNotice(
  settings: ChatEffortSettings,
  profile: ChatModelEffortProfile,
): string | undefined {
  const resolved = resolveChatEffort(settings, profile);
  const effortChosen = readBooleanField(settings, "effortChosen") === true;
  const rawEffort = readStringField(settings, "effort") ?? "medium";
  const fastTier = readBooleanField(settings, "fastTier");
  const parts: string[] = [];
  if (resolved.fellBack && resolved.level !== undefined) {
    parts.push(
      `effort ${resolved.requested} → ${resolved.level}: ${profile.model} has no ${resolved.requested}, so its closest lower level is used`,
    );
  } else if (
    profile.levels.length === 0 &&
    (effortChosen || canonicalChatEffortMode(rawEffort) !== "medium")
  ) {
    parts.push(
      `${profile.model} ${NO_LEVELS}; your ${resolved.requested} counts again on a model that has them`,
    );
  }
  if (fastTier === true && profile.fast === undefined) {
    parts.push(`${profile.model} has no fast tier here, so it runs at standard speed`);
  }
  const defaultTier = chatEffortStartNotice(settings, profile);
  if (defaultTier !== undefined) parts.push(regExpReplace(defaultTier, /\.$/, ""));
  // Fast has another price on every service, so it never goes along to the next model without a word.
  const goesAlong =
    fastTier === true && profile.fast !== undefined
      ? `Fast stays on for ${profile.model}: ${ownField(FAST_IN_SHORT, profile.fast.kind) ?? "faster"}. /fast off goes back to Standard.`
      : undefined;
  if (parts.length === 0) return goesAlong;
  return `${parts.join(" · ")}. /effort shows what this model takes.${goesAlong === undefined ? "" : ` ${goesAlong}`}`;
}

/**
 * The notice at session start: only when the route bills a faster tier the operator never asked for, so the price is
 * never a surprise. Undefined otherwise, as on every built-in route.
 */
export function chatEffortStartNotice(
  settings: Pick<ChatEffortSettings, "fastTier">,
  profile: ChatModelEffortProfile,
): string | undefined {
  const fast = ownField(profile, "fast");
  const fastTier = readBooleanField(settings, "fastTier");
  if (
    fast === undefined ||
    typeof fast !== "object" ||
    fast === null ||
    readBooleanField(fast, "defaultOn") !== true ||
    fastTier !== undefined
  ) {
    return undefined;
  }
  const tier = fast as ChatFastTier;
  return `${tier.label} is on by default on this route (${tier.tradeoff}); /fast off uses the standard tier.`;
}

/** The GPT-3.5, GPT-4, Llama 3 and Llama 4 models by any provider's name for them: none of them reasons. Reasoning models made from a Llama do. */
const FAMILIES_WITHOUT_EFFORT =
  /^(?:chatgpt-4o|gpt-(?:3\.5|4(?:\.\d|o)?)|(?:meta-)?llama-?[34](?:[.-]\d)?)(?:$|[-:@](?!.*(?:nemotron|hermes|reason|think)))/;

/**
 * True for a model that is known to refuse an effort level: a Claude model on Anthropic's own API that takes a thinking
 * budget instead (4.5 and earlier), and the families above. A name that is not known here is not one of them.
 */
export function takesNoEffort(
  route: ChatEffortRoute,
  options?: ChatModelEffortProfileOptions,
): boolean {
  if (chatModelEffortProfile(route, options).levels.length > 0) return false;
  const model = readStringField(route, "model") ?? "";
  return (
    (firstPartyRoute(route, "anthropic") && claudeVersion(routeLabel(route)) !== undefined) ||
    regExpTest(FAMILIES_WITHOUT_EFFORT, bareModel(model))
  );
}

/**
 * How long a chosen level lasts. A model has its own only while the chat is open: a chat opened later, also with
 * `--continue`, starts with the default again. A script reads the words of 1.9.0 on its stdout.
 */
export function effortKeptWords(personTypes: boolean): string {
  return personTypes ? "for this model, until you close this chat" : "remembered for this model";
}
