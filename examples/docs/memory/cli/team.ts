/**
 * Team memory from the command line: a scope tree, a grant that reaches a child node, and a revoke.
 * Every command replays `.omega/memory-service/`, so each one sees what the last one wrote.
 * Prints the transcript the page shows.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { MemoryCliSession } from "./cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    cli.run(["team", "add", "org:acme"]);
    cli.run(["team", "add", "org:acme/team:search"]);
    cli.run(["team", "grant", "org:acme", "triage-bot", "--rights", "read,write"]);
    cli.run(["team", "grants", "org:acme/team:search"]);
    cli.run(["team", "revoke", "org:acme", "triage-bot", "--rights", "write"]);
    cli.run(["team", "access", "org:acme/team:search", "triage-bot", "--right", "write"]);
    cli.run(["team", "tree"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, grants: readFileSync(path.join(cli.dir, ".omega/memory-service/grants.jsonl"), "utf8") };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
