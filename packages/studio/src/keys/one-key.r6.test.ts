// r6 pure refusal controls: fixed synthetic response data, no server, credentials or network.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as oneKey from "./one-key.js";

const CORE_AT_PIN = {
  "ONE_KEY_ERROR_CODES": [
    "ONE_KEY_NOT_A_GATEWAY_KEY",
    "ONE_KEY_INVALID",
    "ONE_KEY_SCOPE_DENIED",
    "ONE_KEY_MODEL_NOT_IN_CATALOGUE",
    "ONE_KEY_CATALOGUE_UNAVAILABLE",
    "ONE_KEY_GATEWAY_REFUSED"
  ],
  "ONE_KEY_MESSAGES": {
    "ONE_KEY_NOT_A_GATEWAY_KEY": "AGENTCC_API_KEY is set but is not a gateway key. Gateway keys start with sk-agentcc- and are created on Gateway > API Keys.",
    "ONE_KEY_INVALID": "The gateway did not accept this key. Check it on Gateway > API Keys.",
    "ONE_KEY_SCOPE_DENIED": "This is an EE agent key; use a Gateway API key.",
    "ONE_KEY_MODEL_NOT_IN_CATALOGUE": "This model is not in the gateway catalogue for this key. Use futureagi:<catalogue-id> with an id listed by GET /v1/models.",
    "ONE_KEY_CATALOGUE_UNAVAILABLE": "The gateway model catalogue could not be read.",
    "ONE_KEY_GATEWAY_REFUSED": "The gateway refused this request."
  },
  "ONE_KEY_REFUSAL_CODES": {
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
  },
  "ONE_KEY_AUTH_REASONS": [
    "missing_api_key",
    "future_agi_api_key",
    "not_a_gateway_key",
    "unknown_api_key"
  ]
} as const;
const fixtureUrl = new URL("./one-key.core-exports-r6.json", import.meta.url);
// RED has tests only, not the new JSON. The mirror assertion below still requires that file.
const fixture = existsSync(fixtureUrl) ? JSON.parse(readFileSync(fixtureUrl, "utf8")) as typeof CORE_AT_PIN : CORE_AT_PIN;
const EXPECTED = [
  {
    "code": "invalid_api_key",
    "property": "invalidKey",
    "category": "auth",
    "words": "The gateway did not accept this key. Check it on Gateway > API Keys.",
    "kept": false,
    "status": 401
  },
  {
    "code": "key_scope_denied",
    "property": "scopeDenied",
    "category": "permission",
    "words": "This key is not authorized for this operation. Use a key authorized for this operation or have an authorized administrator issue an appropriately scoped key.",
    "kept": false,
    "status": 403
  },
  {
    "code": "permission_denied",
    "property": "notAvailable",
    "category": "permission",
    "words": "The gateway refused this model or resource for now. Choose a managed model with supported pricing, or use your own provider key. If an access or IP policy blocks it, ask an authorized administrator to review that policy.",
    "kept": false,
    "status": 403
  },
  {
    "code": "future_agi_credits_off",
    "property": "creditsOff",
    "category": "permission",
    "words": "Turn on Future AGI credits or add your own provider key.",
    "kept": false,
    "status": 403
  },
  {
    "code": "managed_credits_exhausted",
    "property": "credits",
    "category": "out_of_credits",
    "words": "Out of Future AGI credits. Add credit on Settings Billing; on a grant-only install ask its operator to grant credit; alternatively use your own provider key on Gateway Providers.",
    "kept": true,
    "status": 402
  },
  {
    "code": "managed_credits_insufficient",
    "property": "insufficient",
    "category": "out_of_credits",
    "words": "Not enough Future AGI credits for this request. Top up credits in the Future AGI console or try a smaller request.",
    "kept": true,
    "status": 402
  },
  {
    "code": "payment_required",
    "property": "prepaidCredits",
    "category": "out_of_credits",
    "words": "The managed API key prepaid balance is too low. Top up the managed API key prepaid balance.",
    "kept": true,
    "status": 402
  },
  {
    "code": "agent_budget_exhausted",
    "property": "agentBudget",
    "category": "agent_budget",
    "words": "This agent's budget is used up. Raise the run budget or start a new run; a call-only budget may also be lowered by reducing max_tokens or choosing a cheaper model. Administrative ceilings need an authorized policy change.",
    "kept": true,
    "status": 402
  },
  {
    "code": "agent_call_cap_exceeded",
    "property": "callCap",
    "category": "agent_budget",
    "words": "This request exceeds the agent's per-call cap. Lower max_tokens, choose a cheaper model or raise the cap.",
    "kept": true,
    "status": 402
  },
  {
    "code": "call_cap_unenforceable",
    "property": "unenforceableCap",
    "category": "agent_budget",
    "words": "The gateway cannot enforce the spending cap for this request. Choose a priced model with an enforceable bound or correct the administrative identity/route/cap policy; do not bypass the cap.",
    "kept": true,
    "status": 402
  },
  {
    "code": "agent_run_stopped",
    "property": "runStopped",
    "category": "agent_budget",
    "words": "This agent run has been stopped. Address the stop cause and start a new run.",
    "kept": true,
    "status": 402
  },
  {
    "code": "agent_key_budget_exhausted",
    "property": "agentKeyBudget",
    "category": "agent_budget",
    "words": "The workspace agent-key budget is used up. An org administrator raises/repairs the workspace agent-key budget, or wait for its stated reset.",
    "kept": true,
    "status": 402
  },
  {
    "code": "budget_exceeded",
    "property": "keyBudget",
    "category": "budget_limit",
    "words": "A gateway budget has been reached. Ask an authorized administrator to raise the binding budget.",
    "kept": true,
    "status": 429
  },
  {
    "code": "org_budget_exceeded",
    "property": "orgBudget",
    "category": "budget_limit",
    "words": "Your organization's budget or daily cap has been reached. Ask an authorized administrator to raise the binding budget or daily cap.",
    "kept": true,
    "status": 429
  },
  {
    "code": "managed_spend_velocity",
    "property": "spendCap",
    "category": "budget_limit",
    "words": "A spending cap was reached. An organization Owner or Admin can raise it. Lower max_tokens for a request above a minute or hour cap; contact support for the new-organization daily cap.",
    "kept": true,
    "status": 429
  },
  {
    "code": "managed_spend_paused",
    "property": "spendPaused",
    "category": "budget_limit",
    "words": "Managed spending is paused for your organization. An administrator raises the exhausted budget or resumes the anomaly-paused organization; own provider keys are an alternative.",
    "kept": true,
    "status": 402
  },
  {
    "code": "usage_paused",
    "property": "usagePaused",
    "category": "budget_limit",
    "words": "Usage is paused because a budget was reached. Adjust the exhausted budget or contact support; this is not transient rate limiting.",
    "kept": true,
    "status": 429
  },
  {
    "code": "quota_exceeded",
    "property": "quotaExceeded",
    "category": "budget_limit",
    "words": "Your request quota is used up. Upgrade the plan or obtain additional request quota; do not blindly retry.",
    "kept": true,
    "status": 429
  },
  {
    "code": "rate_limit_exceeded",
    "property": "rateLimited",
    "category": "rate_limit",
    "words": "The Future AGI gateway is limiting calls on this key; try again shortly.",
    "kept": true,
    "status": 429
  },
  {
    "code": "budget_throttled",
    "property": "budgetThrottled",
    "category": "rate_limit",
    "words": "The gateway is throttling this budget. Try again later. Wait for the throttle slot window or ask an administrator to adjust it.",
    "kept": true,
    "status": 429
  },
  {
    "code": "token_rate_limit_exceeded",
    "property": "tokenRateLimited",
    "category": "rate_limit",
    "words": "The token-rate limit has been reached. Try again later. Wait for the token-rate window or adjust the authorized token-rate limit.",
    "kept": true,
    "status": 429
  },
  {
    "code": "managed_billing_unavailable",
    "property": "billing",
    "category": "billing_unavailable",
    "words": "Future AGI billing is temporarily unavailable; retry shortly.",
    "kept": true,
    "status": 503
  },
  {
    "code": "budget_state_unavailable",
    "property": "budgetState",
    "category": "billing_unavailable",
    "words": "The gateway cannot read the budget state right now. Try again later if this is temporary. Retry transient state failures with bounded backoff; an administrator must correct missing activation/stale policy or persistent unavailable durable state.",
    "kept": true,
    "status": 503
  },
  {
    "code": "key_list_not_loaded",
    "property": "keyList",
    "category": "generic",
    "words": "The gateway has not loaded its key list yet. Try again later. Wait for the first control-plane key list; an operator repairs persistent synchronization failure.",
    "kept": true,
    "status": 503
  },
  {
    "code": "provider_busy",
    "property": "providerBusy",
    "category": "generic",
    "words": "The provider has no free slot for this request. Try again later. Wait for a provider slot, then retry after Retry-After.",
    "kept": true,
    "status": 503
  },
  {
    "code": "idempotency_in_progress",
    "property": "inProgress",
    "category": "generic",
    "words": "This request is still in progress. Retry the same request and idempotency key after Retry-After.",
    "kept": true,
    "status": 409
  },
  {
    "code": "gateway_timeout",
    "property": "gatewayTimeout",
    "category": "generic",
    "words": "The gateway timed out. Check whether the request was applied before sending it again. Only if it is safe to resend, try again later with an appropriate deadline.",
    "kept": true,
    "status": 504
  },
  {
    "code": "model_not_permitted",
    "property": "modelNotPermitted",
    "category": "permission",
    "words": "This model is not permitted for this request. Choose an allowed model with supported pricing or ask an authorized administrator to adjust the binding policy.",
    "kept": false,
    "status": 403
  },
  {
    "code": "managed_router_unbounded",
    "property": "routerUnbounded",
    "category": "permission",
    "words": "The gateway cannot bound the cost of this managed router. Use a bounded priced managed model or your own provider key for the vendor router.",
    "kept": false,
    "status": 403
  },
  {
    "code": "unsupported_field_for_managed",
    "property": "unsupportedManagedField",
    "category": "generic",
    "words": "This request includes a field the managed route does not support. Remove/change the unsupported field or use your own provider key for the dimension.",
    "kept": false,
    "status": 400
  },
  {
    "code": "unsupported_routing_field",
    "property": "unsupportedRoutingField",
    "category": "generic",
    "words": "This endpoint does not support a routing field in the request. Remove the unsupported routing field or select a supported endpoint/own-provider-key route.",
    "kept": false,
    "status": 400
  },
  {
    "code": "usage_unavailable",
    "property": "usageUnavailable",
    "category": "generic",
    "words": "The gateway cannot observe usage for this background request. Send without background so the gateway can observe and bill usage.",
    "kept": false,
    "status": 400
  },
  {
    "code": "idempotency_key_reused",
    "property": "idempotencyReused",
    "category": "generic",
    "words": "This idempotency key was already used for a different request. Use a new idempotency key for a genuinely different request body.",
    "kept": true,
    "status": 422
  },
  {
    "code": "managed_models_disabled",
    "property": "modelsDisabled",
    "category": "generic",
    "words": "Managed models are disabled. An operator configures managed providers before this admin operation is available.",
    "kept": true,
    "status": 404
  },
  {
    "code": "deferred_run_unavailable",
    "property": "deferredUnavailable",
    "category": "generic",
    "words": "Deferred execution is unavailable for this organization-key request. Send the organization-key request synchronously.",
    "kept": false,
    "status": 400
  },
  {
    "code": "model_not_found",
    "property": "modelNotFound",
    "category": "generic",
    "words": "The gateway could not find a model this key can call. Use GET /v1/models and choose a model this key can call.",
    "kept": true,
    "status": 404
  },
  {
    "code": "model_expired",
    "property": "modelExpired",
    "category": "generic",
    "words": "This model has expired or shut down. Choose an active replacement model; an expired or shut-down model is not restored by retrying.",
    "kept": true,
    "status": 410
  },
  {
    "code": "no_provider_matches",
    "property": "noProviderMatches",
    "category": "generic",
    "words": "No eligible provider matches the request filters. Adjust the request provider filters/order/allow_fallbacks to include an eligible endpoint; do not bypass organization policy.",
    "kept": true,
    "status": 404
  },
  {
    "code": "provider_preference_unavailable",
    "property": "preferenceUnavailable",
    "category": "generic",
    "words": "This model cannot use the requested provider preference. Remove/change the unsupported provider preference, or choose a model whose endpoint information supports it.",
    "kept": false,
    "status": 400
  },
  {
    "code": "model_ambiguous",
    "property": "modelAmbiguous",
    "category": "generic",
    "words": "This model name matches more than one catalogue entry. Choose a complete catalogue model ID from GET /v1/models instead of an ambiguous bare name.",
    "kept": false,
    "status": 400
  },
  {
    "code": "no_auto_candidate",
    "property": "noAutoCandidate",
    "category": "generic",
    "words": "No eligible model matches the auto-routing constraints. Choose an eligible explicit model or correct the auto candidate/capability/price constraints; if there are no usable routes, enable credits or add an own-provider route through authorized controls.",
    "kept": false,
    "status": 400
  },
  {
    "code": "omega_default_unroutable",
    "property": "defaultUnroutable",
    "category": "generic",
    "words": "The default model has no usable route. Enable managed models through the authorized credits control or add an own provider; alternatively configure a routable default model.",
    "kept": false,
    "status": 400
  },
  {
    "code": "route_hint_unsupported",
    "property": "routeHint",
    "category": "generic",
    "words": "This route hint is not supported. For model auto, use route-hint cost, balanced or quality, or omit the hint; latency ranking is unsupported.",
    "kept": false,
    "status": 400
  },
  {
    "code": "routing_field_not_yet_supported",
    "property": "routingNotSupported",
    "category": "generic",
    "words": "A routing field in this request is not implemented yet. Remove the unimplemented field or use a routing field the gateway supports.",
    "kept": false,
    "status": 400
  },
  {
    "code": "invalid_provider_preference",
    "property": "invalidPreference",
    "category": "generic",
    "words": "A provider preference has an invalid type or value. Correct or remove the field named by error.param; use a supported provider preference with its documented type and allowed values.",
    "kept": false,
    "status": 400
  },
  {
    "code": "invalid_routing_field",
    "property": "invalidRouting",
    "category": "generic",
    "words": "A routing field has an invalid shape or conflicts with another field. Correct or remove the field named by error.param. Do not send models and fallbacks together; obey the model-list and fallback-list limits and required shapes.",
    "kept": false,
    "status": 400
  },
  {
    "code": "extra_body_conflict",
    "property": "extraBodyConflict",
    "category": "generic",
    "words": "An extra_body field conflicts with the top-level request. Remove the conflicting duplicate or make it agree with the top-level field. Send pre-read model, messages, streaming, user, metadata and session fields at the top level.",
    "kept": false,
    "status": 400
  },
  {
    "code": "invalid_extra_body",
    "property": "invalidExtraBody",
    "category": "generic",
    "words": "The extra_body value is not a supported request object. Send extra_body as a non-nested JSON object whose fields have the request types the gateway expects, or remove it.",
    "kept": false,
    "status": 400
  },
  {
    "code": "provider_not_found",
    "property": "providerNotFound",
    "category": "generic",
    "words": "The locked provider was not found or is unavailable to this request. Correct or remove the provider lock, or ask an authorized operator to configure the intended provider; do not bypass provider access policy.",
    "kept": true,
    "status": 404
  }
] as const;
const GENERIC = "The gateway refused this request.";
const RAW = "untrusted-response-text";
const body = (code: unknown, metadata: unknown = {}) => ({ error: { code, metadata, type: "invalid_api_key", message: RAW } });
const refusal = (status: number, answer: unknown, retryAfter?: string | null): oneKey.OneKeyRefusal =>
  Reflect.apply(oneKey.oneKeyRefusal, undefined, [status, answer, retryAfter]) as oneKey.OneKeyRefusal;
const statuses = [307, 400, 401, 402, 403, 404, 409, 410, 418, 422, 429, 500, 503, 504, 599];
const windowHints = { limit_source: "agentcc_spend_guard", remedy_hint: "retry" };
const capWords = "A spending cap was reached. An organization Owner or Admin can raise it. Lower max_tokens for a request above a minute or hour cap; contact support for the new-organization daily cap.";

 describe("r6 exact Core mirror", () => {
  it("matches all four exports, every row field and the r6 JSON at the pinned Core commit", () => {
    const sealed = JSON.parse(readFileSync(fixtureUrl, "utf8"));
    expect(sealed).toEqual(CORE_AT_PIN);
    const actual = {
      ONE_KEY_ERROR_CODES: oneKey.ONE_KEY_ERROR_CODES,
      ONE_KEY_MESSAGES: oneKey.ONE_KEY_MESSAGES,
      ONE_KEY_REFUSAL_CODES: oneKey.ONE_KEY_REFUSAL_CODES,
      ONE_KEY_AUTH_REASONS: oneKey.ONE_KEY_AUTH_REASONS
    };
    expect(actual).toEqual(sealed);
    expect(Object.keys(actual.ONE_KEY_REFUSAL_CODES)).toHaveLength(49);
    for (const row of Object.values(actual.ONE_KEY_REFUSAL_CODES)) expect(Object.isFrozen(row)).toBe(true);
    expect(oneKey.CORE_ONE_KEY_ROUTE_AVAILABLE).toBe(true);
  });
  it("covers every r6b mirrored row exactly once without adding Studio r4 codes to the mirror", () => {
    expect(EXPECTED.map(row => row.code).sort()).toEqual(Object.keys(fixture.ONE_KEY_REFUSAL_CODES).sort());
    expect(EXPECTED).toHaveLength(49);
    for (const code of ["managed_resource_unsupported", "managed_model_unpriced", "managed_model_ambiguous"]) {
      expect(Object.hasOwn(oneKey.ONE_KEY_REFUSAL_CODES, code)).toBe(false);
      // Gateway r4 now words these separately; one-key.r6b.test.ts pins their terminal status/code pairs.
    }
  });
});

for (const category of [...new Set(EXPECTED.map(row => row.category))]) {
  describe(`r6 words by category: ${category}`, () => {
    for (const row of EXPECTED.filter(item => item.category === category)) {
      it(`${row.status}/${row.code} has explicit fixed words and no response echo`, () => {
        const contract = fixture.ONE_KEY_REFUSAL_CODES[row.code];
        expect(contract.status).toBe(row.status);
        expect(refusal(contract.status, body(row.code))).toEqual({ says: row.words, kept: row.kept });
        expect(Reflect.get(oneKey.ONE_KEY_SAYS, row.property)).toBe(row.words);
        expect(row.words).not.toBe(GENERIC);
        expect(refusal(contract.status, body(row.code)).says).not.toContain(RAW);
        expect(row.words).not.toMatch(/https?:\/\//);
      });
    }
  });
}

describe("r6 pair admission and manual retry advice", () => {
  it("keeps every known code generic on every wrong status, regardless of headers or hints", () => {
    for (const row of EXPECTED) for (const status of statuses.filter(value => value !== row.status)) {
      expect(refusal(status, body(row.code, { ...windowHints, reason: "future_agi_api_key", resets_at: RAW }), "17"), `${status}/${row.code}`)
        .toEqual({ says: GENERIC, kept: ![400, 401, 403].includes(status) });
    }
  });
  it("shows seconds only for filled spend windows with both own hints and a positive integer header", () => {
    for (const header of ["1", "17", " 60 "]) {
      expect(refusal(429, body("managed_spend_velocity", windowHints), header))
        .toEqual({ says: `The spending window is full. Try again after ${Number(header)} seconds.`, kept: true });
    }
  });
  it("keeps cap variants terminal even with conflicting retry hints and a positive header", () => {
    for (const reason of ["request_exceeds_minute_cap", "request_exceeds_hour_cap", "new_org_daily_cap"]) {
      expect(refusal(429, body("managed_spend_velocity", { ...windowHints, reason }), "17"))
        .toEqual({ says: capWords, kept: true });
    }
  });
  it("never promises a window retry on missing, malformed, inherited or body-only evidence", () => {
    for (const header of [undefined, null, "", "0", "-1", "1.5", "NaN", "Infinity", "1e2", "99999999999999999999", "Tue, 01 Dec 2026 00:00:00 GMT", RAW]) {
      expect(refusal(429, body("managed_spend_velocity", windowHints), header)).toEqual({ says: capWords, kept: true });
    }
    for (const metadata of [undefined, null, {}, [], { remedy_hint: "retry" }, { limit_source: "agentcc_spend_guard" },
      { ...windowHints, limit_source: "other" }, { ...windowHints, remedy_hint: "raise_cap" },
      Object.create(windowHints), Object.assign(Object.create({ remedy_hint: "retry" }), { limit_source: "agentcc_spend_guard" }),
      Object.assign(Object.create({ limit_source: "agentcc_spend_guard" }), { remedy_hint: "retry" })]) {
      expect(refusal(429, body("managed_spend_velocity", metadata), "17")).toEqual({ says: capWords, kept: true });
    }
    expect(refusal(429, body("managed_spend_velocity", { ...windowHints, retry_after: 17, headers: { "retry-after": "17" } })))
      .toEqual({ says: capWords, kept: true });
  });
  it("honors numeric Retry-After for retryable rows, never for fixed no-retry remedies", () => {
    for (const row of EXPECTED) {
      // The sealed r6 snapshot predates Route B: only its timeout policy changed to terminal.
      const retry = row.code === "gateway_timeout" ? "no-retry" : fixture.ONE_KEY_REFUSAL_CODES[row.code].retry;
      if (row.code === "managed_spend_velocity" || retry === "conditional-in-flight") continue;
      const result = refusal(row.status, body(row.code), "17");
      // managed_billing_unavailable keeps its one fixed line (it names the retry itself).
      if (retry === "no-retry" || row.code === "managed_billing_unavailable") expect(result.says).toBe(row.words);
      else expect(result.says).toContain("try again after 17 seconds");
      expect(result.says).not.toContain(RAW);
    }
  });
  it("preserves the r5 credit split and uses seconds only for the exact in-flight pair", () => {
    const hints = { limit_source: "agentcc_in_flight", remedy_hint: "retry" };
    expect(refusal(402, body("managed_credits_insufficient", hints), "2").says)
      .toBe("Future AGI credits are briefly held by calls in flight; try again after 2 seconds.");
    expect(refusal(402, body("managed_credits_insufficient", hints)).says)
      .toBe("Future AGI credits are briefly held by calls in flight; try again in a moment.");
    for (const metadata of [{}, { remedy_hint: "retry" }, { limit_source: "agentcc_in_flight" }, Object.create(hints)]) {
      expect(refusal(402, body("managed_credits_insufficient", metadata), "2").says)
        .toBe("Not enough Future AGI credits for this request. Top up credits in the Future AGI console or try a smaller request.");
    }
  });
  it("never infers key kind or unpriced-model evidence from gateway prose", () => {
    expect(refusal(403, body("key_scope_denied")).says).not.toContain("EE agent key");
    const permission = "The gateway refused this model or resource for now. Choose a managed model with supported pricing, or use your own provider key. If an access or IP policy blocks it, ask an authorized administrator to review that policy.";
    for (const message of [RAW, "unpriced", "invalid_api_key"]) {
      expect(refusal(403, { error: { code: "permission_denied", message } }).says).toBe(permission);
    }
    expect(refusal(504, body("gateway_timeout"), "17").says).toContain("Check whether the request was applied before sending it again.");
  });
  it("does not send or retry anything while mapping all 49 refusals", () => {
    const send = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    try {
      for (const row of EXPECTED) refusal(row.status, body(row.code, windowHints), "17");
      expect(send).not.toHaveBeenCalled();
    } finally { send.mockRestore(); }
  });
});
