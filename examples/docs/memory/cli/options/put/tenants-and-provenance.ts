/**
 * `omega memory put` scopes and provenance: bind records to an agent, a session, an org or no tenant, attach
 * JSON metadata, and re-attribute the write. Prints the transcript the page shows.
 */
import { MemoryCliSession, type StoreFile } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const note = ["--importance", "0.5"];
    cli.run(["put", "--content", "Refunds over 500 USD go to a lead.", ...note, "--scope", "agent", "--agent-id", "billing"]);
    cli.run(["put", "--content", "Caller asked for a callback at 3 pm.", ...note, "--scope", "session", "--session-id", "call-42"]);
    cli.run(["put", "--content", "The company was founded in 2019.", ...note, "--scope", "global"]);
    cli.run(["put", "--content", "Org-wide holiday on 1 May.", ...note, "--scope", "org", "--org-id", "acme"]);
    cli.run([
      "put", "--content", "Vendor Kestrel is on net-45 terms.", ...note, "--workspace-id", "acme",
      "--metadata", '{"ticket":"OPS-7"}', "--provenance-source", "import", "--provenance-note", "CRM import"
    ]);
    cli.run(["put", "--content", "Unattributed.", ...note, "--workspace-id", "acme", "--provenance-source", "script"]);
    cli.run(["list", "--provenance"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
