/**
 * The JSON form of the erasure receipt: `omega memory delete <id> --verify --json --receipt-out <file>`.
 * Prints the transcript the memory CLI page shows; the keyed digests differ on every store, so the
 * transcript shows `<64 hex>` in their place.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { MemoryCliSession } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    cli.run(["put", "--content", "Ada's phone number is 555-0100.", "--importance", "0.6", "--scope", "user", "--owner-id", "ada"], { hidden: true });
    const erase = cli.run(
      ["delete", "{mem_1}", "--verify", "--reason", "erasure request", "--requested-by", "dpo@acme.example", "--receipt-out", "receipt.json", "--json"]
    );
    const file = JSON.parse(readFileSync(path.join(cli.dir, "receipt.json"), "utf8")) as Record<string, unknown>;
    const transcript = cli.transcript.replace(/"(contentSha256|ownerId|seal)": "[0-9a-f]{64}"/g, '"$1": "<64 hex>"');
    console.log(transcript);
    return { transcript, erase, file };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
