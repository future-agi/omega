import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { OmegaClient, type OmegaProofPack } from "./client.js";
import type { OmegaProofPack as PublicOmegaProofPack } from "./index.js";

const PROOF_PACK = {
  protocol: "omega-proof-pack/v1",
  generatedAt: "2026-07-14T00:00:00.000Z",
  task: { id: "conv/1", title: "Verify evidence" },
  answer: "Verified.",
  spend: { costUsd: 0.01, tokens: 30 },
  receipts: { groundTruth: [], promotionRefs: [] },
  artifacts: [],
  embedMaxBytes: 262144,
  request_id: "req_0123456789abcdef0123456789abcdef",
  integrity: { algorithm: "sha256", hash: "a".repeat(64) }
} as const satisfies OmegaProofPack;

const PUBLIC_PROOF_PACK: PublicOmegaProofPack = PROOF_PACK;
void PUBLIC_PROOF_PACK;

describe("proof-pack client contract", () => {
  it("returns typed raw proof packs with daemon request correlation on both routes", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(PROOF_PACK), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-omega-request-id": PROOF_PACK.request_id
        }
      });
    }) as unknown as typeof globalThis.fetch;
    const omega = new OmegaClient({ apiKey: "key", baseUrl: "https://api.omega.test", fetch });

    const workspaceProof = await omega.runs.proofPack("conv/1");
    const agentProof = await omega.agents.getRunProofPack("support/bot", "conv/1");

    expectTypeOf(workspaceProof).toEqualTypeOf<OmegaProofPack>();
    expectTypeOf(agentProof).toEqualTypeOf<OmegaProofPack>();
    expect(workspaceProof.request_id).toBe(PROOF_PACK.request_id);
    expect(agentProof.integrity.hash).toBe(PROOF_PACK.integrity.hash);
    expect(calls).toEqual([
      {
        url: "https://api.omega.test/workspace/conversations/conv%2F1/proof-pack",
        init: expect.objectContaining({ method: "GET" })
      },
      {
        url: "https://api.omega.test/os/agents/support%2Fbot/runs/conv%2F1/proof-pack",
        init: expect.objectContaining({ method: "GET" })
      }
    ]);
  });
});
