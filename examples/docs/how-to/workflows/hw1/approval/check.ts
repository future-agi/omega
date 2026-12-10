// The check on "Pause for human approval": start two releases on recorded model replies, then, as
// the release manager in a separate process, list the queue and approve one release and reject the
// other with the `omega` CLI. The service then acts on both. Prints what the release manager sees,
// with ids replaced, and what the service did. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { omega, redact, tempDir } from "../plumbing.ts";
import { publishIfApproved, startRelease, type Release } from "./release.ts";

export const RELEASES: readonly Release[] = [
  { version: "2.4.0", changes: ["Faster cold start", "Fixes the login redirect loop"] },
  { version: "2.5.0", changes: ["Drops Node 20", "New CSV export"] }
];

export const notesFor = (release: Release) =>
  `# ${release.version}\n${release.changes.map((change) => `- ${change}`).join("\n")}`;

/** The release writer's two drafts, in the vendor's wire format. */
export const fixture: ReplayFixture = {
  exchanges: RELEASES.map((release, index) =>
    replyExchange(MODELS.openai, { id: `0${index + 1}`, text: notesFor(release) }, {
      system: "Write release notes: the version as a heading, then one bullet per change.",
      tools: [],
      userIncludes: [`Version ${release.version}. Changes: ${JSON.stringify(release.changes)}`]
    })
  )
};

/** The release manager's commands; `<2.4.0>` and `<2.5.0>` stand for the two run ids. */
export const COMMANDS: readonly (readonly string[])[] = [
  ["workflow", "approvals"],
  ["workflow", "get", "<2.4.0>"],
  ["workflow", "approve", "<2.4.0>", "--reason", "Notes match the changes."],
  ["workflow", "approve", "<2.5.0>", "--reject", "--reason", "Dropping Node 20 needs a migration note."]
];

const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg}"`);

/** The queue is printed whole; for a single run, only its `Status:` and `Output:` lines. */
function shown(command: readonly string[], printed: string): string {
  if (command[1] === "approvals") return printed;
  return printed.split("\n").filter((line) => /^(Status|Output): /.test(line)).join("\n");
}

export async function main(): Promise<string[]> {
  const dir = tempDir("omega-howto-approval-");
  const store = join(dir, ".omega/workflow-runs.json");
  try {
    const { result: saved } = await withReplay(fixture, async () => {
      const records = [];
      for (const release of RELEASES) records.push(await startRelease(release, store));
      return records;
    });
    const labels = Object.fromEntries(saved.map((record, i) => [record.id, `<${RELEASES[i]!.version}>`]));
    const ids = Object.fromEntries(Object.entries(labels).map(([id, label]) => [label, id]));

    const lines: string[] = [];
    for (const command of COMMANDS) {
      const run = omega(dir, command.map((arg) => ids[arg] ?? arg));
      const printed = redact(`${run.stdout}${run.stderr}`.trimEnd(), labels);
      lines.push(`$ omega ${command.map(quote).join(" ")}`, shown(command, printed), "");
    }
    const changelog = join(dir, "CHANGELOG.md");
    for (const [i, record] of saved.entries()) {
      const published = await publishIfApproved(record.id, store, changelog);
      lines.push(`${RELEASES[i]!.version}: published=${published}`);
    }
    lines.push("CHANGELOG.md:", existsSync(changelog) ? readFileSync(changelog, "utf8").trimEnd() : "(none)");
    return lines;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
