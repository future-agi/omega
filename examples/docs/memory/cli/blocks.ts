/**
 * Memory blocks from the command line: create a shared style block and a read-only policy block,
 * edit, attach and detach them, and see the edits in the operation log.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const acme = ["--workspace-id", "acme", "--namespace", "support"];
    cli.run([
      "block", "create", "--label", "style", "--content", "Answer in British English.",
      ...acme, "--description", "House style", "--tag", "style"
    ]);
    cli.run([
      "block", "create", "--label", "refunds", "--content", "Escalate refunds above 500 USD.",
      ...acme, "--read-only", "--actor-user-id", "dana"
    ]);
    cli.run(["block", "list", "--namespace", "support"]);
    cli.run(["block", "update", "{memblock_2}", "--content", "Escalate refunds above 1000 USD."]);
    cli.run(["block", "update", "{memblock_1}", "--content", "Answer in British English. Use metric units."]);
    cli.run(["block", "attach", "{memblock_1}", "--agent-id", "support-bot"]);
    cli.run(["block", "detach", "{memblock_1}", "--agent-id", "support-bot"]);
    cli.run(["operations", "--block-id", "{memblock_1}"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
