// The code behind "Encrypt checkpoints at rest": a run store that seals every workflow run with
// AES-256-GCM before it reaches your file, a resume through that store, and a key rotation. Each
// `### Step` on the page includes one range of this file, in page order.
import { randomBytes } from "node:crypto";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  approvalStep,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  encryptedWorkflowRunStore,
  inputStep,
  outputStep,
  workflowCheckpointKeyRing
} from "@omega/core";

export const refund = defineWorkflow({
  name: "Refund",
  steps: [
    inputStep(),
    approvalStep("approve", { approvalId: "refund", reason: "Approve the refund." }),
    outputStep("final", { inputFrom: "nodes.approve.approved" })
  ]
});

// Step 1: a key ring, and a run store that seals what it writes.
export function openStore(file: string, keyHex = process.env.CHECKPOINT_KEY_HEX) {
  const key = keyHex === undefined ? randomBytes(32) : Buffer.from(keyHex, "hex"); // (1)
  const keys = workflowCheckpointKeyRing({ currentKeyId: "2026-11", keys: { "2026-11": key } });
  return encryptedWorkflowRunStore(new FileWorkflowRunStore(file), { keys }); // (2)
}

// Step 2: run to the approval and save the waiting run.
export async function startRefund(store: ReturnType<typeof openStore>) {
  const app = createOmega();
  const input = { input: { orderId: "order-1042", reason: "damaged in transit" } };
  const run = await app.runWorkflow(refund, input.input);
  return store.save({ workflow: refund.workflow, input, run }); // (1)
}

// Step 3: read the run back, approve it and save the continuation.
export async function approveRefund(store: ReturnType<typeof openStore>, runId: string) {
  const record = await store.get(runId); // (1)
  if (record === undefined) throw new Error(`No run ${runId}.`);
  const checkpoint = record.run.checkpoints.at(-1)!;
  const resumed = await new AgentWorkflowRunner({ runtime: createOmega().runtime }).resume(
    record.workflow,
    { ...record.input, metadata: { workflowApprovals: { refund: true } } },
    { checkpoint, previousSteps: record.run.steps }
  );
  await store.save(continueWorkflowRunRecord({
    record, workflow: record.workflow, input: record.input, run: resumed,
    checkpointId: checkpoint.id, source: "refund-approval"
  }));
  return resumed;
}

// Step 4: rotate. Keep the old key to read old rows; new writes use the new key.
export function rotatedStore(file: string, oldKey: Uint8Array, newKey: Uint8Array) {
  const keys = workflowCheckpointKeyRing({
    currentKeyId: "2026-12",
    keys: { "2026-11": oldKey, "2026-12": newKey } // (1)
  });
  return encryptedWorkflowRunStore(new FileWorkflowRunStore(file), { keys });
}

export async function main(file = "refunds.json") {
  const store = openStore(file);
  const waiting = await startRefund(store);
  const resumed = await approveRefund(store, waiting.id);
  console.log(`resumed run: ${resumed.status}`);
  return { waiting, resumed };
}

if (process.argv[1] === import.meta.filename) await main();
