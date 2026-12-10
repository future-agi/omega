// OK6B: gateway r4 words and catalogue-header parity. Synthetic keys; injected fetch only.
import { describe, expect, it, vi } from "vitest";
import { checkStudioKey } from "./key-check.js";
import * as oneKey from "./one-key.js";

const KEY = ["sk", "agentcc", "r6b-unit-not-real"].join("-");
const RAW = `untrusted gateway prose ${KEY}`;
const GENERIC = "The gateway refused this request.";
const CAP = "A spending cap was reached. An organization Owner or Admin can raise it. Lower max_tokens for a request above a minute or hour cap; contact support for the new-organization daily cap.";
const WAIT = "The spending window is full. Try again after 7 seconds.";
const UNPRICED = "This model has no Future AGI credit price yet. Choose a priced model or use your own provider key.";
const AMBIGUOUS = "This model name is offered by several providers. Choose a provider-prefixed model ID; Studio will not choose a provider or switch the payer.";
const UNSUPPORTED = "This request uses a field or resource Future AGI credits do not support. Change it or use your own provider route.";
const HINTS = { limit_source: "agentcc_spend_guard", remedy_hint: "retry" };
const rows = [
  { code: "managed_model_unpriced", status: 403, says: UNPRICED },
  { code: "managed_model_ambiguous", status: 400, says: AMBIGUOUS },
  { code: "managed_resource_unsupported", status: 400, says: UNSUPPORTED }
] as const;
const body = (code: unknown, metadata: unknown = {}, param: unknown = undefined) => ({
  error: { code, metadata, param, type: "invalid_api_key", message: RAW }, message: RAW
});
const generic = (status: number) => ({ says: GENERIC, kept: ![400, 401, 403].includes(status) });

async function checkOnce(status: number, answer: unknown, retryAfter: string | null = "7") {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(answer), {
    status, headers: { "content-type": "application/json", ...(retryAfter === null ? {} : { "Retry-After": retryAfter }) }
  }));
  const result = await checkStudioKey(oneKey.ONE_KEY_PROVIDER, KEY, {
    fetch: send, env: { AGENTCC_BASE_URL: "https://r6b.invalid/v1" }
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("https://r6b.invalid/v1/models", expect.objectContaining({ method: "GET", redirect: "error" }));
  expect(JSON.stringify(result)).not.toContain(KEY);
  expect(JSON.stringify(result)).not.toContain(RAW);
  return result;
}

describe("OK6B catalogue check forwards only the response Retry-After", () => {
  it("OK6B-001 gives the filled-window seven-second wait on the key-check path", async () => {
    const answer = body("managed_spend_velocity", HINTS);
    expect(await checkOnce(429, answer)).toEqual({ outcome: "unreachable", why: WAIT });
    expect(oneKey.oneKeyRefusal(429, answer, "7")).toEqual({ says: WAIT, kept: true });
  });

  it("OK6B-002 never promises a retry for minute, hour, daily or metadata-free caps", async () => {
    for (const metadata of [undefined, {}, { remedy_hint: "retry" }, { limit_source: "agentcc_spend_guard" },
      { ...HINTS, reason: "request_exceeds_minute_cap" }, { ...HINTS, reason: "request_exceeds_hour_cap" },
      { ...HINTS, reason: "new_org_daily_cap" }, { ...HINTS, remedy_hint: "raise_cap" }]) {
      const answer = body("managed_spend_velocity", metadata);
      expect(await checkOnce(429, answer)).toEqual({ outcome: "unreachable", why: CAP });
      expect(oneKey.oneKeyRefusal(429, answer, "7")).toEqual({ says: CAP, kept: true });
      expect(CAP).not.toMatch(/retry|try again|wait.*seconds/i);
    }
  });

  it("OK6B-003 never echoes a malformed header or substitutes body-only retry evidence", async () => {
    for (const header of [null, "0", "-1", "1.5", "7, 8", RAW]) {
      expect(await checkOnce(429, body("managed_spend_velocity", { ...HINTS, retry_after: 7, headers: { "retry-after": "7" } }), header))
        .toEqual({ outcome: "unreachable", why: CAP });
    }
  });
});

describe("OK6B gateway r4 contract additions", () => {
  it("OK6B-004 binds three frozen terminal tuples without changing the Core r6b mirror", () => {
    // When Core exports r4, delete the Studio map. These literal tuple/copy controls stay unchanged.
    const additions: unknown = Reflect.get(oneKey, "STUDIO_GATEWAY_R4_CODES");
    if (additions !== undefined) {
      expect(Object.isFrozen(additions)).toBe(true);
      expect(Object.keys(additions as object).sort()).toEqual(rows.map(row => row.code).sort());
      for (const row of rows) expect(Object.hasOwn(oneKey.ONE_KEY_REFUSAL_CODES, row.code)).toBe(false);
    }
    for (const row of rows) {
      const tuple: unknown = additions === undefined ? Reflect.get(oneKey.ONE_KEY_REFUSAL_CODES, row.code)
        : Reflect.get(additions as object, row.code);
      expect(tuple).toEqual({ status: row.status, retry: "no-retry" });
      expect(Object.isFrozen(tuple)).toBe(true);
    }
  });

  for (const row of rows) {
    it(`OK6B-005 ${row.status}/${row.code} has fixed terminal words even with Retry-After`, async () => {
      const answer = body(row.code, { model: RAW, reason: "unpriced", headers: { authorization: KEY } });
      for (const header of [undefined, null, "7", RAW]) {
        const refusal = oneKey.oneKeyRefusal(row.status, answer, header);
        expect(refusal).toEqual({ says: row.says, kept: false });
        expect(refusal.says).not.toMatch(/retry|try again|wait.*seconds|https?:\/\//i);
        expect(refusal.says).not.toContain(RAW);
        expect(refusal.says).not.toContain(KEY);
      }
      expect(await checkOnce(row.status, answer)).toEqual({ outcome: "refused", why: row.says });
    });

    it(`OK6B-006 ${row.code} on every wrong status is generic despite hints and headers`, async () => {
      const answer = body(row.code, { ...HINTS, reason: "unpriced", candidates: ["acme/safe"] }, "messages.content");
      for (const status of [400, 401, 402, 403, 404, 409, 422, 429, 503, 504].filter(value => value !== row.status)) {
        expect(oneKey.oneKeyRefusal(status, answer, "7")).toEqual(generic(status));
        expect(await checkOnce(status, answer)).toEqual({ outcome: generic(status).kept ? "unreachable" : "refused", why: GENERIC });
      }
    });
  }

  it("OK6B-007 filters hostile candidates, deduplicates and offers at most eight explicit choices", async () => {
    const safe = Array.from({ length: 10 }, (_, i) => `acme/model-${i}`);
    const candidates = [RAW, "<script>alert(1)</script>", "https://evil.invalid/model", "acme/model\n", 7, null,
      "acme/" + "x".repeat(129), "a".repeat(65) + "/model", "acme/nested/model", "acme/model?key=x",
      ...safe.flatMap(value => [value, value])];
    const answer = body("managed_model_ambiguous", { model: RAW, candidates, other: RAW });
    const says = `${AMBIGUOUS} Choices: ${safe.slice(0, 8).join(", ")}.`;
    expect(oneKey.oneKeyRefusal(400, answer, "7")).toEqual({ says, kept: false });
    expect(await checkOnce(400, answer)).toEqual({ outcome: "refused", why: says });
    expect(oneKey.oneKeyRefusal(400, body("managed_model_ambiguous", { candidates: ["acme/M-1.2:fast", "other/model_v2"] })).says)
      .toBe(`${AMBIGUOUS} Choices: acme/M-1.2:fast, other/model_v2.`);
  });

  it("OK6B-010 never offers a candidate that carries a one-key shaped string (OK6B-SOL-001)", async () => {
    const answer = body("managed_model_ambiguous", { candidates: ["acme/" + KEY, "acme/" + KEY.toUpperCase(), "acme/model-a"] });
    const says = `${AMBIGUOUS} Choices: acme/model-a.`;
    expect(oneKey.oneKeyRefusal(400, answer, "7")).toEqual({ says, kept: false });
    const checked = await checkOnce(400, answer);
    expect(checked).toEqual({ outcome: "refused", why: says });
    expect(JSON.stringify(checked).toLowerCase()).not.toContain(oneKey.ONE_KEY_PREFIX);
  });

  it("OK6B-008 omits malformed, inherited or noncandidate body fields", () => {
    for (const metadata of [undefined, null, {}, [], "acme/model", { candidates: RAW }, { candidates: [RAW, null, 7] },
      Object.create({ candidates: ["acme/safe"] })]) {
      expect(oneKey.oneKeyRefusal(400, body("managed_model_ambiguous", metadata), "7"))
        .toEqual({ says: AMBIGUOUS, kept: false });
    }
    expect(oneKey.oneKeyRefusal(400, { error: Object.assign(Object.create({ metadata: { candidates: ["acme/safe"] } }), { code: "managed_model_ambiguous" }) }).says)
      .toBe(AMBIGUOUS);
  });

  it("OK6B-009 only names an own conservative field path for an unsupported resource", async () => {
    const says = `${UNSUPPORTED} Field: messages.content.`;
    const answer = body("managed_resource_unsupported", { param: RAW }, "messages.content");
    expect(oneKey.oneKeyRefusal(400, answer, "7")).toEqual({ says, kept: false });
    expect(await checkOnce(400, answer)).toEqual({ outcome: "refused", why: says });
    for (const param of [RAW, "x\n", "<img src=x>", "https://evil.invalid", "field[0]", "field..name", "a".repeat(129), null, 7, {}]) {
      const hostile = body("managed_resource_unsupported", { param: "safe.path" }, param);
      expect(oneKey.oneKeyRefusal(400, hostile, "7")).toEqual({ says: UNSUPPORTED, kept: false });
      expect(await checkOnce(400, hostile)).toEqual({ outcome: "refused", why: UNSUPPORTED });
    }
    expect(oneKey.oneKeyRefusal(400, { error: Object.assign(Object.create({ param: "safe.path" }), { code: "managed_resource_unsupported" }) }).says)
      .toBe(UNSUPPORTED);
  });

  it("OK6B-010 never admits inherited codes, error.type or prototype names", () => {
    for (const row of rows) {
      for (const answer of [{ error: { type: row.code } }, { error: Object.create({ code: row.code }) }, Object.create(body(row.code)),
        body("constructor"), body("__proto__"), body("toString")]) {
        expect(oneKey.oneKeyRefusal(row.status, answer, "7")).toEqual(generic(row.status));
      }
    }
  });

  it("OK6B-011 mapping makes no calls or automatic payer change", () => {
    const send = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    try {
      for (const row of rows) oneKey.oneKeyRefusal(row.status, body(row.code, { candidates: ["acme/model", "other/model"] }), "7");
      expect(send).not.toHaveBeenCalled();
    } finally { send.mockRestore(); }
  });
});
