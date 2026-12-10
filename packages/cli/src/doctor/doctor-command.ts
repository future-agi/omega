/**
 * `omega doctor [--fix] [--json]` (Doctor v2) — DIAGNOSES the setup via the shared check registry
 * (checks.ts) and, with `--fix`, writes project overrides (backing up existing files). The chat
 * `/doctor` renders the SAME registry through `collectDoctorChecks`, so the two surfaces agree by
 * construction. `--json` emits an `omega-doctor-report/v1` document for support bundles.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { CONNECT_VENDORS, vendorEnvApiKey } from "../connect/vendor-metadata.js";
import { connectStorePath } from "../connect/store.js";
import { updateCheckCachePath } from "../update/start-notice.js";
import { mergeChatConfigs, pickChatConfig, projectChatConfigPath, userChatConfigPath } from "../chat/config.js";
import { hasFlag, writeOut } from "../chat/utils.js";
import type { ChatCommandIo } from "../chat/types.js";
import {
  DOCTOR_GROUPS,
  checkProjectHooksConfig,
  checkProjectMemoryStore,
  checkProjectSkillPacks,
  runDoctorChecks,
  type DoctorCheckResult,
  type DoctorChatConfig,
  type DoctorChatConfigSources,
  type DoctorJsonFile,
  type DoctorMcpEntry,
  type DoctorStatus
} from "./checks.js";
import { applyChatBackendFix } from "./fixes.js";

export const DOCTOR_REPORT_PROTOCOL = "omega-doctor-report/v1";

export interface DoctorReport {
  readonly protocol: typeof DOCTOR_REPORT_PROTOCOL;
  readonly ok: boolean;
  readonly summary: { readonly ok: number; readonly warn: number; readonly fail: number };
  readonly checks: readonly DoctorCheckResult[];
}

function readJsonFile(file: string): DoctorJsonFile {
  if (!existsSync(file)) {
    return { exists: false };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { exists: true, parsed: parsed as Record<string, unknown> };
    }
    return { exists: true, parseError: "not a JSON object" };
  } catch (error) {
    return { exists: true, parseError: error instanceof Error ? error.message : String(error) };
  }
}

/** Raw `mcpServers` entries from a config document (`chat.mcpServers` or top-level `mcpServers`). */
function rawMcpServers(parsed: Record<string, unknown> | undefined): readonly DoctorMcpEntry[] | undefined {
  if (parsed === undefined) {
    return undefined;
  }
  const chat = parsed["chat"] !== null && typeof parsed["chat"] === "object" ? (parsed["chat"] as Record<string, unknown>) : parsed;
  const servers = chat["mcpServers"];
  if (!Array.isArray(servers)) {
    return undefined;
  }
  return servers.map((entry) => (entry !== null && typeof entry === "object" ? (entry as DoctorMcpEntry) : {}));
}

/** Is `command` resolvable — an existing path, or a bare name found on PATH? */
function commandOnPath(command: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.includes("/") || trimmed.includes(path.sep)) {
    return existsSync(trimmed);
  }
  const dirs = (env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  return dirs.some((dir) => existsSync(path.join(dir, trimmed)));
}

export interface CollectedDoctorChecks {
  readonly results: readonly DoctorCheckResult[];
  /** The project chat config file `--fix` writes to. */
  readonly chatConfigPath: string;
}

/**
 * Read the filesystem once and run the shared registry. This is THE builder both `omega doctor` and
 * the chat `/doctor` call, so the two surfaces measure the same files and emit the same check ids.
 */
export function collectDoctorChecks(env: NodeJS.ProcessEnv, workspaceRoot: string): CollectedDoctorChecks {
  const chatConfigPath = projectChatConfigPath(workspaceRoot);
  const userConfigPath = userChatConfigPath(env);
  const chatConfigFile = readJsonFile(chatConfigPath);
  const userConfigFile = readJsonFile(userConfigPath);
  // W2-16 moved the update-notice cache to the per-user `~/.omega/update-check.json` (start-notice
  // owns the path); measuring the old workspace copy would always report "none yet".
  const updateCacheFile = readJsonFile(updateCheckCachePath(env));
  const connectStore = readJsonFile(connectStorePath(env));
  const creds = connectStore.parsed?.["credentials"];
  const configuredVendors = creds !== null && typeof creds === "object" ? Object.keys(creds as Record<string, unknown>) : [];
  const envFallbackVendors = CONNECT_VENDORS.filter((vendor) => vendorEnvApiKey(vendor, env) !== undefined);
  // Match chat/config.ts's loader: validate each scope, then merge user followed by project.
  // Reuse the pure merge rather than the startup loader, which can migrate/write project files.
  const user = pickChatConfig(userConfigFile.parsed);
  const project = pickChatConfig(chatConfigFile.parsed);
  const chatConfig: DoctorChatConfig | undefined = userConfigFile.parsed !== undefined || chatConfigFile.parsed !== undefined
    ? mergeChatConfigs(user, project).config
    : undefined;
  // Backend/model are scalar overrides in mergeChatConfigs. Attribute the selected value, not
  // the last file read or a truthy fallback: even an explicit empty string belongs to its file.
  const sourceFor = (key: "backend" | "model"): string | undefined => project[key] !== undefined
    ? chatConfigPath : user[key] !== undefined ? userConfigPath : undefined;
  const backendSource = sourceFor("backend");
  const modelSource = sourceFor("model");
  const configSources: DoctorChatConfigSources = {
    ...(backendSource !== undefined ? { backend: backendSource } : {}),
    ...(modelSource !== undefined ? { model: modelSource } : {})
  };
  const userMcpEntries = rawMcpServers(userConfigFile.parsed);
  const results = runDoctorChecks({
    nodeVersion: process.version,
    configuredVendors,
    envFallbackVendors,
    ...(chatConfig !== undefined ? { chatConfig } : {}),
    chatConfigFile,
    userConfigFile,
    updateCacheFile,
    connectStoreFile: connectStore,
    mcp: {
      ...(userMcpEntries !== undefined ? { entries: userMcpEntries } : {}),
      projectDeclared: rawMcpServers(chatConfigFile.parsed)?.length ?? 0
    },
    commandOnPath: (command) => commandOnPath(command, env),
    now: Date.now()
  }).map((result): DoctorCheckResult => {
    if (result.id !== "chat-backend" && result.id !== "backend-vendor") {
      return result;
    }
    const sources = result.id === "chat-backend" ? configSources
      : backendSource !== undefined ? { backend: backendSource } : {};
    const entries = Object.entries(sources);
    if (entries.length === 0) {
      return result;
    }
    return {
      ...result,
      configSources: sources,
      measured: `${result.measured} · ${entries.map(([key, file]) => `${key} from ${file}`).join(" · ")}`,
      ...(result.fix !== undefined ? {
        fix: { ...result.fix, description: `${result.fix.description} in project config ${chatConfigPath}` }
      } : {})
    };
  });
  return { results: withInitFindings(results, workspaceRoot), chatConfigPath };
}

/** The machine-readable report (`--json`, support bundles, and the chat `/doctor --json` receipt). */
export function buildDoctorReport(results: readonly DoctorCheckResult[]): DoctorReport {
  const count = (status: DoctorStatus): number => results.filter((r) => r.status === status).length;
  return {
    protocol: DOCTOR_REPORT_PROTOCOL,
    ok: count("fail") === 0,
    summary: { ok: count("ok"), warn: count("warn"), fail: count("fail") },
    checks: results
  };
}

const GLYPH: Record<DoctorStatus, string> = { ok: "✓", warn: "▲", fail: "✗" };

/** Grouped `✓/▲/✗ name · measured · fix: <command>` rows (doctorRow, below) — shared with the chat `/doctor`. */
export function formatDoctorCheckRows(results: readonly DoctorCheckResult[], indent = "  "): string[] {
  const lines: string[] = [];
  for (const group of DOCTOR_GROUPS) {
    const rows = results.filter((r) => r.group === group);
    if (rows.length === 0) {
      continue;
    }
    lines.push(`${indent}${group}`);
    for (const r of rows) {
      lines.push(`${indent}  ${doctorRow(r)}`);
    }
  }
  return lines;
}

export const DOCTOR_USAGE = "usage: omega doctor [--fix] [--json]\n       omega doctor sandbox [--json]\n       omega doctor --server <url> [--token-file <path>] [--timeout <seconds>] [--json]\n";

/** The first argument `omega doctor` does not take, named; undefined when every argument is one it reads. */
function doctorArgumentProblem(args: readonly string[]): string | undefined {
  const unknown = args.find((arg) => arg !== "--fix" && arg !== "--json" && arg !== "--help" && arg !== "-h");
  if (unknown === undefined) return undefined;
  return unknown.startsWith("-") ? `unknown flag ${unknown}.` : `unexpected argument ${unknown}.`;
}

/** `omega doctor`: exit 0 healthy, 1 problems found, 2 a bad argument (reported on standard error, with the usage). */
export async function runDoctorCommand(
  args: readonly string[],
  io: ChatCommandIo & { readonly stderr?: { write(value: string): boolean } } = {}
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    writeOut(io, DOCTOR_USAGE);
    return 0;
  }
  const problem = doctorArgumentProblem(args);
  if (problem !== undefined) {
    (io.stderr ?? process.stderr).write(`omega doctor: ${maskEchoedSpan(problem)}\n${DOCTOR_USAGE}`);
    return 2;
  }
  const env = io.env ?? process.env;
  const workspaceRoot = io.workspace ?? process.cwd();
  const fix = hasFlag(args, "--fix");
  const json = hasFlag(args, "--json");

  let { results, chatConfigPath } = collectDoctorChecks(env, workspaceRoot);
  const fixable = results.filter((r): r is DoctorCheckResult & { fix: NonNullable<DoctorCheckResult["fix"]> } => r.fix !== undefined);

  const fixLines: string[] = [];
  if (fix && fixable.length > 0) {
    for (const r of fixable) {
      if (r.fix.kind === "set-chat-backend") {
        const outcome = applyChatBackendFix(chatConfigPath, r.fix.vendor);
        fixLines.push(outcome.ok
          ? `  ✓ fixed: ${r.fix.description} → wrote ${r.fix.vendor}/${outcome.model}${outcome.backupPath !== undefined ? ` (backed up to ${outcome.backupPath})` : ""}`
          : `  ✗ could not fix: ${r.fix.description} — ${outcome.error ?? "unknown error"}`);
      }
    }
    // Re-measure so the printed rows / report describe the post-fix state, not the one just repaired.
    results = collectDoctorChecks(env, workspaceRoot).results;
  }

  if (json) {
    writeOut(io, `${JSON.stringify(buildDoctorReport(results))}\n`);
    return results.some((r) => r.status === "fail") ? 1 : 0;
  }

  writeOut(io, "omega doctor — checking your setup\n\n");
  writeOut(io, `${formatDoctorCheckRows(results).join("\n")}\n`);
  if (fixLines.length > 0) {
    writeOut(io, `\n${fixLines.join("\n")}\n`);
  } else if (!fix && fixable.length > 0) {
    writeOut(io, `\n  ${fixable.length} fixable issue${fixable.length === 1 ? "" : "s"} — re-run \`omega doctor --fix\` to repair:\n`);
    for (const r of fixable) {
      writeOut(io, `    • ${r.fix.description}\n`);
    }
  }

  const failed = results.some((r) => r.status === "fail");
  const warned = results.some((r) => r.status === "warn");
  const summary = failed ? "✗ problems found" : warned ? warningsFooter(results) : "✓ all good";
  writeOut(io, `\n  ${summary}\n`);
  return failed ? 1 : 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "../environment-variable-name.js";

// The server checks come after the local command so the lines every page cites above stay where they are.

/** `omega doctor`: this machine's checks, or with an explicit `--server` a Studio server's. */
async function runDoctorMachineOrServer(
  args: readonly string[],
  io: ChatCommandIo & { readonly stderr?: { write(value: string): boolean } } = {}
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) return runDoctorCommand(args, io);
  const refuse = (problem: string): number => {
    (io.stderr ?? process.stderr).write(`omega doctor: ${maskEchoedSpan(problem)}\n${DOCTOR_USAGE}`);
    return 2;
  };
  const env = io.env ?? process.env;
  let split: ServerArguments;
  try { split = splitServerArguments(args); } catch (error) { return refuse(error instanceof UsageError ? error.message : "bad arguments."); }
  // Only an explicit --server checks a server: the runs environment pair alone, or a profile, never changes plain
  // `omega doctor`, `--fix` or `--json`.
  if (split.server === undefined) {
    if (split.tokenFile !== undefined) return refuse("--token-file needs --server.");
    if (split.timeout !== undefined) return refuse("--timeout needs --server.");
    return runDoctorCommand(args, io);
  }
  const problem = doctorArgumentProblem(split.rest);
  if (problem !== undefined) return refuse(problem);
  if (split.rest.includes("--fix")) return refuse("--fix repairs this machine and cannot be combined with --server.");
  // The token file: --token-file, else OMEGA_RUNS_TOKEN_FILE (as `omega runs list` reads it); never a profile's.
  const envFile = Object.hasOwn(env, TOKEN_FILE_VARIABLE) ? ownField(env, TOKEN_FILE_VARIABLE) : undefined;
  const fromEnv = split.tokenFile === undefined && typeof envFile === "string" && envFile.length > 0 ? envFile : undefined;
  if (split.tokenFile === undefined && fromEnv === undefined) return refuse(`--server needs a token: pass --token-file <path> (omega serve prints the path), or set ${TOKEN_FILE_VARIABLE}.`);
  try {
    const seconds = timeoutSeconds(split.timeout);
    const { report, ok, notes, display, bearerFound } = await runServerChecks({
      server: split.server,
      tokenFile: split.tokenFile ?? fromEnv!,
      ...(fromEnv === undefined ? {} : { tokenFileVariable: TOKEN_FILE_VARIABLE }),
      timeoutSeconds: seconds
    });
    const out = split.rest.includes("--json") ? `${JSON.stringify(report)}\n` : formatServerReport(report, notes, display);
    if (bearerFound(out)) {
      (io.stderr ?? process.stderr).write("omega doctor: the report was withheld because it would contain the bearer token.\n");
      return 1;
    }
    writeOut(io, out);
    return ok ? 0 : 1;
  } catch (error) {
    if (error instanceof UsageError) return refuse(error.message);
    throw error;
  }
}

const TOKEN_FILE_VARIABLE = "OMEGA_RUNS_TOKEN_FILE";

import { ownField } from "../own-fields.js";
import { UsageError } from "../runs-remote.js";
import { formatServerReport, runServerChecks, splitServerArguments, timeoutSeconds, type ServerArguments } from "./server-checks.js";

// The human row and footer helpers come last so the lines every page cites above stay where they are.

/** The update cache's first-run measurement; the human row shortens it, --json keeps it whole. */
const UPDATE_CACHE_NONE_YET = "none yet — written on the first update check";

/**
 * One human row: `✓ name · measured`, then `· fix: <command>` when a command repairs it, or `· fix: <hint>` when
 * the row names where the remedy is instead (`fixHint`, e.g. a README section). The healthy-setup criterion
 * (`expected`) stays in --json; a row that is not ok and has neither keeps it in parentheses, because there it
 * is the manual remedy (checks.ts: "includes the manual remedy when no single command exists"). Only a
 * `fixCommand` is ever offered as the footer's `Next:` (warningsFooter).
 */
function doctorRow(r: DoctorCheckResult): string {
  const measured = r.id === "update-cache" && r.status === "ok" && r.measured === UPDATE_CACHE_NONE_YET ? "none yet" : r.measured;
  const fixText = r.fixCommand ?? r.fixHint;
  const criterion = r.status !== "ok" && fixText === undefined ? ` · (${r.expected})` : "";
  return `${GLYPH[r.status]} ${r.label} · ${measured}${criterion}${fixText !== undefined ? ` · fix: ${fixText}` : ""}`;
}

/** Warnings alone: `▲ 2 warnings: AI connection, chat default model. Next: omega login` (Next only when a row has a fix). */
function warningsFooter(results: readonly DoctorCheckResult[]): string {
  const warned = results.filter((r) => r.status === "warn");
  const head = `▲ ${warned.length} warning${warned.length === 1 ? "" : "s"}: ${warned.map((r) => r.label).join(", ")}.`;
  const next = warned.find((r) => r.fixCommand !== undefined)?.fixCommand;
  return next === undefined ? head : `${head} Next: ${next}`;
}

// What `omega init` recorded for the project in the current directory (RC walk R8), after the helpers above so the
// lines the docs cite stay where they are.

/**
 * The registry's rows with what `omega init` recorded in `workspaceRoot` applied: the AI connection row of a project
 * whose `omega.agent.json` names the echo model says it needs none, and a sandbox `.omega/first-run.json` records as
 * not ready gets a project row. A missing or unreadable file changes nothing. Never throws.
 */
function withInitFindings(results: readonly DoctorCheckResult[], workspaceRoot: string): readonly DoctorCheckResult[] {
  const spec = readJsonFile(path.join(workspaceRoot, "omega.agent.json")).parsed;
  const specModel = spec === undefined ? undefined : ownField(spec, "model");
  const shown = results.map((result) => withEchoProjectConnection(result, specModel));
  const sandbox = checkInitSandbox(initPostureItems(workspaceRoot));
  const featureRows = [
    checkProjectMemoryStore(readJsonFile(path.join(workspaceRoot, ".omega", "memory.json"))),
    checkProjectHooksConfig(readJsonFile(path.join(workspaceRoot, ".omega", "hooks.json"))),
    checkProjectSkillPacks(readJsonFile(path.join(workspaceRoot, ".omega", "skillpacks", "installations.json")))
  ].filter((row): row is DoctorCheckResult => row !== undefined);
  return [...shown, ...(sandbox === undefined ? [] : [sandbox]), ...featureRows];
}

/**
 * The posture items of `workspaceRoot/.omega/first-run.json`, through the reader `omega first-run status` uses
 * (parseFirstRunProof); undefined when the record is absent, not a JSON object, or not one that reader accepts.
 */
function initPostureItems(workspaceRoot: string): readonly { readonly kind: string; readonly status: string; readonly next: string }[] | undefined {
  const record = readJsonFile(path.join(workspaceRoot, ".omega", "first-run.json"));
  if (record.parsed === undefined) {
    return undefined;
  }
  try {
    return parseFirstRunProof(record.parsed).items;
  } catch {
    return undefined;
  }
}

import { checkInitSandbox, withEchoProjectConnection } from "./checks.js";
import { parseFirstRunProof } from "../first-run-command.js";

// `omega doctor sandbox`, last so the lines the docs cite above stay where they are.
import { runDoctorSandboxCommand } from "./sandbox-command.js";

/** `omega doctor`: `sandbox` prints this host's sandbox (sandbox-command.ts); anything else is this machine's checks or a server's. */
export async function runDoctorCli(
  args: readonly string[],
  io: ChatCommandIo & { readonly stderr?: { write(value: string): boolean } } = {}
): Promise<number> {
  return args[0] === "sandbox" ? runDoctorSandboxCommand(args.slice(1), io) : runDoctorMachineOrServer(args, io);
}
