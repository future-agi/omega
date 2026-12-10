import { describe, expect, it } from "vitest";
import {
  BENCHMARK_ROUTE_CHANGED_FAILURE,
  FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE,
  hostOriginatedTurnFailureCard,
} from "./live-controller-host-failure.js";

describe("closed-set failure message custody", () => {
  it("renders exactly the message it checked, with only one accessor read", () => {
    const privateText = ["private", "phrase", String(Date.now())].join(" ");
    let reads = 0;
    const error = new Error();
    Object.defineProperty(error, "message", {
      get() { return ++reads === 1 ? BENCHMARK_ROUTE_CHANGED_FAILURE : privateText; },
    });
    const card = hostOriginatedTurnFailureCard(error);
    expect(card).toBe(`${BENCHMARK_ROUTE_CHANGED_FAILURE}\n[TUI-TURN-001]`);
    expect(card).not.toContain(privateText);
    expect(reads).toBe(1);
  });

  it("fails closed when inspecting a message or name throws", () => {
    for (const field of ["message", "name"] as const) {
      const error = new Error(FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE);
      Object.defineProperty(error, field, { get() { throw new Error("unreadable fixture field"); } });
      expect(hostOriginatedTurnFailureCard(error)).toBeUndefined();
    }
    const { proxy, revoke } = Proxy.revocable(new Error(), {});
    revoke();
    expect(hostOriginatedTurnFailureCard(proxy)).toBeUndefined();
  });

  it("rejects an Error subclass even when it inherits the default Error name", () => {
    class ProviderFailure extends Error {}
    const error = new ProviderFailure(FINAL_WORKFLOW_RECEIPT_NOT_PERSISTED_FAILURE);
    expect(error.name).toBe("Error");
    expect(hostOriginatedTurnFailureCard(error)).toBeUndefined();
  });

  it("never coerces an unchecked message into approved copy", () => {
    let coerced = false;
    const error = new Error();
    Object.defineProperty(error, "message", { value: {
      toString() { coerced = true; return BENCHMARK_ROUTE_CHANGED_FAILURE; },
    } });
    expect(hostOriginatedTurnFailureCard(error)).toBeUndefined();
    expect(coerced).toBe(false);
  });
});
