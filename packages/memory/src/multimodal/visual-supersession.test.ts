import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { InMemoryMediaVault, type MediaVaultTenant } from "./vault.js";
import {
  buildVisualSupersessionGraph,
  extractVisualStateAssertions,
  resolveComparativeVisualRecall
} from "./visual-supersession.js";

function makeDistinctPng(tag: string): Uint8Array {
  const base = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  return Uint8Array.from(Buffer.concat([base, Buffer.from(tag, "utf8")]));
}

const TENANT_A: MediaVaultTenant = {
  scope: "workspace",
  orgId: "org-alpha",
  workspaceId: "ws-visual-super"
};

const TENANT_B: MediaVaultTenant = {
  scope: "workspace",
  orgId: "org-beta",
  workspaceId: "ws-other"
};

describe("Bi-Temporal Visual Claim Supersession & Comparative Multi-Image Hydration", () => {
  it("links superseding visual states chronologically and hydrates comparative pairs", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, readLog: false, writeGate: false });
    const vault = new InMemoryMediaVault();

    const img1 = await vault.put({
      tenant: TENANT_A,
      bytes: makeDistinctPng("img1"),
      filename: "living-room-s1.png",
      claimedMediaType: "image/png"
    });
    const img2 = await vault.put({
      tenant: TENANT_A,
      bytes: makeDistinctPng("img2"),
      filename: "living-room-s4.png",
      claimedMediaType: "image/png"
    });
    const img2Extra = await vault.put({
      tenant: TENANT_A,
      bytes: makeDistinctPng("img2-extra"),
      filename: "living-room-s4-detail.png",
      claimedMediaType: "image/png"
    });

    const recEarly = await store.put({
      scope: "workspace",
      orgId: TENANT_A.orgId!,
      workspaceId: TENANT_A.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: ["sofa"],
      eventTime: "2024-03-01T12:00:00Z",
      content: "[Session 1 | Date: 2024-03-01 | Round: D1:3] User: My living room sofa is beige.",
      metadata: {
        session_id: "Session 1",
        round: "D1:3",
        date: "2024-03-01",
        visualClaims: [
          {
            subject: "living room sofa",
            attribute: "color",
            value: "beige",
            polarity: "affirmed",
            evidence: "Photo shows beige linen sofa."
          }
        ],
        ingest: {
          sourceUri: "chat/D1:3",
          sourceUnit: {
            type: "image",
            ordinal: 1,
            modality: "image",
            artifactRef: img1.artifactRef,
            mediaType: "image/png"
          }
        }
      }
    });

    const recLate = await store.put({
      scope: "workspace",
      orgId: TENANT_A.orgId!,
      workspaceId: TENANT_A.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: ["sofa"],
      eventTime: "2024-06-15T12:00:00Z",
      content: "[Session 4 | Date: 2024-06-15 | Round: D4:2] User: I switched my living room sofa to emerald green!",
      metadata: {
        session_id: "Session 4",
        round: "D4:2",
        date: "2024-06-15",
        visualClaims: [
          {
            subject: "living room sofa",
            attribute: "color",
            value: "emerald green",
            polarity: "changed",
            evidence: "Updated photo shows emerald green velvet sofa."
          }
        ],
        ingest: {
          sourceUri: "chat/D4:2",
          extraArtifactRefs: [img2Extra.artifactRef],
          sourceUnit: {
            type: "image",
            ordinal: 2,
            modality: "image",
            artifactRef: img2.artifactRef,
            mediaType: "image/png"
          }
        }
      }
    });

    const allRecords = [recEarly, recLate];
    const assertions = extractVisualStateAssertions(allRecords);
    expect(assertions.length).toBeGreaterThanOrEqual(2);

    const graph = buildVisualSupersessionGraph(allRecords, assertions);
    const supEdge = graph.edges.find((e) => e.kind === "supersedes" && e.subject === "living room sofa");
    expect(supEdge).toBeDefined();
    expect(supEdge?.toRecordId).toBe(recEarly.id);
    expect(supEdge?.fromRecordId).toBe(recLate.id);

    // Even if Stage-1 only recalled the later record, comparative recall pulls in the earlier superseded state too!
    const comparative = await resolveComparativeVisualRecall(
      [{ record: recLate, score: 0.92 }],
      allRecords,
      {
        query: "Did the color of the living room sofa change?",
        tenant: TENANT_A,
        vault,
        supportsMultimodalInput: true,
        graph,
        maxHydratedItems: 6
      }
    );

    expect(comparative.expandedRecordCount).toBe(1);
    expect(comparative.orderedResults.map((r) => r.record.id)).toEqual([recEarly.id, recLate.id]);
    expect(comparative.comparativePairs).toHaveLength(1);
    expect(comparative.comparativePairs[0]!.kind).toBe("supersedes");
    expect(comparative.conflictAnnotations[0]).toContain("beige");
    expect(comparative.conflictAnnotations[0]).toContain("emerald green");
    // Hydrates img1 + img2 + img2Extra (all 3 images across both comparative states)!
    expect(comparative.hydratedVisualCount).toBe(3);
  });

  it("detects explicit polarity contradictions and strictly isolates edges per tenant", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, readLog: false, writeGate: false });

    const recA1 = await store.put({
      scope: "workspace",
      orgId: TENANT_A.orgId!,
      workspaceId: TENANT_A.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: ["robots"],
      eventTime: "2024-02-01T10:00:00Z",
      content: "Julian strongly agrees that social robots positively affect human emotional well-being.",
      metadata: {
        session_id: "Session 1",
        round: "D1:2",
        visualClaims: [
          {
            subject: "social robots",
            attribute: "emotional well-being",
            value: "positive impact",
            polarity: "affirmed"
          }
        ]
      }
    });

    const recA2 = await store.put({
      scope: "workspace",
      orgId: TENANT_A.orgId!,
      workspaceId: TENANT_A.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: ["robots"],
      eventTime: "2024-02-10T10:00:00Z",
      content: "Julian argues social robots cannot affect human emotional well-being.",
      metadata: {
        session_id: "Session 2",
        round: "D2:9",
        visualClaims: [
          {
            subject: "social robots",
            attribute: "emotional well-being",
            value: "no impact",
            polarity: "negated"
          }
        ]
      }
    });

    const recB = await store.put({
      scope: "workspace",
      orgId: TENANT_B.orgId!,
      workspaceId: TENANT_B.workspaceId!,
      kind: "episode",
      importance: 0.8,
      tags: ["robots"],
      eventTime: "2024-02-15T10:00:00Z",
      content: "Cross-tenant record about social robots.",
      metadata: {
        session_id: "Session 3",
        round: "D3:1",
        visualClaims: [
          {
            subject: "social robots",
            attribute: "emotional well-being",
            value: "different tenant claim",
            polarity: "affirmed"
          }
        ]
      }
    });

    const graph = buildVisualSupersessionGraph([recA1, recA2, recB]);
    expect(graph.edges.some((e) => e.kind === "contradicts" && e.fromRecordId === recA2.id && e.toRecordId === recA1.id)).toBe(true);
    // Cross-tenant record MUST NEVER participate in any edge with TENANT_A records.
    expect(graph.edges.some((e) => e.fromRecordId === recB.id || e.toRecordId === recB.id)).toBe(false);
  });
});
