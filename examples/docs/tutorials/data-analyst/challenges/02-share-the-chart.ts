// Challenge 2: send the chart as a share receipt that the receiver checks with no store and no
// network. A figure changed on the way no longer matches the chart's id.
import {
  buildArtifactShareAttestation,
  buildArtifactShareReceipt,
  OMEGA_ARTIFACT_ATTESTATION_GENESIS,
  verifyArtifactShareReceipt
} from "@future-agi/omega-core";
import { loadSales } from "../01-load-the-csv.ts";
import { main as chartFromRows } from "./01-chart-from-rows.ts";

export async function main(sales = loadSales(), charts = ".omega/data-analyst/charts") {
  const { chart } = await chartFromRows(sales, charts);
  const sharedAt = "2026-09-30T09:00:00.000Z";
  const expiresAt = "2026-10-30T09:00:00.000Z";
  const attestation = buildArtifactShareAttestation({
    shareId: "share-1", artifactId: chart.id, kind: chart.kind, title: chart.title,
    sharedAt, expiresAt, sequence: 0, previousHash: OMEGA_ARTIFACT_ATTESTATION_GENESIS
  });
  const artifact = { id: chart.id, kind: chart.kind, title: chart.title, spec: chart.spec };
  const receipt = buildArtifactShareReceipt({ artifact, attestation, sharedAt, expiresAt });
  const sent = JSON.stringify(receipt); // (1)

  const received = JSON.parse(sent);
  console.log(`as sent: ok=${verifyArtifactShareReceipt(received).ok}`);
  received.artifact.spec.charts[0].series[1].points[2].y = 12500; // South, 2026-03
  const edited = verifyArtifactShareReceipt(received);
  const codes = edited.violations.map((violation) => violation.code).join(", ");
  console.log(`South in March changed to 12500: ok=${edited.ok}, ${codes}`);
  return { receipt: sent, edited };
}

if (process.argv[1] === import.meta.filename) await main();
