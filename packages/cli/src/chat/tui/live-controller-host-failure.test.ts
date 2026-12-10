/**
 * The closed set of host-originated turn failures (live-controller-host-failure.ts): the operator reads the sentence
 * the product wrote, and every other failure keeps its withheld detail.
 */
import { describe, expect, it } from "vitest";
import {
  BENCHMARK_ROUTE_CHANGED_FAILURE,
  FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE,
  hostOriginatedTurnFailureCard,
} from "./live-controller-host-failure.js";

describe("hostOriginatedTurnFailureCard", () => {
  it("is the thrown sentence and the stable turn code for each closed-set sentence", () => {
    expect(hostOriginatedTurnFailureCard(new Error(FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE)))
      .toBe("Final workflow receipt could not be persisted.\n[TUI-TURN-001]");
    expect(hostOriginatedTurnFailureCard(new Error(BENCHMARK_ROUTE_CHANGED_FAILURE)))
      .toBe("Benchmark runtime route changed after its first provider dispatch.\n[TUI-TURN-001]");
  });

  it("never shows the error's cause, even when the cause carries a credential or a local path", () => {
    const secret = ["sk", "ant", "host", "failure", "cause"].join("-");
    const card = hostOriginatedTurnFailureCard(new Error(FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE, {
      cause: new Error(`store refused Bearer ${secret} at /Users/alice/.omega/connect.json`),
    }));
    expect(card).toBe("Final workflow receipt could not be persisted.\n[TUI-TURN-001]");
    expect(card).not.toContain(secret);
    expect(card).not.toContain("/Users/alice");
  });

  it("keeps the withheld card for a message that merely contains a closed-set sentence", () => {
    expect(hostOriginatedTurnFailureCard(new Error(`${FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE} upstream said no`)))
      .toBeUndefined();
    expect(hostOriginatedTurnFailureCard(new Error(`provider echo: ${BENCHMARK_ROUTE_CHANGED_FAILURE}`))).toBeUndefined();
    expect(hostOriginatedTurnFailureCard(new Error("Final workflow receipt could not be persisted: receipt is invalid.")))
      .toBeUndefined();
    expect(hostOriginatedTurnFailureCard(new Error(` ${BENCHMARK_ROUTE_CHANGED_FAILURE}`))).toBeUndefined();
  });

  it("keeps the withheld card for a subclass, a non-Error throw and an unrelated failure", () => {
    class ProviderError extends Error {}
    const subclass = new ProviderError(FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE);
    subclass.name = "ProviderError";
    expect(hostOriginatedTurnFailureCard(subclass)).toBeUndefined();
    expect(hostOriginatedTurnFailureCard(FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE)).toBeUndefined();
    expect(hostOriginatedTurnFailureCard({ message: BENCHMARK_ROUTE_CHANGED_FAILURE })).toBeUndefined();
    expect(hostOriginatedTurnFailureCard(undefined)).toBeUndefined();
    expect(hostOriginatedTurnFailureCard(new Error("upstream refused"))).toBeUndefined();
  });
});
