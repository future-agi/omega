// ONEKEY-STUDIO-PARITY-r5: pure mapping and injected-fetch controls only; no real keys or network.
import { describe, expect, it, vi } from "vitest";
import { checkStudioKey } from "./key-check.js";
import { ONE_KEY_MESSAGES, ONE_KEY_PROVIDER, ONE_KEY_REFUSAL_CODES, oneKeyRefusal } from "./one-key.js";

const GENERIC = "The gateway refused this request.";
const IN_FLIGHT = "Future AGI credits are briefly held by calls in flight; try again in a moment.";
const INSUFFICIENT = "Not enough Future AGI credits for this request. Top up credits in the Future AGI console or try a smaller request.";
const BILLING = "Future AGI billing is temporarily unavailable; retry shortly.";
const CREDITS_OFF = "Turn on Future AGI credits or add your own provider key.";
const KEY = ["sk", "agentcc", "parity-r5-unit-not-real"].join("-");
const RAW = `untrusted gateway prose ${KEY}`;
const STATUSES = [307, 400, 401, 402, 403, 404, 418, 429, 500, 503, 599] as const;
const IN_FLIGHT_HINTS = { limit_source: "agentcc_in_flight", remedy_hint: "retry" };
const body = (code: unknown, metadata: unknown = {}) => ({ error: { code, metadata, type: "invalid_api_key", message: RAW } });
const generic = (status: number) => ({ says: GENERIC, kept: ![400, 401, 403].includes(status) });
const notTransient: readonly unknown[] = [
  undefined, null, {}, [], "retry", 1,
  { limit_source: "agentcc_in_flight" }, { remedy_hint: "retry" },
  { limit_source: "agentcc_in_flight", remedy_hint: "add_credits" },
  { limit_source: "agentcc_credits", remedy_hint: "retry" },
  { limit_source: "AGENTCC_IN_FLIGHT", remedy_hint: "retry" },
  { limit_source: "agentcc_in_flight", remedy_hint: " retry" },
  { limit_source: true, remedy_hint: "retry" },
  Object.create(IN_FLIGHT_HINTS),
  Object.assign(Object.create({ remedy_hint: "retry" }), { limit_source: "agentcc_in_flight" }),
  Object.assign(Object.create({ limit_source: "agentcc_in_flight" }), { remedy_hint: "retry" })
];
const knownPairs = Object.entries(ONE_KEY_REFUSAL_CODES).flatMap(([code, contract]) => typeof contract === "object" ? [[code, contract] as const] : []);

describe("r5 exact (HTTP status, own error.code) parity", () => {
  it("PARITY-004 requires BOTH own in-flight hints, otherwise offers top-up or a smaller request", () => {
    expect(oneKeyRefusal(402, body("managed_credits_insufficient", IN_FLIGHT_HINTS)))
      .toEqual({ says: IN_FLIGHT, kept: true });
    for (const metadata of notTransient) {
      expect(oneKeyRefusal(402, body("managed_credits_insufficient", metadata)))
        .toEqual({ says: INSUFFICIENT, kept: true });
    }
    // The hints never change the exhausted code into an in-flight refusal.
    expect(oneKeyRefusal(402, body("managed_credits_exhausted", IN_FLIGHT_HINTS)))
      .toEqual({ says: "Out of Future AGI credits. Add credit on Settings Billing; on a grant-only install ask its operator to grant credit; alternatively use your own provider key on Gateway Providers.", kept: true });
  });

  it("PARITY-027 says billing is unavailable, calls are paused and to try again later", () => {
    expect(oneKeyRefusal(503, body("managed_billing_unavailable"))).toEqual({ says: BILLING, kept: true });
  });

  it("PARITY-043 preserves the existing credits-off remedy on 403 only", () => {
    expect(oneKeyRefusal(403, body("future_agi_credits_off"))).toEqual({ says: CREDITS_OFF, kept: false });
    for (const status of STATUSES.filter((status) => status !== 403)) {
      expect(oneKeyRefusal(status, body("future_agi_credits_off"))).toEqual(generic(status));
    }
  });

  it("PARITY-056/102/111/116/121 uses only the generic words for every unknown status/code pair", () => {
    expect(ONE_KEY_MESSAGES.ONE_KEY_GATEWAY_REFUSED).toBe(GENERIC);
    for (const status of STATUSES) {
      for (const code of ["not_listed", "note", "constructor", "toString", "__proto__", "", null, {}, 429]) {
        expect(oneKeyRefusal(status, body(code, { ...IN_FLIGHT_HINTS, reason: "future_agi_api_key", resets_at: RAW })))
          .toEqual(generic(status));
      }
      for (const answer of [undefined, null, [], {}, { error: null }, { error: { type: "invalid_api_key" } },
        { error: Object.create({ code: "invalid_api_key" }) }, Object.create({ error: { code: "invalid_api_key" } })]) {
        expect(oneKeyRefusal(status, answer)).toEqual(generic(status));
      }
    }
  });

  it("PARITY-056 rejects EVERY mirrored code on every tested wrong status", () => {
    expect(knownPairs).toHaveLength(49);
    for (const [code, contract] of knownPairs) {
      for (const status of STATUSES.filter((status) => status !== contract.status)) {
        expect(oneKeyRefusal(status, body(code, { ...IN_FLIGHT_HINTS, reason: "future_agi_api_key", resets_at: RAW })), `${status}/${code}`)
          .toEqual(generic(status));
      }
    }
  });

  it("preserves admitted auth, permission, budget, reset and rate-limit remedies", () => {
    const rows = [
      [401, "invalid_api_key", "The gateway did not accept this key. Check it on Gateway > API Keys.", false],
      [403, "key_scope_denied", "This key is not authorized for this operation. Use a key authorized for this operation or have an authorized administrator issue an appropriately scoped key.", false],
      [403, "permission_denied", "The gateway refused this model or resource for now. Choose a managed model with supported pricing, or use your own provider key. If an access or IP policy blocks it, ask an authorized administrator to review that policy.", false],
      [402, "agent_budget_exhausted", "This agent's budget is used up. Raise the run budget or start a new run; a call-only budget may also be lowered by reducing max_tokens or choosing a cheaper model. Administrative ceilings need an authorized policy change.", true],
      [429, "budget_exceeded", "A gateway budget has been reached. Ask an authorized administrator to raise the binding budget.", true],
      [429, "org_budget_exceeded", "Your organization's budget or daily cap has been reached. Ask an authorized administrator to raise the binding budget or daily cap.", true],
      [429, "managed_spend_velocity", "A spending cap was reached. An organization Owner or Admin can raise it. Lower max_tokens for a request above a minute or hour cap; contact support for the new-organization daily cap.", true],
      [429, "rate_limit_exceeded", "The Future AGI gateway is limiting calls on this key; try again shortly.", true]
    ] as const;
    for (const [status, code, says, kept] of rows) {
      expect(oneKeyRefusal(status, body(code))).toEqual({ says, kept });
      if (["agent_budget_exhausted", "budget_exceeded", "org_budget_exceeded"].includes(code)) {
        expect(oneKeyRefusal(status, body(code, { resets_at: RAW }))).toEqual({ says: `${says} Or wait for the budget to reset.`, kept });
      }
    }
    for (const reason of ["future_agi_api_key", "not_a_gateway_key"]) {
      expect(oneKeyRefusal(401, body("invalid_api_key", { reason })))
        .toEqual({ says: ONE_KEY_MESSAGES.ONE_KEY_NOT_A_GATEWAY_KEY, kept: false });
    }
  });
});

describe("r5 no Studio retry, no raw body and no key in the refusal", () => {
  it("checks once for transient, insufficient, billing, credits-off and every unknown or wrong-status pair", async () => {
    const cases: Array<{ status: number; answer: unknown; says: string; kept: boolean }> = [
      { status: 402, answer: body("managed_credits_insufficient", IN_FLIGHT_HINTS), says: "Future AGI credits are briefly held by calls in flight; try again after 1 seconds.", kept: true },
      { status: 402, answer: body("managed_credits_insufficient"), says: INSUFFICIENT, kept: true },
      { status: 503, answer: body("managed_billing_unavailable"), says: BILLING, kept: true },
      { status: 403, answer: body("future_agi_credits_off"), says: CREDITS_OFF, kept: false }
    ];
    for (const status of STATUSES) {
      cases.push({ status, answer: body("not_listed"), ...generic(status) });
      for (const [code, contract] of knownPairs) {
        if (status !== contract.status) cases.push({ status, answer: body(code, IN_FLIGHT_HINTS), ...generic(status) });
      }
    }
    for (const { status, answer, says, kept } of cases) {
      const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(answer), {
        status, headers: { "content-type": "application/json", "retry-after": "1" }
      }));
      const result = await checkStudioKey(ONE_KEY_PROVIDER, KEY, { fetch: send, env: { AGENTCC_BASE_URL: "https://parity.invalid/v1" } });
      expect(result).toEqual({ outcome: kept ? "unreachable" : "refused", why: says });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith("https://parity.invalid/v1/models", expect.objectContaining({ method: "GET", redirect: "error" }));
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(JSON.stringify(result)).not.toContain(RAW);
    }
  });
});
