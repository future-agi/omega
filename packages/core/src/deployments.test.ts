import { describe, expect, it } from "vitest";
import {
  checkAgentDeploymentTarget,
  createAgentDeploymentAdapterReadiness,
  createAgentReleaseDeploymentDriftReport,
  createAgentReleaseRecord,
  deploymentAdapterReadinessToJson,
  deploymentHealthCheckResultWithAdapterReadiness,
  deploymentTargetWithAdapterReadiness,
  deploymentTargetWithHealthCheck,
  summarizeAgentDeploymentAdapterReadiness,
  summarizeDeploymentHealthCheckResult,
  type AgentDeploymentTarget,
  type AgentSpec
} from "./index.js";

const target: AgentDeploymentTarget = {
  id: "local-server",
  kind: "local_server",
  status: "planned",
  endpoint: "http://127.0.0.1:8787/health",
  adapter: "omega-server"
};

const agent: AgentSpec = {
  id: "portable_deployment_agent",
  name: "Portable Deployment Agent",
  instructions: "Return portable deployment evidence.",
  model: "echo",
  sandbox: { mode: "none" }
};

describe("portable deployment readiness", () => {
  it("checks target health through an injected fetch adapter", async () => {
    const health = await checkAgentDeploymentTarget(target, {
      checkedAt: "2026-05-24T00:00:00.000Z",
      expectedStatus: 200,
      expectedBodyContains: "ok",
      fetch: async () => new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    });

    expect(health).toMatchObject({
      targetId: "local-server",
      status: "ready",
      passed: true,
      statusCode: 200
    });
    expect(summarizeDeploymentHealthCheckResult(health)).toMatchObject({
      targetId: "local-server",
      status: "ready",
      passed: true
    });
    expect(deploymentTargetWithHealthCheck(target, health)).toMatchObject({
      status: "ready",
      metadata: {
        deploymentHealth: expect.objectContaining({ status: "ready", passed: true })
      }
    });
  });

  it("produces portable adapter-readiness evidence", async () => {
    const health = await checkAgentDeploymentTarget(target, {
      checkedAt: "2026-05-24T00:00:00.000Z",
      fetch: async () => new Response("ok", { status: 200 })
    });
    const readiness = createAgentDeploymentAdapterReadiness(target, {
      checkedAt: "2026-05-24T00:00:01.000Z",
      requiredCapabilities: ["health_check", "rollback"],
      observedCapabilities: ["health_check", "rollback"],
      requiredCredentialRefs: ["HEALTH_TOKEN"],
      resolvedCredentialRefs: ["HEALTH_TOKEN"],
      rollbackRef: "release_previous",
      health
    });

    expect(readiness).toMatchObject({
      targetId: "local-server",
      status: "ready",
      ready: true,
      missingCapabilities: [],
      missingCredentialRefs: []
    });
    expect(summarizeAgentDeploymentAdapterReadiness(readiness)).toMatchObject({
      status: "ready",
      rollbackReady: true
    });
    expect(deploymentAdapterReadinessToJson(readiness)).toMatchObject({
      targetId: "local-server",
      ready: true
    });
    expect(deploymentTargetWithAdapterReadiness(target, readiness).metadata).toMatchObject({
      deploymentAdapterReadiness: expect.objectContaining({ ready: true })
    });
    expect(deploymentHealthCheckResultWithAdapterReadiness(health, readiness).metadata).toMatchObject({
      deploymentAdapterReadiness: expect.objectContaining({ ready: true })
    });
  });

  it("keeps targets planned when no health endpoint is available", async () => {
    const health = await checkAgentDeploymentTarget({
      id: "offline-contract",
      kind: "custom",
      status: "planned"
    }, { checkedAt: "2026-05-24T00:00:00.000Z" });

    expect(health).toMatchObject({
      targetId: "offline-contract",
      status: "planned",
      passed: false
    });
  });

  it("reports release drift from pinned evidence and injected health results", async () => {
    const pinnedHealth = await checkAgentDeploymentTarget(target, {
      checkedAt: "2026-05-24T00:00:00.000Z",
      fetch: async () => new Response("ready", { status: 200 })
    });
    const release = createAgentReleaseRecord({
      agent,
      policy: {
        id: "portable-deployment-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: false,
        requireDeploymentTarget: true,
        allowWarnings: false
      },
      deploymentTargets: [deploymentTargetWithHealthCheck(target, pinnedHealth)]
    }, { createdAt: "2026-05-24T00:01:00.000Z" });
    const currentHealth = await checkAgentDeploymentTarget(target, {
      checkedAt: "2026-05-24T00:02:00.000Z",
      fetch: async () => new Response("down", { status: 503 })
    });

    expect(createAgentReleaseDeploymentDriftReport(release, [currentHealth], {
      generatedAt: "2026-05-24T00:03:00.000Z"
    })).toMatchObject({
      releaseId: release.id,
      ready: false,
      regressedTargets: 1,
      findings: [expect.objectContaining({
        targetId: target.id,
        direction: "regressed",
        previousStatus: "ready",
        currentStatus: "degraded"
      })]
    });
  });
});
