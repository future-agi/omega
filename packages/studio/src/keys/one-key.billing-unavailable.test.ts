// Core mirror: the gateway's 503 managed_billing_unavailable refusal. Synthetic bodies only; no live gateway requests.
import { describe, expect, it } from "vitest";
import * as oneKey from "./one-key.js";

const SAYS = "Future AGI billing is temporarily unavailable; retry shortly.";

describe("managed_billing_unavailable", () => {
  it("a 503 managed_billing_unavailable refusal says Future AGI billing is temporarily unavailable", () => {
    for (const reason of ["account_state_missing", "redis_unavailable"]) {
      const answer = { error: { code: "managed_billing_unavailable", type: "payment_required", message: `gateway prose ${reason}`, metadata: { reason } } };
      for (const retryAfter of [undefined, null, "2"]) {
        const refusal = oneKey.oneKeyRefusal(503, answer, retryAfter);
        expect(refusal).toEqual({ says: SAYS, kept: true });
        expect(refusal.says).not.toContain(reason);
      }
    }
  });

  it("admits the code only on its contracted 503 status", () => {
    const refusal = oneKey.oneKeyRefusal(402, { error: { code: "managed_billing_unavailable" } });
    expect(refusal.says).toBe(oneKey.ONE_KEY_MESSAGES.ONE_KEY_GATEWAY_REFUSED);
  });
});
