// GroundTruthReceiptInput: the verdict of one verification run, and what createGroundTruthReceipt
// fills in or refuses.
import {
  createGroundTruthReceipt,
  summarizeGroundTruthReceipt,
  type GroundTruthCheckStatus
} from "@omega/memory";

const subject = { kind: "memory", id: "mev_terms" };
const verifier = {
  id: "terms-checker", kind: "execution" as const, trustTier: "medium" as const, independent: true
};
const checks = (...statuses: GroundTruthCheckStatus[]) =>
  statuses.map((status, index) => ({ id: `check-${index}`, status, assertions: ["terms match"] }));

export async function main() {
  const derive = (...statuses: GroundTruthCheckStatus[]) =>
    createGroundTruthReceipt({ subject, verifier, checks: checks(...statuses) }); // (1)
  const derived = {
    "passed, passed": derive("passed", "passed"),
    "passed, warning": derive("passed", "warning"),
    "passed, skipped": derive("passed", "skipped"),
    "warning, failed": derive("warning", "failed")
  };
  for (const [label, receipt] of Object.entries(derived)) {
    console.log(`${label} -> ${receipt.status}`);
  }

  const receipt = createGroundTruthReceipt({
    id: "gtr-terms-0925", // (2)
    generatedAt: "2026-09-25T09:00:00.000Z",
    status: "warning", // (3)
    subject: { ...subject, ref: "acme-log#42" },
    verifier,
    checks: checks("passed"),
    evidenceRefs: { // (4)
      pages: [" https://acme.example/terms", "https://acme.example/terms"],
      none: []
    },
    rollbackRef: "mev_terms_v1", // (5)
    metadata: { run: "nightly-7" }
  });
  console.log(summarizeGroundTruthReceipt(receipt));
  console.log(`evidenceRefs: ${JSON.stringify(receipt.evidenceRefs)}`);
  console.log(`rollbackRef: ${receipt.rollbackRef}`);

  let refused = "";
  try {
    createGroundTruthReceipt({ subject, verifier, checks: [] }); // (6)
  } catch (error) {
    refused = (error as Error).message;
  }
  console.log(refused);
  return { derived, receipt, refused };
}

if (process.argv[1] === import.meta.filename) await main();
