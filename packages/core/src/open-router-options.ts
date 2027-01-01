import type { JsonObject, JsonValue, ModelRequest } from "./types.js";
import { readRequestReasoning } from "./model-request-reasoning.js";
import { ownField } from "./own-fields.js";
import { OMEGA_PUBLISHED_DOCS_URL } from "./published-names.js";
import { deniedToolNameSet } from "./agent-tool-allowlist.js";

function object(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function strings(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || [...value].some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    throw new TypeError(`${path} must be a non-empty array of non-empty strings.`);
  }
  return [...value];
}

// ownField also accepts class/base-prototype fields; these options require direct ownership.
function option(source: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(source, key) ? ownField(source, key) : undefined;
}

function fields(source: Record<string, unknown>, allowed: readonly string[], path: string): void {
  if (Object.keys(source).some((field) => !allowed.includes(field))) throw new TypeError(`${path} contains an unsupported field.`);
}

/** The model id that selects OpenRouter's Auto Router. */
export const AUTO_ROUTER_MODEL = "openrouter/auto";

const SORT_BY = ["price", "throughput", "latency"] as const;
// https://openrouter.ai/docs/guides/routing/provider-selection: fp4 includes mxfp4/nvfp4, fp8 includes mxfp8.
const QUANTIZATIONS = ["int4", "int8", "fp4", "mxfp4", "nvfp4", "fp6", "fp8", "mxfp8", "fp16", "bf16", "fp32", "unknown"] as const;
const PERCENTILES = ["p50", "p75", "p90", "p99"] as const;

/** A positive number (OpenRouter applies it to p50) or an object of percentile cutoffs, all of which must be met. */
function preference(value: unknown, path: string): JsonValue {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${path} must be a positive finite number or an object of p50, p75, p90 and p99 cutoffs.`);
    return value;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path} must be a positive finite number or an object of p50, p75, p90 and p99 cutoffs.`);
  }
  const source = value as Record<string, unknown>, cutoffs: JsonObject = {};
  fields(source, PERCENTILES, path);
  for (const key of PERCENTILES) {
    const cutoff = option(source, key);
    if (cutoff === undefined) continue;
    if (typeof cutoff !== "number" || !Number.isFinite(cutoff) || cutoff <= 0) throw new TypeError(`${path}.${key} must be a positive finite number.`);
    cutoffs[key] = cutoff;
  }
  if (Object.keys(cutoffs).length === 0) throw new TypeError(`${path} must set at least one of p50, p75, p90 or p99.`);
  return cutoffs;
}

function plugins(value: unknown): JsonObject[] {
  const path = "openRouter.plugins";
  if (!Array.isArray(value)) throw new TypeError(`${path} must be an array.`);
  return Array.from(value, (entry) => {
    const source = object(entry, path), id = option(source, "id");
    if (id !== "context-compression" && id !== "file-parser" && id !== "response-healing") {
      throw new TypeError(`${path} contains an unsupported id.`);
    }
    fields(source, ["id", "enabled", ...(id === "file-parser" ? ["pdf"] : id === "context-compression" ? ["engine"] : [])], path);
    const result: JsonObject = { id }, enabled = option(source, "enabled");
    if (enabled !== undefined) {
      if (typeof enabled !== "boolean") throw new TypeError(`${path}.enabled must be a boolean.`);
      result.enabled = enabled;
    }
    const engine = option(source, "engine"), pdf = option(source, "pdf");
    if (id === "context-compression" && engine !== undefined) {
      if (engine !== "middle-out") throw new TypeError(`${path}.engine must be middle-out.`);
      result.engine = engine;
    }
    if (id === "file-parser" && pdf !== undefined) {
      const config = object(pdf, `${path}.pdf`), engine = option(config, "engine");
      fields(config, ["engine"], `${path}.pdf`);
      if (engine !== undefined && engine !== "cloudflare-ai" && engine !== "mistral-ocr" && engine !== "native") {
        throw new TypeError(`${path}.pdf.engine is unsupported.`);
      }
      result.pdf = engine === undefined ? {} : { engine };
    }
    return result;
  });
}

/** OpenRouter's own API host: the only base URL that gets OpenRouter-only fields and headers. */
function isOpenRouterHost(baseUrl: string): boolean {
  return baseUrl.replace(/\/$/, "") === "https://openrouter.ai/api/v1";
}

/** The app OpenRouter credits by default (`HTTP-Referer`, `X-OpenRouter-Title`, `X-Title`, `X-OpenRouter-Categories`). */
export const OPENROUTER_APP_ATTRIBUTION_DEFAULTS: { readonly url: string; readonly title: string; readonly categories: string } = Object.freeze({ url: `${OMEGA_PUBLISHED_DOCS_URL}docs/omega`, title: "Omega", categories: "cli-agent,programming-app" });

/** The environment switch that turns the default app attribution headers off: `off`, `0` or `false`. */
export const OPENROUTER_APP_ATTRIBUTION_ENV = "OMEGA_OPENROUTER_APP_ATTRIBUTION";

/** True when `env` turns the default OpenRouter app attribution headers off. */
export function openRouterAppAttributionEnvOff(env: Record<string, string | undefined>): boolean {
  const value = Object.hasOwn(env, OPENROUTER_APP_ATTRIBUTION_ENV) ? env[OPENROUTER_APP_ATTRIBUTION_ENV] : undefined;
  return isAttributionOffValue(value) || isAttributionOffValue(Object.hasOwn(env, OPENROUTER_ATTRIBUTION_ENV) ? env[OPENROUTER_ATTRIBUTION_ENV] : undefined);
}

/**
 * OpenRouter's app attribution headers for openrouter.ai (and *.openrouter.ai), and none for any other host. They carry
 * only the configured app url, title and categories, so OpenRouter credits the app in its rankings and dashboard.
 * `appAttribution: false`, or `OMEGA_OPENROUTER_ATTRIBUTION=0` / `OMEGA_OPENROUTER_APP_ATTRIBUTION=off` when absent,
 * sends none. An object replaces the defaults field by field: `url` is an http(s) URL without userinfo of at most 512
 * printable ASCII characters, `title` at most 128 printable ASCII characters. A bad value throws a TypeError naming the
 * field and not the value.
 */
export function openRouterAppHeaders(baseUrl: string, input: unknown, env: Record<string, string | undefined>): Record<string, string> {
  if (!isOpenRouterAttributionHost(baseUrl)) return {};
  const routing: Record<string, unknown> = input === undefined ? {} : object(input, "openRouter");
  const setting = option(routing, "appAttribution");
  if (setting === false) return {};
  if (setting === undefined && openRouterAppAttributionEnvOff(env)) return {};
  const path = "openRouter.appAttribution";
  if (setting !== undefined && (setting === null || typeof setting !== "object" || Array.isArray(setting))) {
    throw new TypeError(`${path} must be false or an object with url and title.`);
  }
  const source = (setting ?? {}) as Record<string, unknown>;
  fields(source, ["url", "title"], path);
  const url = option(source, "url"), title = option(source, "title");
  if (url !== undefined && !appUrl(url)) throw new TypeError(`${path}.url must be an http or https URL without a username or password, of at most 512 printable ASCII characters.`);
  if (title !== undefined && (typeof title !== "string" || title.trim().length === 0 || title.length > 128 || !/^[\x20-\x7E]+$/.test(title))) {
    throw new TypeError(`${path}.title must be a non-empty string of at most 128 printable ASCII characters.`);
  }
  return buildOpenRouterAppHeaders(
    url as string | undefined, title as string | undefined,
    env
  );
}

function appUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 512 || !/^[\x21-\x7E]+$/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

/**
 * The OpenRouter root fields with `provider.require_parameters` set to `true` when `needed` and the caller set none. A request
 * with a response schema or client tools asks OpenRouter to route only to providers that support every parameter, so a
 * provider that would drop the schema or the tool list is not chosen. An explicit `requireParameters` (true or false) stays.
 */
export function withAutoRequireParameters(fields: JsonObject, needed: boolean): JsonObject {
  if (!needed) return fields;
  const provider = fields.provider;
  if (provider !== undefined && (typeof provider !== "object" || provider === null || Array.isArray(provider))) return fields;
  if (provider !== undefined && Object.hasOwn(provider, "require_parameters")) return fields;
  return { ...fields, provider: { ...(provider ?? {}), require_parameters: true } };
}

/** OpenRouter-only root fields; validate on every request, including after caller mutation. */
export function openRouterBody(baseUrl: string, input: unknown, request?: ModelRequest): JsonObject {
  if (!isOpenRouterHost(baseUrl)) return {};
  const routing: Record<string, unknown> = input === undefined ? {} : object(input, "openRouter");
  const body: JsonObject = {};
  const sendPluginFieldsOption = option(routing, "sendPluginFields");
  if (sendPluginFieldsOption !== undefined && typeof sendPluginFieldsOption !== "boolean") {
    throw new TypeError("openRouter.sendPluginFields must be a boolean.");
  }
  const sendPluginFields = sendPluginFieldsOption !== false;
  const pluginOptions = option(routing, "plugins");
  if (sendPluginFields && pluginOptions !== undefined) body.plugins = plugins(pluginOptions);
  // https://openrouter.ai/docs/guides/routing/routers/auto-router: model openrouter/auto reads allowed_models
  // from the plugin whose id is auto-router; the allowed list is a hard restriction on the router's choice.
  const autoRouter = option(routing, "autoRouter");
  if (autoRouter !== undefined) {
    const source = object(autoRouter, "openRouter.autoRouter"), allowed = option(source, "allowedModels");
    fields(source, ["allowedModels"], "openRouter.autoRouter");
    const plugin: JsonObject = { id: "auto-router" };
    if (allowed !== undefined) plugin.allowed_models = strings(allowed, "openRouter.autoRouter.allowedModels");
    body.model = AUTO_ROUTER_MODEL;
    if (sendPluginFields) body.plugins = [...(Array.isArray(body.plugins) ? body.plugins : []), plugin];
  }
  // An agent that denies `web_search` turns off OpenRouter's search: the `openRouter.webSearch` tool is left out, and the
  // `web` plugin is disabled for the request, which takes precedence over an account default
  // (https://openrouter.ai/docs/guides/features/plugins#disabling-a-default-plugin). Only this internal entry carries id `web`.
  const searchDenied = request !== undefined && deniedToolNameSet(request.agent).has("web_search");
  if (sendPluginFields && searchDenied) body.plugins = [...(Array.isArray(body.plugins) ? body.plugins : []), { id: "web", enabled: false }];
  const prediction = option(routing, "prediction");
  if (prediction !== undefined) {
    const source = object(prediction, "openRouter.prediction"), type = option(source, "type"), content = option(source, "content");
    fields(source, ["type", "content"], "openRouter.prediction");
    if (type !== "content" || typeof content !== "string") throw new TypeError("openRouter.prediction requires type content and string content.");
    body.prediction = { type, content };
  }
  // https://openrouter.ai/docs/guides/features/presets: the field takes @preset/<slug> and ignores a bare slug.
  // The slug is URL-safe, read here as RFC 3986 unreserved characters.
  const preset = option(routing, "preset");
  if (sendPluginFields && preset !== undefined) {
    const slug = typeof preset === "string" && preset.startsWith("@preset/") ? preset.slice("@preset/".length) : preset;
    if (typeof slug !== "string" || !/^[A-Za-z0-9._~-]+$/.test(slug) || slug === "." || slug === "..") {
      throw new TypeError("openRouter.preset must be a preset slug, or @preset/<slug>, of letters, digits, '-', '_', '.' or '~'.");
    }
    body.preset = `@preset/${slug}`;
  }
  for (const [field, wire, allowed] of [
    ["serviceTier", "service_tier", ["auto", "default", "flex", "priority", "scale"]],
    ["verbosity", "verbosity", ["low", "medium", "high", "xhigh", "max"]]
  ] as const) {
    const value = option(routing, field);
    if (value === undefined) continue;
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new TypeError(`openRouter.${field} is unsupported.`);
    body[wire] = value;
  }
  const imageOutput = option(routing, "imageOutput");
  if (imageOutput !== undefined) {
    const source = object(imageOutput, "openRouter.imageOutput");
    fields(source, ["modalities", "imageConfig"], "openRouter.imageOutput");
    const modalities = option(source, "modalities");
    if (modalities !== undefined) {
      if (!Array.isArray(modalities) || modalities.length === 0 || modalities.some((entry) => entry !== "image" && entry !== "text") || new Set(modalities).size !== modalities.length) {
        throw new TypeError('openRouter.imageOutput.modalities must be a non-empty list of "image" and "text", each at most once.');
      }
    }
    body.modalities = modalities === undefined ? ["image", "text"] : [...(modalities as string[])];
    const config = option(source, "imageConfig");
    if (config !== undefined) {
      const imageConfig = object(config, "openRouter.imageOutput.imageConfig"), wire: JsonObject = {};
      fields(imageConfig, ["aspectRatio", "imageSize"], "openRouter.imageOutput.imageConfig");
      const aspectRatio = option(imageConfig, "aspectRatio"), imageSize = option(imageConfig, "imageSize");
      if (aspectRatio !== undefined) {
        if (typeof aspectRatio !== "string" || !/^[1-9][0-9]?:[1-9][0-9]?$/.test(aspectRatio)) throw new TypeError("openRouter.imageOutput.imageConfig.aspectRatio must be a ratio such as 16:9.");
        wire.aspect_ratio = aspectRatio;
      }
      if (imageSize !== undefined) {
        if (typeof imageSize !== "string" || !/^[0-9A-Za-z]{1,8}$/.test(imageSize)) throw new TypeError("openRouter.imageOutput.imageConfig.imageSize must be a short size name such as 1K, 2K or 4K.");
        wire.image_size = imageSize;
      }
      if (Object.keys(wire).length > 0) body.image_config = wire;
    }
  }
  const webSearch = option(routing, "webSearch");
  if (webSearch !== undefined) {
    const source = object(webSearch, "openRouter.webSearch"), parameters: JsonObject = {};
    fields(source, ["engine", "searchContextSize"], "openRouter.webSearch");
    for (const [field, wire, allowed] of [
      ["engine", "engine", ["auto", "native", "exa", "firecrawl", "parallel", "perplexity"]],
      ["searchContextSize", "search_context_size", ["low", "medium", "high"]]
    ] as const) {
      const value = option(source, field);
      if (value === undefined) continue;
      if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new TypeError(`openRouter.webSearch.${field} is unsupported.`);
      parameters[wire] = value;
    }
    if (!searchDenied) body.tools = [{ type: "openrouter:web_search", parameters }];
  }
  // Per-request attribution: only explicitly supplied values, never derived from prompts or run metadata.
  const attribution = request === undefined ? undefined : ownField(request, "openRouterAttribution");
  if (attribution !== undefined) {
    const source = object(attribution, "openRouterAttribution");
    for (const [field, wire, max] of [["user", "user", 128], ["sessionId", "session_id", 256]] as const) {
      const value = ownField(source, field);
      if (value === undefined) continue;
      if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
        throw new TypeError(`openRouterAttribution.${field} must be a non-empty string of at most ${max} characters.`);
      }
      body[wire] = value;
    }
  }
  const reasoning: JsonObject = {};
  // Own fields only: values inherited from Object.prototype never reach the wire.
  const reasoningOption = ownField(routing, "reasoning");
  if (reasoningOption !== undefined) {
    const source = object(reasoningOption, "openRouter.reasoning");
    const effort = ownField(source, "effort"), maxTokens = ownField(source, "maxTokens");
    if (effort !== undefined && maxTokens !== undefined) {
      throw new TypeError("openRouter.reasoning must specify only one of effort or maxTokens.");
    }
    for (const field of ["enabled", "exclude"] as const) {
      const value = ownField(source, field);
      if (value === undefined) continue;
      if (typeof value !== "boolean") throw new TypeError(`openRouter.reasoning.${field} must be a boolean.`);
      reasoning[field] = value;
    }
    if (effort !== undefined) {
      if (typeof effort !== "string" || !["minimal", "low", "medium", "high"].includes(effort)) {
        throw new TypeError("openRouter.reasoning.effort must be minimal, low, medium or high.");
      }
      reasoning.effort = effort;
    }
    if (maxTokens !== undefined) {
      if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
        throw new TypeError("openRouter.reasoning.maxTokens must be a positive safe integer.");
      }
      reasoning.max_tokens = maxTokens;
    }
  }
  const { reasoningEffort, thinkingBudget } = request === undefined
    ? { reasoningEffort: undefined, thinkingBudget: undefined } : readRequestReasoning(request);
  // Request effort/budget replaces BOTH provider sizing fields; request effort wins if both are set.
  // Empty effort or a zero budget suppresses reasoning, matching the portable request contract.
  if (reasoningEffort !== undefined || thinkingBudget !== undefined) {
    delete reasoning.effort;
    delete reasoning.max_tokens;
    if (reasoningEffort !== undefined) {
      if (reasoningEffort === "") reasoning.enabled = false;
      else reasoning.effort = reasoningEffort;
    } else if (thinkingBudget === 0) reasoning.enabled = false;
    else if (thinkingBudget !== undefined) reasoning.max_tokens = thinkingBudget;
  }
  if (reasoningOption !== undefined || Object.keys(reasoning).length > 0) body.reasoning = reasoning;
  if (routing.models !== undefined) body.models = strings(routing.models, "openRouter.models");
  if (routing.provider === undefined) return body;
  const source = object(routing.provider, "openRouter.provider");
  const provider: JsonObject = {};
  for (const field of ["order", "only", "ignore"] as const) {
    if (source[field] !== undefined) provider[field] = strings(source[field], `openRouter.provider.${field}`);
  }
  for (const [field, wire] of [["allowFallbacks", "allow_fallbacks"], ["requireParameters", "require_parameters"], ["zdr", "zdr"]] as const) {
    const value = source[field];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new TypeError(`openRouter.provider.${field} must be a boolean.`);
    provider[wire] = value;
  }
  const sort = source.sort;
  if (sort !== undefined) {
    if (sort !== null && typeof sort === "object" && !Array.isArray(sort)) {
      const config = sort as Record<string, unknown>, by = option(config, "by"), partition = option(config, "partition");
      fields(config, ["by", "partition"], "openRouter.provider.sort");
      if (typeof by !== "string" || !(SORT_BY as readonly string[]).includes(by)) {
        throw new TypeError(`openRouter.provider.sort.by must be ${SORT_BY.join(" or ")}.`);
      }
      if (partition === undefined) provider.sort = { by };
      else if (partition === "model" || partition === "none") provider.sort = { by, partition };
      else throw new TypeError("openRouter.provider.sort.partition must be model or none.");
    } else {
      if (typeof sort !== "string" || !(SORT_BY as readonly string[]).includes(sort)) {
        throw new TypeError(`openRouter.provider.sort must be ${SORT_BY.join(" or ")}.`);
      }
      provider.sort = sort;
    }
  }
  const quantizationOption = option(source, "quantizations");
  if (quantizationOption !== undefined) {
    if (!Array.isArray(quantizationOption) || quantizationOption.length === 0
      || [...quantizationOption].some((entry) => typeof entry !== "string" || !(QUANTIZATIONS as readonly string[]).includes(entry))) {
      throw new TypeError(`openRouter.provider.quantizations must be a non-empty array of ${QUANTIZATIONS.join(", ")}.`);
    }
    provider.quantizations = [...quantizationOption] as string[];
  }
  for (const [field, wire] of [["preferredMinThroughput", "preferred_min_throughput"], ["preferredMaxLatency", "preferred_max_latency"]] as const) {
    const value = option(source, field);
    if (value !== undefined) provider[wire] = preference(value, `openRouter.provider.${field}`);
  }
  const enforceDistillableText = option(source, "enforceDistillableText");
  if (enforceDistillableText !== undefined) {
    if (typeof enforceDistillableText !== "boolean") throw new TypeError("openRouter.provider.enforceDistillableText must be a boolean.");
    provider.enforce_distillable_text = enforceDistillableText;
  }
  for (const [field, wire, allowed] of [
    ["dataCollection", "data_collection", ["allow", "deny"]]
  ] as const) {
    const value = source[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
      throw new TypeError(`openRouter.provider.${field} must be ${allowed.join(" or ")}.`);
    }
    provider[wire] = value;
  }
  if (source.maxPrice !== undefined) {
    const prices = object(source.maxPrice, "openRouter.provider.maxPrice");
    const maxPrice: JsonObject = {};
    for (const field of ["prompt", "completion", "request", "image"] as const) {
      const value = prices[field];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new TypeError(`openRouter.provider.maxPrice.${field} must be a finite non-negative number.`);
      }
      maxPrice[field] = value;
    }
    provider.max_price = maxPrice;
  }
  body.provider = provider;
  return body;
}

// Kept last so the lines above keep the numbers the docs cite.
/** Short opt-out switch for OpenRouter app attribution headers: `0`, `false` or `off`. */
export const OPENROUTER_ATTRIBUTION_ENV = "OMEGA_OPENROUTER_ATTRIBUTION";
/** Environment override for OpenRouter `HTTP-Referer`. */
export const OPENROUTER_REFERER_ENV = "OMEGA_OPENROUTER_REFERER";
/** Environment override for OpenRouter `X-OpenRouter-Title` and `X-Title`. */
export const OPENROUTER_TITLE_ENV = "OMEGA_OPENROUTER_TITLE";
/** Environment override for OpenRouter `X-OpenRouter-Categories`. */
export const OPENROUTER_CATEGORIES_ENV = "OMEGA_OPENROUTER_CATEGORIES";

function isAttributionOffValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "off" || normalized === "0" || normalized === "false";
}

function isValidDnsLabel(label: string): boolean {
  if (label.length === 0) return false;
  for (let i = 0; i < label.length; i += 1) {
    const code = label.charCodeAt(i);
    const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlphaNum) continue;
    if (code === 45 && i > 0 && i < label.length - 1) continue;
    return false;
  }
  return true;
}

/** True when `baseUrl` targets `openrouter.ai` or `*.openrouter.ai` (case-insensitive, trailing-dot normalized). */
export function isOpenRouterAttributionHost(baseUrl: string): boolean {
  if (typeof baseUrl !== "string") return false;
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  let host = parsed.hostname.toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "openrouter.ai") return true;
  if (!host.endsWith(".openrouter.ai")) return false;
  const prefix = host.slice(0, -".openrouter.ai".length);
  return prefix.length > 0 && prefix.split(".").every(isValidDnsLabel);
}

function validOpenRouterHeaderText(value: string, maxLength: number): boolean {
  if (value.length === 0 || value.length > maxLength) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function readOpenRouterHeaderEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  if (!Object.hasOwn(env, name)) return undefined;
  const raw = env[name];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildOpenRouterAppHeaders(
  url: string | undefined,
  title: string | undefined,
  env: Record<string, string | undefined>
): Record<string, string> {
  const envReferer = readOpenRouterHeaderEnv(env, OPENROUTER_REFERER_ENV);
  const envTitle = readOpenRouterHeaderEnv(env, OPENROUTER_TITLE_ENV);
  const envCategories = readOpenRouterHeaderEnv(env, OPENROUTER_CATEGORIES_ENV);
  const referer =
    url ?? (envReferer !== undefined && appUrl(envReferer) ? envReferer : OPENROUTER_APP_ATTRIBUTION_DEFAULTS.url);
  const resolvedTitle =
    title ?? (envTitle !== undefined && validOpenRouterHeaderText(envTitle, 128) ? envTitle : OPENROUTER_APP_ATTRIBUTION_DEFAULTS.title);
  const categories =
    envCategories !== undefined && validOpenRouterHeaderText(envCategories, 256)
      ? envCategories
      : OPENROUTER_APP_ATTRIBUTION_DEFAULTS.categories;
  return {
    "HTTP-Referer": referer,
    "X-OpenRouter-Title": resolvedTitle,
    "X-Title": resolvedTitle,
    "X-OpenRouter-Categories": categories
  };
}
