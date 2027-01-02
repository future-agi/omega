import { expect, it, vi } from "vitest";
import { legacyServiceLifetime, resolveEngineeringEffort, resolveRetryEffort, settleServiceLeases } from "./index.js";

it("distinguishes the requested alias from the actual provider level", () => {
  const claude = { vendor: "anthropic", model: "claude-opus-5-6" };
  expect(resolveEngineeringEffort(claude, "ultra", { automated: true })).toMatchObject({ requested: "ultra", level: "xhigh", fellBack: true });
  expect(resolveEngineeringEffort(claude, "max", { automated: true }).level).toBe("xhigh");
  expect(resolveEngineeringEffort(claude, "max").level).toBe("max");
  expect(resolveEngineeringEffort(claude, "ultra").level).toBe("xhigh");
  expect(resolveEngineeringEffort({ model: "grok-4.7-build-fast", vendor: "xai" }).level).toBe("high");
  expect(resolveEngineeringEffort({ vendor: "openai", model: "gpt-6.3-astra" }, "ultra")).toMatchObject({ requested: "ultra", level: "ultra" });
  expect(resolveEngineeringEffort({ vendor: "anthropic", model: "claude-sonnet-5-6" }).level).toBe("high");
});

it("never increases effort on timeouts or retries refusals", () => {
  expect(resolveRetryEffort("high", "timeout")).toBe("high");
  expect(resolveRetryEffort("high", "failed_check")).toBe("xhigh");
  expect(resolveRetryEffort("xhigh", "regression")).toBe("xhigh");
  expect(resolveRetryEffort("high", "refused")).toBeUndefined();
});

it("checks ownership and consent before handoff and isolates failed cleanup", async () => {
  const run = { id: "job", pid: 12, startTimeMs: 1, lifetime: "run" as const };
  const handoff = { id: "web", pid: 13, startTimeMs: 1, lifetime: "handoff" as const };
  const host = { inContainer: true, owns: async ({ pid }: { pid: number }) => pid !== 14,
    healthCheck: vi.fn(async () => true), terminate: vi.fn(async () => true) };
  expect((await settleServiceLeases([run, handoff, { ...run, pid: 14 }], host)).map(row => row.status))
    .toEqual(["terminated", "healthy", "stale"]);
  expect(host.terminate).toHaveBeenCalledExactlyOnceWith(run);
  expect((await settleServiceLeases([handoff], { ...host, inContainer: false }))[0]?.status).toBe("failed");
  expect(host.healthCheck).toHaveBeenCalledTimes(1);
  expect(legacyServiceLifetime(false, "1")).toBe("run");
  expect(legacyServiceLifetime(true, "1")).toBe("handoff");
});
