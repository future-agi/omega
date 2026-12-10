// What verifyChain() catches. Four edits someone with write access to the ledger file could make,
// each tried on a keyed ledger and on an unkeyed one.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileOmegaAuditLogStore,
  authorizeOmegaOperation,
  hashAuditEntry,
  type OmegaAuditLogEntry
} from "@omega/core";

type Ledger = { version: 1; entries: OmegaAuditLogEntry[] };
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Ledger;
const write = (file: string, ledger: Ledger) => writeFileSync(file, JSON.stringify(ledger));

const ATTACKS: Record<string, (file: string) => void> = {
  "flip a deny to allow": (file) => {
    const ledger = read(file);
    (ledger.entries[1]!.authorization as { decision: string }).decision = "allow";
    write(file, ledger);
  },
  "flip it and re-hash every entry": (file) => {
    const ledger = read(file);
    (ledger.entries[1]!.authorization as { decision: string }).decision = "allow";
    let previousHash: string | null = null;
    ledger.entries = ledger.entries.map(({ hash: _old, ...rest }) => {
      const body = { ...rest, previousHash, alg: "sha256" as const };
      delete (body as { anchored?: true }).anchored;
      const entry = { ...body, hash: hashAuditEntry(body) }; // plain SHA-256: no key needed
      previousHash = entry.hash;
      return entry;
    });
    write(file, ledger);
  },
  "drop the newest entry": (file) => {
    const ledger = read(file);
    ledger.entries.pop();
    write(file, ledger);
  },
  "delete the anchor file": (file) => {
    if (existsSync(`${file}.anchor`)) rmSync(`${file}.anchor`);
  }
};

const PRINCIPALS = [
  { id: "user:ana", roles: ["support"] },
  { id: "user:bo", roles: [] },
  { id: "user:cy", roles: ["support"] }
];

async function verdict(file: string, key?: Buffer): Promise<string> {
  const result = await new FileOmegaAuditLogStore(file, key).verifyChain();
  return result.ok ? "verifies" : result.firstBreak.reason;
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-tamper-"));
  const key = Buffer.from("docs-example-audit-key-not-a-secret");
  const grants = [{ resource: "ticket", actions: ["read"] }];
  const policy = { roles: [{ role: "support", grants }] };
  try {
    const originals: Record<string, string> = {};
    for (const [label, signingKey] of [["keyed", key], ["unkeyed", undefined]] as const) {
      const file = join(dir, `${label}.json`);
      const store = new FileOmegaAuditLogStore(file, signingKey); // (1)
      const request = { action: "read", resource: "ticket", resourceId: "T-42" };
      for (const principal of PRINCIPALS) {
        await store.record(authorizeOmegaOperation(principal, request, policy));
      }
      originals[label] = file;
    }
    const rows = [];
    for (const [attack, apply] of Object.entries(ATTACKS)) {
      const cells: string[] = [];
      for (const [label, signingKey] of [["keyed", key], ["unkeyed", undefined]] as const) {
        const copy = join(dir, `${label}-copy.json`);
        copyFileSync(originals[label]!, copy);
        const anchor = `${originals[label]}.anchor`;
        if (existsSync(anchor)) copyFileSync(anchor, `${copy}.anchor`);
        else if (existsSync(`${copy}.anchor`)) rmSync(`${copy}.anchor`);
        apply(copy);
        cells.push(await verdict(copy, signingKey)); // (2)
      }
      rows.push({ attack, keyed: cells[0]!, unkeyed: cells[1]! });
      console.log(`${attack.padEnd(34)} keyed: ${cells[0]!.padEnd(24)} unkeyed: ${cells[1]}`);
    }
    return rows;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
