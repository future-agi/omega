import { ModelStreamInterruptedError } from "@omega/core";
import { describe, expect, it } from "vitest";
import { isAuthError, isEntitlementError } from "./auth-error-hint.js";
import { describeFailoverFailure, isVendorBrownout } from "./durable-turn.js";
import { withoutStreamCounts } from "./stream-counts.js";
import { turnRetryReason } from "./tui/turn-retry.js";

const cut = (events: number, bytes: number): Error =>
  new ModelStreamInterruptedError(
    "m",
    "chat.completions",
    "finish_reason",
    `Model provider m stream interrupted after ${events} event(s) (${bytes} bytes) (chat.completions).`,
  );

describe("an answer that was cut after some events", () => {
  it.each([401, 402, 403, 404, 429, 500, 503, 529])("%i events or bytes are no status", (count) => {
    for (const error of [cut(count, 90_000), cut(3, count)]) {
      expect(isVendorBrownout(error)).toBe(false);
      expect(isAuthError(error.message)).toBe(false);
      expect(isEntitlementError(error.message)).toBe(false);
      expect(turnRetryReason(error)).toBe(turnRetryReason(cut(3, 90_000)));
      expect(describeFailoverFailure(error)).toBe(describeFailoverFailure(cut(3, 90_000)));
    }
  });

  it("a status beside the counts is still read", () => {
    const refused = Object.assign(cut(3, 90), { status: 503 });
    expect(isVendorBrownout(refused)).toBe(true);
    expect(withoutStreamCounts("HTTP 503: try later")).toBe("HTTP 503: try later");
  });
});
