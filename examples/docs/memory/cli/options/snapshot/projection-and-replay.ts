/**
 * `omega memory snapshot` projection and replay flags. The store is set up first (not shown): a
 * workspace deploy rule, Ada's metric-units preference, and a shared `tone` block for the workspace.
 * Prints the transcript the page shows.
 */
import { MemoryCliSession } from "../../cli-session.ts";

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const setup = { hidden: true } as const;
    cli.run(["put", "--content", "Deploys need the staging smoke test first.", "--importance", "0.8",
      "--workspace-id", "acme"], setup);
    cli.run(["put", "--content", "Prefers metric units.", "--importance", "0.6", "--scope", "user",
      "--owner-id", "ada", "--kind", "preference"], setup);
    cli.run(["block", "create", "--label", "tone", "--content", "Friendly, brief answers.",
      "--workspace-id", "acme", "--namespace", "support"], setup);

    cli.run(["snapshot", "export", "--out", "full.json"]);
    cli.run([
      "snapshot", "export", "--out", "acme.json", "--scope", "workspace", "--no-operations",
      "--label", "acme-only", "--metadata", '{"ticket":"OPS-11"}'
    ]);
    cli.run(["snapshot", "diff", "--from", "full.json", "--to", "acme.json"]);
    cli.run([
      "snapshot", "review", "--from", "full.json", "--to", "acme.json", "--reviewer-id", "dana",
      "--reason", "Split Ada's memory out", "--review-metadata", '{"ticket":"OPS-11"}'
    ]);
    cli.run(["snapshot", "replay", "--bundle", "full.json", "--query", "staging smoke", "--workspace-id", "acme"]);
    cli.run([
      "snapshot", "replay", "--bundle", "full.json", "--query", "staging smoke", "--workspace-id", "acme",
      "--shared-block-id", "{memblock_1}"
    ]);
    cli.run(["snapshot", "replay", "--bundle", "full.json", "--query", "units", "--owner-id", "ada", "--kind", "preference"]);
    cli.run(["snapshot", "replay", "--bundle", "full.json", "--query", "units", "--owner-id", "ada", "--kind", "semantic"]);
    cli.run(["snapshot", "create", "--label", "support-blocks", "--namespace", "support"]);
    console.log(cli.transcript);
    return {
      transcript: cli.transcript,
      runs: cli.runs,
      full: cli.readJson("full.json"),
      acme: cli.readJson("acme.json")
    };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
