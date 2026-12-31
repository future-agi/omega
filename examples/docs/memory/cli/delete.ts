/**
 * Delete a record: the links that point at it go too, its text is redacted from the operation log
 * and the store is read again to prove it is gone. `--verify` prints the receipt of that.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const ada = ["--scope", "user", "--owner-id", "ada"];
    cli.run(["put", "--content", "Ada's phone number is 555-0100.", "--importance", "0.6", ...ada]);
    cli.run(["put", "--content", "Ada prefers email to phone calls.", "--importance", "0.5", ...ada]);
    cli.run(["link", "create", "--source-id", "{mem_2}", "--target-id", "{mem_1}", "--kind", "about"]);
    cli.run(["delete", "{mem_1}", "--verify", "--reason", "erasure request", "--requested-by", "dpo@acme.example"]);
    const afterErase = cli.readJson<StoreFile>();
    cli.run(["delete", "{mem_1}"]);
    cli.run(["delete", "{mem_2}"]);
    const afterDelete = cli.readJson<StoreFile>();
    cli.run(["put", "--content", "Standup is at 10:00.", "--importance", "0.4", "--workspace-id", "acme"]);
    cli.run(["put", "--content", "Standup moves online on Fridays.", "--importance", "0.4", "--workspace-id", "acme"]);
    cli.run(["link", "create", "--source-id", "{mem_4}", "--target-id", "{mem_3}", "--kind", "updates"]);
    cli.run(["delete", "{mem_3}", "--erase", "--no-cascade"]);
    // The digest is keyed under the store's random data key, so it differs on every run.
    const transcript = cli.transcript.replace(/sha256=[0-9a-f]{12}…/g, "sha256=<12 hex>…");
    console.log(transcript);
    return { transcript, runs: cli.runs, afterErase, afterDelete, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
