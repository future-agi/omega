import path from "node:path";
import { listMigrationBackups } from "./apply.js";
import { ALL_MIGRATION_SOURCES, type MigrationSourceId } from "./types.js";

export interface MigrateCliIo {
  readonly stdout: { write(value: string): boolean };
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceRoot?: string;
}

function writeOut(io: MigrateCliIo, text: string): void {
  io.stdout.write(text);
}

function writeErr(io: MigrateCliIo, text: string): void {
  (io.stderr ?? io.stdout).write(text);
}

const MIGRATE_VALUE_FLAGS = new Set(["--from", "--source", "--workspace", "--backup-id"]);
const MIGRATE_BOOL_FLAGS = new Set(["--json", "--dry-run", "--help", "-h"]);

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith(prefix)) {
      const val = arg.slice(prefix.length);
      return val.length > 0 ? val : undefined;
    }
    if (arg === flag) {
      const val = args[i + 1];
      return val !== undefined && !val.startsWith("-") ? val : undefined;
    }
  }
  return undefined;
}

function unknownMigrateFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (MIGRATE_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) i += 1;
      continue;
    }
    if (MIGRATE_BOOL_FLAGS.has(flag) && eq < 0) continue;
    return arg;
  }
  return undefined;
}

function parseSourceFilter(
  args: readonly string[]
): { readonly ok: true; readonly sources?: readonly MigrationSourceId[] } | { readonly ok: false; readonly invalid: readonly string[] } {
  const raw = valueAfter(args, "--from") ?? valueAfter(args, "--source");
  if (!raw) return { ok: true };
  const requested = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const valid = new Set<string>(ALL_MIGRATION_SOURCES);
  const invalid = requested.filter((s) => !valid.has(s));
  if (invalid.length > 0) return { ok: false, invalid };
  const matched = requested.filter((s): s is MigrationSourceId => valid.has(s));
  return matched.length > 0 ? { ok: true, sources: matched } : { ok: true };
}

/**
 * CLI handler for `omega migrate [detect|apply|rollback] [--from <src>] [--dry-run] [--backup-id <id>] [--json]`.
 */
export async function migrateCommand(args: readonly string[], io: MigrateCliIo): Promise<number> {
  const env = io.env ?? process.env;
  const json = args.includes("--json");
  const dryRun = args.includes("--dry-run");
  const workspaceRoot = path.resolve(valueAfter(args, "--workspace") ?? io.workspaceRoot ?? process.cwd());

  if (args.includes("--help") || args.includes("-h")) {
    writeOut(
      io,
      [
        "Usage: omega migrate [detect|apply|rollback] [options]",
        "",
        "1-Command Zero-Friction Migrations from Claude Code, OpenCode, Codex CLI, Cursor,",
        "Windsurf, Gemini CLI, Claude Desktop, VS Code, LangGraph, CrewAI, Mem0, and Composio",
        "(source files are strictly READ-ONLY):",
        "",
        "  omega migrate detect [--from <sources>] [--json]    Auto-detect setups & side-by-side preview",
        "  omega migrate apply [--dry-run] [--from <sources>]  Backup target .omega/ and apply atomically",
        "  omega migrate rollback [--backup-id <id>] [--json]  1-click atomic rollback of last migration",
        "  omega migrate backups [--json]                      List available migration backups",
        "",
        `Sources: ${ALL_MIGRATION_SOURCES.join(", ")}`,
        ""
      ].join("\n")
    );
    return 0;
  }

  const badFlag = unknownMigrateFlag(args);
  if (badFlag !== undefined) {
    const msg = `Unknown migrate option "${badFlag}". Run \`omega migrate --help\` for supported flags.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }

  let firstPositional: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg.startsWith("-")) {
      if (MIGRATE_VALUE_FLAGS.has(arg) && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) i += 1;
      continue;
    }
    firstPositional = arg.toLowerCase();
    break;
  }
  const subcommand = firstPositional ?? "detect";
  const parsedSources = parseSourceFilter(args);
  if (!parsedSources.ok) {
    const msg = `Unknown migration source(s): ${parsedSources.invalid.join(", ")}. Supported sources: ${ALL_MIGRATION_SOURCES.join(", ")}.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }
  const filterSources = parsedSources.sources;

  if (subcommand === "backups") {
    const backups = listMigrationBackups(workspaceRoot);
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: true, workspaceRoot, backups }, null, 2)}\n`);
      return 0;
    }
    if (backups.length === 0) {
      writeOut(io, "No migration backups recorded in this workspace.\n");
      return 0;
    }
    const lines = ["Recorded migration backups:"];
    for (const b of backups) {
      const state = b.rolledBackAt ? `rolled back ${b.rolledBackAt}` : "active";
      lines.push(`  · ${b.backupId}  (${b.sources.join(", ")})  [${b.files.length} files]  ${state}`);
    }
    lines.push("");
    writeOut(io, lines.join("\n"));
    return 0;
  }

  if (subcommand === "rollback") {
    const backupId = valueAfter(args, "--backup-id");
    const { undoMigration } = await import("./chat-takeover.js");
    const { rolled: result, notes } = await undoMigration(workspaceRoot, backupId, env);
    if (json) {
      writeOut(io, `${JSON.stringify({ ...result, ...(notes.length > 0 ? { notes } : {}) }, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      writeErr(io, `Rollback failed: ${result.summary}\n`);
      return 1;
    }
    writeOut(io, `${[`✓ ${result.summary}`, ...notes].join("\n")}\n`);
    return 0;
  }

  if (subcommand !== "detect" && subcommand !== "apply" && subcommand !== "preview") {
    const msg = `Unknown migrate subcommand "${subcommand}". Use detect, apply, rollback, or backups.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 1;
  }

  try {
    const [{ detectMigrationSources }, { buildMigrationPlan, formatMigrationPreview }] = await Promise.all([import("./detect.js"), import("./plan.js")]);
    const report = detectMigrationSources({
      workspaceRoot,
      env,
      ...(filterSources !== undefined ? { filterSources } : {})
    });
    const plan = buildMigrationPlan(report, filterSources);

    if (subcommand === "detect" || subcommand === "preview") {
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: true, report, plan }, null, 2)}\n`);
        return 0;
      }
      writeOut(io, formatMigrationPreview(plan, { dryRun: true }));
      for (const warning of plan.warnings ?? []) writeOut(io, `⚠ ${warning}\n`);
      if (plan.rows.length > 0) {
        if (plan.mcpServers.length > 0) writeOut(io, "The MCP servers also go to your own Omega settings, with the keys they use, so the chat can use them.\n");
        writeOut(io, "Run `omega migrate apply --dry-run` to inspect targets, or `omega migrate apply` to import with automatic backup.\n");
      }
      return 0;
    }

    // subcommand === "apply"
    const { migrateIntoChat } = await import("./chat-takeover.js");
    const { applied, notes } = await migrateIntoChat(plan, { env, dryRun });
    if (json) {
      writeOut(io, `${JSON.stringify({ ...applied, notes }, null, 2)}\n`);
      return applied.ok ? 0 : 1;
    }

    if (!applied.ok) {
      writeErr(io, `${applied.summary}\n`);
      return 1;
    }
    writeOut(io, formatMigrationPreview(plan, { dryRun }));
    writeOut(io, `${[`${applied.dryRun ? "ℹ" : "✓"} ${applied.summary}`, ...notes.map((note) => `  ${note}`)].join("\n")}\n`);
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `Migration failed: ${msg}\n`);
    return 1;
  }
}
