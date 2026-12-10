// McpToolBridgeIntakeCreateInput, McpToolBridgeIntakeReviewInput and the intake filter: a plan
// becomes a numbered intake in a JSON file, saving the same plan again returns the same record, and
// a review changes the record in place.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileMcpToolBridgeIntakeStore, McpStdioClient, planMcpToolBridge } from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

export async function main(dir: string) {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] });
  try {
    const plan = await planMcpToolBridge(client, { source: "notes", namePrefix: "notes_" });
    const store = new FileMcpToolBridgeIntakeStore(join(dir, "intakes.json")); // (1)
    const first = await store.save({
      plan,
      ownerId: "platform-team", // (2)
      tags: ["notes"],
      metadata: { requestedBy: "support" }
    });
    const again = await store.save({ plan }); // (3)
    console.log(`v${first.version} ${first.status}; saved again: v${again.version}, ` +
      `same record ${again.id === first.id}; tags ${first.tags.join(", ")}`);

    const accepted = await store.review(first.id, {
      status: "accepted", // (4)
      reviewerId: "ana",
      reviewNotes: "Read the server source; add_note writes one file.",
      releaseId: "2026.09.2",
      metadata: { ticketed: true } // (5)
    });
    console.log(`reviewed: v${accepted.version} ${accepted.status} by ${accepted.reviewerId}, ` +
      `metadata ${JSON.stringify(accepted.metadata)}`);

    const trusted = await planMcpToolBridge(client, {
      source: "notes", namePrefix: "notes_", trustedServer: true
    });
    const second = await store.save({ plan: trusted }); // (6)
    console.log(`changed plan: v${second.version} ${second.status}, ` +
      `previous is v1 ${second.previousVersionId === first.id}`);

    const reopened = new FileMcpToolBridgeIntakeStore(join(dir, "intakes.json")); // (7)
    const pending = await reopened.list({ source: "notes", status: "pending" }); // (8)
    const versions = pending.map((record) => `v${record.version}`);
    console.log(`from the file: ${versions.join(", ")} pending`);
    return { first, again, accepted, second, pending };
  } finally {
    await client.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "omega-mcp-intake-"));
  try {
    await main(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
