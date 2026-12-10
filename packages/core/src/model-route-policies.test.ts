import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileModelRoutePolicyStore,
  InMemoryModelRoutePolicyStore,
  applyModelRoutePolicyRollback,
  compareModelRoutePolicyProductionEvidence,
  createModelRouteOptimizationRecommendation,
  evaluateModelRoutePolicyRollbackRehearsal,
  modelRoutePolicyRecordToRouterPatch,
  planModelRoutePolicyApplication,
  summarizeModelRoutePolicyRecord,
  traceEvent
} from "./index.js";

describe("model route policies", () => {
  it("plans governed application from route optimization evidence", () => {
    const recommendation = createModelRouteOptimizationRecommendation(routeTraceEvents(), {
      routerId: "adaptive-model",
      maxFallbackRate: 0.2
    });

    const plan = planModelRoutePolicyApplication({
      recommendation,
      policyId: "Launch Routing",
      status: "accepted",
      reviewerId: "lead",
      releaseId: "release-model-route"
    });

    expect(plan).toMatchObject({
      ready: true,
      reasons: [],
      summary: {
        policyId: "launch-routing",
        routerId: "adaptive-model",
        action: "promote-stable-provider",
        status: "accepted",
        releaseId: "release-model-route"
      },
      createInput: {
        policyId: "launch-routing",
        reviewerId: "lead",
        releaseId: "release-model-route"
      }
    });
  });

  it("refuses application when evidence is still below the review floor", () => {
    const recommendation = createModelRouteOptimizationRecommendation(routeTraceEvents().slice(0, 2), {
      routerId: "adaptive-model",
      minCalls: 3
    });

    const plan = planModelRoutePolicyApplication({
      recommendation,
      minConfidence: 0.9
    });

    expect(plan.ready).toBe(false);
    expect(plan.reasons).toEqual(expect.arrayContaining([
      "model route recommendation requires more evidence before application"
    ]));
    expect(plan.createInput).toBeUndefined();
  });

  it("stores reviewed route policy records with rollback refs and router patches", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const firstRecommendation = createModelRouteOptimizationRecommendation(routeTraceEvents(), {
      routerId: "adaptive-model",
      maxFallbackRate: 0.2,
      learnedPolicyId: "learned-routing-v1"
    });
    const firstPlan = planModelRoutePolicyApplication({
      recommendation: firstRecommendation,
      status: "accepted",
      reviewerId: "lead"
    });
    const first = await store.save(firstPlan.createInput!);
    const secondRecommendation = createModelRouteOptimizationRecommendation(routeTraceEvents("stable-text"), {
      routerId: "adaptive-model",
      maxFallbackRate: 0.2,
      learnedPolicyId: "learned-routing-v2"
    });
    const secondPlan = planModelRoutePolicyApplication({
      recommendation: secondRecommendation,
      policyId: first.policyId,
      status: "promoted",
      reviewerId: "lead",
      reviewNotes: "Route policy passed review."
    });
    const second = await store.save(secondPlan.createInput!);

    expect(first).toMatchObject({
      status: "accepted",
      routerId: "adaptive-model",
      action: "promote-stable-provider",
      reviewerId: "lead"
    });
    expect(first.routePriorities).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "vision-stable", priority: 10 })
    ]));
    expect(second).toMatchObject({
      status: "promoted",
      previousVersionId: first.id,
      policy: { id: "learned-routing-v2" },
      reviewNotes: "Route policy passed review."
    });
    expect(second.routePriorities).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: "stable-text", priority: 10 })
    ]));

    const patch = modelRoutePolicyRecordToRouterPatch(second);
    expect(patch).toMatchObject({
      routerId: "adaptive-model",
      sourcePolicyRecordId: second.id,
      sourcePolicyVersion: 2,
      rollbackPolicyRecordId: first.id,
      policy: { id: "learned-routing-v2" },
      evalGate: {
        kind: "model.route",
        params: {
          routerId: "adaptive-model",
          rankedProviderIds: ["stable-text"]
        }
      }
    });
    expect(summarizeModelRoutePolicyRecord(second)).toMatchObject({
      status: "promoted",
      previousVersionId: first.id,
      routePriorityCount: 2
    });

    const retired = await store.retire(second.id, { reviewerId: "lead", reviewNotes: "Rollback requested." });
    expect(retired).toMatchObject({
      status: "retired",
      reviewedAt: expect.any(String),
      reviewNotes: "Rollback requested."
    });
  });

  it("rehearses and applies route policy rollback with approval", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const firstPlan = planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents(), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "learned-routing-v1"
      }),
      status: "accepted",
      reviewerId: "lead"
    });
    const baseline = await store.save(firstPlan.createInput!);
    const secondPlan = planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("stable-text"), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "learned-routing-v2"
      }),
      policyId: baseline.policyId,
      status: "promoted",
      reviewerId: "lead"
    });
    const current = await store.save(secondPlan.createInput!);

    const rehearsal = evaluateModelRoutePolicyRollbackRehearsal(current, baseline, {
      generatedAt: "2026-05-26T00:00:00.000Z"
    });
    expect(rehearsal).toMatchObject({
      currentPolicyRecordId: current.id,
      rollbackPolicyRecordId: baseline.id,
      status: "ready",
      restorable: true,
      routerPatch: {
        sourcePolicyRecordId: baseline.id
      }
    });
    expect(rehearsal.checks.every((check) => check.status === "passed")).toBe(true);

    const dryRun = applyModelRoutePolicyRollback(current, baseline, rehearsal, {
      generatedAt: "2026-05-26T00:01:00.000Z"
    });
    expect(dryRun).toMatchObject({
      status: "dry_run",
      passed: true,
      routerPatch: {
        sourcePolicyRecordId: baseline.id
      }
    });

    const blocked = applyModelRoutePolicyRollback(current, baseline, rehearsal, {
      execute: true,
      generatedAt: "2026-05-26T00:02:00.000Z"
    });
    expect(blocked).toMatchObject({
      status: "needs_approval",
      passed: false,
      approved: false
    });

    const applied = applyModelRoutePolicyRollback(current, baseline, rehearsal, {
      execute: true,
      approved: true,
      approvalId: "route-rollback-approval",
      approvedBy: "lead",
      reason: "Recovered baseline route."
    });
    expect(applied).toMatchObject({
      status: "applied",
      passed: true,
      restoredPolicy: {
        id: baseline.id,
        status: "promoted",
        reviewerId: "lead",
        reviewNotes: "Recovered baseline route."
      },
      retiredPolicy: {
        id: current.id,
        status: "retired",
        reviewerId: "lead",
        reviewNotes: "Recovered baseline route."
      },
      routerPatch: {
        sourcePolicyRecordId: baseline.id,
        policy: { id: "learned-routing-v1" }
      }
    });
  });

  it("blocks route policy rollback rehearsal without the referenced prior policy", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const first = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents(), {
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
      policyId: first.policyId,
      status: "promoted"
    }).createInput!);

    const rehearsal = evaluateModelRoutePolicyRollbackRehearsal(current, undefined);
    expect(rehearsal).toMatchObject({
      status: "blocked",
      restorable: false,
      rollbackPolicyRecordId: first.id
    });
    expect(rehearsal.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "rollback_policy_supplied", status: "failed" })
    ]));
  });

  it("compares production route evidence against a reviewed policy", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const record = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("stable-text"), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "learned-routing-v2"
      }),
      status: "promoted",
      reviewerId: "lead"
    }).createInput!);

    const comparison = compareModelRoutePolicyProductionEvidence(
      record,
      healthyRouteTraceEvents("stable-text", "learned-routing-v2"),
      {
        generatedAt: "2026-05-26T00:03:00.000Z",
        minObservedCalls: 3,
        requirePolicyIdMatch: true
      }
    );

    expect(comparison).toMatchObject({
      policyRecordId: record.id,
      status: "healthy",
      passed: true,
      rollbackRecommended: false,
      observed: {
        routedCalls: 3,
        fallbackRate: 0,
        selectedProviderIds: ["stable-text"],
        policyIds: ["learned-routing-v2"]
      },
      deltas: {
        expectedProviderSelectionRate: 1
      }
    });
    expect(comparison.checks.every((check) => check.status === "passed")).toBe(true);
  });

  it("recommends rollback when production route evidence drifts from policy", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const baseline = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents(), {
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

    const comparison = compareModelRoutePolicyProductionEvidence(
      current,
      driftedRouteTraceEvents("unstable-text", "learned-routing-v2"),
      {
        generatedAt: "2026-05-26T00:04:00.000Z",
        minObservedCalls: 3,
        maxFallbackRate: 0.2,
        minExpectedProviderSelectionRate: 0.75,
        requirePolicyIdMatch: true
      }
    );

    expect(comparison).toMatchObject({
      policyRecordId: current.id,
      rollbackPolicyRecordId: baseline.id,
      status: "rollback_recommended",
      passed: false,
      rollbackRecommended: true,
      observed: {
        routedCalls: 3,
        fallbackRate: 1,
        selectedProviderIds: ["unstable-text"]
      }
    });
    expect(comparison.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "fallback_budget", status: "failed" }),
      expect.objectContaining({ id: "expected_provider_selection", status: "failed" })
    ]));
  });

  it("persists route policies to file stores", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-model-route-policy-"));
    try {
      const storePath = path.join(tmp, "model-route-policies.json");
      const recommendation = createModelRouteOptimizationRecommendation(routeTraceEvents(), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2
      });
      const plan = planModelRoutePolicyApplication({ recommendation, status: "accepted" });
      const saved = await new FileModelRoutePolicyStore(storePath).save(plan.createInput!);
      const reloaded = await new FileModelRoutePolicyStore(storePath).get(saved.id);
      const payload = JSON.parse(await readFile(storePath, "utf8"));

      expect(reloaded).toMatchObject({
        id: saved.id,
        status: "accepted",
        policyId: "learned-adaptive-model-routing-policy"
      });
      expect(payload).toMatchObject({
        version: 1,
        policies: [expect.objectContaining({ id: saved.id })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("model route policy promotion is single-active (OMEGA-QA-037)", () => {
  async function promoteTwoVersions(store: InMemoryModelRoutePolicyStore | FileModelRoutePolicyStore) {
    const first = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents(), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "qa-route-policy"
      }),
      policyId: "qa-route-policy",
      status: "promoted",
      reviewerId: "lead"
    }).createInput!);
    const second = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("stable-text"), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "qa-route-policy"
      }),
      policyId: "qa-route-policy",
      status: "promoted",
      reviewerId: "lead"
    }).createInput!);
    return { first, second };
  }

  it("leaves exactly one promoted version after a replacement is applied", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const { first, second } = await promoteTwoVersions(store);
    const records = await store.list("qa-route-policy");
    expect(records.filter((record) => record.status === "promoted").map((record) => record.id)).toEqual([second.id]);
    expect((await store.get(first.id))?.status).toBe("superseded");
    expect((await store.get(first.id))?.metadata).toMatchObject({ supersededBy: second.id });
  });

  it("persists the supersession through a file store", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-route-policy-supersede-"));
    try {
      const filePath = path.join(dir, "policies.json");
      const { first, second } = await promoteTwoVersions(new FileModelRoutePolicyStore(filePath));
      const reopened = await new FileModelRoutePolicyStore(filePath).list("qa-route-policy");
      expect(reopened.filter((record) => record.status === "promoted").map((record) => record.id)).toEqual([second.id]);
      expect(reopened.find((record) => record.id === first.id)?.status).toBe("superseded");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the superseded predecessor a valid rollback target", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const { first, second } = await promoteTwoVersions(store);
    const rehearsal = evaluateModelRoutePolicyRollbackRehearsal((await store.get(second.id))!, (await store.get(first.id))!);
    expect(rehearsal.status).toBe("ready");
    expect(rehearsal.checks.find((check) => check.id === "rollback_policy_release_ready")?.status).toBe("passed");
  });

  it("keeps minting fresh version numbers after a supersession", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    await promoteTwoVersions(store);
    const third = await store.save(planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("third-provider"), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "qa-route-policy"
      }),
      policyId: "qa-route-policy",
      status: "promoted",
      reviewerId: "lead"
    }).createInput!);
    expect(third.version).toBe(3);
    expect((await store.list("qa-route-policy")).filter((record) => record.status === "promoted")).toHaveLength(1);
  });

  it("is idempotent when the same application is promoted twice", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const input = planModelRoutePolicyApplication({
      recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents(), {
        routerId: "adaptive-model",
        maxFallbackRate: 0.2,
        learnedPolicyId: "qa-route-policy"
      }),
      policyId: "qa-route-policy",
      status: "promoted",
      reviewerId: "lead"
    }).createInput!;
    const first = await store.save(input);
    const repeat = await store.save(input);
    expect(repeat.id).toBe(first.id);
    expect(repeat.version).toBe(1);
    expect((await store.list("qa-route-policy")).filter((record) => record.status === "promoted")).toHaveLength(1);
  });

  it("supersedes the standing version when an older one is promoted by review", async () => {
    const store = new InMemoryModelRoutePolicyStore();
    const { first, second } = await promoteTwoVersions(store);
    await store.promote(first.id, { reviewerId: "lead", reviewNotes: "rollback" });
    const promoted = (await store.list("qa-route-policy")).filter((record) => record.status === "promoted");
    expect(promoted.map((record) => record.id)).toEqual([first.id]);
    expect((await store.get(second.id))?.status).toBe("superseded");
  });
});

function routeTraceEvents(preferredProvider = "vision-stable") {
  const traceId = `trace_model_route_policy_${preferredProvider}`;
  const runId = `run_model_route_policy_${preferredProvider}`;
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
  const traceId = `trace_model_route_policy_healthy_${providerId}`;
  const runId = `run_model_route_policy_healthy_${providerId}`;
  return [0, 1, 2].flatMap((turn) => [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn,
      requiredModalities: turn === 2 ? ["text", "image"] : ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId,
        policyId,
        candidateProviderIds: [providerId, "reserve-text"],
        rankedProviderIds: [providerId, "reserve-text"],
        attempt: 1,
        fallbackFailures: []
      }
    })
  ]);
}

function driftedRouteTraceEvents(providerId: string, policyId: string) {
  const traceId = `trace_model_route_policy_drifted_${providerId}`;
  const runId = `run_model_route_policy_drifted_${providerId}`;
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
