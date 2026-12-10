import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * The text of a `FileMemoryStore` document as a test reads it back. The store is sealed at rest by default, so the file a
 * CLI command wrote is an envelope; this opens it with the keyfile the store keeps beside it (`<file>.key`). A clear-text
 * file (a store opened with `encryption: false`) is returned as it is.
 */
export function readMemoryStoreText(file: string): string {
  const raw = readFileSync(file, "utf8");
  let envelope: { omegaMemoryEncrypted?: unknown; iv?: string; tag?: string; data?: string } | undefined;
  try { envelope = JSON.parse(raw); } catch { return raw; }
  if (envelope === null || typeof envelope !== "object" || envelope.omegaMemoryEncrypted !== 1) return raw;
  const key = Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv ?? "", "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag ?? "", "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data ?? "", "base64")), decipher.final()]).toString("utf8");
}

/**
 * Writes `text` as the document of a sealed store, with the keyfile beside it, so a test can edit what a CLI command
 * stored (a store the CLI opens by default refuses a clear-text file). The envelope is the one `MemoryFileCipher` writes.
 */
export function writeMemoryStoreText(file: string, text: string): void {
  const key = Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const keyId = createHash("sha256").update(key).digest().subarray(0, 8).toString("hex");
  writeFileSync(file, `${JSON.stringify({ omegaMemoryEncrypted: 1, alg: "aes-256-gcm", keyId, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") })}\n`);
}
