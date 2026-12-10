import { afterEach, describe, expect, it, vi } from "vitest";
import { modelCall } from "./model-call-deadline.js";
import { captureOneKeyGatewayEvidence, withOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

// Synthetic deadline fault schedules; no HTTP or real credentials.
afterEach(() => { vi.useRealTimers(); });
describe("R6F deadline reason replacement preserves attempt evidence", () => {
  for (const oneKey of [true, false]) {
    it(`${oneKey ? "one-key" : "ordinary"}: wrapped pre-header abort retains only the owning attempt snapshot`, async () => {
      vi.useFakeTimers();
      const snapshot = Object.freeze({ dispatched: "unknown" as const });
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => {
          const transportError = new TypeError("synthetic wrapped abort");
          reject(oneKey ? withOneKeyGatewayEvidence(transportError, snapshot) : transportError);
        }, { once: true });
      }));
      const call = modelCall(fetch, undefined, { timeoutMs: 10 });
      const pending = call.fetch("https://r6f.example.invalid", { signal: call.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(11);
      const result = await pending as Error & { gatewayEvidence?: unknown };
      expect(result.name).toBe("TimeoutError");
      expect(result.gatewayEvidence).toBe(oneKey ? snapshot : undefined);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }
  it("headers returned after a deadline retain their own snapshot on the selected timeout reason", async () => {
    vi.useFakeTimers();
    const answer = new Response("synthetic body", { headers: { "x-agentcc-dispatched": "true", "x-agentcc-request-id": "01J000000000000000000000002" } });
    const snapshot = captureOneKeyGatewayEvidence(answer);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Promise<Response>(resolve => { setTimeout(() => resolve(answer), 20); }));
    const call = modelCall(fetch, undefined, { timeoutMs: 10 });
    const pending = call.fetch("https://r6f.example.invalid", { signal: call.signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(21);
    const result = await pending as Error & { gatewayEvidence?: unknown };
    expect(result.name).toBe("TimeoutError");
    expect(result.gatewayEvidence).toBe(snapshot);
    expect(Object.isFrozen(result.gatewayEvidence)).toBe(true);
  });
});
