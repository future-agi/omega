// The command behind "Encrypt checkpoints at rest"'s "Check that it works": the page's code over a
// file in a temporary directory. It prints what the file store holds (read without the key ring),
// then a read through the encrypted store, a resume, and the key id a write uses after a rotation. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileWorkflowRunStore } from "@omega/core";
import { approveRefund, openStore, rotatedStore, startRefund } from "./encrypt-checkpoints.ts";

async function sealedKeyId(file: string, id: string): Promise<string> {
  const record = await new FileWorkflowRunStore(file).get(id);
  return ((record?.metadata ?? {}) as { omegaEncrypted?: { kid?: string } }).omegaEncrypted?.kid ?? "none";
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-encrypt-"));
  const file = join(dir, "refunds.json");
  const oldKey = randomBytes(32);
  try {
    const store = openStore(file, oldKey.toString("hex"));
    const waiting = await startRefund(store);
    const sealed = await new FileWorkflowRunStore(file).get(waiting.id);
    console.log(`stored run status: ${waiting.status}`);
    console.log(`order id in the file: ${JSON.stringify(sealed).includes("order-1042") ? "yes" : "no"}`);
    console.log(`key id in the file: ${await sealedKeyId(file, waiting.id)}`);
    const read = await store.get(waiting.id);
    console.log(`order id read back: ${(read!.input.input as { orderId: string }).orderId}`);
    const resumed = await approveRefund(store, waiting.id);
    console.log(`resumed run: ${resumed.status}`);

    const rotated = rotatedStore(file, new Uint8Array(oldKey), new Uint8Array(randomBytes(32)));
    const again = await rotated.get(waiting.id);
    await rotated.save({ workflow: again!.workflow, input: again!.input, run: again!.run, createdAt: again!.createdAt });
    console.log(`key id after a rotated write: ${await sealedKeyId(file, waiting.id)}`);
    return { waiting, resumed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
