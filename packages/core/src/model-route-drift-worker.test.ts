import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileModelRoutePolicyDriftWorkerRunStore,
  InMemoryModelRoutePolicyStore,
  createModelRouteOptimizationRecommendation,
  dispatchModelRoutePolicyDriftAlertDeliveryPlan,
  modelRoutePolicyDriftWorkerDueState,
  planModelRoutePolicyApplication,
  runModelRoutePolicyDriftWorkerCycle,
  summarizeModelRoutePolicyDriftWorkerRun,
  traceEvent,
  type ModelRoutePolicyDriftAlertDelivery,
  type ModelRoutePolicyDriftAlertDeliveryPlan,
  type ModelRoutePolicyDriftAlertHttpRequest,
  type ModelRoutePolicyDriftAlertSinkKind
} from "./index.js";

function driftDelivery(
  id: string,
  sinkKind: ModelRoutePolicyDriftAlertSinkKind,
  target?: string,
  metadata?: Record<string, string>
): ModelRoutePolicyDriftAlertDelivery {
  return {
    id, sinkId: id, sinkKind, ...(target !== undefined ? { target } : {}), alertId: "alert-1", severity: "critical",
    status: "rollback_recommended", policyRecordId: "p", policyId: "p", routerId: "r", title: "Model route drift",
    message: "roll back", dedupeKey: `dedupe-${id}`, cadence: "manual", createdAt: "2026-09-27T02:00:00.000Z",
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function driftPlan(deliveries: ModelRoutePolicyDriftAlertDelivery[]): ModelRoutePolicyDriftAlertDeliveryPlan {
  return {
    id: "plan", generatedAt: "2026-09-27T02:00:00.000Z", fingerprint: "f", scheduleId: "s", cadence: "manual",
    sinks: [], alerts: [], suppressions: [], summary: {}, deliveries
  };
}

describe("model route drift alert dispatch", () => {
  it("posts a webhook delivery, writes console and outbox deliveries, and never records an unsendable one as sent", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-drift-dispatch-"));
    try {
      const posted: ModelRoutePolicyDriftAlertHttpRequest[] = [];
      const printed: string[] = [];
      const outbox = path.join(dir, "outbox.jsonl");
      const result = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(driftPlan([
        driftDelivery("hook", "webhook", "https://alerts.example.test/hook"),
        driftDelivery("ticket", "ticket", undefined, { outboxPath: outbox }),
        driftDelivery("ops", "console"),
        driftDelivery("bare-hook", "webhook"),
        driftDelivery("mine", "custom")
      ]), {
        execute: true,
        httpPost: async (request) => {
          posted.push(request);
          return { ok: true, status: 202 };
        },
        consoleWriter: (delivery) => {
          printed.push(delivery.id);
        }
      });
      expect(result.records.map((record) => [record.deliveryId, record.status])).toEqual([
        ["hook", "sent"],
        ["ticket", "sent"],
        ["ops", "sent"],
        ["bare-hook", "skipped"],
        ["mine", "skipped"]
      ]);
      expect(posted.map((request) => [request.url, request.method, request.headers["x-omega-alert-dedupe-key"]])).toEqual([
        ["https://alerts.example.test/hook", "POST", "dedupe-hook"]
      ]);
      expect((posted[0]!.body as { message?: string }).message).toBe("roll back");
      expect(printed).toEqual(["ops"]);
      expect(JSON.parse((await readFile(outbox, "utf8")).trim()).id).toBe("ticket");
      expect(result.records[3]!.error).toMatch(/requires an http\(s\) target, metadata\.outboxPath/);
      expect(result.records[4]!.error).toMatch(/senders\.custom/);
      expect(result.status).toBe("sent");
      expect(result.summary).toMatchObject({ sent: 3, skipped: 2, failed: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records a refused post as failed, and a plan with nothing sendable as skipped", async () => {
    const refused = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(driftPlan([
      driftDelivery("hook", "webhook", "https://alerts.example.test/hook")
    ]), { execute: true, httpPost: async () => ({ ok: false, status: 503 }) });
    expect(refused.records.map((record) => [record.status, record.error])).toEqual([["failed", "HTTP 503"]]);
    expect(refused.status).toBe("failed");

    const nowhere = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(driftPlan([
      driftDelivery("bare-hook", "webhook")
    ]), { execute: true });
    expect(nowhere.records.map((record) => record.status)).toEqual(["skipped"]);
    expect(nowhere.status).toBe("skipped");
  });
});

describe("model route drift worker", () => {
  it("records scheduled route drift alerts from production evidence", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const baseline = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("vision-stable"), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "learned-routing-v1"
      }),
      status: "accepted"
    }).createInput!);
    const current = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("stable-text"), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "learned-routing-v2"
      }),
      policyId: baseline.policyId,
      status: "promoted"
    }).createInput!);

    const run = await runModelRoutePolicyDriftWorkerCycle({
      schedule: {
        id: "route-drift-production",
        intervalMs: 60_000,
        policyRecordId: current.id,
        minObservedCalls: 3,
        maxFallbackRate: 0.2,
        minExpectedProviderSelectionRate: 0.75,
        requirePolicyIdMatch: true,
        dispatchAlerts: true,
        sinks: [{ id: "ops-console", kind: "console" }]
      },
      policies: [baseline, current],
      events: driftedRouteTraceEvents("unstable-text", "learned-routing-v2"),
      now: "2026-05-26T00:00:00.000Z"
    });

    expect(run).toMatchObject({
      scheduleId: "route-drift-production",
      status: "attention_required",
      comparisons: [
        expect.objectContaining({
          policyRecordId: current.id,
          status: "rollback_recommended",
          rollbackRecommended: true
        })
      ],
      deliveryPlan: {
        alerts: [expect.objectContaining({ severity: "critical", status: "rollback_recommended" })],
        deliveries: [expect.objectContaining({ sinkId: "ops-console", status: "rollback_recommended" })]
      },
      dispatchResult: {
        status: "dry_run",
        executed: false,
        records: [expect.objectContaining({ status: "dry_run" })]
      }
    });
    expect(summarizeModelRoutePolicyDriftWorkerRun(run)).toMatchObject({
      status: "attention_required",
      rollbackRecommended: 1,
      deliveries: 1,
      dispatchStatus: "dry_run"
    });
  });

  it("persists worker runs and respects schedule due state", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-route-drift-worker-"));
    try {
      const runStorePath = path.join(tmp, "model-route-drift-worker-runs.json");
      const store = new InMemoryModelRoutePolicyStore();
      const policy = await store.save(planModelRoutePolicyApplication({
        recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("stable-text"), {
          routerId: "adaptive-model",
          maxFallbackRate: 0.2,
          learnedPolicyId: "learned-routing-v2"
        }),
        status: "promoted"
      }).createInput!);
      const runStore = new FileModelRoutePolicyDriftWorkerRunStore(runStorePath);
      const schedule = {
        id: "route-drift-file",
        intervalMs: 60_000,
        policyRecordId: policy.id,
        minObservedCalls: 3
      };
      const first = await runModelRoutePolicyDriftWorkerCycle({
        schedule,
        policies: [policy],
        events: healthyRouteTraceEvents("stable-text", "learned-routing-v2"),
        now: "2026-05-26T00:00:00.000Z",
        runStore
      });
      const due = modelRoutePolicyDriftWorkerDueState(schedule, [first], "2026-05-26T00:00:30.000Z");
      const skipped = await runModelRoutePolicyDriftWorkerCycle({
        schedule,
        policies: [policy],
        events: healthyRouteTraceEvents("stable-text", "learned-routing-v2"),
        now: "2026-05-26T00:00:30.000Z",
        runStore,
        previousRuns: [first],
        recordSkippedRuns: true
      });
      const payload = JSON.parse(await readFile(runStorePath, "utf8"));
      const reloaded = await new FileModelRoutePolicyDriftWorkerRunStore(runStorePath).listRuns({ scheduleId: schedule.id });

      expect(first.status).toBe("completed");
      expect(due).toMatchObject({ due: false, reason: "not_due" });
      expect(skipped.status).toBe("skipped");
      expect(payload.runs).toHaveLength(2);
      expect(reloaded).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.id, status: "completed" }),
        expect.objectContaining({ id: skipped.id, status: "skipped" })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function routeTraceEvents(preferredProvider = "vision-stable") {
  const traceId = `trace_model_route_worker_${preferredProvider}`;
  const runId = `run_model_route_worker_${preferredProvider}`;
  return [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn: 0,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: 0,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId: preferredProvider,
        policyId: "ordered",
        candidateProviderIds: ["cheap-text", preferredProvider],
        rankedProviderIds: ["cheap-text", preferredProvider],
        attempt: 2,
        fallbackFailures: ["cheap-text: unavailable"]
      }
    }),
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn: 1,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: 1,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId: preferredProvider,
        policyId: "ordered",
        candidateProviderIds: ["cheap-text", preferredProvider],
        rankedProviderIds: ["cheap-text", preferredProvider],
        attempt: 2,
        fallbackFailures: ["cheap-text: unavailable"]
      }
    }),
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn: 2,
      requiredModalities: ["text", "image"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: 2,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId: preferredProvider,
        policyId: "ordered",
        candidateProviderIds: [preferredProvider],
        rankedProviderIds: [preferredProvider],
        attempt: 1,
        fallbackFailures: []
      }
    })
  ];
}

function healthyRouteTraceEvents(providerId: string, policyId: string) {
  const traceId = `trace_model_route_worker_healthy_${providerId}`;
  const runId = `run_model_route_worker_healthy_${providerId}`;
  return [0, 1, 2].flatMap((turn) => [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId,
        policyId,
        candidateProviderIds: [providerId],
        rankedProviderIds: [providerId],
        attempt: 1,
        fallbackFailures: []
      }
    })
  ]);
}

function driftedRouteTraceEvents(providerId: string, policyId: string) {
  const traceId = `trace_model_route_worker_drifted_${providerId}`;
  const runId = `run_model_route_worker_drifted_${providerId}`;
  return [0, 1, 2].flatMap((turn) => [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId,
        policyId,
        candidateProviderIds: ["stable-text", providerId],
        rankedProviderIds: ["stable-text", providerId],
        attempt: 2,
        fallbackFailures: ["stable-text: timeout"]
      }
    })
  ]);
}
