/**
 * `omega memory put` content and ranking flags: read the text from a file or stdin, set the kind,
 * add tags, and bind a user-scoped record. Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const acme = ["--importance", "0.7", "--workspace-id", "acme"];
    cli.writeFile("notes.md", "Deploy freeze starts Friday.\n", { show: true });
    cli.run(["put", "--content-file", "notes.md", ...acme]);
    cli.run(["put", "--content-file", "-", ...acme], { stdin: "Refunds need a ticket id.\n" });
    cli.run([
      "put", "--content", "Prefers metric units.", "--importance", "0.6", "--scope", "user",
      "--user-id", "ada", "--kind", "preference", "--tag", "units", "--tags", "style,locale"
    ]);
    cli.run(["put", "--content", "Prefers tea.", "--importance", "0.3", "--scope", "user", "--owner-id", "ada", "--kind", "habit"]);
    cli.run(["list"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
