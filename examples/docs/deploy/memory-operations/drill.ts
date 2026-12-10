/**
 * The backup-and-restore drill for a record store (`omega memory`'s `.omega/memory.json`): back up,
 * lose the store, check the backup, restore. The page's "Check that it works" block runs this file
 * and shows the transcript it prints. From the repository root:
 *   node --import tsx examples/docs/deploy/memory-operations/drill.ts
 */
import { OpsSession } from "./ops-session.ts";

/** The page's backup step, verbatim. */
export const BACKUP = [
  "omega memory snapshot export --out backups/nightly.json --label nightly",
  "shasum -a 256 backups/nightly.json > backups/nightly.json.sha256"
] as const;

/** The page's restore step, verbatim. */
export const RESTORE = [
  "shasum -a 256 -c backups/nightly.json.sha256",
  "rm -f .omega/memory.json.*.tmp",
  "omega memory snapshot restore --bundle backups/nightly.json --replace-operations"
] as const;

/** The page's scheduled step for the chat store, verbatim: a dry run, the purge, a consolidation pass. */
export const PRUNE = [
  "omega memory lessons purge-expired --store .omega/chat-memory.json",
  "omega memory lessons purge-expired --apply --store .omega/chat-memory.json",
  "omega memory consolidation cycle --schedule-id nightly-memory --store .omega/chat-memory.json"
] as const;

export async function main() {
  const ops = new OpsSession();
  try {
    ops.sh('omega memory put --content "Vendor invoices are net-45." --importance 0.8 --workspace-id acme');
    ops.sh('omega memory put --content "Deploys need two approvals." --importance 0.8 --workspace-id acme');
    for (const command of BACKUP) ops.sh(command);
    ops.sh(": > .omega/memory.json"); // the store is lost: here, emptied (a sealed store reads an empty file as a fresh, empty store)
    ops.sh("omega memory list");
    for (const command of RESTORE) ops.sh(command);
    ops.sh("omega memory list");
    ops.sh("omega memory operations");
    console.log(ops.transcript);
    return { transcript: ops.transcript, runs: ops.runs, dir: ops.dir };
  } finally {
    ops.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
