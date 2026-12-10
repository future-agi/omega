import { describe, expect, it } from "vitest";
import type { OmegaApiPromise, OmegaTransport, OmegaTransportRequest } from "./client.js";
import { createDeploymentRolloutResource } from "./deployment-rollout.js";

function createFakeTransport() {
  const calls: OmegaTransportRequest[] = [];
  const transport: OmegaTransport = {
    request<T>(req: OmegaTransportRequest): OmegaApiPromise<T> {
      calls.push(req);
      const promise = Promise.resolve({
        ok: true,
        deploymentId: "dep-1",
        clean: true,
        remainingRoutes: 0,
        remainingTriggers: 0,
        remainingLeases: 0,
        remainingSecrets: 0,
        receiptSha256: `sha256:${"a".repeat(64)}`
      } as unknown as T) as OmegaApiPromise<T>;
      return promise;
    },
    requestRaw() {
      throw new Error("unused");
    }
  };
  return { calls, transport };
}

describe("managed-client deployment-rollout facade", () => {
  it("routes dryRun, status, startCanary, promote, rollback, rotateSecret, recoverBudget, and teardown with strict validation", async () => {
    const { calls, transport } = createFakeTransport();
    const client = createDeploymentRolloutResource(transport);
    const sha = `sha256:${"b".repeat(64)}`;

    await client.dryRun("prod-agent", {
      bundleSha256: sha,
      entrypoint: "dist/index.js",
      stagesBps: [0, 1_000, 5_000, 10_000],
      budgetCeilingUsd: 100
    });
    await client.status("prod-agent");
    await client.startCanary("prod-agent", {
      manifestDigest: sha,
      stagesBps: [0, 1_000, 5_000, 10_000]
    });
    await client.promote("prod-agent", { expectedGeneration: 3, reason: "SLOs green" });
    await client.rollback("prod-agent", { targetRevision: 1, reason: "latency spike" });
    await client.rotateSecret("prod-agent", { name: "API_KEY", valueRef: "vault:prod/api_key#v2", graceWindowMs: 60_000 });
    await client.recoverBudget("prod-agent", { newCeilingUsd: 250, reason: "approved growth" });
    await client.teardown("prod-agent", { confirm: true, reason: "decommissioned" });

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /workspace/deployments/prod-agent/dry-run",
      "GET /workspace/deployments/prod-agent/rollout",
      "POST /workspace/deployments/prod-agent/canary",
      "POST /workspace/deployments/prod-agent/promote",
      "POST /workspace/deployments/prod-agent/rollback",
      "POST /workspace/deployments/prod-agent/secrets/rotate",
      "POST /workspace/deployments/prod-agent/budget/recover",
      "DELETE /workspace/deployments/prod-agent"
    ]);
  });

  it("fails closed on path traversal names, raw plaintext secrets, invalid canary schedules, and non-positive ceilings", () => {
    const { transport } = createFakeTransport();
    const client = createDeploymentRolloutResource(transport);
    const sha = `sha256:${"c".repeat(64)}`;

    expect(() => client.status("../escape")).toThrow(RangeError);
    expect(() => client.startCanary("prod-agent", { manifestDigest: "not-a-sha" })).toThrow(RangeError);
    expect(() => client.startCanary("prod-agent", { manifestDigest: sha, stagesBps: [0, 5000, 2000, 10000] })).toThrow(RangeError);
    expect(() => client.rotateSecret("prod-agent", { name: "API_KEY", valueRef: "raw-plaintext-not-allowed" })).toThrow(RangeError);
    expect(() => client.recoverBudget("prod-agent", { newCeilingUsd: 0, reason: "invalid" })).toThrow(RangeError);
    expect(() => client.rollback("prod-agent", { reason: "   " })).toThrow(RangeError);
  });
});
