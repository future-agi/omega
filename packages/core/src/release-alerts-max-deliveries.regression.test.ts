import { describe, expect, it, vi } from "vitest";
import type { A2AAgentCardTrustProviderRotationAlertDeliveryPlan } from "./a2a-client.js";
import {
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore,
  type A2AAgentCardTrustProviderRotationAlertDispatcherOptions
} from "./release-alerts.js";

const timestamp = "2026-01-01T00:00:00.000Z";

function alertPlan(): A2AAgentCardTrustProviderRotationAlertDeliveryPlan {
  const sinks = [
    { id: "console", kind: "console" as const },
    { id: "webhook", kind: "webhook" as const, target: "https://alerts.example.test/rotation" },
    { id: "file", kind: "file" as const }
  ];
  return {
    id: "rotation-cap-plan",
    generatedAt: timestamp,
    fingerprint: "rotation-cap-fingerprint",
    historyId: "rotation-cap-history",
    cadence: "manual",
    sinks,
    deliveries: sinks.map((sink) => ({
      id: `delivery-${sink.id}`,
      sinkId: sink.id,
      sinkKind: sink.kind,
      alertId: "rotation-alert",
      alertCode: "rotation_not_ready",
      severity: "warning",
      title: "Rotation not ready",
      message: "Review the trust provider rotation.",
      dedupeKey: `rotation-cap-${sink.id}`,
      cadence: "manual",
      createdAt: timestamp
    })),
    suppressions: [],
    summary: {}
  };
}

function dispatchOptions() {
  const store = new InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore();
  const consoleWriter = vi.fn(async () => {});
  const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));
  // Keep the file transport in memory, including when this test runs against BASE.
  const fileSender = vi.fn(async () => ({ ok: true, transport: "custom" as const }));
  const options: A2AAgentCardTrustProviderRotationAlertDispatcherOptions = {
    dryRun: false,
    dispatchedAt: timestamp,
    store,
    consoleWriter,
    httpPost,
    senders: { file: fileSender }
  };
  return { options, store, consoleWriter, httpPost, fileSender };
}

function expectNoDelivery(harness: ReturnType<typeof dispatchOptions>): void {
  expect(harness.consoleWriter).not.toHaveBeenCalled();
  expect(harness.httpPost).not.toHaveBeenCalled();
  expect(harness.fileSender).not.toHaveBeenCalled();
}

describe("C04119: A2A rotation alert delivery cap", () => {
  it("records every eligible delivery as skipped when the live cap is zero", async () => {
    const plan = alertPlan();
    const harness = dispatchOptions();
    const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(plan, {
      ...harness.options,
      maxDeliveries: 0
    });

    expectNoDelivery(harness);
    expect(result.records.map((record) => record.deliveryId)).toEqual(plan.deliveries.map((delivery) => delivery.id));
    expect(result.records).toHaveLength(3);
    for (const record of result.records) {
      expect(record).toMatchObject({
        status: "skipped",
        error: "Delivery skipped: maxDeliveries is 0. Increase maxDeliveries to send alerts."
      });
    }
    expect(result.summary).toMatchObject({ attempts: 3, delivered: 0, failed: 0, skipped: 3, dryRun: 0 });
    expect(await harness.store.getDispatch(result.id)).toEqual(result);
  });

  it.each([-1, -0.5, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects invalid maxDeliveries=%s before delivery or persistence",
    async (maxDeliveries) => {
      const harness = dispatchOptions();
      await expect(dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(alertPlan(), {
        ...harness.options,
        maxDeliveries
      })).rejects.toThrow("Invalid maxDeliveries. Use a non-negative integer or omit it.");
      expectNoDelivery(harness);
      expect(await harness.store.listDispatches()).toEqual([]);
    }
  );

  it("rejects an invalid cap even when the plan is empty", async () => {
    const harness = dispatchOptions();
    await expect(dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan({ ...alertPlan(), deliveries: [] }, {
      ...harness.options,
      maxDeliveries: -1
    })).rejects.toThrow("Invalid maxDeliveries. Use a non-negative integer or omit it.");
    expectNoDelivery(harness);
    expect(await harness.store.listDispatches()).toEqual([]);
  });

  it.each([false, true])("preserves unlimited live delivery when cap is undefined (explicit=%s)", async (explicit) => {
    const harness = dispatchOptions();
    const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(alertPlan(), {
      ...harness.options,
      ...(explicit ? { maxDeliveries: undefined } : {})
    });
    expect(harness.consoleWriter).toHaveBeenCalledTimes(1);
    expect(harness.httpPost).toHaveBeenCalledTimes(1);
    expect(harness.fileSender).toHaveBeenCalledTimes(1);
    expect(result.summary).toMatchObject({ attempts: 3, delivered: 3, failed: 0, skipped: 0 });
  });

  it.each([1, 2, 3, 10])("preserves the existing positive cap %s", async (maxDeliveries) => {
    const plan = alertPlan();
    const harness = dispatchOptions();
    const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(plan, {
      ...harness.options,
      maxDeliveries
    });
    expect(result.records.map((record) => record.deliveryId)).toEqual(plan.deliveries.slice(0, maxDeliveries).map((delivery) => delivery.id));
    expect(result.summary).toMatchObject({ delivered: Math.min(maxDeliveries, 3), failed: 0, skipped: 0 });
    expect(harness.consoleWriter).toHaveBeenCalledTimes(1);
    expect(harness.httpPost).toHaveBeenCalledTimes(maxDeliveries >= 2 ? 1 : 0);
    expect(harness.fileSender).toHaveBeenCalledTimes(maxDeliveries >= 3 ? 1 : 0);
  });

  it("keeps dry-run as the default when the cap is omitted", async () => {
    const harness = dispatchOptions();
    const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(alertPlan(), {
      ...harness.options,
      dryRun: undefined
    });
    expectNoDelivery(harness);
    expect(result.dryRun).toBe(true);
    expect(result.summary).toMatchObject({ attempts: 3, dryRun: 3, delivered: 0, skipped: 0 });
  });

  it("preserves missing-sink diagnostics alongside zero-cap skips", async () => {
    const plan = alertPlan();
    const harness = dispatchOptions();
    const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan({
      ...plan,
      sinks: plan.sinks.filter((sink) => sink.id !== "webhook")
    }, { ...harness.options, maxDeliveries: 0 });
    expectNoDelivery(harness);
    expect(result.records.find((record) => record.sinkId === "webhook")).toMatchObject({
      status: "skipped",
      error: "A2A trust rotation alert sink not found: webhook"
    });
    expect(result.summary).toMatchObject({ skipped: 3, delivered: 0 });
  });
});
