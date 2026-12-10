import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OmegaClient,
  resolveOmegaClientRoute,
  type OmegaRunTaskTreeSnapshot
} from "./client.js";
import type {
  OmegaRunTaskTreeExecutionCompositionAttestation,
  OmegaRunTaskTreeIsolationReceipt,
  OmegaRunTaskTreeOrganActivationReceipt,
  OmegaRunTaskTreeSnapshot as PublicOmegaRunTaskTreeSnapshot
} from "./index.js";

const ORGAN_ACTIVATION = {
  protocol: "omega-managed-organ-activation-receipt/v0",
  taskId: "task/1",
  agentId: "support/bot",
  treeId: "tree/1",
  nodeId: "root",
  profileId: "managed-safety-v1",
  configuredSlots: ["rotDetector"],
  runtimeInstances: 1,
  observedEventCount: 2,
  observedEvents: [{ kind: "context_rot_checked", count: 2 }],
  fingerprint: { algorithm: "sha256", hash: "a".repeat(64) }
} as const satisfies OmegaRunTaskTreeOrganActivationReceipt;

const EXECUTION_COMPOSITION = {
  protocol: "omega-execution-composition-observation/v1",
  evidenceClass: "execution-composition",
  canonicality: "canonical",
  executionId: "task/1",
  observedAtStage: "pre-dispatch",
  composition: {
    controller: { protocol: "omega-canonical-agent-controller/v1", version: 1, fingerprint: "b".repeat(64) },
    runtime: { engine: "omega-runtime", version: "1", implementationRevision: "c".repeat(64) },
    prompt: { hash: "d".repeat(64) },
    tools: { count: 1, inventoryHash: "e".repeat(64), implementationHash: "f".repeat(64) },
    model: {
      agentModel: "test-model",
      providerId: "test-provider",
      providerImplementationRevision: "1".repeat(64),
      routeConfigHash: "2".repeat(64)
    },
    approval: { mode: "manual", riskThreshold: "high" },
    memory: { mode: "durable", durability: "persistent", contextHash: "3".repeat(64) },
    society: { delegateToolMounted: false, declarationHash: "4".repeat(64) },
    sandbox: {
      kind: "container",
      factoryImplementationRevision: "5".repeat(64),
      identityHash: "6".repeat(64)
    },
    rsi: { enabled: false, stateHash: "7".repeat(64) }
  },
  compositionFingerprint: "8".repeat(64),
  surface: { surfaceName: "managed", presentationMode: "console", transportMode: "workspace" },
  attestationFingerprint: "9".repeat(64)
} as const satisfies OmegaRunTaskTreeExecutionCompositionAttestation;

const ISOLATION = {
  protocol: "omega-managed-task-isolation-receipt/v1",
  requestedKind: "container",
  providerKind: "oci",
  isolationClass: "oci_container",
  bindingId: "binding/1",
  instanceId: "container/1",
  createdAt: "2026-07-13T11:59:00.000Z",
  bootEvidenceStatus: "observed",
  bootAttempted: true,
  bootSucceeded: true,
  cleanupStatus: "destroyed"
} as const satisfies OmegaRunTaskTreeIsolationReceipt;

const SNAPSHOT = {
  schemaVersion: "omega-run-task-tree/v1",
  runId: "conv/1",
  agentId: "support/bot",
  generatedAt: "2026-07-13T12:00:00.000Z",
  trees: [
    {
      treeId: "tree/1",
      rootTaskId: "task/1",
      nodes: [
        {
          protocol: "omega-agent-task/v0",
          id: "task/1",
          agentId: "support/bot",
          title: "Resolve customer issue",
          status: "completed",
          input: { kind: "agent-goal", goal: "Resolve the issue", metadata: { source: "chat" } },
          lineage: {
            protocol: "omega-managed-task-lineage/v1",
            treeId: "tree/1",
            rootTaskId: "task/1",
            nodeId: "root",
            kind: "root",
            depth: 0,
            dependencies: []
          },
          ownerAccountId: "account/1",
          cursor: 0,
          approvedStepIndexes: [],
          stepResults: [],
          approvals: [],
          spend: { costUsd: 0.01, tokens: 100 },
          result: {
            status: "completed",
            stepResults: [],
            receiptIds: ["receipt/1"],
            artifactRefs: [],
            memoryEventIds: ["memory/1"],
            spend: { costUsd: 0.01, tokens: 100 },
            finalMessage: { text: "Resolved" },
            organActivation: ORGAN_ACTIVATION,
            executionCompositionAttestation: EXECUTION_COMPOSITION,
            isolationReceipt: ISOLATION
          },
          createdAt: "2026-07-13T11:59:00.000Z",
          updatedAt: "2026-07-13T12:00:00.000Z"
        }
      ]
    }
  ],
  unresolvedTaskIds: [],
  integrity: "complete",
  quarantinedTaskCount: 0
} as const satisfies OmegaRunTaskTreeSnapshot;

const PUBLIC_SNAPSHOT: PublicOmegaRunTaskTreeSnapshot = SNAPSHOT;
void PUBLIC_SNAPSHOT;

describe("durable run task-tree client contract", () => {
  it("advertises both task-tree routes", () => {
    expect(resolveOmegaClientRoute("runs", "taskTree")).toEqual({
      method: "GET",
      path: "/workspace/conversations/:id/tree"
    });
    expect(resolveOmegaClientRoute("agents", "getRunTaskTree")).toEqual({
      method: "GET",
      path: "/os/agents/:name/runs/:runId/tree"
    });
  });

  it("returns typed snapshots and percent-encodes workspace and named-agent path segments", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(SNAPSHOT), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch });

    const workspaceTree = await omega.runs.taskTree("conv/1");
    const agentTree = await omega.agents.getRunTaskTree("support/bot", "conv/1");

    expectTypeOf(workspaceTree).toEqualTypeOf<OmegaRunTaskTreeSnapshot>();
    expectTypeOf(agentTree).toEqualTypeOf<OmegaRunTaskTreeSnapshot>();
    expect(workspaceTree.trees[0]?.nodes[0]?.lineage.kind).toBe("root");
    expect(agentTree.trees[0]?.nodes[0]?.result?.finalMessage?.text).toBe("Resolved");
    expect(agentTree.trees[0]?.nodes[0]?.result?.organActivation).toEqual(ORGAN_ACTIVATION);
    expect(agentTree.trees[0]?.nodes[0]?.result?.executionCompositionAttestation).toEqual(EXECUTION_COMPOSITION);
    expect(agentTree.trees[0]?.nodes[0]?.result?.isolationReceipt).toEqual(ISOLATION);
    expect(calls).toEqual([
      {
        url: "https://api.omega.test/workspace/conversations/conv%2F1/tree",
        init: expect.objectContaining({ method: "GET" })
      },
      {
        url: "https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1/tree",
        init: expect.objectContaining({ method: "GET" })
      }
    ]);
  });

  it("preserves intentional session retention through both task-tree transports", async () => {
    const isolation = {
      ...ISOLATION,
      workspaceId: "session-workspace/1",
      cleanupStatus: "retained",
      workspaceCleanupStatus: "retained",
      cleanupCompletedAt: "2026-07-13T12:00:00.000Z"
    } as const satisfies OmegaRunTaskTreeIsolationReceipt;
    const snapshot = {
      ...SNAPSHOT,
      trees: SNAPSHOT.trees.map((tree) => ({
        ...tree,
        nodes: tree.nodes.map((node) => ({ ...node, result: { ...node.result, isolationReceipt: isolation } }))
      }))
    } satisfies OmegaRunTaskTreeSnapshot;
    const fetch = vi.fn(async () => new Response(JSON.stringify(snapshot), {
      status: 200, headers: { "content-type": "application/json" }
    }));
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch });
    for (const result of [
      await omega.runs.taskTree("conv/1"),
      await omega.agents.getRunTaskTree("support/bot", "conv/1")
    ]) {
      expect(result.trees[0]?.nodes[0]?.result?.isolationReceipt).toEqual(isolation);
      expect(result.integrity).toBe("complete");
      expect(result.unresolvedTaskIds).toEqual([]);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
