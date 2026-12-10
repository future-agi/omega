import { createHash } from "node:crypto";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  OmegaClient,
  OmegaResponseValidationError,
  resolveOmegaClientRoute,
  type OmegaRunEvidenceManifest
} from "./client.js";
import type { OmegaRunEvidenceManifest as PublicOmegaRunEvidenceManifest } from "./index.js";

function canonicalRoutingHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalRoutingValue(value)), "utf8").digest("hex");
}

function canonicalRoutingValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRoutingValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalRoutingValue(record[key])]));
  }
  return value;
}

const ROUTING_RATES = [{ providerId: "openai:gpt-5.5", inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 }] as const;
const ROUTING_RECEIPT_BODY = {
  schemaVersion: "omega-managed-model-routing/v2",
  source: "daemon_runtime",
  live: true,
  backend: "codex",
  provider: "openai",
  model: "gpt-5.5",
  providerId: "openai:gpt-5.5",
  agentId: "support/bot",
  processId: "process/1",
  deploymentVersion: 2,
  hardLimits: {
    maxRunTokens: true,
    maxRunCostUsd: true,
    maxTokens: 4096,
    maxCostUsd: 0.25,
    perTask: { maxWallMs: 30_000 },
    honorsMaxOutputTokens: true,
    hardInputEstimator: { identity: "provider-hard-input-estimator/v1:openai:gpt-5.5", providerId: "openai:gpt-5.5" },
    deadlineAbort: {
      enforced: true,
      deadlineOrigin: "task_created_at",
      abortsInFlight: true,
      terminalStatus: "failed",
      failureCode: "budget_exceeded",
      retriesAfterDeadline: false
    }
  },
  priceTable: { sha256: canonicalRoutingHash(ROUTING_RATES), rates: ROUTING_RATES },
  taskId: "task/1"
} as const;
const ROUTING_RECEIPT = {
  ...ROUTING_RECEIPT_BODY,
  integrity: { algorithm: "sha256", hash: canonicalRoutingHash(ROUTING_RECEIPT_BODY) }
} as const;

const MANIFEST = {
  schemaVersion: "omega-run-evidence/v1",
  runId: "conv/1",
  agentId: "support/bot",
  accountId: "account/1",
  status: "done",
  verified: true,
  tasks: [
    {
      taskId: "task/1",
      agentId: "support/bot",
      runId: "conv/1",
      accountId: "account/1",
      agentVersion: 3,
      deploymentVersion: 2,
      deploymentProcessId: "process/1",
      terminalStatus: "done",
      filesystem: {
        kind: "filesystem_terminal_state",
        verified: true,
        taskId: "task/1",
        complete: true,
        scope: { root: ".", excluded: [".omega/**"] },
        files: [
          {
            path: "final.txt",
            bytes: 5,
            sha256: "filesystem-hash",
            content: { encoding: "base64", value: "ZmluYWw=" }
          }
        ],
        refusals: [],
        capturedAt: "2026-07-09T12:00:00.000Z",
        manifestHash: "manifest-hash"
      },
      browser: {
        kind: "browser_final_state",
        verified: true,
        taskId: "task/1",
        sessionId: "task/1",
        terminalStatus: "done",
        tool: "browser_click",
        capturedAt: "2026-07-09T12:00:01.000Z",
        url: "https://example.test/complete",
        title: "Complete",
        textPreview: "Finished",
        capture: {
          id: "capture/1",
          sha256: "capture-hash",
          bytes: 2048,
          contentType: "image/png"
        },
        reasons: []
      }
    }
  ],
  modelRoutingReceipts: [
    { runId: "conv/1", taskId: "task/1", agentId: "support/bot", receipt: ROUTING_RECEIPT }
  ],
  finalFilesystem: {
    kind: "filesystem_terminal_state",
    verified: true,
    taskId: "task/1",
    complete: true,
    scope: { root: ".", excluded: [".omega/**"] },
    files: [],
    refusals: [],
    capturedAt: "2026-07-09T12:00:00.000Z",
    manifestHash: "manifest-hash"
  },
  finalBrowser: {
    kind: "browser_final_state",
    verified: true,
    taskId: "task/1",
    sessionId: "task/1",
    terminalStatus: "done",
    tool: "browser_click",
    capturedAt: "2026-07-09T12:00:01.000Z",
    url: "https://example.test/complete",
    reasons: []
  },
  reasons: [],
  integrity: { algorithm: "sha256", hash: "run-evidence-hash" }
} as const satisfies OmegaRunEvidenceManifest;

const PUBLIC_MANIFEST: PublicOmegaRunEvidenceManifest = MANIFEST;
void PUBLIC_MANIFEST;

describe("durable run evidence client contract", () => {
  it("advertises both evidence routes beside their proof-pack routes", () => {
    expect(resolveOmegaClientRoute("runs", "evidence")).toEqual({
      method: "GET",
      path: "/workspace/conversations/:id/evidence"
    });
    expect(resolveOmegaClientRoute("agents", "getRunEvidence")).toEqual({
      method: "GET",
      path: "/os/agents/:name/runs/:runId/evidence"
    });
  });

  it("returns typed manifests and percent-encodes workspace and named-agent path segments", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(MANIFEST), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch });

    const workspaceEvidence = await omega.runs.evidence("conv/1");
    const agentEvidence = await omega.agents.getRunEvidence("support/bot", "conv/1");

    expectTypeOf(workspaceEvidence).toEqualTypeOf<OmegaRunEvidenceManifest>();
    expectTypeOf(agentEvidence).toEqualTypeOf<OmegaRunEvidenceManifest>();
    expect(workspaceEvidence.tasks[0]?.filesystem?.files[0]?.content?.encoding).toBe("base64");
    expect(agentEvidence.tasks[0]?.browser?.capture?.contentType).toBe("image/png");
    expect(calls).toEqual([
      {
        url: "https://api.omega.test/workspace/conversations/conv%2F1/evidence",
        init: expect.objectContaining({ method: "GET" })
      },
      {
        url: "https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1/evidence",
        init: expect.objectContaining({ method: "GET" })
      }
    ]);
  });

  it("rejects forged receipts and broken strict run/task/deployment lineage", async () => {
    const entry = MANIFEST.modelRoutingReceipts[0];
    const malformed = [
      {
        ...MANIFEST,
        modelRoutingReceipts: [{
          ...entry,
          receipt: { ...entry.receipt, priceTable: { ...entry.receipt.priceTable, sha256: "0".repeat(64) } }
        }]
      },
      {
        ...MANIFEST,
        modelRoutingReceipts: [{ ...entry, runId: "other-run" }]
      },
      {
        ...MANIFEST,
        modelRoutingReceipts: []
      },
      {
        ...MANIFEST,
        modelRoutingReceipts: [{
          ...entry,
          receipt: { ...entry.receipt, processId: "other-process" }
        }]
      }
    ];

    for (const body of malformed) {
      const fetch = vi.fn(async () => new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" }
      })) as unknown as typeof globalThis.fetch;
      const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch });
      await expect(omega.runs.evidence("conv/1")).rejects.toBeInstanceOf(OmegaResponseValidationError);
    }
  });

  it("keeps legacy or non-model evidence receipt-optional", async () => {
    const { modelRoutingReceipts: _receipts, ...legacyManifest } = MANIFEST;
    const fetch = vi.fn(async () => new Response(JSON.stringify(legacyManifest), {
      status: 200,
      headers: { "content-type": "application/json" }
    })) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch });

    const evidence = await omega.runs.evidence("conv/1");
    expect(evidence.modelRoutingReceipts).toBeUndefined();
  });
});
