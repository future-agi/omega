// Tamper evidence: three deploy decisions go into a keyed audit ledger, and after each one the
// ledger's height is also recorded in an off-site witness directory. Truncating the ledger breaks
// the signed length anchor. Rolling back the ledger AND its anchor together passes the local check,
// and the off-site witness is what catches it.
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileOmegaAuditLogStore,
  authorizeOmegaOperation,
  readAuditChainOffsiteWitness,
  recordAuditChainOffsiteWitness
} from "@omega/core";

const grants = [{ resource: "deploy", actions: ["approve"] }];
const policy = { roles: [{ role: "release", grants }] };
const requests = [
  { principal: { id: "user:ana", roles: ["release"] }, version: "web-2.4.0" },
  { principal: { id: "agent:shipper", roles: [] }, version: "web-2.4.1" },
  { principal: { id: "user:bo", roles: ["release"] }, version: "web-2.5.0" }
];

const copyLedger = async (from: string, to: string) => {
  await copyFile(from, to);
  await copyFile(`${from}.anchor`, `${to}.anchor`);
};

export async function main(key = randomBytes(32)) {
  const dir = await mkdtemp(join(tmpdir(), "omega-audit-"));
  const offsite = await mkdtemp(join(tmpdir(), "omega-witness-")); // (1)
  const ledger = join(dir, "audit.json");
  try {
    const store = new FileOmegaAuditLogStore(ledger, key); // (2)
    let identity = "";
    for (const [index, { principal, version }] of requests.entries()) {
      const request = { action: "approve", resource: "deploy", resourceId: version };
      const entry = await store.record(authorizeOmegaOperation(principal, request, policy));
      identity ||= entry.hash ?? ""; // (3)
      await recordAuditChainOffsiteWitness(offsite, ledger, identity, key, {
        length: index + 1,
        headEntryId: entry.entryId
      });
      if (index === 1) await copyLedger(ledger, join(dir, "saved.json")); // (4)
    }
    const entries = (await store.list()).reverse();
    const decisions = entries.map(({ authorization: a }) => `${a.decision} ${a.resourceId}`);
    console.log(`recorded: ${decisions.join(", ")}`);
    await copyLedger(ledger, join(dir, "full.json"));

    console.log("drop the newest entry from the file:");
    const file = JSON.parse(await readFile(ledger, "utf8")) as { entries: unknown[] };
    await writeFile(ledger, JSON.stringify({ ...file, entries: file.entries.slice(0, -1) }));
    const truncated = await new FileOmegaAuditLogStore(ledger, key).verifyChain(); // (5)
    if (!truncated.ok) {
      console.log(`  ${truncated.firstBreak.reason}: ${truncated.firstBreak.message}`);
    }

    console.log("put back an earlier copy of the ledger and its anchor:");
    await copyLedger(join(dir, "saved.json"), ledger);
    const rolledBack = await new FileOmegaAuditLogStore(ledger, key).verifyChain();
    const local = rolledBack.ok ? `verifies, ${rolledBack.length} entries` : "breaks";
    console.log(`  local check: ${local}`);
    const witness = await readAuditChainOffsiteWitness(offsite, ledger, identity, key); // (6)
    if (witness.kind === "verified" && witness.witness.highWaterLength > rolledBack.length) {
      const { highWaterLength, highWaterEntryId } = witness.witness;
      console.log(`  off-site witness: ${highWaterLength} committed, up to ${highWaterEntryId}`);
    }
    await copyLedger(join(dir, "full.json"), ledger);
    const restored = await new FileOmegaAuditLogStore(ledger, key).verifyChain();
    console.log(`restored from the full copy: ${restored.ok ? "verifies" : "breaks"}`);
    return { truncated, rolledBack, witness, restored };
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(offsite, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
