// Core-mirrored gateway row; synthetic keys and injected fetch only. No live gateway requests.
import { describe, expect, it, vi } from "vitest";
import { checkStudioKey } from "./key-check.js";
import * as oneKey from "./one-key.js";

const CODE = "future_agi_credits_off";
const REMEDY = "Turn on Future AGI credits or add your own provider key.";
const KEY = ["sk", "agentcc", "credits-off-unit-not-real"].join("-");
const body = (code: unknown = CODE) => ({ error: { code, type: "managed_credits_exhausted", message: `untrusted gateway prose ${KEY}` } });

describe("Core mirror: credits switched off", () => {
  it("keeps the credits-off row deeply frozen in the Core mirror", () => {
    const row: unknown = Reflect.get(oneKey.ONE_KEY_REFUSAL_CODES, CODE);
    expect(row).toEqual({ status: 403, retry: "no-retry" });
    expect(Object.isFrozen(oneKey.ONE_KEY_REFUSAL_CODES)).toBe(true);
    expect(Object.isFrozen(row)).toBe(true);
  });

  it("has no Studio-only extra map once Core owns credits-off", () => {
    expect(Reflect.get(oneKey, "STUDIO_GATEWAY_EXTRA_CODES")).toBeUndefined();
    expect(Object.hasOwn(oneKey.ONE_KEY_REFUSAL_CODES, CODE)).toBe(true);
  });

  it("admits the credits-off code only on its contracted 403 status", () => {
    for (const status of [403, 400, 401, 402, 429, 503]) {
      const refusal = oneKey.oneKeyRefusal(status, body());
      expect(refusal).toEqual(status === 403 ? { says: REMEDY, kept: false } : {
        says: oneKey.ONE_KEY_MESSAGES.ONE_KEY_GATEWAY_REFUSED, kept: ![400, 401, 403].includes(status)
      });
      expect(JSON.stringify(refusal)).not.toContain(KEY);
      expect(JSON.stringify(refusal)).not.toContain("untrusted gateway prose");
    }
  });

  it("preserves mirrored rows and status fallbacks without prototype or type matches", () => {
    const generic = { says: oneKey.ONE_KEY_MESSAGES.ONE_KEY_GATEWAY_REFUSED, kept: false };
    expect(oneKey.oneKeyRefusal(403, { error: { type: CODE } })).toEqual(generic);
    expect(oneKey.oneKeyRefusal(403, { error: Object.create({ code: CODE }) })).toEqual(generic);
    for (const code of ["note", "constructor", "toString", "__proto__", "unknown", null, {}]) {
      expect(oneKey.oneKeyRefusal(403, body(code))).toEqual(generic);
    }
    expect(oneKey.oneKeyRefusal(402, { error: { type: CODE } })).toEqual({ ...generic, kept: true });
    expect(oneKey.oneKeyRefusal(403, { error: { code: "permission_denied", type: CODE } }))
      .toEqual({ says: oneKey.ONE_KEY_SAYS.notAvailable, kept: false });
    expect(oneKey.oneKeyRefusal(403, { error: { code: "managed_credits_exhausted", type: CODE } }))
      .toEqual(generic);
  });

  it("refuses the key on one non-spending request, without retry or retaining it as unreachable", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body()), {
      status: 403, headers: { "content-type": "application/json" }
    }));
    const result = await checkStudioKey(oneKey.ONE_KEY_PROVIDER, KEY, {
      fetch: send, env: { AGENTCC_BASE_URL: "https://credits-off.invalid/v1" }
    });
    expect(result).toEqual({ outcome: "refused", why: REMEDY });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("https://credits-off.invalid/v1/models", expect.objectContaining({ method: "GET", redirect: "error" }));
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain("untrusted gateway prose");
  });
});
