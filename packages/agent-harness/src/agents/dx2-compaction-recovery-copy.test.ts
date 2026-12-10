import { describe, expect, it } from "vitest";
import { OmegaAgentCompactionError } from "./compaction-budget.js";
import type { OmegaAgentCompactionRefusal } from "./types.js";

const refusal = (reason: OmegaAgentCompactionRefusal["reason"]): OmegaAgentCompactionRefusal => ({
  code: "OMEGA_COMPACTION_REFUSED", reason, summaryCalls: 2, consecutiveFailures: 2, maxSummaryCalls: 14, maxConsecutiveFailures: 2,
});

// DX2 parity F1: no summary error or response is retained for the user to inspect, so the recovery text must
// name only actions the user can take.
describe("compaction stop recovery text names only actions the user can take", () => {
  it.each(["consecutive_failures", "summary_unavailable"] as const)("%s does not ask the user to inspect an unretained provider failure", (reason) => {
    const message = new OmegaAgentCompactionError(refusal(reason)).message;
    expect(message).not.toMatch(/inspect the (provider response|failure)/iu);
    expect(message).toContain("The last committed transcript is retained.");
    expect(message).toContain("new invocation");
  });

  it("keeps the counters and the no-further-helper guarantee for repeated failures", () => {
    const message = new OmegaAgentCompactionError(refusal("consecutive_failures")).message;
    expect(message).toContain("Context compaction refused (consecutive_failures); summary calls 2/14, consecutive failures 2/2.");
    expect(message).toContain("no further helper is dispatched in this invocation");
  });
});
