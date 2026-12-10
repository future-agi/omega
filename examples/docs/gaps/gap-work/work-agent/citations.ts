// Citation binding: every claim must cite a source whose page was captured into the artifact
// store. The same check runs as an oracle, so a report's citations become a receipt.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindCitations,
  createArtifactFs,
  createCitationOracle,
  createGroundTruthContract,
  createRealityHarness,
  isCitationBindingError,
  type CapturedSource,
  type ResearchReport
} from "@omega/core";

export async function main() {
  const store = createArtifactFs({ root: mkdtempSync(join(tmpdir(), "citations-")) });
  const page = await store.put("<p>Bolt reported $30M revenue for 2025.</p>", { kind: "snapshot" });
  const sources: CapturedSource[] = [
    { id: "bolt-ir", sourceUrl: "https://bolt.example/ir", capturedAt: "2026-09-27T00:00:00Z",
      artifactHash: page.sha256! }, // (1)
    { id: "rumor", sourceUrl: "https://blog.example/post", capturedAt: "2026-09-27T00:00:00Z",
      artifactHash: "0".repeat(64) } // (2)
  ];
  const report: ResearchReport = {
    claims: [
      { id: "revenue", text: "Bolt made $30M in 2025.", citations: ["bolt-ir"] },
      { id: "growth", text: "Bolt grew 40%.", citations: ["rumor"] },
      { id: "hq", text: "Bolt is based in Porto.", citations: ["press-kit"] },
      { id: "ceo", text: "Bolt's CEO is Ana." } // (3)
    ]
  };

  const binding = await bindCitations(report, sources, store);
  console.log(`ok=${binding.ok}`);
  for (const refusal of binding.refusals) console.log(`  ${refusal.claimId}: ${refusal.code}`);

  const reality = createRealityHarness({ now: () => 0, newId: (prefix) => `${prefix}-1` });
  reality.register(createCitationOracle({ // (4)
    store,
    reportOf: () => ({ claims: report.claims.slice(0, 1) }),
    sourcesOf: () => sources
  }));
  const receipt = await reality.verify({
    subject: { kind: "research-report", id: "bolt-brief" },
    contract: createGroundTruthContract({
      subjectKind: "research-report", requiredTrustTier: "strong", allowedOracleKinds: ["execution"]
    })
  });
  console.log(`receipt for the sourced claim: ${receipt.status}`);

  try {
    await bindCitations(report, [sources[0]!, sources[0]!], store); // (5)
  } catch (error) {
    if (isCitationBindingError(error)) console.log(`duplicate source ids: ${error.code}`);
  }
  return { binding, receipt };
}

if (process.argv[1] === import.meta.filename) await main();
