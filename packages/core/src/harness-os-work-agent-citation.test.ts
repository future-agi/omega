// Phase 12C.1 — citation -> archived-source binding tests.
//
// Proves the primitive that makes "research verified" mean something: (1) a happy bind against a REAL
// ArtifactFS whose sources are actually stored; (2) the three fail-closed refusals — unsourced claim,
// dangling citation marker, and a source whose content address is not archived (verified against the
// real store, plus a malformed hash that never throws); (3) an unclaimed source surfaced honestly (not
// an error); (4) the executable oracle wired into a REAL RealityHarness passes/fails a receipt correctly.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  bindCitations,
  createCitationOracle,
  isCitationBindingError,
  toArtifactRef,
  type CapturedSource,
  type ResearchReport
} from "./harness-os/work-agent/index.js";
import { createArtifactFs } from "./harness-os-artifact-fs.js";
import type { ArtifactFS } from "./harness-os-artifact-fs.js";
import { createRealityHarness } from "./harness-os-reality-harness.js";
import { createGroundTruthContract } from "./harness-os-contracts.js";

const tmpDirs: string[] = [];
function storeFixture(): ArtifactFS {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-citation-"));
  tmpDirs.push(dir);
  return createArtifactFs({ root: dir });
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

/** Archive a source snapshot into the store and return the CapturedSource pointing at its content address. */
async function archive(store: ArtifactFS, id: string, url: string, content: string): Promise<CapturedSource> {
  const ref = await store.put(content, { kind: "snapshot", label: url });
  expect(ref.sha256).toBeTruthy();
  return { id, sourceUrl: url, capturedAt: "2026-07-02T00:00:00.000Z", artifactHash: ref.sha256! };
}

const NOT_STORED_HASH = "a".repeat(64); // valid sha256 hex, guaranteed absent from a fresh store

describe("bindCitations — happy path (real ArtifactFS)", () => {
  it("binds every claim to its archived, content-addressed source", async () => {
    const store = storeFixture();
    const s1 = await archive(store, "src-1", "https://a.example/paper", "the population was 8.1 billion in 2024");
    const s2 = await archive(store, "src-2", "https://b.example/report", "revenue grew 12% year over year");
    const report: ResearchReport = {
      claims: [
        { id: "c1", text: "the population was 8.1 billion", citations: ["src-1"] },
        { id: "c2", text: "revenue grew 12%", citations: ["src-2"] }
      ]
    };
    const result = await bindCitations(report, [s1, s2], store);
    expect(result.ok).toBe(true);
    expect(result.refusals).toEqual([]);
    expect(result.bindings).toEqual([
      { claimId: "c1", resolvedSourceIds: ["src-1"] },
      { claimId: "c2", resolvedSourceIds: ["src-2"] }
    ]);
    expect(result.unclaimedSources).toEqual([]);
    // The captured source really is the artifact: its ref verifies against the store.
    expect((await store.verify(toArtifactRef(s1))).status).toBe("verified");
  });
});

describe("bindCitations — fail-closed refusals", () => {
  it("refuses a source whose content address is not archived in the store", async () => {
    const store = storeFixture();
    const missing: CapturedSource = {
      id: "src-missing",
      sourceUrl: "https://c.example",
      capturedAt: "2026-07-02T00:00:00.000Z",
      artifactHash: NOT_STORED_HASH
    };
    const report: ResearchReport = { claims: [{ id: "c1", text: "an unbacked claim", citations: ["src-missing"] }] };
    const result = await bindCitations(report, [missing], store);
    expect(result.ok).toBe(false);
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]?.code).toBe("source_not_archived");
    expect(result.refusals[0]?.sourceId).toBe("src-missing");
    expect(result.bindings[0]?.resolvedSourceIds).toEqual([]);
  });

  it("refuses a claim that cites no source (unsourced_claim)", async () => {
    const store = storeFixture();
    const report: ResearchReport = { claims: [{ id: "c1", text: "an assertion with no evidence", citations: [] }] };
    const result = await bindCitations(report, [], store);
    expect(result.ok).toBe(false);
    expect(result.refusals[0]?.code).toBe("unsourced_claim");
  });

  it("refuses a dangling citation marker (source id absent from the set)", async () => {
    const store = storeFixture();
    const s1 = await archive(store, "src-1", "https://a.example", "real source");
    const report: ResearchReport = { claims: [{ id: "c1", text: "cites a ghost", citations: ["src-ghost"] }] };
    const result = await bindCitations(report, [s1], store);
    expect(result.ok).toBe(false);
    expect(result.refusals[0]?.code).toBe("dangling_citation");
    expect(result.refusals[0]?.sourceId).toBe("src-ghost");
    // s1 was never cited -> surfaced honestly, not a refusal.
    expect(result.unclaimedSources).toEqual(["src-1"]);
  });

  it("treats a malformed content address as not-archived, never throwing", async () => {
    const store = storeFixture();
    const bad: CapturedSource = {
      id: "src-bad",
      sourceUrl: "https://d.example",
      capturedAt: "2026-07-02T00:00:00.000Z",
      artifactHash: "not-a-valid-hash"
    };
    const report: ResearchReport = { claims: [{ id: "c1", text: "cites a malformed ref", citations: ["src-bad"] }] };
    const result = await bindCitations(report, [bad], store);
    expect(result.ok).toBe(false);
    expect(result.refusals[0]?.code).toBe("source_not_archived");
  });
});

describe("bindCitations — honest surfacing + structural misuse", () => {
  it("surfaces an unclaimed source without failing an otherwise-clean report", async () => {
    const store = storeFixture();
    const cited = await archive(store, "src-cited", "https://a.example", "cited source");
    const spare = await archive(store, "src-spare", "https://b.example", "an extra source no claim used");
    const report: ResearchReport = { claims: [{ id: "c1", text: "well-sourced", citations: ["src-cited"] }] };
    const result = await bindCitations(report, [cited, spare], store);
    expect(result.ok).toBe(true); // unclaimed source is NOT a refusal
    expect(result.unclaimedSources).toEqual(["src-spare"]);
  });

  it("throws typed structural errors (invalid store, duplicate source, invalid report)", async () => {
    const store = storeFixture();
    const report: ResearchReport = { claims: [{ id: "c1", text: "x", citations: [] }] };
    const expectRefusal = async (run: Promise<unknown>, code: "invalid_store" | "invalid_source" | "invalid_report") => {
      try {
        await run;
        throw new Error("should have thrown");
      } catch (error) {
        expect(isCitationBindingError(error, code)).toBe(true);
      }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expectRefusal(bindCitations(report, [], {} as any), "invalid_store");
    const dup: CapturedSource[] = [
      { id: "dup", sourceUrl: "u", capturedAt: "t", artifactHash: NOT_STORED_HASH },
      { id: "dup", sourceUrl: "u2", capturedAt: "t", artifactHash: NOT_STORED_HASH }
    ];
    await expectRefusal(bindCitations(report, dup, store), "invalid_source");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expectRefusal(bindCitations({ claims: [{ id: "", text: "y" }] } as any, [], store), "invalid_report");
  });
});

describe("createCitationOracle — the executable check on a real RealityHarness", () => {
  const contract = createGroundTruthContract({
    subjectKind: "task",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });

  function oracleFor(store: ArtifactFS) {
    return createCitationOracle({
      store,
      reportOf: (ctx) => ctx.subject.metadata?.report as unknown as ResearchReport | undefined,
      sourcesOf: (ctx) => ctx.subject.metadata?.sources as unknown as readonly CapturedSource[] | undefined
    });
  }

  it("PASSES a receipt when every citation resolves to a stored artifact", async () => {
    const store = storeFixture();
    const s1 = await archive(store, "src-1", "https://a.example", "grounded fact");
    const reality = createRealityHarness({ oracles: [oracleFor(store)] });
    const report: ResearchReport = { claims: [{ id: "c1", text: "a grounded fact", citations: ["src-1"] }] };
    const receipt = await reality.verify({
      subject: { kind: "task", id: "report-ok", metadata: { report, sources: [s1] } as never },
      contract
    });
    expect(receipt.status).toBe("passed");
    expect(receipt.verifier.trustTier).toBe("strong");
    expect(receipt.checks[0]?.status).toBe("passed");
  });

  it("FAILS a receipt when a cited source is not archived", async () => {
    const store = storeFixture();
    const missing: CapturedSource = {
      id: "src-missing",
      sourceUrl: "https://c.example",
      capturedAt: "2026-07-02T00:00:00.000Z",
      artifactHash: NOT_STORED_HASH
    };
    const reality = createRealityHarness({ oracles: [oracleFor(store)] });
    const report: ResearchReport = { claims: [{ id: "c1", text: "unbacked", citations: ["src-missing"] }] };
    const receipt = await reality.verify({
      subject: { kind: "task", id: "report-bad", metadata: { report, sources: [missing] } as never },
      contract
    });
    expect(receipt.status).toBe("failed");
    expect(receipt.checks[0]?.status).toBe("failed");
  });
});
