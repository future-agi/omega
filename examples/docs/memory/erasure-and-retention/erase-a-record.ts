// (store file is read through openSealedStore, defined at the end)
import { FileMemoryStore, verifiablyDeleteMemory } from "@omega/memory";

export async function eraseAPhoneNumber(file: string) {
  const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
  const record = await store.put({
    scope: "user",
    ownerId: "alice",
    content: "Alice's phone number is +351 912 345 678.",
    tags: ["contact"],
    importance: 0.5
  });

  const receipt = await verifiablyDeleteMemory(store, record.id, {
    reason: "Erasure request from the data subject", // (1)
    requestedBy: "privacy@example.com"
  });

  const onDisk = openSealedStore(file); // (2)
  console.log(`found: ${receipt.found}, verified: ${receipt.verified}`);
  console.log(`operation-log entries scrubbed: ${receipt.auditEntriesRedacted}`);
  console.log(`content left in the operation log: ${receipt.auditContentResidual}`);
  console.log(`SHA-256 of the erased content: ${receipt.contentSha256?.length} hex characters`);
  console.log(`phone number still in the store file: ${onDisk.includes("912 345 678")}`);
  return { receipt, onDisk };
}

// Plumbing for CI, not part of the example: run it against a throwaway file, then remove it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-erasure-"));
  try {
    return await eraseAPhoneNumber(join(dir, "memory.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

// The store file is sealed at rest by default: open it with the key kept beside it (`<file>.key`). Kept at the end so no line above moves.
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
export function openSealedStore(file: string): string {
  const raw = readFileSync(file, "utf8");
  let envelope: { omegaMemoryEncrypted?: unknown; iv?: string; tag?: string; data?: string };
  try { envelope = JSON.parse(raw); } catch { return raw; }
  if (envelope === null || typeof envelope !== "object" || envelope.omegaMemoryEncrypted !== 1) return raw;
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64"), Buffer.from(envelope.iv ?? "", "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag ?? "", "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data ?? "", "base64")), decipher.final()]).toString("utf8");
}
