/**
 * The remaining `omega memory block` flags: attach at creation, cap the length, bind a user block,
 * unlock and relock a read-only block, replace tags, and record who made a change.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    cli.run([
      "block", "create", "--label", "brief", "--content", "Plain words only, please.", "--limit", "11", "--truncate",
      "--scope", "user", "--owner-id", "ada", "--agent-ids", "writer-bot,support-bot",
      "--metadata", '{"source":"style-guide"}'
    ]);
    cli.run(["block", "create", "--label", "refunds", "--content", "Escalate above 500 USD.", "--read-only"]);
    cli.run(["block", "list", "--scope", "user", "--owner-id", "ada"]);
    cli.run(["block", "list", "--agent-id", "support-bot"]);
    cli.run(["block", "list", "--agent-id", "billing-bot"]);
    cli.run([
      "block", "update", "{memblock_2}", "--writable", "--tags", "policy,refunds",
      "--actor-agent-id", "ops-bot", "--actor-metadata", '{"ticket":"OPS-9"}'
    ]);
    cli.run(["block", "update", "{memblock_2}", "--content", "Escalate above 1000 USD.", "--read-only"]);
    cli.run(["block", "list", "--tag", "policy"]);
    cli.run(["block", "detach", "--id", "{memblock_1}", "--agent", "writer-bot"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
