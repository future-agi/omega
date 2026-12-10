// The check on "Make side effects idempotent". A child process runs checkout 1042 with a carrier that
// never answers and is killed with SIGKILL while the carrier call is in flight. This process reads the
// journal, re-drives the checkout, and counts the calls each outside system received. Then checkout
// 1043 fails for good at the carrier and is undone. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planOmegaDurableTaskRecovery, type OmegaDurableTaskEpochReceipt } from "@omega/core";
import { killWhen, spawnTs, tempDir } from "../plumbing.ts";
import { checkout, openJournal, recover, taskOf, undo, type Order } from "./checkout.ts";
import { serviceCalls, useServiceLog } from "./services.ts";

export const ORDER: Order = { id: "1042", sku: "espresso-machine", amountUsd: 249, address: "12 Harbour Road" };
export const REJECTED: Order = { id: "1043", sku: "grinder", amountUsd: 89, address: "nowhere" };

export const files = (dir: string) => ({ journal: join(dir, "checkout.journal.json"), services: join(dir, "services.jsonl") });

/** Run checkout 1042 in a child process and kill it while the carrier call is in flight. */
export async function crashDuringShipping(dir: string) {
  const child = spawnTs(fileURLToPath(import.meta.url), ["--child", dir], dir);
  const shipped = () => serviceCalls(files(dir).services).some((call) => call.call === "carrier.ship");
  return killWhen(child, shipped, "the carrier call");
}

const trail = (receipt: OmegaDurableTaskEpochReceipt) =>
  receipt.steps.map((step) => `${step.stepId} ${step.replayed ? "replayed" : "ran"}`).join(", ");

export async function main(): Promise<string[]> {
  const dir = tempDir("omega-howto-saga-");
  const { journal: journalFile, services } = files(dir);
  try {
    const crash = await crashDuringShipping(dir);
    useServiceLog(services);
    const journal = openJournal(journalFile);
    const journaled = await journal.list(taskOf(ORDER));
    const recovered = await recover(ORDER, journal);
    const calls = (name: string) =>
      serviceCalls(services).filter((call) => call.call === name && call.ref === ORDER.id);
    const keys = new Set(calls("carrier.ship").map((call) => call.idempotencyKey));

    useServiceLog(services, "rejects");
    const attempt = await checkout(REJECTED, journal);
    const failed = attempt.steps.find((step) => step.status === "failed")!;
    const undoing = await recover(REJECTED, journal);
    const secondPass = await undo(REJECTED, journal);
    const after = await planOmegaDurableTaskRecovery({ ...taskOf(REJECTED), journal });
    const undone = serviceCalls(services).filter((call) => /refund|release/.test(call.call));
    return [
      `crash: killed by ${crash.signal} while the carrier call was in flight`,
      `journal: ${journaled.map((record) => `${record.stepId} ${record.status}`).join(", ")}`,
      `plan: ${recovered.plan.decision} (${recovered.plan.recoveryStatus}), unsafe: ${recovered.plan.unsafeStartedStepIds.join(", ")}`,
      `re-drive: ${trail(recovered.receipt!)} -> ${recovered.receipt!.status}`,
      `calls: bank.charge ${calls("bank.charge").length}, carrier.ship ${calls("carrier.ship").length} with ${keys.size} key`,
      `receipt: ${String(recovered.receipt!.steps.at(-1)!.result)}`,
      `order 1043: ${attempt.status} at ${failed.stepId} (${failed.error}); plan ${undoing.plan.decision}`,
      `undo: ${undone.map((call) => `${call.call} ${call.ref}`).join(", ")}; second pass ${secondPass.compensated}; plan now ${after.decision}`
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === "--child") {
    const dir = process.argv[3]!;
    useServiceLog(files(dir).services, "hangs");
    await checkout(ORDER, openJournal(files(dir).journal)); // never returns: the carrier hangs
  } else {
    console.log((await main()).join("\n"));
  }
}
