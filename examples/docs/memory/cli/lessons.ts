/**
 * Operational lessons from the command line. The store is set up first (not shown) the way an older
 * release left it: two copies of a machine-written tool-failure lesson in the workspace scope at
 * importance 0.9 with no expiry, a human-written rule, and an `AVOID:` note with no provenance.
 * Prints the transcript the page shows.
 */
import { createHash } from "node:crypto";
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";

const DAY_MS = 86_400_000;

function toolFailure(callId: string): string {
  return JSON.stringify({
    protocol: "omega-embodied-failure-memory/v0",
    polarity: "failure",
    ok: false,
    toolName: "file_read",
    toolCallId: callId
  });
}

function expiredLesson(content: string): string {
  return JSON.stringify({
    operationalLessonProtocol: "omega-operational-lesson/v0",
    operationalLessonFingerprint: createHash("sha256").update(content).digest("hex"),
    operationalLessonOccurrences: 1,
    expiresAt: new Date(Date.now() - 30 * DAY_MS - 3_600_000).toISOString()
  });
}

export async function main() {
  const cli = new MemoryCliSession();
  try {
    const failure = "AVOID: file_read FAILED with ENOENT on ./notes.md";
    const legacy = ["--importance", "0.9", "--workspace-id", "acme", "--provenance-source", "learning"];
    const setup = { hidden: true } as const;
    cli.run(["put", "--content", failure, ...legacy, "--metadata", toolFailure("call_1")], setup);
    cli.run(["put", "--content", failure, ...legacy, "--metadata", toolFailure("call_2"), "--allow-duplicate"], setup);
    cli.run(["put", "--content", "AVOID: force-pushing to main.", "--importance", "0.9", "--workspace-id", "acme"], setup);
    cli.run(["put", "--content", "AVOID: the old VPN.", "--importance", "0.6", "--workspace-id", "acme", "--provenance-source", "learning"], setup);

    cli.run(["lessons", "stats"]);
    cli.run(["lessons", "plan"]);
    cli.run(["lessons", "sweep"]);
    cli.run(["lessons", "sweep", "--agent-id", "support-bot"]);
    cli.run(["lessons", "stats"]);
    const afterSweep = cli.readJson<StoreFile>();

    const stale = "AVOID: retrying the flaky upload endpoint.";
    cli.run(
      ["put", "--content", stale, "--importance", "0.3", "--scope", "agent", "--agent-id", "support-bot",
        "--provenance-source", "learning", "--metadata", expiredLesson(stale)],
      setup
    );
    cli.run(["lessons", "purge-expired"]);
    cli.run(["lessons", "purge-expired", "--apply"]);
    console.log(cli.transcript);
    return { transcript: cli.transcript, runs: cli.runs, afterSweep, store: cli.readJson<StoreFile>() };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
