// MemoryConsolidationReceiptFilter: which saved receipts `list(filter)` and `latest(filter)`
// return. A receipt must match every field you set; results are oldest first.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  runMemoryConsolidationCycle,
  type MemoryConsolidationReceipt
} from "@omega/memory";

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-receipts-"))) {
  const memory = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme", kind: "semantic" } as const;
  for (const content of ["Refunds need a receipt.", "Refunds need a receipt."]) {
    await memory.put({ tags: [], ...scope, content, importance: 0.6 });
  }
  const receiptStore = new FileMemoryConsolidationReceiptStore(join(dir, "receipts.json"));
  const run = (scheduleId: string, now: string, receipt = {}) =>
    runMemoryConsolidationCycle({ memory, receiptStore, scheduleId, now, force: true, receipt });
  await run("nightly", "2026-09-23T02:00:00.000Z"); // held: no eval evidence
  await run("nightly", "2026-09-24T02:00:00.000Z", {
    reviewStatus: "approved",
    reviewerId: "ops-lead",
    evalEvidenceRefs: ["eval:recall-0924"]
  });
  await run("weekly", "2026-09-25T03:00:00.000Z", {
    reviewStatus: "rejected",
    reviewerId: "ops-lead"
  });

  const days = (receipts: MemoryConsolidationReceipt[]) =>
    receipts.map((receipt) => `${receipt.generatedAt.slice(5, 10)} ${receipt.status}`);
  return {
    nightly: days(await receiptStore.list({ scheduleId: "nightly" })), // (1)
    readyByLead: days(await receiptStore.list({ reviewerId: "ops-lead", status: "ready" })), // (2)
    lastTwo: days(await receiptStore.list({ limit: 2 })), // (3)
    latestNightly: (await receiptStore.latest({ scheduleId: "nightly" }))?.status, // (4)
    limitZero: (await receiptStore.list({ limit: 0 })).length // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
