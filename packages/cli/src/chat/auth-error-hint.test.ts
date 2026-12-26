import { atMoment, untilMoment } from "./asked-wait.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decorateTurnError,
  isAuthError,
  isBareForbidden,
  isEntitlementError,
  isModelUnavailableError,
  isNetworkError,
  isTlsCertificateVerificationError,
  isQuotaError,
  isReasoningRepetitionError,
  isRateLimitError,
  isRevokedOAuthError,
  isTemporaryProviderRequestError,
  isUsageLimitError,
  providerTurnDiagnostic,
  providerUsageStatusFromError,
  withoutQuotedText
} from "./auth-error-hint.js";

describe("isAuthError", () => {
  it("detects 401 / auth-error / invalid-credential shapes", () => {
    expect(isAuthError("Model provider claude-opus-4-8 failed: 401")).toBe(true);
    expect(isAuthError('{"type":"authentication_error","message":"Invalid authentication credentials"}')).toBe(true);
    expect(isAuthError("invalid api key")).toBe(true);
    expect(isAuthError("401 Unauthorized")).toBe(true);
  });
  it("does NOT flag non-auth errors", () => {
    expect(isAuthError("503 Service Unavailable")).toBe(false);
    expect(isAuthError("tool execution timed out")).toBe(false);
    expect(isAuthError("rate limited (429)")).toBe(false);
    expect(isAuthError("403 Model gpt-5 is banned")).toBe(false);
  });
});

describe("isEntitlementError", () => {
  it("recognises account and workspace access refusals without treating them as key failures", () => {
    expect(isEntitlementError("403 Forbidden: Workspace policy does not allow this route")).toBe(true);
    expect(isEntitlementError("Your account is not entitled to use this model")).toBe(true);
    expect(isEntitlementError("license does not include this model")).toBe(true);
    expect(isAuthError("403 Forbidden: Workspace policy does not allow this route")).toBe(false);
    expect(isEntitlementError("This model is not allowed for your account")).toBe(true);
  });

  it("shows a refused request parameter as the provider put it, not as an account problem", () => {
    for (const status of [400, 422]) {
      const message = `Model provider fixture failed: ${status} {"error":{"message":"'temperature' is not allowed for this request"}}`;
      expect(isEntitlementError(message)).toBe(false);
      const out = decorateTurnError(message);
      expect(out).not.toContain("your account is not allowed");
      expect(out).toContain("Provider: 'temperature' is not allowed for this request");
    }
    expect(isEntitlementError("400 blocked by organization policy")).toBe(true);
  });
});

// What these vendors answer a wrong key with, as received on 2026-12-23 (request ids changed).
const REFUSED_KEYS_WITHOUT_401 = [
  ["Google", '400 [{\n  "error": {\n    "code": 400,\n    "message": "Please pass a valid API key",\n    "status": "INVALID_ARGUMENT"\n  }\n}\n]'],
  ["xAI", '400 {"code":"invalid-argument","error":"Incorrect API key provided. You can obtain an API key from https://console.x.ai."}'],
  ["Sarvam", '403 {"error":{"message":"Invalid or missing authentication credentials","code":"invalid_api_key_error","request_id":"r1"}}']
] as const;

describe("a refused key that is not a 401", () => {
  it.each(REFUSED_KEYS_WITHOUT_401)("%s: says the credential was rejected and how to sign in again", (_vendor, reply) => {
    const text = decorateTurnError(`Model provider m failed: ${reply}`);
    expect(text).toContain("the AI provider rejected the current credential");
    expect(text).toContain("/login");
  });
  it("leaves a 400 or 403 about something else alone", () => {
    expect(isAuthError('Model provider m failed: 400 {"error":{"message":"Unsupported parameter: api_key_hint"}}')).toBe(false);
    expect(isAuthError('Model provider m failed: 403 {"error":{"message":"You have insufficient permissions for this operation."}}')).toBe(false);
  });
});

const GOOGLE_QUOTA = "You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generate_content_free_tier_requests";

describe("a rate limit is not an empty account, and an empty account is not a rate limit", () => {
  it.each([
    ["Groq", '429 {"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 5912, Requested 4676. Please try again in 1.41s. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing","type":"tokens","code":"rate_limit_exceeded"}}'],
    ["Google free tier", '429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generate_content_free_tier_requests, limit: 10 Please retry in 36.2s.","status":"RESOURCE_EXHAUSTED"}}]'],
    ["Google, just over a minute", `429 [{"error":{"code":429,"message":"${GOOGLE_QUOTA}, limit: 10 Please retry in 1m2.5s.","status":"RESOURCE_EXHAUSTED"}}]`],
    ["Google, under a second", `429 [{"error":{"code":429,"message":"${GOOGLE_QUOTA}, limit: 10 Please retry in 646.66ms.","status":"RESOURCE_EXHAUSTED"}}]`]
  ])("%s: a limit that passes after a short wait", (_vendor, reply) => {
    expect(isQuotaError(reply)).toBe(false);
    expect(isRateLimitError(reply)).toBe(true);
    expect(decorateTurnError(`Model provider m failed: ${reply}`)).toContain("wait a minute, then /retry");
  });
  it.each([
    ["xAI, new team", '403 {"code":"permission-denied","error":"Your newly created team doesn\'t have any credits or licenses yet. You can purchase those on https://console.x.ai/team/t1."}'],
    ["xAI, spent", '403 {"code":"permission-denied","error":"Your team has either used all available credits or reached its monthly spending limit."}'],
    ["Z.ai", '429 {"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}'],
    ["SiliconFlow", '403 {"code":30001,"message":"Sorry, your account balance is insufficient","data":null}'],
    ["Alibaba Cloud", '400 {"error":{"message":"Access denied, please make sure your account is in good standing.","code":"Arrearage"}}'],
    ["OpenAI", '429 {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}'],
    ["Google, prepaid credits spent", '429 [{"error":{"code":429,"message":"Your prepayment credits are depleted. Please go to AI Studio to manage your project and billing.","status":"RESOURCE_EXHAUSTED"}}]'],
    ["Google, a model the free tier does not have", `429 [{"error":{"code":429,"message":"${GOOGLE_QUOTA}, limit: 0, model: gemini-3.1-pro Please retry in 34.07s.","status":"RESOURCE_EXHAUSTED"}}]`],
    ["Google, the same with a long wait", `429 [{"error":{"code":429,"message":"${GOOGLE_QUOTA}, limit: 0, model: gemini-3.1-pro Please retry in 5h10m10s.","status":"RESOURCE_EXHAUSTED"}}]`],
    ["Google, a daily limit that names a short wait", `429 [{"error":{"code":429,"message":"${GOOGLE_QUOTA}, limit: 20, model: gemini-3.5-flash Please retry in 34.07s.","status":"RESOURCE_EXHAUSTED","details":[{"violations":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}]}}]`]
  ])("%s: an account without credit", (_vendor, reply) => {
    expect(isQuotaError(reply)).toBe(true);
    expect(decorateTurnError(`Model provider m failed: ${reply}`)).toContain("out of credit");
  });
  it.each([
    ["Google, a daily limit", `429 [{"error":{"code":429,"message":"${GOOGLE_QUOTA}, limit: 20, model: gemini-3.5-flash Please retry in 5h10m11.4s.","status":"RESOURCE_EXHAUSTED"}}]`],
    ["Google, a daily limit shortly before it starts again", `429 [{"error":{"code":429,"message":"${GOOGLE_QUOTA}, limit: 20, model: gemini-3.5-flash Please retry in 45m10s.","status":"RESOURCE_EXHAUSTED"}}]`]
  ])("%s: the time from which it works again", (_vendor, reply) => {
    expect(isQuotaError(reply)).toBe(true);
    const told = decorateTurnError(`Model provider m failed: ${reply}`);
    expect(told).toMatch(/used up until .*\d\d:\d\d/u);
    expect(told).not.toContain("out of credit");
  });
});

describe("isRevokedOAuthError", () => {
  it("detects the Codex invalidated-token response without treating every 401 as revoked", () => {
    expect(isRevokedOAuthError('{"message":"Encountered invalidated oauth token for user","code":"token_revoked"}')).toBe(true);
    expect(isRevokedOAuthError("401 Unauthorized")).toBe(false);
  });
});

describe("error classification", () => {
  it("classifies subscription usage-window exhaustion separately from burst rate limits", () => {
    const error = '429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":6029}}';
    expect(isUsageLimitError(error)).toBe(true);
    expect(isQuotaError(error)).toBe(true);
    expect(isUsageLimitError("429 Too Many Requests")).toBe(false);
  });
  it("classifies quota/billing failures (waiting won't help)", () => {
    expect(isQuotaError("429 insufficient_quota: You exceeded your current quota")).toBe(true);
    expect(isQuotaError("Your credit balance is too low")).toBe(true);
    expect(isQuotaError("429 Too Many Requests")).toBe(false);
  });
  it("classifies rate-limit/overload failures (waiting helps)", () => {
    expect(isRateLimitError("429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("overloaded_error: Overloaded")).toBe(true);
    expect(isRateLimitError("503 Service Unavailable")).toBe(true);
    expect(isRateLimitError("401 Unauthorized")).toBe(false);
  });
  it("does not call a model the account cannot use a rate limit, even behind a 503", () => {
    const unavailable = 'Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}';
    expect(isModelUnavailableError(unavailable)).toBe(true);
    expect(isRateLimitError(unavailable)).toBe(false);
    expect(isModelUnavailableError("503 Service Unavailable")).toBe(false);
    expect(isModelUnavailableError("400 'temperature' is not supported with this model")).toBe(false);
    expect(isModelUnavailableError("403 the account is not entitled to use this model")).toBe(true);
  });
  it("does not call a model unavailable when only a feature is not supported for it", () => {
    expect(isModelUnavailableError("400 Image input for this model is not supported")).toBe(false);
    expect(isModelUnavailableError("400 Tool use with this model is not supported")).toBe(false);
    expect(isModelUnavailableError("400 The example-model model is not supported when using Codex with a ChatGPT account.")).toBe(true);
    expect(isModelUnavailableError("400 The requested model is not supported.")).toBe(true);
    expect(isModelUnavailableError("400 Model not supported")).toBe(true);
  });
  it("reads a long error body with a long blank run without a stall", () => {
    const started = performance.now();
    expect(isModelUnavailableError(`500 ${" ".repeat(50_000)}upstream failure`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
  it("calls a proxy's cooling credential pool a rate limit, not a model the account cannot use", () => {
    const cooling = 'Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: no auth available","type":"server_error"}}';
    expect(isModelUnavailableError(cooling)).toBe(false);
    expect(isRateLimitError(cooling)).toBe(true);
    expect(isModelUnavailableError("503 Service Unavailable: refreshing entitlements")).toBe(false);
  });
  it("classifies network failures", () => {
    expect(isNetworkError("fetch failed")).toBe(true);
    expect(isNetworkError("connect ECONNREFUSED 127.0.0.1:443")).toBe(true);
    expect(isNetworkError("request timed out")).toBe(true);
    expect(isNetworkError("400 Bad Request")).toBe(false);
  });
  it("reads a status code only as a whole number, so a port or an id that contains one is not misread", () => {
    // Ports and ids like these used to match `includes("529")` and friends.
    expect(isRateLimitError("connect ECONNREFUSED 127.0.0.1:52999")).toBe(false);
    expect(isRateLimitError("request to http://127.0.0.1:8503/v1/chat failed")).toBe(false);
    expect(isRateLimitError("upstream error id 14290")).toBe(false);
    expect(isQuotaError("connect ECONNREFUSED 127.0.0.1:40239")).toBe(false);
    expect(isAuthError("connect ECONNREFUSED 127.0.0.1:34012")).toBe(false);
    // The same codes still count when they stand alone.
    expect(isRateLimitError("HTTP 529: overloaded")).toBe(true);
    expect(isRateLimitError("status=503")).toBe(true);
    expect(isRateLimitError("Error (429)")).toBe(true);
    expect(isQuotaError("402 Payment Required")).toBe(true);
    expect(isAuthError("Request failed with status code 401")).toBe(true);
  });
  it("classifies temporary provider request failures", () => {
    expect(isTemporaryProviderRequestError("An error occurred while processing your request. You can retry your request, or contact us with request ID req_123.")).toBe(true);
    expect(isTemporaryProviderRequestError("400 Bad Request")).toBe(false);
  });
  it("recognises provider reasoning repetition aborts without classifying ordinary repeated text", () => {
    expect(isReasoningRepetitionError("DeepSeek reasoning stream stopped: sustained short-phrase repetition detected.")).toBe(true);
    expect(isReasoningRepetitionError("The assistant repeated text in its answer")).toBe(false);
  });
  it("classifies deterministic certificate verification failures without matching ordinary network errors", () => {
    expect(isTlsCertificateVerificationError("fetch failed: SELF_SIGNED_CERT_IN_CHAIN")).toBe(true);
    expect(isTlsCertificateVerificationError("unable to get local issuer certificate")).toBe(true);
    expect(isTlsCertificateVerificationError("fetch failed: ECONNREFUSED 127.0.0.1:443")).toBe(false);
  });
  it("walks Node fetch's cause chain to classify a real certificate failure", () => {
    const cause = Object.assign(new Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    const error = new TypeError("fetch failed", { cause });
    expect(isTlsCertificateVerificationError(error)).toBe(true);
  });
});

describe("decorateTurnError", () => {
  it("explains an entitlement refusal and shows only its redacted provider reason", () => {
    const out = decorateTurnError(
      'Model provider openrouter failed: 403 {"error":{"type":"forbidden","message":"Workspace policy blocks this route; key=sk-ant-entitlement-test-424242","request":{"prompt":"never render this request"}}}',
    );
    expect(out.split("\n")[0]).toBe("Message failed: your account is not allowed to use this model or route.");
    expect(out).toContain("check your plan or workspace admin policy");
    expect(out).toContain("Provider reason: Workspace policy blocks this route; key=[redacted-key]");
    expect(out).not.toContain("Details withheld.");
    expect(out).not.toContain("never render this request");
    expect(out).not.toContain("sk-ant-entitlement-test-424242");
  });

  it("does not turn a model-level ban into an API-key diagnosis", () => {
    const out = decorateTurnError("403 Model google/gemini-4-neon is banned");
    expect(out).toContain("your account is not allowed to use this model or route");
    expect(out).not.toMatch(/API key/i);
    expect(out).toContain("Provider reason: Model google/gemini-4-neon is banned");
  });

  it("leads an auth failure with the fix and withholds raw details", () => {
    const real = 'Model provider claude-opus-4-8 failed: 401\n{"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"},"request_id":"req_011CcQZZ"}';
    const out = decorateTurnError(real);
    const lines = out.split("\n");
    expect(lines[0]).toBe("Message failed: the AI provider rejected the current credential.");
    expect(out).toMatch(/\/login/);
    expect(out).toMatch(/API key/i);
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
    // no markdown emphasis or arrow glyphs — they render literally in plain terminals
    expect(lines[0]).not.toMatch(/\*[^*]+\*/);
    expect(out).not.toContain("↳");
    expect(out).not.toContain("→");
  });

  it("gives a revoked Codex OAuth session a re-login fix without claiming OAuth lacks access", () => {
    const out = decorateTurnError('Model provider gpt-5.5 failed: 401 {"error":{"message":"Encountered invalidated oauth token for user","code":"token_revoked"}}');
    expect(out).toContain("Message failed: this OAuth session was revoked or replaced.");
    expect(out).toContain("Fix: type /login to sign in again, then resend.");
    expect(out).not.toMatch(/no API access/i);
    expect(out).not.toMatch(/choose.*API key/i);
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("gives quota failures an add-credit fix (checked before rate-limit: insufficient_quota carries a 429)", () => {
    const out = decorateTurnError("429 insufficient_quota: You exceeded your current quota, please check your plan and billing details");
    expect(out).toContain("Message failed: your provider account is out of credit.");
    expect(out).toContain("Fix: add credit with your provider, or switch providers with /login.");
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("shows reset time and the provider's short message while withholding the full body", () => {
    const now = Date.now();
    const error = '429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":6029}}';
    const out = decorateTurnError(error, providerUsageStatusFromError(error, now));
    expect(out).toContain("Provider: The usage limit has been reached");
    expect(out).toContain(`is used up ${untilMoment(now + 6_029_000)}.`);
    expect(out).toContain("Details withheld.");
    expect(out).not.toContain("resets_in_seconds");
  });

  it("shows request and token allowance from typed provider headers", () => {
    const resetAtMs = Date.now() + 120_000;
    const out = decorateTurnError("429 Too Many Requests", {
      limitRequests: 100,
      remainingRequests: 7,
      limitTokens: 10000,
      remainingTokens: 250,
      resetAtMs
    });
    expect(out).toContain("7 of 100 requests remaining");
    expect(out).toContain("250 of 10000 tokens remaining");
    expect(out).not.toContain("free again"); // the time is the one of a limit that has room left
  });

  it("gives usage-window exhaustion a reset-or-switch fix without calling it a burst rate limit", () => {
    const out = decorateTurnError('429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}');
    expect(out).toContain("Message failed: your provider plan's usage limit has been reached.");
    expect(out).toContain("wait for the provider's usage window to reset");
    expect(out).toContain("switch providers with /login");
    expect(out).not.toContain("wait a minute");
  });

  it("takes the time of the limit that is used up, not of another one that has room left", () => {
    const refused = (words: string): string => `Model provider openai failed: HTTP 429 {"error":{"message":"Rate limit reached. ${words}","type":"requests","code":"rate_limit_exceeded"}}`;
    const inSevenMinutes = Date.now() + 432_000;
    // The tokens of a minute are used up, and the first reset in the headers is the one of the day's requests.
    const roomLeft = { remainingRequests: 9_950, limitRequests: 10_000, remainingTokens: 0, resetAtMs: inSevenMinutes };
    for (const words of ["Please try again in 20s.", ""]) {
      const out = decorateTurnError(refused(words), roomLeft);
      expect(out).toContain("wait a minute");
      expect(out).not.toMatch(/used up until|free again/u);
    }
    expect(decorateTurnError(refused(""), { remainingRequests: 0, limitRequests: 200, remainingTokens: 190_000, resetAtMs: inSevenMinutes })).toMatch(/used up until \d\d:\d\d\./u);
    for (const words of ["Please try again in 7m12s.", "Try again in 2 hours and 5 minutes."])
      expect(decorateTurnError(refused(words), roomLeft)).toContain("the limit of openai is used up until ");
    expect(decorateTurnError(refused("Try again in 5 requests."), roomLeft)).not.toContain("used up until");
  });

  it("says until when a limit is used up, in the person's own time, and never with a minute beside it", () => {
    const clock = (at: number): string => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ now: noon });
    try {
      const inTwoHours = noon.getTime() + 7_200_000;
      for (const error of ['{"error":{"type":"usage_limit_reached","message":"x","resets_in_seconds":7200}}', '{"error":{"message":"Too Many Requests","resets_in_seconds":7200}}']) {
        const out = decorateTurnError(`Model provider gpt-5.5 failed: 429 ${error}`);
        expect(out.split("\n").slice(0, 2)).toEqual([
          error.includes("usage_limit") ? "Message failed: your provider plan's usage limit has been reached." : "Message failed: the limit of your provider account is used up.",
          `Fix: the limit of gpt-5.5 is used up until ${clock(inTwoHours)}. Choose another model with /model, or send it again then.`,
        ]);
        expect(out).not.toMatch(/wait a minute|\d{4}-\d\d-\d\dT|free again/u);
      }
      const inTwoDays = decorateTurnError('429 {"error":{"type":"usage_limit_reached","message":"x","resets_in_seconds":172800}}');
      const day = new Date(noon.getTime() + 172_800_000).toLocaleDateString("en-GB", { weekday: "long" });
      expect(inTwoDays).toContain(`the limit of your plan or key is used up until ${day} at 12:00.`);
      expect(decorateTurnError('429 {"error":{"message":"Too Many Requests","resets_in_seconds":30}}')).toContain("Fix: wait a minute, then /retry");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a model the account cannot use a pick-another-model fix, not a wait-a-minute one", () => {
    const out = decorateTurnError('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}');
    expect(out.split("\n")[0]).toBe("Message failed: this model is not available on your account.");
    expect(out).toContain("Fix: pick another model with /model, or check that your account's plan includes this one.");
    expect(out).not.toMatch(/wait a minute|rate-limiting/u);
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("gives rate-limit/overload failures a wait-or-switch fix", () => {
    const out = decorateTurnError("429 Too Many Requests");
    expect(out).toContain("Message failed: the AI provider is rate-limiting or overloaded right now.");
    expect(out).toContain("Fix: wait a minute, then /retry, or switch models with /model.");
  });

  it("gives network failures a check-connection fix", () => {
    const out = decorateTurnError("fetch failed: connect ECONNREFUSED 203.0.113.1:443");
    expect(out).toContain("Message failed: couldn't reach the AI provider.");
    expect(out).toContain("Fix: check your internet connection, or start your local model server, and resend.");
  });

  it("names a model or a local server that takes no tools, without the server's own words", () => {
    const model = decorateTurnError("Model provider gemma3:1b failed: 400 registry.ollama.ai/library/gemma3:1b does not support tools");
    expect(model.split("\n").slice(0, 2)).toEqual(["Message failed: this model can't use tools, and Omega works with them.", "Fix: type /model to pick one that can, then resend."]);
    expect(model).not.toContain("registry.ollama.ai");
    const server = decorateTurnError('400 "auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set');
    expect(server.split("\n")[0]).toBe("Message failed: the model server has tool calls turned off.");
    expect(server).toContain("--enable-auto-tool-choice");
  });

  it("gives certificate failures one redacted trust-store remediation", () => {
    const out = decorateTurnError("fetch failed: SELF_SIGNED_CERT_IN_CHAIN at https://secret.example.test");
    expect(out).toContain("could not verify the selected provider endpoint's TLS certificate");
    expect(out).toContain("system trust store");
    expect(out).toContain("NODE_EXTRA_CA_CERTS");
    expect(out).toContain("Details withheld.");
    expect(out).not.toContain("secret.example.test");
  });

  it("gives temporary provider request failures a resend-or-switch fix", () => {
    const out = decorateTurnError("An error occurred while processing your request. You can retry your request, or contact us with request ID req_123.");
    expect(out).toContain("Message failed: the AI provider hit a temporary request error.");
    expect(out).toContain("Fix: resend the request, or switch models with /model if it keeps happening.");
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("explains a provider reasoning repetition abort and offers a fresh chat or model switch", () => {
    const out = decorateTurnError("DeepSeek reasoning stream stopped: sustained short-phrase repetition detected.");
    expect(out).toContain("Message failed: the provider stopped reasoning after detecting repeated text.");
    expect(out).toContain("/new");
    expect(out).toContain("/model");
    expect(out.split("\n").at(-1)).toBe("Details withheld.");
  });

  it("withholds an unclassified error after the outcome and one model-selection action", () => {
    expect(decorateTurnError("model returned an empty response")).toBe("Message failed.\nUse /model to choose another model.\nDetails withheld.");
  });
});

describe("providerTurnDiagnostic", () => {
  it("extracts status, route, URL redaction, and query/fragment stripping from messages", () => {
    expect(providerTurnDiagnostic("Model provider custom/route?token=secret#frag failed: 404")).toBe(
      "Diagnosis: route=custom/route · status=HTTP 404 · cause=model_or_endpoint_not_found · next=check the model name and base URL"
    );
    expect(providerTurnDiagnostic("Model provider https://user:secret@example.test/v1/chat failed: 401 unauthorized")).toBe(
      "Diagnosis: route=https://[redacted]@example.test · status=HTTP 401 · cause=authentication · next=reauthenticate with /login or check the API key"
    );
    expect(providerTurnDiagnostic("Request failed with status code 503")).toBe(
      "Diagnosis: route=unknown · status=HTTP 503 · cause=rate_limit · next=wait for the provider to recover, then resend"
    );
    expect(providerTurnDiagnostic("Upstream error status=429")).toBe(
      "Diagnosis: route=unknown · status=HTTP 429 · cause=rate_limit · next=wait for the provider to recover, then resend"
    );
  });

  it("handles pathological repeated whitespace and fragments in linear time", () => {
    const start = Date.now();
    expect(providerTurnDiagnostic(`status${"\t".repeat(50_000)}!`)).toBeUndefined();
    expect(providerTurnDiagnostic(`Model provider\t${"\t".repeat(50_000)}a`)).toBeUndefined();
    expect(providerTurnDiagnostic(`Model provider\ta${"\t".repeat(50_000)}`)).toBeUndefined();
    expect(
      providerTurnDiagnostic(Object.assign(new Error("failed: 500"), { route: `${"#".repeat(50_000)}\ntrailer` }))
    ).toBe(
      "Diagnosis: route=custom · status=HTTP 500 · cause=temporary_provider_error · next=retry after checking provider status"
    );
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("provider text in a turn error", () => {
  // Fake values made of plain words: no known key prefix and no generated-looking run, so only the exact value identifies them.
  const ENVIRONMENT_VALUE = "maple-otter-lantern-quill-harbor";
  const STORED_VALUE = "cedar-falcon-pebble-violet-meadow";
  let home = "";

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-auth-hint-"));
    writeFileSync(
      path.join(home, "connect.json"),
      JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: STORED_VALUE } } }),
      { mode: 0o600 }
    );
    vi.stubEnv("OMEGA_HOME", home);
    vi.stubEnv("OMEGA_PROFILE", undefined);
    vi.stubEnv("FIXTURE_PROVIDER_API_KEY", ENVIRONMENT_VALUE);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const jsonError = (status: number, message: string): string => `Model provider fixture failed: ${status} ${JSON.stringify({ error: { message } })}`;
  const held = [
    { source: "environment", value: ENVIRONMENT_VALUE },
    { source: "store", value: STORED_VALUE }
  ];

  it.each(held)("masks a held $source value in a 403 reason, JSON or plain text", ({ value }) => {
    for (const message of [jsonError(403, `Project ${value} has no access`), `Model provider fixture failed: 403 Project ${value} has no access`]) {
      const out = decorateTurnError(message);
      expect(out).toContain("Provider reason: Project [redacted] has no access");
      expect(out).not.toContain(value);
    }
  });

  it.each(held)("masks a held $source value in a 429 message", ({ value }) => {
    const out = decorateTurnError(jsonError(429, `Too many requests for ${value} today`));
    expect(out).toContain("Provider: Too many requests for [redacted] today");
    expect(out).not.toContain(value);
  });

  it.each(held)("masks a held $source value before the text is shortened", ({ value }) => {
    for (const [status, limit] of [[403, 160], [429, 180]] as const) {
      // One unbroken word, so the text is cut three characters into the value rather than at a space.
      const out = decorateTurnError(jsonError(status, `${"/".repeat(limit - 4)}${value}${"/".repeat(40)}`));
      expect(out).toMatch(/^Provider(?: reason)?: \//mu);
      expect(out).not.toContain(`/${value.slice(0, 3)}`);
    }
  });

  it("shows no provider text when the credential was rejected or revoked, and keeps the allowance", () => {
    const end = Date.now() + 86_400_000;
    for (const code of ["invalid_api_key", "token_revoked"]) {
      const body = JSON.stringify({ error: { message: "Fixture provider wording", code, resets_at: new Date(end).toISOString() } });
      const out = decorateTurnError(`Model provider fixture failed: 401 ${body}`);
      expect(out).not.toContain("Provider:");
      expect(out).not.toContain("Fixture provider wording");
      expect(out).toContain(`Allowance: free again ${atMoment(end)}`);
      expect(out.split("\n").at(-1)).toBe("Details withheld.");
    }
  });
});

describe("withoutQuotedText", () => {
  it("takes out the model's attempt and the person's words, and keeps the vendor's", () => {
    expect(withoutQuotedText('400 {"error":{"message":"See \'failed_generation\' for more.","failed_generation":"a \\"401\\" billing","code":"tool_use_failed"}}'))
      .toBe('400 {"error":{"message":"See \'failed_generation\' for more.",,"code":"tool_use_failed"}}');
    expect(withoutQuotedText('400 {"error":{"code":"c","failed_generation":"cut in the middle of billing \\')).toBe('400 {"error":{"code":"c",');
    expect(withoutQuotedText('422 {"detail":[{"msg":"Field required","input":{"messages":[{"content":"billing 401"}]}}]}')).toBe('422 {"detail":[{"msg":"Field required",');
    expect(withoutQuotedText("400 {\"message\":\"[{'msg': 'Extra inputs', 'input': 'billing 401'}]\"}")).toBe("400 {\"message\":\"[{'msg': 'Extra inputs', ");
    expect(withoutQuotedText("Input should be a string [type=string_type, input_value='billing 401']")).toBe("Input should be a string [type=string_type, ");
    expect(withoutQuotedText('400 {"error":{"message":"Too long","param":"input"}}')).toBe('400 {"error":{"message":"Too long","param":"input"}}');
  });
});

describe("isBareForbidden", () => {
  it.each("message msg error error_message error_description detail details reason description title hint info cause".split(" "))("finds the reason in the field %s", (field) => {
    expect(isBareForbidden(`Model provider m failed: 403 {"problem":{"${field}":"region_blocked"},"message":"Forbidden"}`)).toBe(false);
  });

  it.each([
    "403 Forbidden",
    'Model provider m failed: 403 {"error":{"message":"Forbidden","type":"invalid_request_error","param":null,"code":null}}',
    'Model provider m failed: 403 {"error":"access_denied","message":"Forbidden."}',
    'Model provider m failed: 403 {"reason":"permission denied","message":"Forbidden"}',
    'Model provider m failed: 403 {"title":"403 Forbidden","detail":""}',
    // A time or an id with a space in it is no reason.
    'Model provider m failed: 403 {"message":"Forbidden","timestamp":"2026-12-24 10:00:00"}',
    // As withoutQuotedText leaves it.
    'Model provider m failed: 403 {"message":"Forbidden",}'
  ])("is true when nothing else is said: %s", (message) => {
    expect(isBareForbidden(message)).toBe(true);
  });

  it.each([
    'Model provider m failed: 403 {"error":"Forbidden","message":"Your organization blocked this region"}',
    'Model provider m failed: 403 {"message":"Forbidden","reason":"region_blocked"}',
    'Model provider m failed: 403 {"error":"Forbidden","detail":"\u3053\u306e\u5730\u57df\u3067\u306f\u5229\u7528\u3067\u304d\u307e\u305b\u3093"}',
    'Model provider m failed: 403 {"error":"Forbidden","detail":"cut in the middle of a rea',
    'Model provider m failed: 403 {"error":{"message":"Access denied"}}',
    "Model provider m failed: 403 {}",
    `Model provider m failed: 403 {"message":"Forbidden","trace":"${"x".repeat(5_000)}"}`,
    'Model provider m failed: 400 {"message":"Forbidden"}'
  ])("is false when a reason is given, or it is no such reply: %s", (message) => {
    expect(isBareForbidden(message)).toBe(false);
  });
});

/** The body of a provider's error is not cut. A search that starts again at each character took minutes, and Ctrl-C had to wait. */
it.each([
  ["a string that never ends", `{"a":"${"x ".repeat(100_000)}`],
  ["the same after a name that never ends", `{"a:"${" a".repeat(100_000)}`],
  ["many strings that never end", `{${'"message":"'.repeat(20_000)}`],
  ["a long run of backslashes", `{"a":"${"\\".repeat(200_000)}`]
])("a large damaged reply is read at once: %s", (_shape, body) => {
  const started = performance.now();
  expect(decorateTurnError(withoutQuotedText(`Model provider m failed: 400 ${body}`))).toBe("Message failed.\nUse /model to choose another model.\nDetails withheld.");
  expect(decorateTurnError(withoutQuotedText(`Model provider m failed: 403 ${body}`))).toContain("the provider did not include a readable reason");
  expect(performance.now() - started).toBeLessThan(5_000);
}, 120_000);
