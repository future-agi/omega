// ONE KEY: one Future AGI gateway key for the models the gateway
// lists for it, with every part of that contract Studio relies on in this one module, so each swap is one edit here.
// The key is a Gateway API key from the Future AGI console (sk-agentcc-..., in AGENTCC_API_KEY); the Future AGI
// platform key (32 hex) is no model key and is refused before any call. Calls go to AGENTCC_BASE_URL when it is set,
// else to the hosted gateway; https always, plain http only to a loopback address the user set explicitly. A model is
// ready through the key only when the gateway's GET <base>/models listed its exact catalogue id: until Core's mapping
// lands, that is a futureagi:<catalogue-id> spec, sent verbatim, and no id is ever built from a vendor:model spec.
// Gateway refusals are worded by (HTTP status, error.code), never error.type, gateway prose or the key,
// and never retried here. The route is on (CORE_ONE_KEY_ROUTE_AVAILABLE); oneKeyRoute: false switches it off for a test.

import { ChatCompletionsCompatibleProvider, ModelProviderHttpError, ONE_KEY_REFUSAL_CODES as CORE_ONE_KEY_REFUSAL_CODES, createProviderFromModel, describeModelRoute, type Modality, type ModelProvider } from "@omega/core";
import { studioProvider, studioProviderOfModel, type StudioProviderDefinition } from "./providers.js";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Whether Studio routes a model through the one key (Core's route has landed): on. Studio's one-key readiness, provider
 * list and calls use it for everyone. `oneKeyRoute: false` in an option switches it off for a test; with it off, no setup
 * line, readiness, provider list or call changes for anyone.
 */
export const CORE_ONE_KEY_ROUTE_AVAILABLE: boolean = true;

/**
 * Core must not auto-route Studio-created providers while Studio shows the gateway route as off. With the route on the
 * option is omitted, so Core keeps its normal vendor-key precedence rather than forcing the gateway on.
 */
export function studioCoreOneKeyOption(): { readonly oneKey?: false } {
  return CORE_ONE_KEY_ROUTE_AVAILABLE ? {} : { oneKey: false };
}

// mirror of Core one-key names; replaced by Core imports when Core round 2 lands

/** The variable the one key is read from, and set as when one is given for the session. Core: ONE_KEY_ENV. */
export const ONE_KEY_ENV = "AGENTCC_API_KEY";

/** The variable that sets the gateway's base URL (it ends in /v1). Core: ONE_KEY_GATEWAY_URL_ENV. */
export const ONE_KEY_GATEWAY_URL_ENV = "AGENTCC_BASE_URL";

/** The hosted gateway, used when AGENTCC_BASE_URL is not set. Core: DEFAULT_ONE_KEY_GATEWAY_URL. */
export const DEFAULT_ONE_KEY_GATEWAY_URL = "https://gateway.futureagi.com/v1";

/** The gateway's credit (402) and budget (429) refusal codes. Core: ONE_KEY_GATEWAY_ERROR_CODES. */
export const ONE_KEY_GATEWAY_ERROR_CODES = Object.freeze(["managed_credits_exhausted", "managed_credits_insufficient", "budget_exceeded", "org_budget_exceeded"] as const);

// Exact mirror of Core r6b at 3e10946d87a2e429a9b6bfab34a7362e37a90c18.
// The r6 JSON and parity tests bind every exported field; failover policy is derived in Core, not an invented row field.

export const ONE_KEY_ERROR_CODES = Object.freeze([
  "ONE_KEY_NOT_A_GATEWAY_KEY",
  "ONE_KEY_INVALID",
  "ONE_KEY_SCOPE_DENIED",
  "ONE_KEY_MODEL_NOT_IN_CATALOGUE",
  "ONE_KEY_CATALOGUE_UNAVAILABLE",
  "ONE_KEY_GATEWAY_REFUSED"
] as const);

export const ONE_KEY_MESSAGES = Object.freeze({
  ONE_KEY_NOT_A_GATEWAY_KEY: "AGENTCC_API_KEY is set but is not a gateway key. Gateway keys start with sk-agentcc- and are created on Gateway > API Keys.",
  ONE_KEY_INVALID: "The gateway did not accept this key. Check it on Gateway > API Keys.",
  ONE_KEY_SCOPE_DENIED: "This is an EE agent key; use a Gateway API key.",
  ONE_KEY_MODEL_NOT_IN_CATALOGUE: "This model is not in the gateway catalogue for this key. Use futureagi:<catalogue-id> with an id listed by GET /v1/models.",
  ONE_KEY_CATALOGUE_UNAVAILABLE: "The gateway model catalogue could not be read.",
  ONE_KEY_GATEWAY_REFUSED: "The gateway refused this request."
} as const);

export const ONE_KEY_REFUSAL_CODES = deepFrozen({
  "invalid_api_key": {
    "status": 401,
    "retry": "no-retry"
  },
  "key_scope_denied": {
    "status": 403,
    "retry": "no-retry"
  },
  "permission_denied": {
    "status": 403,
    "retry": "no-retry"
  },
  "future_agi_credits_off": {
    "status": 403,
    "retry": "no-retry"
  },
  "managed_credits_exhausted": {
    "status": 402,
    "retry": "no-retry"
  },
  "managed_credits_insufficient": {
    "status": 402,
    "retry": "conditional-in-flight"
  },
  "agent_budget_exhausted": {
    "status": 402,
    "retry": "no-retry"
  },
  "budget_exceeded": {
    "status": 429,
    "retry": "no-retry"
  },
  "org_budget_exceeded": {
    "status": 429,
    "retry": "no-retry"
  },
  "managed_spend_velocity": {
    "status": 429,
    "retry": "retry-after"
  },
  "rate_limit_exceeded": {
    "status": 429,
    "retry": "backoff"
  },
  "managed_billing_unavailable": {
    "status": 503,
    "retry": "retryable-fails-closed"
  },
  "agent_call_cap_exceeded": {
    "status": 402,
    "retry": "no-retry"
  },
  "call_cap_unenforceable": {
    "status": 402,
    "retry": "no-retry"
  },
  "agent_run_stopped": {
    "status": 402,
    "retry": "no-retry"
  },
  "budget_state_unavailable": {
    "status": 503,
    "retry": "backoff"
  },
  "managed_spend_paused": {
    "status": 402,
    "retry": "no-retry"
  },
  "payment_required": {
    "status": 402,
    "retry": "no-retry"
  },
  "budget_throttled": {
    "status": 429,
    "retry": "retry-after"
  },
  "key_list_not_loaded": {
    "status": 503,
    "retry": "backoff"
  },
  "model_not_permitted": {
    "status": 403,
    "retry": "no-retry"
  },
  "managed_router_unbounded": {
    "status": 403,
    "retry": "no-retry"
  },
  "unsupported_field_for_managed": {
    "status": 400,
    "retry": "no-retry"
  },
  "unsupported_routing_field": {
    "status": 400,
    "retry": "no-retry"
  },
  "agent_key_budget_exhausted": {
    "status": 402,
    "retry": "no-retry"
  },
  "token_rate_limit_exceeded": {
    "status": 429,
    "retry": "backoff"
  },
  "usage_paused": {
    "status": 429,
    "retry": "no-retry"
  },
  "quota_exceeded": {
    "status": 429,
    "retry": "no-retry"
  },
  "usage_unavailable": {
    "status": 400,
    "retry": "no-retry"
  },
  "provider_busy": {
    "status": 503,
    "retry": "retry-after"
  },
  "idempotency_in_progress": {
    "status": 409,
    "retry": "retry-after"
  },
  "idempotency_key_reused": {
    "status": 422,
    "retry": "no-retry"
  },
  "managed_models_disabled": {
    "status": 404,
    "retry": "no-retry"
  },
  "deferred_run_unavailable": {
    "status": 400,
    "retry": "no-retry"
  },
  "model_not_found": {
    "status": 404,
    "retry": "no-retry"
  },
  "gateway_timeout": {
    "status": 504,
    "retry": "backoff"
  },
  "model_expired": {
    "status": 410,
    "retry": "no-retry"
  },
  "no_provider_matches": {
    "status": 404,
    "retry": "no-retry"
  },
  "provider_preference_unavailable": {
    "status": 400,
    "retry": "no-retry"
  },
  "model_ambiguous": {
    "status": 400,
    "retry": "no-retry"
  },
  "no_auto_candidate": {
    "status": 400,
    "retry": "no-retry"
  },
  "omega_default_unroutable": {
    "status": 400,
    "retry": "no-retry"
  },
  "route_hint_unsupported": {
    "status": 400,
    "retry": "no-retry"
  },
  "routing_field_not_yet_supported": {
    "status": 400,
    "retry": "no-retry"
  },
  "invalid_provider_preference": {
    "status": 400,
    "retry": "no-retry"
  },
  "invalid_routing_field": {
    "status": 400,
    "retry": "no-retry"
  },
  "extra_body_conflict": {
    "status": 400,
    "retry": "no-retry"
  },
  "invalid_extra_body": {
    "status": 400,
    "retry": "no-retry"
  },
  "provider_not_found": {
    "status": 404,
    "retry": "no-retry"
  }
} as const);

/** Historical r4 additions retained for the sealed fixture/parity tests.
 * Route B supplies these tuples in Core; live admission below uses Core, not this compatibility snapshot.
 */
export const STUDIO_GATEWAY_R4_CODES = deepFrozen({
  managed_model_unpriced: { status: 403, retry: "no-retry" },
  managed_model_ambiguous: { status: 400, retry: "no-retry" },
  managed_resource_unsupported: { status: 400, retry: "no-retry" }
} as const);

// The r6 mirror above is historical evidence, not the current retry policy. In Route B,
// gateway_timeout is terminal: Retry-After must not add a timed resend instruction.
const GATEWAY_REFUSAL_CODES = CORE_ONE_KEY_REFUSAL_CODES;

export const ONE_KEY_AUTH_REASONS = Object.freeze(["missing_api_key", "future_agi_api_key", "not_a_gateway_key", "unknown_api_key"] as const);

// Studio's own: the key's prefix, the provider Studio lists and checks it as, and its display copy.

/** What every gateway key starts with (Core's format check). */
export const ONE_KEY_PREFIX = "sk-agentcc-";

/** Studio's id for the one key's provider, and the model-spec prefix of a catalogue id (futureagi:<catalogue-id>). */
export const ONE_KEY_PROVIDER_ID = "futureagi";

/** The gateway route that lists the models a key may call. A key is checked with it; it spends nothing. */
export const ONE_KEY_MODELS_PATH = "/models";

const KEY_LABEL = "Future AGI key (sk-agentcc-...)";

/** The one key as Studio lists, checks and keeps it (while CORE_ONE_KEY_ROUTE_AVAILABLE). */
export const ONE_KEY_PROVIDER: StudioProviderDefinition = {
  id: ONE_KEY_PROVIDER_ID, name: "Future AGI", keyLabel: KEY_LABEL, credential: "api-key",
  prefixes: [ONE_KEY_PROVIDER_ID], variables: [ONE_KEY_ENV], sessionVariable: ONE_KEY_ENV,
  setupCommand: `export ${ONE_KEY_ENV}=<your ${KEY_LABEL}>`, setupValue: `<your ${KEY_LABEL}>`,
  // The URL is read from the environment each time a key is checked (oneKeyGatewayUrl), so AGENTCC_BASE_URL wins.
  check: { kind: "bearer", url: `${DEFAULT_ONE_KEY_GATEWAY_URL}${ONE_KEY_MODELS_PATH}` }
};

/** Fixed Studio copy, grouped by user-facing category. No response prose or links are rendered. */
export const ONE_KEY_SAYS = Object.freeze({
  // auth
  invalidKey: "The gateway did not accept this key. Check it on Gateway > API Keys.",
  // permission
  scopeDenied: "This key is not authorized for this operation. Use a key authorized for this operation or have an authorized administrator issue an appropriately scoped key.",
  notAvailable: "The gateway refused this model or resource for now. Choose a managed model with supported pricing, or use your own provider key. If an access or IP policy blocks it, ask an authorized administrator to review that policy.",
  creditsOff: "Turn on Future AGI credits or add your own provider key.",
  // out_of_credits
  credits: "Out of Future AGI credits. Add credit on Settings Billing; on a grant-only install ask its operator to grant credit; alternatively use your own provider key on Gateway Providers.",
  insufficient: "Not enough Future AGI credits for this request. Top up credits in the Future AGI console or try a smaller request.",
  prepaidCredits: "The managed API key prepaid balance is too low. Top up the managed API key prepaid balance.",
  // agent_budget
  agentBudget: "This agent's budget is used up. Raise the run budget or start a new run; a call-only budget may also be lowered by reducing max_tokens or choosing a cheaper model. Administrative ceilings need an authorized policy change.",
  callCap: "This request exceeds the agent's per-call cap. Lower max_tokens, choose a cheaper model or raise the cap.",
  unenforceableCap: "The gateway cannot enforce the spending cap for this request. Choose a priced model with an enforceable bound or correct the administrative identity/route/cap policy; do not bypass the cap.",
  runStopped: "This agent run has been stopped. Address the stop cause and start a new run.",
  agentKeyBudget: "The workspace agent-key budget is used up. An org administrator raises/repairs the workspace agent-key budget, or wait for its stated reset.",
  // budget_limit
  keyBudget: "A gateway budget has been reached. Ask an authorized administrator to raise the binding budget.",
  orgBudget: "Your organization's budget or daily cap has been reached. Ask an authorized administrator to raise the binding budget or daily cap.",
  spendCap: "A spending cap was reached. An organization Owner or Admin can raise it. Lower max_tokens for a request above a minute or hour cap; contact support for the new-organization daily cap.",
  spendPaused: "Managed spending is paused for your organization. An administrator raises the exhausted budget or resumes the anomaly-paused organization; own provider keys are an alternative.",
  usagePaused: "Usage is paused because a budget was reached. Adjust the exhausted budget or contact support; this is not transient rate limiting.",
  quotaExceeded: "Your request quota is used up. Upgrade the plan or obtain additional request quota; do not blindly retry.",
  // rate_limit
  rateLimited: "The Future AGI gateway is limiting calls on this key; try again shortly.",
  budgetThrottled: "The gateway is throttling this budget. Try again later. Wait for the throttle slot window or ask an administrator to adjust it.",
  tokenRateLimited: "The token-rate limit has been reached. Try again later. Wait for the token-rate window or adjust the authorized token-rate limit.",
  // billing_unavailable
  billing: "Future AGI billing is temporarily unavailable; retry shortly.",
  budgetState: "The gateway cannot read the budget state right now. Try again later if this is temporary. Retry transient state failures with bounded backoff; an administrator must correct missing activation/stale policy or persistent unavailable durable state.",
  // generic
  keyList: "The gateway has not loaded its key list yet. Try again later. Wait for the first control-plane key list; an operator repairs persistent synchronization failure.",
  providerBusy: "The provider has no free slot for this request. Try again later. Wait for a provider slot, then retry after Retry-After.",
  inProgress: "This request is still in progress. Retry the same request and idempotency key after Retry-After.",
  gatewayTimeout: "The gateway timed out. Check whether the request was applied before sending it again. Only if it is safe to resend, try again later with an appropriate deadline.",
  // permission
  modelNotPermitted: "This model is not permitted for this request. Choose an allowed model with supported pricing or ask an authorized administrator to adjust the binding policy.",
  routerUnbounded: "The gateway cannot bound the cost of this managed router. Use a bounded priced managed model or your own provider key for the vendor router.",
  // generic
  unsupportedManagedField: "This request includes a field the managed route does not support. Remove/change the unsupported field or use your own provider key for the dimension.",
  unsupportedRoutingField: "This endpoint does not support a routing field in the request. Remove the unsupported routing field or select a supported endpoint/own-provider-key route.",
  usageUnavailable: "The gateway cannot observe usage for this background request. Send without background so the gateway can observe and bill usage.",
  idempotencyReused: "This idempotency key was already used for a different request. Use a new idempotency key for a genuinely different request body.",
  modelsDisabled: "Managed models are disabled. An operator configures managed providers before this admin operation is available.",
  deferredUnavailable: "Deferred execution is unavailable for this organization-key request. Send the organization-key request synchronously.",
  modelNotFound: "The gateway could not find a model this key can call. Use GET /v1/models and choose a model this key can call.",
  modelExpired: "This model has expired or shut down. Choose an active replacement model; an expired or shut-down model is not restored by retrying.",
  noProviderMatches: "No eligible provider matches the request filters. Adjust the request provider filters/order/allow_fallbacks to include an eligible endpoint; do not bypass organization policy.",
  preferenceUnavailable: "This model cannot use the requested provider preference. Remove/change the unsupported provider preference, or choose a model whose endpoint information supports it.",
  modelAmbiguous: "This model name matches more than one catalogue entry. Choose a complete catalogue model ID from GET /v1/models instead of an ambiguous bare name.",
  noAutoCandidate: "No eligible model matches the auto-routing constraints. Choose an eligible explicit model or correct the auto candidate/capability/price constraints; if there are no usable routes, enable credits or add an own-provider route through authorized controls.",
  defaultUnroutable: "The default model has no usable route. Enable managed models through the authorized credits control or add an own provider; alternatively configure a routable default model.",
  routeHint: "This route hint is not supported. For model auto, use route-hint cost, balanced or quality, or omit the hint; latency ranking is unsupported.",
  routingNotSupported: "A routing field in this request is not implemented yet. Remove the unimplemented field or use a routing field the gateway supports.",
  invalidPreference: "A provider preference has an invalid type or value. Correct or remove the field named by error.param; use a supported provider preference with its documented type and allowed values.",
  invalidRouting: "A routing field has an invalid shape or conflicts with another field. Correct or remove the field named by error.param. Do not send models and fallbacks together; obey the model-list and fallback-list limits and required shapes.",
  extraBodyConflict: "An extra_body field conflicts with the top-level request. Remove the conflicting duplicate or make it agree with the top-level field. Send pre-read model, messages, streaming, user, metadata and session fields at the top level.",
  invalidExtraBody: "The extra_body value is not a supported request object. Send extra_body as a non-nested JSON object whose fields have the request types the gateway expects, or remove it.",
  providerNotFound: "The locked provider was not found or is unavailable to this request. Correct or remove the provider lock, or ask an authorized operator to configure the intended provider; do not bypass provider access policy.",
  // Gateway r4 additions; fixed copy survives the later Core tuple migration unchanged.
  managedUnpriced: "This model has no Future AGI credit price yet. Choose a priced model or use your own provider key.",
  managedAmbiguous: "This model name is offered by several providers. Choose a provider-prefixed model ID; Studio will not choose a provider or switch the payer.",
  managedUnsupported: "This request uses a field or resource Future AGI credits do not support. Change it or use your own provider route.",
  // Conditional advice and local setup (not extra gateway codes).
  inFlight: "Future AGI credits are briefly held by calls in flight; try again in a moment.",
  spendWindow: "The spending window is full.",
  scopeWhere: "Create one in the Future AGI console under Gateway > API Keys.",
  badUrl: `${ONE_KEY_GATEWAY_URL_ENV} is not a gateway URL Studio sends a key to: it must be https (or http on this machine's loopback), with no user, query or fragment.`,
  noKey: `Set ${ONE_KEY_ENV} to your ${KEY_LABEL} to call a ${ONE_KEY_PROVIDER_ID}: model.`
} as const);

/** What the one key's variable holds, trimmed, whatever its shape; undefined when it is unset or blank. */
export function oneKeySetValue(env: Env): string | undefined {
  const value = env[ONE_KEY_ENV]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** What redactors must know of the one key's variable: nothing, or its value (any shape: a misplaced key is a secret too). */
export function oneKeySecretValues(env: Env): string[] {
  const value = oneKeySetValue(env);
  return value === undefined ? [] : [value];
}

/** Whether `value` has a gateway key's shape: sk-agentcc- and something after it. A platform key never does. */
export function isOneKeyShape(value: string): boolean {
  return value.startsWith(ONE_KEY_PREFIX) && value.length > ONE_KEY_PREFIX.length;
}

/** Where one-key calls go: the base URL (no trailing slash) and the host a person is told about. */
export interface OneKeyGatewayUrl {
  readonly baseUrl: string;
  readonly where: string;
}

/**
 * The gateway calls go to in `env`: AGENTCC_BASE_URL when set, else the hosted default. Undefined for a URL Studio
 * sends no key to: not https (plain http only to a loopback address set explicitly), or with a user, query or fragment.
 */
export function oneKeyGatewayUrl(env: Env): OneKeyGatewayUrl | undefined {
  const given = env[ONE_KEY_GATEWAY_URL_ENV]?.trim() ?? "";
  const text = given === "" ? DEFAULT_ONE_KEY_GATEWAY_URL : given;
  if (text.includes("?") || text.includes("#")) return undefined;
  let parsed: URL;
  try { parsed = new URL(text); } catch { return undefined; }
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  const loopback = given !== "" && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !loopback) return undefined;
  let pathname = parsed.pathname;
  while (pathname.endsWith("/")) pathname = pathname.slice(0, -1);
  return { baseUrl: `${parsed.origin}${pathname}`, where: parsed.host };
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => part !== "" && [...part].every((digit) => digit >= "0" && digit <= "9"));
}

/** Core's resolver, mirrored: configured when the key has a gateway key's shape and goes to a URL Studio sends a key to. Never the key. */
export function resolveOneKeyGateway(env: Env): { readonly configured: boolean; readonly baseUrl: string | undefined } {
  const value = oneKeySetValue(env);
  const gateway = value !== undefined && isOneKeyShape(value) ? oneKeyGatewayUrl(env) : undefined;
  return gateway === undefined ? { configured: false, baseUrl: undefined } : { configured: true, baseUrl: gateway.baseUrl };
}

/**
 * The exact gateway catalogue id `model` names, or undefined. Only a futureagi:<catalogue-id> spec names one, as
 * written; a vendor:model spec never does here (no id is built from it), and azure: never routes through the one key.
 * The swap point for Core's mapping.
 */
export function oneKeyCatalogueId(model: string): string | undefined {
  const colon = model.indexOf(":");
  if (colon <= 0 || model.slice(0, colon).toLowerCase() !== ONE_KEY_PROVIDER_ID) return undefined;
  const id = model.slice(colon + 1);
  return id === "" || id.trim() !== id ? undefined : id;
}

/** Router ids are never concrete catalogue models, even if a gateway lists them. */
function isRouterId(id: string): boolean { return id === "auto" || id.endsWith("/auto"); }

/**
 * The catalogue ids a GET <base>/models answer lists, first seen first, without the gateway's own routers (auto, any
 * <vendor>/auto, and entries the gateway owns); undefined when the answer is not {object: "list", data: [...]}.
 */
export function oneKeyCatalogueOf(body: unknown): string[] | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const answer = body as { readonly object?: unknown; readonly data?: unknown };
  if (answer.object !== "list" || !Array.isArray(answer.data)) return undefined;
  const ids: string[] = [];
  for (const item of answer.data as readonly unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const listed = item as { readonly id?: unknown; readonly owned_by?: unknown };
    const id = listed.id;
    if (typeof id !== "string" || id === "" || ids.includes(id)) continue;
    if (isRouterId(id) || listed.owned_by === "agentcc") continue;
    ids.push(id);
  }
  return ids;
}

/** The provider Studio takes a key for under `id`: a vendor, or, while the route is on, the one key's. */
export function studioKeyProvider(id: string, oneKeyRoute: boolean): StudioProviderDefinition | undefined {
  return oneKeyRoute && id === ONE_KEY_PROVIDER_ID ? ONE_KEY_PROVIDER : studioProvider(id);
}

/** The provider a model id reaches: a vendor by its prefix, or, while the route is on, the one key's for a catalogue id. */
export function studioKeyProviderOfModel(model: string, oneKeyRoute: boolean): StudioProviderDefinition | undefined {
  return oneKeyRoute && oneKeyCatalogueId(model) !== undefined ? ONE_KEY_PROVIDER : studioProviderOfModel(model);
}

/** What Studio says about a gateway refusal, and whether a key check keeps the key (the gateway took it but will not spend). */
export interface OneKeyRefusal {
  readonly says: string;
  readonly kept: boolean;
}

type GatewayCode = keyof typeof GATEWAY_REFUSAL_CODES;

/** Exhaustive explicit copy for every admitted Core or Studio r4 row. Category comments bind the parity table. */
const SAYS_BY_CODE: Readonly<Record<GatewayCode, OneKeyRefusal>> = Object.freeze({
  // auth
  invalid_api_key: { says: ONE_KEY_SAYS.invalidKey, kept: false },
  // permission
  key_scope_denied: { says: ONE_KEY_SAYS.scopeDenied, kept: false },
  permission_denied: { says: ONE_KEY_SAYS.notAvailable, kept: false },
  future_agi_credits_off: { says: ONE_KEY_SAYS.creditsOff, kept: false },
  // out_of_credits
  managed_credits_exhausted: { says: ONE_KEY_SAYS.credits, kept: true },
  managed_credits_insufficient: { says: ONE_KEY_SAYS.insufficient, kept: true },
  payment_required: { says: ONE_KEY_SAYS.prepaidCredits, kept: true },
  // agent_budget
  agent_budget_exhausted: { says: ONE_KEY_SAYS.agentBudget, kept: true },
  agent_call_cap_exceeded: { says: ONE_KEY_SAYS.callCap, kept: true },
  call_cap_unenforceable: { says: ONE_KEY_SAYS.unenforceableCap, kept: true },
  agent_run_stopped: { says: ONE_KEY_SAYS.runStopped, kept: true },
  agent_key_budget_exhausted: { says: ONE_KEY_SAYS.agentKeyBudget, kept: true },
  // budget_limit
  budget_exceeded: { says: ONE_KEY_SAYS.keyBudget, kept: true },
  org_budget_exceeded: { says: ONE_KEY_SAYS.orgBudget, kept: true },
  managed_spend_velocity: { says: ONE_KEY_SAYS.spendCap, kept: true },
  managed_spend_paused: { says: ONE_KEY_SAYS.spendPaused, kept: true },
  usage_paused: { says: ONE_KEY_SAYS.usagePaused, kept: true },
  quota_exceeded: { says: ONE_KEY_SAYS.quotaExceeded, kept: true },
  // rate_limit
  rate_limit_exceeded: { says: ONE_KEY_SAYS.rateLimited, kept: true },
  budget_throttled: { says: ONE_KEY_SAYS.budgetThrottled, kept: true },
  token_rate_limit_exceeded: { says: ONE_KEY_SAYS.tokenRateLimited, kept: true },
  // billing_unavailable
  managed_billing_unavailable: { says: ONE_KEY_SAYS.billing, kept: true },
  budget_state_unavailable: { says: ONE_KEY_SAYS.budgetState, kept: true },
  // generic
  key_list_not_loaded: { says: ONE_KEY_SAYS.keyList, kept: true },
  provider_busy: { says: ONE_KEY_SAYS.providerBusy, kept: true },
  idempotency_in_progress: { says: ONE_KEY_SAYS.inProgress, kept: true },
  gateway_timeout: { says: ONE_KEY_SAYS.gatewayTimeout, kept: true },
  // permission
  model_not_permitted: { says: ONE_KEY_SAYS.modelNotPermitted, kept: false },
  managed_router_unbounded: { says: ONE_KEY_SAYS.routerUnbounded, kept: false },
  // generic
  unsupported_field_for_managed: { says: ONE_KEY_SAYS.unsupportedManagedField, kept: false },
  unsupported_routing_field: { says: ONE_KEY_SAYS.unsupportedRoutingField, kept: false },
  usage_unavailable: { says: ONE_KEY_SAYS.usageUnavailable, kept: false },
  idempotency_key_reused: { says: ONE_KEY_SAYS.idempotencyReused, kept: true },
  managed_models_disabled: { says: ONE_KEY_SAYS.modelsDisabled, kept: true },
  deferred_run_unavailable: { says: ONE_KEY_SAYS.deferredUnavailable, kept: false },
  model_not_found: { says: ONE_KEY_SAYS.modelNotFound, kept: true },
  model_expired: { says: ONE_KEY_SAYS.modelExpired, kept: true },
  no_provider_matches: { says: ONE_KEY_SAYS.noProviderMatches, kept: true },
  provider_preference_unavailable: { says: ONE_KEY_SAYS.preferenceUnavailable, kept: false },
  model_ambiguous: { says: ONE_KEY_SAYS.modelAmbiguous, kept: false },
  no_auto_candidate: { says: ONE_KEY_SAYS.noAutoCandidate, kept: false },
  omega_default_unroutable: { says: ONE_KEY_SAYS.defaultUnroutable, kept: false },
  route_hint_unsupported: { says: ONE_KEY_SAYS.routeHint, kept: false },
  routing_field_not_yet_supported: { says: ONE_KEY_SAYS.routingNotSupported, kept: false },
  invalid_provider_preference: { says: ONE_KEY_SAYS.invalidPreference, kept: false },
  invalid_routing_field: { says: ONE_KEY_SAYS.invalidRouting, kept: false },
  extra_body_conflict: { says: ONE_KEY_SAYS.extraBodyConflict, kept: false },
  invalid_extra_body: { says: ONE_KEY_SAYS.invalidExtraBody, kept: false },
  provider_not_found: { says: ONE_KEY_SAYS.providerNotFound, kept: true },
  // unpriced_model
  managed_model_unpriced: { says: ONE_KEY_SAYS.managedUnpriced, kept: false },
  // generic
  managed_model_ambiguous: { says: ONE_KEY_SAYS.managedAmbiguous, kept: false },
  managed_resource_unsupported: { says: ONE_KEY_SAYS.managedUnsupported, kept: false },
});

/** An admitted gateway code (an own member, never an Object prototype name), or undefined. */
function gatewayCodeOf(value: unknown): GatewayCode | undefined {
  return typeof value === "string" && Object.hasOwn(GATEWAY_REFUSAL_CODES, value) ? value as GatewayCode : undefined;
}

/** Own contract discriminators only: never gateway prose, error.type or body-supplied headers. */
function errorFields(body: unknown): { readonly code: unknown; readonly reason: unknown; readonly resets: boolean; readonly inFlight: boolean; readonly limitSource: unknown; readonly remedyHint: unknown; readonly candidates: unknown; readonly param: unknown } {
  const error = typeof body === "object" && body !== null && Object.hasOwn(body, "error") ? (body as { readonly error?: unknown }).error : undefined;
  if (typeof error !== "object" || error === null) return { code: undefined, reason: undefined, resets: false, inFlight: false, limitSource: undefined, remedyHint: undefined, candidates: undefined, param: undefined };
  const fields = error as { readonly code?: unknown; readonly metadata?: unknown; readonly param?: unknown };
  const code = Object.hasOwn(fields, "code") ? fields.code : undefined;
  const metadata = Object.hasOwn(fields, "metadata") ? fields.metadata : undefined;
  const reason = typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "reason") ? (metadata as { readonly reason?: unknown }).reason : undefined;
  const reset = typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "resets_at")
    ? (metadata as { readonly resets_at?: unknown }).resets_at : undefined;
  const resets = (typeof reset === "string" && reset.trim() !== "") || (typeof reset === "number" && Number.isFinite(reset));
  const limitSource = typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "limit_source")
    ? (metadata as { readonly limit_source?: unknown }).limit_source : undefined;
  const remedyHint = typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "remedy_hint")
    ? (metadata as { readonly remedy_hint?: unknown }).remedy_hint : undefined;
  const inFlight = limitSource === "agentcc_in_flight" && remedyHint === "retry";
  const candidates = typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "candidates")
    ? (metadata as { readonly candidates?: unknown }).candidates : undefined;
  const param = Object.hasOwn(fields, "param") ? fields.param : undefined;
  return { code, reason, resets, inFlight, limitSource, remedyHint, candidates, param };
}

/** Display only conservative, distinct provider/model IDs; never gateway prose, links, a chosen route, or anything one-key shaped. */
function managedCandidateChoices(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const choices: string[] = [];
  for (const candidate of value as readonly unknown[]) {
    if (typeof candidate !== "string" || candidate.length > 193 || candidate.trim() !== candidate
      || !/^[a-z0-9][a-z0-9._:-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(candidate) || choices.includes(candidate)
      || candidate.toLowerCase().includes(ONE_KEY_PREFIX)) continue;
    choices.push(candidate);
    if (choices.length === 8) break;
  }
  return choices;
}

/** error.param is a constant field path, not arbitrary response text or metadata.param. */
function managedFieldPath(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 128 && value.trim() === value
    && /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(value) ? value : undefined;
}

/** Positive integer delta-seconds only, with Core's safe-millisecond bound; never render raw header text. */
function retryAfterSeconds(value: string | null | undefined): number | undefined {
  const text = value?.trim();
  if (text === undefined || !/^[0-9]+$/.test(text)) return undefined;
  const seconds = Number(text);
  return Number.isSafeInteger(seconds * 1000) && seconds > 0 ? seconds : undefined;
}

/** Manual advice only: no scheduler, retry or implicit provider failover is implemented here. */
function withWait(says: string, seconds: number, unknownOutcome = false): string {
  const fixed = says.replace(/Try again later\. ?|try again shortly\./g, "").trim();
  return `${fixed}${unknownOutcome ? " If it is safe to resend, try" : " Please try"} again after ${seconds} seconds.`;
}

/**
 * Only an exact (HTTP status, own error.code) pair admits a contract-backed remedy. Unknown pairs are generic.
 * retryAfter is the response's Retry-After header, not body metadata; omitted by older callers.
 * This is display advice only. Studio never resends a request, even for a retryable Core row.
 */
export function oneKeyRefusal(httpStatus: number, body: unknown, retryAfter?: string | null): OneKeyRefusal {
  const fields = errorFields(body);
  const candidate = gatewayCodeOf(fields.code);
  const code = candidate !== undefined && GATEWAY_REFUSAL_CODES[candidate].status === httpStatus ? candidate : undefined;
  if (code === undefined) {
    return { says: ONE_KEY_MESSAGES.ONE_KEY_GATEWAY_REFUSED, kept: httpStatus !== 400 && httpStatus !== 401 && httpStatus !== 403 };
  }
  if (code === "invalid_api_key") {
    const platform = fields.reason === "future_agi_api_key" || fields.reason === "not_a_gateway_key";
    return { says: platform ? ONE_KEY_MESSAGES.ONE_KEY_NOT_A_GATEWAY_KEY : ONE_KEY_MESSAGES.ONE_KEY_INVALID, kept: false };
  }
  // Terminal r4 copy ignores Retry-After. Only the two named, filtered values may decorate it.
  if (code === "managed_model_unpriced") return SAYS_BY_CODE[code];
  // One fixed line for both gateway reasons (account_state_missing, redis_unavailable); never metadata.reason, never a wait.
  if (code === "managed_billing_unavailable") return SAYS_BY_CODE[code];
  if (code === "managed_model_ambiguous") {
    const choices = managedCandidateChoices(fields.candidates);
    const refusal = SAYS_BY_CODE[code];
    return choices.length === 0 ? refusal : { ...refusal, says: `${refusal.says} Choices: ${choices.join(", ")}.` };
  }
  if (code === "managed_resource_unsupported") {
    const param = managedFieldPath(fields.param);
    const refusal = SAYS_BY_CODE[code];
    return param === undefined ? refusal : { ...refusal, says: `${refusal.says} Field: ${param}.` };
  }
  const seconds = retryAfterSeconds(retryAfter);
  if (code === "managed_credits_insufficient" && fields.inFlight) {
    return { says: seconds === undefined ? ONE_KEY_SAYS.inFlight
      : `Future AGI credits are briefly held by calls in flight; try again after ${seconds} seconds.`, kept: true };
  }
  if (code === "managed_spend_velocity") {
    const cap = fields.reason === "request_exceeds_minute_cap" || fields.reason === "request_exceeds_hour_cap" || fields.reason === "new_org_daily_cap";
    const filledWindow = fields.limitSource === "agentcc_spend_guard" && fields.remedyHint === "retry" && seconds !== undefined && !cap;
    return { says: filledWindow ? `${ONE_KEY_SAYS.spendWindow} Try again after ${seconds} seconds.` : ONE_KEY_SAYS.spendCap, kept: true };
  }
  const refusal = SAYS_BY_CODE[code];
  const budget = code === "agent_budget_exhausted" || code === "budget_exceeded" || code === "org_budget_exceeded";
  if (budget && fields.resets) return { ...refusal, says: `${refusal.says} Or wait for the budget to reset.` };
  const retry = GATEWAY_REFUSAL_CODES[code].retry;
  return seconds !== undefined && retry !== "no-retry" && retry !== "conditional-in-flight"
    ? { ...refusal, says: withWait(refusal.says, seconds, code === "gateway_timeout") } : refusal;
}

/** How Try this call goes for a futureagi:<catalogue-id> model: refused before any call, or one call through the gateway. */
export type OneKeyTry =
  | { readonly kind: "catalogue" }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "call"; readonly provider: ModelProvider; readonly failure: (error: unknown) => string };

/**
 * Try this call through the one key, for a model that names an exact catalogue id (undefined for any other). No key,
 * a key of another shape, a router, or an id absent from the checked catalogue is refused before any request.
 * With no catalogue yet, returns `catalogue`: the caller must read GET /models once (non-spending), then ask again
 * with its filtered ids. Only then is a spending provider constructed. No retries of either request. The caller's
 * checked catalogue must belong to this same key and URL; never take a list supplied by a page or a project.
 */
export function oneKeyTryRoute(
  model: string, env: Env, fetch?: typeof globalThis.fetch, catalogue?: readonly string[]
): OneKeyTry | undefined {
  const id = oneKeyCatalogueId(model);
  if (id === undefined) return undefined;
  if (isRouterId(id)) return { kind: "refused", message: ONE_KEY_MESSAGES.ONE_KEY_MODEL_NOT_IN_CATALOGUE };
  const value = oneKeySetValue(env);
  if (value === undefined) return { kind: "refused", message: ONE_KEY_SAYS.noKey };
  if (!isOneKeyShape(value)) return { kind: "refused", message: ONE_KEY_MESSAGES.ONE_KEY_NOT_A_GATEWAY_KEY };
  const gateway = oneKeyGatewayUrl(env);
  if (gateway === undefined) return { kind: "refused", message: ONE_KEY_SAYS.badUrl };
  if (catalogue === undefined) return { kind: "catalogue" };
  if (!catalogue.includes(id)) return { kind: "refused", message: ONE_KEY_MESSAGES.ONE_KEY_MODEL_NOT_IN_CATALOGUE };
  let refusedWith: { readonly httpStatus: number; readonly body: unknown; readonly retryAfter: string | null } | undefined;
  const send: typeof globalThis.fetch = fetch ?? ((input, init) => globalThis.fetch(input, init));
  const watched: typeof globalThis.fetch = async (input, init) => {
    const response = await send(input, { ...init, redirect: "error" });
    if (!response.ok) refusedWith = { httpStatus: response.status, body: await response.clone().json().catch(() => undefined), retryAfter: response.headers.get("retry-after") };
    return response;
  };
  const provider = new ChatCompletionsCompatibleProvider({ id: model, model: id, baseUrl: gateway.baseUrl, apiKey: value, fetch: watched });
  const failure = (error: unknown): string => {
    if (!(error instanceof ModelProviderHttpError)) return `Couldn't get an answer from the Future AGI gateway at ${gateway.where}.`;
    const refused = refusedWith !== undefined && refusedWith.httpStatus === error.status ? refusedWith : undefined;
    return oneKeyRefusal(error.status, refused?.body, refused?.retryAfter)?.says ?? `The Future AGI gateway at ${gateway.where} answered ${error.status}.`;
  };
  return { kind: "call", provider, failure };
}

function deepFrozen<T extends object>(value: T): T {
  for (const member of Object.values(value)) if (typeof member === "object" && member !== null) deepFrozen(member as object);
  Object.freeze(value);
  return value;
}

// ---- The vendor-credential gate (STUDIO-TRY-OPTOUT-R2-2). Last in the file, so the lines above keep the numbers the docs cite. ----
//
// While Core's one-key route is off, Core's ordinary vendor routing builds a provider for a `vendor:model` id even when the
// vendor's credential is not in the environment: the provider is keyless, and its first call goes to the vendor and comes
// back refused. Studio builds such providers in three places (Try's fallback, the init companion, the protected loader).
// This is the one place that decides, for all three, that such an id has no provider: Try answers no-provider, and the
// companion and the loader register a provider that says the same to the agent's call, so a project still loads.
// Which variables a vendor's call needs is Core's to say (describeModelRoute, the same table the factory reads): no
// variable name is spelled in Studio for this. For the routes gated here (Omega's own vendor routes, models.dev and
// registry routes) Core raises no missing-credential error before the request. Native-protocol vendors (cohere:, watsonx:,
// sap-ai-core:) raise their own when Core builds them and read more variables than the description lists, Bedrock raises
// its own at call time, and a route with no request URL yet cannot send anything: those stay Core's to report.

/** The code of the error a refusing provider throws, so Try can tell it from a call that failed. */
const NO_CREDENTIAL_CODE = "STUDIO_NO_VENDOR_CREDENTIAL";

/** What a refusing provider throws. Read by its code (isStudioNoCredentialError): a second copy of this module would not match by class. */
class StudioNoCredentialError extends Error {
  readonly code: string = NO_CREDENTIAL_CODE;
  constructor(message: string) {
    super(message);
    this.name = "StudioNoCredentialError";
  }
}

/** Whether `error` is the refusal of a provider Studio registered for want of a vendor credential. */
export function isStudioNoCredentialError(error: unknown): boolean {
  return error instanceof Error && (error as { readonly code?: unknown }).code === NO_CREDENTIAL_CODE;
}

/** Whether `url` points at this machine: a local server needs no vendor credential, as Core's own one-key rule treats it. */
function isLocalRequestUrl(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return host === "0.0.0.0" || host.endsWith(".localhost") || isLoopbackHost(host);
}

/**
 * Why Studio builds no direct provider for `model`, in its words, or undefined when it may. Refused: with the one-key
 * route off, or on with no key of any kind, a `vendor:model` id whose credential is not set in `env`. While the route is
 * on, Studio asks Core which leg it will take: a gateway key alone satisfies the gateway leg, and a model with no key of
 * any kind is still refused before any request. The credential is Core's first required group for the id
 * (describeModelRoute: one variable of the group must be set and not empty, as the factory reads it); a later group is a
 * location Core reports itself. Never refused: futureagi: ids (their own refusal stands), an id without a vendor prefix, an id
 * Core's route description does not know or throws for (the factory then says why, as before), a vendor that needs no
 * credential (ollama:, vertex:, bedrock:), a native-protocol vendor (its builder checks its own credential), a route with no
 * request URL yet, and a local server. Builds no provider and makes no request; never names a value.
 */
export function studioVendorCredentialRefusal(model: string, env: Env, oneKeyRoute: boolean = CORE_ONE_KEY_ROUTE_AVAILABLE): string | undefined {
  const colon = model.indexOf(":");
  if (colon <= 0 || model.slice(0, colon).toLowerCase() === ONE_KEY_PROVIDER_ID) return undefined;
  let described: ReturnType<typeof describeModelRoute>;
  // The leg Studio's own factory call takes: route on, Core's own choice (the gateway leg when only the one key is set);
  // route off, never the gateway leg Core would infer from a gateway key. A non-literal object, so it type-checks either way.
  const routeOptions = { env, ...(oneKeyRoute ? {} : { oneKey: false as const }) };
  try { described = describeModelRoute(model, routeOptions); } catch { return undefined; }
  if (described.source === "native" || described.requestUrl === undefined) return undefined;
  const group = described.requiredEnv[0];
  if (group === undefined || group.length === 0) return undefined;
  if (group.some((name) => (env[name] ?? "") !== "")) return undefined;
  if (described.requestUrl !== undefined && isLocalRequestUrl(described.requestUrl)) return undefined;
  return `No credential for ${model}: set ${group.join(" or ")}.`;
}

/** Every modality, so no modality check answers before the credential does. */
const EVERY_MODALITY: readonly Modality[] = Object.freeze(["text", "image", "audio", "video", "file", "event"] as const);

/** A provider that refuses every call with `message` and makes no request: what a model with no credential gets at load. */
function refusingProvider(model: string, message: string): ModelProvider {
  return {
    id: model, supports: EVERY_MODALITY,
    generate: () => Promise.reject(new StudioNoCredentialError(message))
  };
}

/**
 * The provider the init companion and the protected loader register for a `vendor:model` id the project's JSON entries
 * name: Core's, built from this process's environment as before (Studio's gate decides whether Core may route it through
 * the one key), or, with the route off and the vendor's credential absent, one that refuses each call with
 * studioVendorCredentialRefusal's words. Throws what Core throws for an id it cannot build (the callers swallow it at load).
 */
export function studioModelProvider(model: string): ModelProvider {
  const refusal = studioVendorCredentialRefusal(model, process.env);
  return refusal === undefined ? createProviderFromModel(model, { ...studioCoreOneKeyOption() }) : refusingProvider(model, refusal);
}

/**
 * Studio's words for a refusal thrown by Core's own gateway provider (a managed provider), read by the error's own
 * status and gatewayCode through the same code-to-words table as the gateway branch. Nothing else of the error is shown:
 * not its message, reason or metadata. Undefined when the error is not such a refusal, so the caller keeps its own text.
 */
export function oneKeyManagedFailureWords(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status: unknown = Object.hasOwn(error, "status") ? Reflect.get(error, "status") : undefined;
  const code: unknown = Object.hasOwn(error, "gatewayCode") ? Reflect.get(error, "gatewayCode") : undefined;
  if (typeof status !== "number" || typeof code !== "string") return undefined;
  const refusal = oneKeyRefusal(status, { error: { code } });
  return refusal.says === ONE_KEY_MESSAGES.ONE_KEY_GATEWAY_REFUSED ? undefined : refusal.says;
}
