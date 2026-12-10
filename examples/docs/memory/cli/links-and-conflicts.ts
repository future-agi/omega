/**
 * Links and the conflict review: mark two records as contradicting, see the conflict and the policy
 * verdict, resolve it, and link a newer record that updates an older one.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const acme = ["--importance", "0.9", "--workspace-id", "acme"];
    cli.run(["put", "--content", "Invoices above 50000 USD need a second signature.", ...acme]);
    cli.run(["put", "--content", "Invoices above 10000 USD need a second signature.", ...acme]);
    cli.run([
      "link", "create", "--source-id", "{mem_2}", "--target-id", "{mem_1}",
      "--kind", "contradicts", "--label", "threshold"
    ]);
    cli.run(["link", "list"]);
    cli.run(["conflicts"]);
    cli.run(["conflict", "policy"]);
    cli.run(["conflict", "policy", "--strict"]);
    cli.run(["conflict", "resolve", "{memlink_1}", "--action", "superseded"]);
    cli.run([
      "conflict", "resolve", "{memlink_1}", "--action", "accept-target",
      "--reason", "Finance confirmed 50000", "--reviewer", "dana"
    ]);
    cli.run(["conflicts"]);
    cli.run(["put", "--content", "From March, invoices above 25000 USD need a second signature.", ...acme]);
    cli.run(["link", "create", "--source-id", "{mem_3}", "--target-id", "{mem_1}", "--kind", "updates"]);
    cli.run(["conflicts"]);
    cli.run(["conflict", "resolve", "{memlink_2}", "--action", "superseded"]);
    cli.run(["link", "create", "--source-id", "{mem_3}", "--target-id", "{mem_2}", "--kind", "supports", "--weight", "0.5"]);
    cli.run(["link", "delete", "{memlink_3}"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
