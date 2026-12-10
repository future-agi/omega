import { existsSync } from "node:fs";
import {
  FileOmegaAuditLogStore,
  type OmegaAuditLogChainVerification,
  type OmegaAuditLogEntry,
  type OmegaAuditLogFilter
} from "@omega/core";

/**
 * `omega audit logs list|get|verify` — operator-facing reader for the durable authorization audit ledger
 * (the `FileOmegaAuditLogStore` the server's `/authorize` route records every allow/deny into).
 * Read-only: it never mutates the ledger. `list` returns most-recent-first with optional filters and
 * warns on stderr when the hash chain does not verify; `get <entryId>` resolves one entry; `verify`
 * checks the hash chain (and, with `--key-env`, the HMAC keys and the signed height anchor). Exit 0 on
 * success, 1 when a requested entry is absent or the chain is broken, 2 on an input error: a missing
 * `<entryId>`, a `--decision` other than allow|deny, an unset `--key-env` variable, or a `--store`
 * file that does not exist. Without `--store` the default `.omega/audit-log.json` may be absent (a
 * fresh project), and `list` then prints no entries.
 */
export interface AuditCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function formatEntry(entry: OmegaAuditLogEntry): string {
  const a = entry.authorization;
  const scope = a.resourceId ? `${a.resource}:${a.resourceId}` : a.resource;
  return `${entry.recordedAt}  ${a.decision.toUpperCase().padEnd(5)}  ${a.principalId}  ${a.action} ${scope}  [${entry.entryId}]`;
}

/** The HMAC key a keyed ledger was written with, read (base64) from the environment variable `--key-env` names. */
function signingKeyFromEnv(name: string | undefined): { key?: Buffer; error?: string } {
  if (name === undefined) return {};
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return { error: `error: --key-env ${environmentVariableNameForMessage(name)} is not set` };
  }
  return { key: Buffer.from(raw.trim(), "base64") };
}

function describeVerification(result: OmegaAuditLogChainVerification): string {
  return result.ok
    ? `chain ok: ${result.length} entr${result.length === 1 ? "y" : "ies"}`
    : `chain BROKEN at index ${result.firstBreak.index} (${result.firstBreak.reason}): ${result.firstBreak.message}`;
}

export async function auditCommand(
  args: readonly string[],
  io: AuditCommandIo = { stdout: process.stdout }
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const sub = args[0] ?? "help";
  // `omega audit logs --help` asked for help and got `Unknown audit logs action: --help` — the
  // group one level down answered nothing. Help is a CLI-wide convention at every depth.
  const wantsHelp = args.some((arg) => arg === "--help" || arg === "-h");

  if (sub === "help" || wantsHelp) {
    out.write(
      [
        "omega audit logs list --store <file> [--decision allow|deny] [--principal <id>] [--resource <r>] [--action <a>] [--resource-id <id>] [--limit <n>] [--key-env <VAR>] [--json]",
        "omega audit logs get <entryId> --store <file> [--json]",
        "omega audit logs verify --store <file> [--key-env <VAR>] [--json]",
        "",
        "Reads the durable authorization audit ledger (default store: .omega/audit-log.json). Read-only.",
        "verify checks the hash chain. --key-env names an environment variable that holds the base64 HMAC key of a keyed ledger.",
        "list warns on stderr when the chain does not verify.",
        "Exit codes: 0 ok, 1 entry not found or chain broken, 2 input error (missing <entryId>, --decision not allow|deny, unset --key-env variable, or a --store file that does not exist)."
      ].join("\n") + "\n"
    );
    return 0;
  }

  if (sub !== "logs") {
    throw new Error(`Unknown audit command: ${sub}. Try: omega audit logs list --store <file>`);
  }

  const action = args[1] ?? "list";
  const explicitStore = valueAfter(args, "--store");
  const storePath = explicitStore ?? ".omega/audit-log.json";
  // A store named on the command line must exist: reading a mistyped path as an empty ledger would
  // print [] (or "No audit entry") and exit as if nothing had been recorded. The default path is
  // different: a fresh project has no ledger yet, and that really is "no entries".
  if (explicitStore !== undefined && !existsSync(explicitStore)) {
    out.write(`error: audit log store ${maskEchoedValue(explicitStore)} not found\n`);
    return 2;
  }
  const keyed = signingKeyFromEnv(valueAfter(args, "--key-env"));
  if (keyed.error !== undefined) {
    out.write(`${maskEchoedSpan(keyed.error)}\n`);
    return 2;
  }
  const store = new FileOmegaAuditLogStore(storePath, keyed.key);
  const json = hasFlag(args, "--json");

  if (action === "verify") {
    const result = await store.verifyChain();
    out.write((json ? JSON.stringify(result, null, 2) : describeVerification(result)) + "\n");
    return result.ok ? 0 : 1;
  }

  if (action === "get") {
    const positional = args[2] !== undefined && !args[2].startsWith("--") ? args[2] : undefined;
    const entryId = positional ?? valueAfter(args, "--entry-id");
    if (!entryId) {
      out.write("audit logs get requires <entryId>\n");
      return 2;
    }
    const entry = await store.get(entryId);
    if (!entry) {
      out.write(json ? "null\n" : `No audit entry: ${maskEchoedSpan(entryId)}\n`);
      return 1;
    }
    out.write((json ? JSON.stringify(entry, null, 2) : formatEntry(entry)) + "\n");
    return 0;
  }

  if (action === "list") {
    const decision = valueAfter(args, "--decision");
    // A misspelt decision ("denied") used to drop the filter silently and list every entry.
    if (hasFlag(args, "--decision") && decision !== "allow" && decision !== "deny") {
      out.write(`error: --decision must be allow or deny (got ${decision === undefined ? "nothing" : maskEchoedValue(decision)})\n`);
      return 2;
    }
    const principalId = valueAfter(args, "--principal");
    const resource = valueAfter(args, "--resource");
    const actionArg = valueAfter(args, "--action");
    const resourceId = valueAfter(args, "--resource-id");
    const limitRaw = valueAfter(args, "--limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
    const filter: OmegaAuditLogFilter = {
      ...(principalId !== undefined ? { principalId } : {}),
      ...(decision === "allow" || decision === "deny" ? { decision } : {}),
      ...(resource !== undefined ? { resource } : {}),
      ...(actionArg !== undefined ? { action: actionArg } : {}),
      ...(resourceId !== undefined ? { resourceId } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {})
    };
    const entries = await store.list(filter);
    await warnUnverifiedChain(store, keyed.key !== undefined, io.stderr ?? process.stderr);
    if (json) {
      out.write(JSON.stringify(entries, null, 2) + "\n");
    } else {
      out.write((entries.length ? entries.map(formatEntry).join("\n") : "(no audit entries)") + "\n");
    }
    return 0;
  }

  throw new Error(`Unknown audit logs action: ${action}. Use 'list', 'get <entryId>' or 'verify'.`);
}

/** `list` still prints the entries, but says on stderr (never inside --json output) when the chain does not hold. */
async function warnUnverifiedChain(
  store: FileOmegaAuditLogStore,
  hasKey: boolean,
  err: Pick<NodeJS.WriteStream, "write">
): Promise<void> {
  const result = await store.verifyChain();
  if (result.ok) return;
  const keyedWithoutKey = !hasKey && (await store.list()).some((entry) => entry.alg === "hmac-sha256");
  err.write(
    keyedWithoutKey
      ? "note: this ledger is HMAC-keyed; pass --key-env <VAR> to verify its chain\n"
      : `warning: the audit chain does not verify (${describeVerification(result)}); run omega audit logs verify\n`
  );
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";
