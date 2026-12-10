import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { createMemoryEventLog, createMemorySqliteEventStore, repairMemoryEventLog } from "@omega/core";

/** One line of the `memory` family inventory and help. */
export const MEMORY_EVENT_LOG_VERIFY_USAGE = "omega memory event-log verify <events.jsonl> [--json]";
/** The repair line of the `memory` family inventory and help. */
export const MEMORY_EVENT_LOG_REPAIR_USAGE = "omega memory event-log repair --store <events.jsonl|events.sqlite> [--dry-run] [--json]";

interface MemoryEventLogCommandIo {
  readonly stdout: { write(chunk: string): unknown };
}

/**
 * `omega memory event-log verify <file>`: open a JSONL memory event log read-only (a torn tail is
 * reported, never truncated), recompute its hash chain, and exit 1 when the chain breaks or any line
 * was quarantined. The chain proves the file is internally consistent, not that no tail was cut off.
 */
export function memoryEventLogCommand(args: readonly string[], io: MemoryEventLogCommandIo): number {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    io.stdout.write(`Usage: ${MEMORY_EVENT_LOG_VERIFY_USAGE}\n       ${MEMORY_EVENT_LOG_REPAIR_USAGE}\n`);
    return 0;
  }
  if (subcommand === "repair") {
    return repairCommand(rest, io);
  }
  if (subcommand !== "verify") {
    throw new Error(`Unknown memory event-log command: ${subcommand}\nUsage: ${MEMORY_EVENT_LOG_VERIFY_USAGE}\n       ${MEMORY_EVENT_LOG_REPAIR_USAGE}`);
  }
  const json = rest.includes("--json");
  const positional = rest.filter((arg) => !arg.startsWith("--"));
  const filePath = positional[0];
  if (filePath === undefined || positional.length > 1) {
    throw new Error(`Usage: ${MEMORY_EVENT_LOG_VERIFY_USAGE}`);
  }
  if (!existsSync(filePath)) {
    throw new Error(`No memory event log at ${filePath}.`);
  }
  const log = createMemoryEventLog({ filePath, readOnly: true, vectorCache: false });
  try {
    const report = log.loadReport();
    const chain = log.verifyChain();
    const quarantined = report?.quarantined ?? [];
    const ok = chain.ok && quarantined.length === 0;
    if (json) {
      io.stdout.write(`${JSON.stringify({ ok, filePath, loadedEvents: report?.loadedEvents ?? 0, quarantined, chain }, null, 2)}\n`);
    } else {
      io.stdout.write(`${ok ? "ok" : "FAILED"}: ${maskEchoedSpan(filePath)}\n`);
      io.stdout.write(`  events loaded: ${report?.loadedEvents ?? 0}\n`);
      io.stdout.write(
        chain.ok
          ? `  hash chain: intact over ${chain.checkedEvents} event(s)\n`
          : `  hash chain: broken at seq ${chain.brokenAtSeq ?? "?"} (${chain.reason ?? "unknown"})\n`
      );
      for (const line of quarantined) {
        io.stdout.write(`  quarantined line ${line.line}: ${line.code} (${line.reason})\n`);
      }
    }
    return ok ? 0 : 1;
  } finally {
    log.close?.();
  }
}

/**
 * `omega memory event-log repair --store <path>`: cut a log whose verification failed back to its last verified
 * event. A JSONL file is copied whole to `<file>.pre-repair-<timestamp>` first; a SQLite database (recognised by its
 * file header) moves the dropped rows to a quarantine table in one transaction. Nothing is deleted. `--dry-run` only
 * reports and exits 1 when a repair is needed; a healthy log exits 0 and is not touched.
 */
function repairCommand(args: readonly string[], io: MemoryEventLogCommandIo): number {
  const usage = `Usage: ${MEMORY_EVENT_LOG_REPAIR_USAGE}`;
  let store: string | undefined;
  let json = false;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--json") json = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--store") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--") || store !== undefined) throw new Error(usage);
      store = value;
      index += 1;
    } else throw new Error(`Unknown option for memory event-log repair: ${arg}\n${usage}`);
  }
  if (store === undefined) {
    throw new Error(usage);
  }
  if (!existsSync(store)) {
    throw new Error(`No memory event log at ${store}.`);
  }
  const eventStore = isSqliteFile(store) ? createMemorySqliteEventStore({ databasePath: store }) : undefined;
  try {
    const result = repairMemoryEventLog({ ...(eventStore === undefined ? { filePath: store } : { eventStore }), dryRun });
    const needsRepair = result.status === "would_repair";
    if (json) {
      io.stdout.write(`${JSON.stringify({ ok: !needsRepair, store, ...result }, null, 2)}\n`);
    } else {
      io.stdout.write(`${result.status === "healthy" ? "ok" : result.status === "repaired" ? "repaired" : "REPAIR NEEDED"}: ${maskEchoedSpan(store)}\n`);
      io.stdout.write(
        result.before.ok
          ? `  verification: ok over ${result.before.checkedEvents} event(s)\n`
          : `  verification: failed (${result.before.reason ?? "unknown"}${result.before.brokenAtSeq === undefined ? "" : ` at seq ${result.before.brokenAtSeq}`})\n`
      );
      if (result.status !== "healthy") {
        const range = result.dropped.fromSeq === undefined ? "none" : `seq ${result.dropped.fromSeq}-${result.dropped.toSeq}`;
        io.stdout.write(`  ${result.status === "repaired" ? "kept through" : "would keep through"} seq ${result.keptThroughSeq}; ${result.status === "repaired" ? "dropped" : "would drop"} ${result.dropped.events} event(s) (${range})\n`);
        if (result.backupPath !== undefined) io.stdout.write(`  backup: ${maskEchoedSpan(result.backupPath)}\n`);
        if (result.quarantineTable !== undefined) io.stdout.write(`  quarantine table: ${result.quarantineTable}\n`);
      }
    }
    return needsRepair ? 1 : 0;
  } finally {
    eventStore?.close?.();
  }
}

/** True when `filePath` starts with the SQLite file header. */
function isSqliteFile(filePath: string): boolean {
  const fd = openSync(filePath, "r");
  try {
    const header = Buffer.alloc(16);
    const read = readSync(fd, header, 0, 16, 0);
    return read === 16 && header.toString("latin1") === "SQLite format 3\0";
  } finally {
    closeSync(fd);
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "./environment-variable-name.js";
