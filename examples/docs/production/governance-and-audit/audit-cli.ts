// Write a ledger with a file store, then read it back with `omega audit logs`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileOmegaAuditLogStore,
  capabilitySet,
  createSyscallTable,
  syscallForToolCall
} from "@omega/core";
import { omega } from "./cli.ts";
import { notifyPermission, readTicketPermission } from "./tools.ts";

export async function writeLedger(file: string) {
  const table = createSyscallTable({
    policy: { roles: [] },
    auditLog: new FileOmegaAuditLogStore(file), // (1)
    grantsFor: () => capabilitySet([{ surface: "document", grants: ["read"] }]),
    nowIso: () => "2026-09-25T09:00:00.000Z"
  });
  const principal = { id: "agent:support", roles: [] };
  for (const [toolName, permission] of [
    ["read_ticket", readTicketPermission],
    ["post_webhook", notifyPermission]
  ] as const) {
    const annotations = { permissions: [permission] };
    const syscall = syscallForToolCall({ principal, toolName, callId: toolName, annotations });
    await table.authorize(syscall);
  }
}

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-audit-cli-"));
  try {
    await writeLedger(join(dir, "audit-log.json"));
    const runs = [
      ["audit", "logs", "list", "--store", "audit-log.json", "--decision", "deny"],
      ["audit", "logs", "list", "--store", "audit-log.json", "--resource", "document", "--json"],
      ["audit", "logs", "get", "audit-000000000001-3ba919adf5e6", "--store", "audit-log.json"],
      ["audit", "logs", "list", "--store", "audit-lgo.json"],
      ["audit", "logs", "list", "--store", "audit-log.json", "--decision", "denied"],
      ["audit", "logs", "verify", "--store", "audit-log.json"]
    ].map((args) => ({ args, ...omega(args, dir) }));
    for (const run of runs) {
      console.log(`$ omega ${run.args.join(" ")}`);
      const out = run.args.includes("--json")
        ? `${JSON.parse(run.stdout).length} entry, with hash, previousHash and alg`
        : run.stdout.trimEnd();
      console.log(out);
      console.log(`(exit code ${run.status})`);
    }
    return runs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
