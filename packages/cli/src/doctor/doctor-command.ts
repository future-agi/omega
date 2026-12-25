/**
 * `omega doctor [--fix] [--json]` (Doctor v2) — DIAGNOSES the setup via the shared check registry
 * (checks.ts) and, with `--fix`, writes project overrides (backing up existing files). The chat
 * `/doctor` renders the SAME registry through `collectDoctorChecks`, so the two surfaces agree by
 * construction. `--json` emits an `omega-doctor-report/v1` document for support bundles.
 */
import { existsSync } from "node:fs";
import path from "node:path"; import { ShellResolutionError, resolveShell } from "@omega/core";
import { CONNECT_VENDORS, vendorEnvApiKey } from "../connect/vendor-metadata.js";
import { noteSavedProfileHome, savedKeyStore } from "../chat/key-stores.js";
import { resolveGatewayAuthPath } from "../gateway-auth-store.js";
import { providerStorePath } from "../providers/provider-store.js";
import { updateCheckCachePath } from "../update/start-notice.js";
import { projectChatConfigPath, readChatConfigScopes, resolveChatProfileEnvironment, userChatConfigPath } from "../chat/config.js";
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
  type DoctorMcpEntry, type DoctorShell,
  type DoctorStatus
} from "./checks.js";
import { applyChatBackendFix } from "./fixes.js";
import { getTelemetryClient, resolveTelemetryConfig } from "../telemetry/index.js";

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
    const parsed = readJsonFileSync(file);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { exists: true, parsed: parsed as Record<string, unknown> };
    }
    return { exists: true, parseError: "not a JSON object" };
  } catch (error) {
    return { exists: true, parseError: jsonReadErrorText(error) };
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
    return servers === undefined ? undefined : writtenMcpServers(servers)?.map(({ server }) => server ?? {});
  }
  return servers.map((entry) => (entry !== null && typeof entry === "object" ? (entry as DoctorMcpEntry) : {}));
}

/** Is `command` resolvable — an existing path, or a bare name found on PATH? */
export function commandOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  // Windows programs have an extension that people leave out: `node` is node.exe, `npx` is npx.cmd.
  if (platform === "win32") return onWindowsPath(trimmed, env, exists);
  if (trimmed.includes("/") || trimmed.includes(path.sep)) {
    return exists(trimmed);
  }
  const dirs = (env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  return dirs.some((dir) => exists(path.join(dir, trimmed)));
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
export function collectDoctorChecks(env: NodeJS.ProcessEnv, workspaceRoot: string, browser?: DoctorBrowserProbe): CollectedDoctorChecks {
  const chatConfigPath = projectChatConfigPath(workspaceRoot);
  const userConfigPath = userChatConfigPath(env);
  const chatConfigFile = readJsonFile(chatConfigPath);
  const userConfigFile = readJsonFile(userConfigPath);
  // W2-16 moved the update-notice cache to the per-user `~/.omega/update-check.json` (start-notice
  // owns the path); measuring the old workspace copy would always report "none yet".
  const updateCacheFile = readJsonFile(updateCheckCachePath(env));
  const connectPath = savedKeyStore(env).file;
  const connectStore = readJsonFile(connectPath);
  const providerPath = env["OMEGA_PROVIDERS_FILE"]?.trim() ? providerStorePath(env) : path.join(path.dirname(connectPath), "providers.json");
  const providerStore = readJsonFile(providerPath);
  const authPath = resolveGatewayAuthPath(env);
  const authStore = readJsonFile(authPath);
  const creds = connectStore.parsed?.["credentials"];
  const configuredVendors = creds !== null && typeof creds === "object" ? Object.keys(creds as Record<string, unknown>) : [];
  const envFallbackVendors = CONNECT_VENDORS.filter((vendor) => ownEnvKey(vendor, env) !== undefined);
  // What the chat reads, with its warnings. Not the startup loader, which can migrate/write project files.
  const { user, project, config: mergedChatConfig, diagnostics: configWarnings } = readChatConfigScopes(workspaceRoot, env);
  const chatConfig: DoctorChatConfig | undefined = userConfigFile.parsed !== undefined || chatConfigFile.parsed !== undefined
    ? withBackendUse(mergedChatConfig, env)
    : undefined;
  // Backend/model are scalar overrides in mergeChatConfigs. Attribute the merged value (a user model it left out has no
  // source), not the last file read or a truthy fallback: even an explicit empty string belongs to its file.
  const sourceFor = (key: "backend" | "model"): string | undefined => chatConfig?.[key] === undefined ? undefined : project[key] !== undefined
    ? chatConfigPath : user[key] !== undefined ? userConfigPath : undefined;
  const backendSource = sourceFor("backend");
  const modelSource = sourceFor("model");
  const configSources: DoctorChatConfigSources = {
    ...(backendSource !== undefined ? { backend: backendSource } : {}),
    ...(modelSource !== undefined ? { model: modelSource } : {})
  };
  const userMcpEntries = rawMcpServers(userConfigFile.parsed);
  const results = applyDoctorMcpRemoteState(runDoctorChecks({
    nodeVersion: process.version,
    platform: process.platform,
    env,
    configuredVendors,
    envFallbackVendors,
    ...(chatConfig !== undefined ? { chatConfig } : {}),
    chatConfigFile,
    userConfigFile,
    configWarnings: [...resolveChatProfileEnvironment(workspaceRoot, env).diagnostics, ...configWarnings].filter((warning) => warning.path !== "mcpServers"), // the MCP config row says it
    updateCacheFile,
    connectStoreFile: connectStore,
    additionalCredentialStores: [
      { path: providerPath, file: providerStore },
      { path: authPath, file: authStore }
    ],
    mcp: {
      ...(userMcpEntries !== undefined ? { entries: userMcpEntries } : {}),
      projectDeclared: rawMcpServers(chatConfigFile.parsed)?.length ?? 0
    },
    commandOnPath: (command) => commandOnPath(command, env), shell: chosenShell(env),
    now: Date.now(), ...(browser !== undefined ? { browser } : {})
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
  }), userMcpEntries, env);
  return { results: withSharedKeyNote(withInitFindings(results, workspaceRoot, env), env), chatConfigPath };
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

export const DOCTOR_USAGE = "usage: omega doctor [--fix] [--online] [--json]\n       omega doctor sandbox [--json]\n       omega doctor --server <url> [--token-file <path>] [--timeout <seconds>] [--json]\n";

/** The first argument `omega doctor` does not take, named; undefined when every argument is one it reads. */
function doctorArgumentProblem(args: readonly string[]): string | undefined {
  const unknown = args.find((arg) => arg !== "--fix" && arg !== "--online" && arg !== "--json" && arg !== "--help" && arg !== "-h");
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
    return exitFor("usage", 2);
  }
  const env = io.env ?? process.env;
  const workspaceRoot = io.workspace ?? process.cwd();
  const fix = hasFlag(args, "--fix");
  const online = hasFlag(args, "--online");
  const json = hasFlag(args, "--json");

  noteSavedProfileHome(env, io.stderr ?? process.stderr);
  let { results, chatConfigPath } = await withUpdateServer(env, collectMachineDoctorChecks(env, workspaceRoot, io, await doctorBrowserProbe(env)));
  const fixable = results.filter((r): r is DoctorCheckResult & { fix: NonNullable<DoctorCheckResult["fix"]> } => r.fix !== undefined);

  const fixLines: string[] = [];
  if (fix && fixable.length > 0) {
    for (const r of fixable) {
      if (r.fix.kind === "set-chat-backend") {
        const outcome = applyChatBackendFix(chatConfigPath, r.fix.vendor, readChatConfigScopes(workspaceRoot, env).user);
        fixLines.push(outcome.ok
          ? `  ✓ fixed: ${r.fix.description} → wrote ${r.fix.vendor}${outcome.model !== undefined ? `/${outcome.model}` : ", no model saved"}${outcome.backupPath !== undefined ? ` (backed up to ${outcome.backupPath})` : ""}`
          : `  ✗ could not fix: ${r.fix.description} — ${outcome.error ?? "unknown error"}`);
      }
    }
    // Re-measure so the printed rows / report describe the post-fix state, not the one just repaired.
    ({ results } = await withUpdateServer(env, collectMachineDoctorChecks(env, workspaceRoot, io, await doctorBrowserProbe(env))));
  }
  if (online) {
    results = await applyDoctorOnlineMcpChecks(await applyDoctorOnlineCredentialChecks(results, env, io.fetch), rawMcpServers(readJsonFile(userChatConfigPath(env)).parsed), env, io.mcpClientFactory); for (const line of await checkOwnProvidersOnline(env, io.fetch)) (io.stderr ?? process.stderr).write(`omega doctor: ${line}\n`);
  }

  const doctorTelemetry = getTelemetryClient({ env });
  for (const r of results) {
    if (r.status === "fail") {
      doctorTelemetry.capture("cli_doctor_failed", { check_id: r.id, check_group: r.group, status: r.status });
    }
  }
  if (json) {
    writeOut(io, `${JSON.stringify(buildDoctorReport(results))}\n`);
    return verdictCode(results.some((r) => r.status === "fail") ? 1 : 0);
  }

  writeOut(io, "omega doctor — checking your setup\n\n");
  writeOut(io, `${withFoundLoginLine(formatDoctorCheckRows(results), env).join("\n")}\n`);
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
  const unverified = results.some((r) => r.id === "credentials" && r.status === "ok" && r.measured.includes("not checked"));
  const summary = failed ? "✗ problems found" : warned ? warningsFooter(results) : unverified ? "✓ local checks passed (API key unverified — run `omega doctor --online` to verify)" : "✓ all good";
  writeOut(io, `\n  ${summary}\n`);
  return verdictCode(failed ? 1 : 0);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "../environment-variable-name.js"; import { releaseSourceProblem } from "../update/release-source.js";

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
  if (split.rest.includes("--online")) return refuse("--online checks local credentials and cannot be combined with --server.");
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
    return verdictCode(ok ? 0 : 1);
  } catch (error) {
    if (error instanceof UsageError) return refuse(error.message);
    throw error;
  }
}

const TOKEN_FILE_VARIABLE = "OMEGA_RUNS_TOKEN_FILE";

import { ownField } from "../own-fields.js"; import { jsonReadErrorText } from "../json-read-error.js";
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
function withInitFindings(results: readonly DoctorCheckResult[], workspaceRoot: string, env: NodeJS.ProcessEnv): readonly DoctorCheckResult[] {
  const spec = readJsonFile(path.join(workspaceRoot, "omega.agent.json")).parsed;
  const specModel = spec === undefined ? undefined : ownField(spec, "model");
  const shown = results.map((result) => withEchoProjectConnection(result, specModel));
  const sandbox = checkInitSandbox(initPostureItems(workspaceRoot));
  const featureRows = [checkModelRegistry(loadModelRegistry({ env, projectRoot: workspaceRoot }).files),
    checkProjectMemoryStore(readJsonFile(path.join(workspaceRoot, ".omega", "memory.json"))),
    checkProjectHooksConfig(readJsonFile(path.join(workspaceRoot, ".omega", "hooks.json"))),
    checkProjectSkillPacks(readJsonFile(path.join(workspaceRoot, ".omega", "skillpacks", "installations.json")))
  ].filter((row): row is DoctorCheckResult => row !== undefined);
  return [...shown, ...(sandbox === undefined ? [] : [sandbox]), ...featureRows, ...closedFolders(workspaceRoot, env)];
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

import { checkInitSandbox, checkModelRegistry, withEchoProjectConnection } from "./checks.js";
import { parseFirstRunProof } from "../first-run-command.js";

// `omega doctor sandbox`, last so the lines the docs cite above stay where they are.
import { buildDoctorSandboxReport, checkHostSandbox, DOCTOR_HOST_SANDBOX_ID, runDoctorSandboxCommand } from "./sandbox-command.js";

/** `omega doctor`: `sandbox` prints this host's sandbox (sandbox-command.ts); anything else is this machine's checks or a server's. */
export async function runDoctorCli(
  args: readonly string[],
  io: ChatCommandIo & { readonly stderr?: { write(value: string): boolean } } = {}
): Promise<number> {
  return args[0] === "sandbox" ? runDoctorSandboxCommand(args.slice(1), io) : runDoctorMachineOrServer(args, io);
}

import type { ConnectVendor } from "../connect/store.js";
import { verifyVendorApiKey } from "../providers/live-key-check.js";

/** Verify configured/env API keys online for `omega doctor --online` without leaking secrets. */
async function applyDoctorOnlineCredentialChecks(
  results: readonly DoctorCheckResult[],
  env: NodeJS.ProcessEnv,
  customFetch?: typeof fetch
): Promise<readonly DoctorCheckResult[]> {
  const idx = results.findIndex((r) => r.id === "credentials");
  if (idx < 0) return results;
  const current = results[idx]!;
  if (current.status === "fail") return results;

  const store = savedKeyStore(env);
  const loaded = await store.load().catch(() => undefined);
  const candidates: Array<{ readonly vendor: ConnectVendor; readonly key: string; readonly file?: boolean }> = [];
  const seen = new Set<string>();
  for (const vendor of CONNECT_VENDORS) {
    const stored = loaded?.credentials[vendor];
    if (stored !== undefined && stored.authMode === "apiKey") {
      const revealed = stored.secret.reveal().trim();
      if (revealed.length > 0) {
        candidates.push({ vendor, key: revealed });
        seen.add(vendor);
        continue;
      }
    }
    const ownKey = ownEnvKey(vendor, env)?.value.trim(), envKey = ownKey ?? await keyFileBesideSharedKey(vendor, env, store.dir);
    if (envKey !== undefined && envKey.length > 0 && !seen.has(vendor)) {
      candidates.push({ vendor, key: envKey, file: ownKey === undefined });
      seen.add(vendor);
    }
  }
  if (candidates.length === 0) return results;

  const verified: string[] = [];
  const rejected: Array<{ readonly vendor: ConnectVendor; readonly detail: string; readonly file: boolean }> = [];
  const offline: Array<{ readonly vendor: ConnectVendor; readonly reason: string }> = [];
  for (const { vendor, key, file = false } of candidates) {
    const verdict = await verifyVendorApiKey(vendor, key, { env, ...(customFetch !== undefined ? { fetch: customFetch } : {}) });
    if (verdict.status === "verified") {
      verified.push(vendor);
    } else if (verdict.status === "rejected") {
      const why = verdict.reason !== undefined ? `: ${maskEchoedSpan(verdict.reason)}` : "";
      rejected.push({ vendor, file, detail: `${vendor}${file ? " key file" : ""} (HTTP ${verdict.httpStatus}${why})` });
    } else if (verdict.status === "offline") {
      offline.push({ vendor, reason: verdict.reason });
    }
  }

  let updated: DoctorCheckResult;
  if (rejected.length > 0) {
    updated = {
      ...current,
      status: rejected.every((r) => r.file) ? "warn" : "fail", // a key file was never a reason for exit 1
      measured: `key rejected: ${rejected.map((r) => r.detail).join(", ")}`,
      fixCommand: `omega login ${rejected[0]!.vendor} --api-key`
    };
  } else if (offline.length > 0) {
    updated = {
      ...current,
      status: "warn",
      measured: `could not verify (offline): ${offline.map((o) => `${o.vendor} (${o.reason})`).join(", ")}`,
      fixCommand: "omega doctor --online"
    };
  } else if (verified.length > 0) {
    updated = {
      ...current,
      status: "ok",
      measured: `verified: ${verified.join(", ")}`
    };
  } else {
    return results;
  }
  return results.map((row, i) => (i === idx ? updated : row));
}

/** With a warning when a release setting stops the updates of this install. Only then is the update code loaded. */
async function withUpdateServer(env: NodeJS.ProcessEnv, collected: CollectedDoctorChecks): Promise<CollectedDoctorChecks> {
  if (releaseSourceProblem(env) === undefined) return collected;
  const { releaseUpdateProblem } = await import("../update/update-command.js");
  const problem = releaseUpdateProblem(env);
  if (problem === undefined) return collected;
  const row: DoctorCheckResult = {
    id: "update-server",
    group: "core",
    label: "update server",
    status: "warn",
    measured: `updates have stopped: ${problem}`,
    expected: "release settings that omega update can use, or none",
    fixHint: "correct that, then run omega update --check"
  };
  return { ...collected, results: [...collected.results, row] };
}

/**
 * Plain `omega doctor`'s rows: the shared registry (collectDoctorChecks, which chat's `/doctor` also renders), plus this
 * host's sandbox row where `omega doctor sandbox` finds something not enforced (checkHostSandbox), so a host whose shell
 * runs without isolation is not reported as all good. `io` carries the host probes' test seams. A probe that throws is
 * reported as a warning rather than dropped.
 */
function collectMachineDoctorChecks(
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
  io: Pick<ChatCommandIo, "sandboxNetworkHost" | "sandboxShellMountNamespace">,
  browser?: DoctorBrowserProbe
): CollectedDoctorChecks {
  const collected = collectDoctorChecks(env, workspaceRoot, browser);
  let row: DoctorCheckResult | undefined;
  try {
    row = checkHostSandbox(buildDoctorSandboxReport(workspaceRoot, { ...io, env }));
  } catch (error) {
    row = {
      id: DOCTOR_HOST_SANDBOX_ID,
      group: "core",
      label: "shell sandbox",
      status: "warn",
      measured: `could not be checked: ${maskEchoedSpan(error instanceof Error ? error.message : String(error)).slice(0, 120)}`,
      expected: "the host sandbox probe answers",
      fixHint: "omega doctor sandbox"
    };
  }
  const extraRows = [row, collectGatewayAccessDoctorCheck(env), checkStartCache(env), checkManagedSettings(env)].filter((r): r is DoctorCheckResult => r !== undefined); return extraRows.length === 0 ? collected : { ...collected, results: [...collected.results, ...extraRows] };
}

/**
 * The browser tools row's readiness, asked of the browser tools themselves (browserToolsReadiness), so the
 * doctor finds playwright where they load it from. OMEGA_DOCTOR_BROWSER_PROBE=off skips the probe and the row reads
 * "not checked" (deterministic output in tests). Never throws.
 */
export async function doctorBrowserProbe(env: NodeJS.ProcessEnv): Promise<DoctorBrowserProbe | undefined> {
  if (env.OMEGA_DOCTOR_BROWSER_PROBE === "off") return undefined;
  try {
    const { browserToolsReadiness } = await import("@omega/browser-tools-provider");
    return browserToolsReadiness({ env });
  } catch {
    return {};
  }
}

/** Below "none connected": a sign-in of another tool that is on this machine, by its kind. */
function withFoundLoginLine(rows: readonly string[], env: NodeJS.ProcessEnv): readonly string[] {
  const row = rows.findIndex((line) => line.includes(" AI connection · none connected"));
  const found = row < 0 ? undefined : foundLoginDoctorLine(env);
  return found === undefined ? rows : [...rows.slice(0, row + 1), found, ...rows.slice(row + 1)];
}

// Imported last (imports are hoisted) so the line numbers the docs cite above are unchanged.
import { foundLoginDoctorLine } from "../found-logins.js";
import type { DoctorBrowserProbe } from "./checks.js";
import { collectGatewayAccessDoctorCheck } from "./access-control.js";

// The compile cache of the chat start comes last for the same reason: the lines the docs cite stay where they are.
import { cliVersion } from "../cli-version.js";
import { compileCacheFolder, HOME_BEHIND_LINK } from "../compile-cache-folder.js";
import { omegaHomeDirectory } from "../telemetry/config.js";

/** The compile cache of the chat start: a row only where a start does not use the folder (compile-cache-folder.ts). */
function checkStartCache(env: NodeJS.ProcessEnv): DoctorCheckResult | undefined {
  const found = compileCacheFolder(env, cliVersion());
  if (found.state !== "refused") return undefined;
  const below = path.relative(omegaHomeDirectory(env), found.path);
  const inHome = below === "" || !(below.startsWith("..") || path.isAbsolute(below));
  const shown = inHome ? path.join(env["OMEGA_HOME"]?.trim() ? "$OMEGA_HOME" : "~/.omega", below) : "Omega's home folder";
  return {
    id: "start-cache",
    group: "core",
    label: "start cache",
    // A home folder behind a link is no fault: the chat only opens slower.
    status: below === "" && found.reason === HOME_BEHIND_LINK ? "ok" : "warn",
    measured: `not used, so a chat opens slower: ${shown}: ${found.reason}`,
    expected: "a folder in Omega's home that belongs to you, that nobody else can open, with no link in its path",
    ...(inHome && below !== "" ? { fixHint: `delete ${path.join(shown.slice(0, shown.length - below.length), "compile-cache")}; the next chat makes it again` } : {})
  };
}
import { exitFor, verdictCode } from "../telemetry/exit-reason.js";
import { type FolderTrouble, folderTrouble, omegaHomeTrouble } from "../state-folder-notice.js";

/** A row for the Omega home and for the project's `.omega` when Omega cannot save in it. */
function closedFolders(workspaceRoot: string, env: NodeJS.ProcessEnv): readonly DoctorCheckResult[] {
  const row = (id: string, group: "core" | "project", shown: string, trouble: FolderTrouble | undefined): readonly DoctorCheckResult[] =>
    trouble === undefined ? [] : [{
      id, group, label: "state folder", status: "warn",
      measured: `cannot save in ${shown}: ${trouble.cause}`,
      expected: "a folder you can write to",
      ...(trouble.repair === undefined ? {} : { fixHint: trouble.repair })
    }];
  const home = omegaHomeTrouble(env);
  const project = path.join(workspaceRoot, ".omega");
  return [...row("state-folder-home", "core", home?.shown ?? "", home),
    ...(existsSync(project) ? row("state-folder-project", "project", ".omega", folderTrouble(project)) : [])];
}

import { managedSettingsFindings } from "../chat/managed-settings-check.js";
import { loadManagedSettings } from "../chat/managed-settings.js";

/** The parts of the managed settings without an effect, for the administrator; a chat only says them on standard error. */
function checkManagedSettings(env: NodeJS.ProcessEnv): DoctorCheckResult | undefined {
  const byFile = new Map<string, string[]>();
  for (const { file, text } of managedSettingsFindings(loadManagedSettings(env))) byFile.set(file, [...(byFile.get(file) ?? []), text]);
  if (byFile.size === 0) return undefined;
  return {
    id: "managed-settings",
    group: "core",
    label: "managed settings",
    status: "warn",
    measured: [...byFile].map(([file, texts]) => `${file}: ${texts.join("; ")}`).join(" · "),
    expected: "every key is one that Omega reads, with a value it knows",
    fixHint: "an administrator corrects the file"
  };
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonFileSync } from "../json-file.js";
import { applyDoctorMcpRemoteState, applyDoctorOnlineMcpChecks } from "./mcp-sign-in.js";
import { isChatBackendName } from "../backend-name-refusal.js";
import { customProviderOptions } from "../chat/custom-providers/custom-options.js";
import { chatProviderAliasOf, chatProviderCatalogEntryForBackend } from "../chat/provider-catalog-data.js";
import { TRUST_DIRECTORY_COMMAND } from "../chat/unattended-trust-gate.js";
import { overlayBackendUnavailable } from "../connect/model-registry-providers.js";

/** Why `omega chat` starts nothing on a saved backend, and the command that repairs it; `undefined` when it starts. */
function refusedChatBackend(backend: string, env: NodeJS.ProcessEnv): DoctorChatConfig["refused"] {
  const why = chatProviderCatalogEntryForBackend(backend) === undefined ? overlayBackendUnavailable(backend, env) : undefined;
  if (why !== undefined && backend.toLowerCase() !== "bedrock")
    return { why, fixCommand: /\/trust\b/u.test(why) ? TRUST_DIRECTORY_COMMAND : "omega providers list" };
  return isChatBackendName(backend, env) ? undefined : { why: "no backend or added provider has that name", fixCommand: "omega setup" };
}

/** The saved pair, and whether `omega chat` starts on it, so the doctor never calls a backend ok that the chat refuses. */
function withBackendUse(config: DoctorChatConfig, env: NodeJS.ProcessEnv): DoctorChatConfig {
  const backend = config.backend?.trim();
  if (backend === undefined || backend === "") return config;
  const own = customProviderOptions(env).find(({ vendor }) => vendor.toLowerCase() === backend.toLowerCase());
  const alsoNameOf = own !== undefined ? chatProviderAliasOf(backend) : undefined;
  if (alsoNameOf !== undefined) return { ...config, alsoNameOf };
  const noKey = own?.configured === false ? { why: "its key is not set", fixCommand: "omega providers list" } : undefined;
  const refused = refusedChatBackend(backend, env) ?? noKey;
  return { ...config, added: own?.configured === true, ...(refused !== undefined ? { refused } : {}) };
}

/**
 * Whether Windows finds `command`: the name with each PATHEXT extension, and as it is when it already has one, in the
 * PATH folders. Only full folder paths count, so a file in the current folder is never taken for an installed program.
 */
function onWindowsPath(command: string, env: NodeJS.ProcessEnv, exists: (file: string) => boolean): boolean {
  // Windows writes it `Path`, and a copied environment object no longer ignores the case.
  const read = (name: string): string => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] ?? "";
  const extensions = (read("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter((extension) => extension.length > 0);
  const extended = extensions.map((extension) => `${command}${extension}`);
  if (/[\\/:]/.test(command)) return [command, ...extended].some(exists);
  const names = path.win32.extname(command).length > 0 ? [command, ...extended] : extended;
  return read("PATH").split(";").filter((dir) => path.win32.isAbsolute(dir)).some((dir) => names.some((name) => exists(path.win32.join(dir, name))));
}

/** The shell chat runs command lines with, found by chat's own lookup. */
export function chosenShell(env: NodeJS.ProcessEnv): DoctorShell {
  try {
    return { executable: resolveShell({ env }).executable };
  } catch (error) {
    if (!(error instanceof ShellResolutionError)) throw error;
    if (error.source === "default") return { error: "bash was not found", fixHint: "install Git for Windows (winget install --id Git.Git)" };
    return { fixHint: "set OMEGA_SHELL to the path of bash.exe, or unset it to use bash", error: `OMEGA_SHELL is ${error.candidate}, which ${error.code === "unsupported" ? "is not bash or zsh" : "was not found"}` };
  }
}
import { loadModelRegistry } from "../connect/model-registry-overlay.js";

// GOOGLE_API_KEY may be for Maps or another Google service. The doctor never sends it, never calls it a key of the google
// provider and never moves a chat to Google with it: what it reports and returns is what it did when chat did not read that name.
import { readProviderKeyFile } from "../connect/key-file.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { onlySharedKeySet } from "../startup-fast-path.js";

/** The key the environment has that is surely meant for `vendor`. */
function ownEnvKey(vendor: ConnectVendor, env: NodeJS.ProcessEnv): ReturnType<typeof vendorEnvApiKey> {
  const key = vendorEnvApiKey(vendor, env);
  return key?.shared === true ? undefined : key;
}

/** The key file a chat uses in place of a set GOOGLE_API_KEY. */
async function keyFileBesideSharedKey(vendor: ConnectVendor, env: NodeJS.ProcessEnv, dir: string): Promise<string | undefined> {
  if (vendorEnvApiKey(vendor, env)?.shared !== true) return undefined;
  return await readProviderKeyFile(dir, vendor, VENDOR_PROFILES[vendor].aliases ?? []).catch(() => undefined);
}

/** "none connected" also says how to use a GOOGLE_API_KEY that is a Gemini key, when that is all there is. */
function withSharedKeyNote(results: readonly DoctorCheckResult[], env: NodeJS.ProcessEnv): readonly DoctorCheckResult[] {
  return results.map((row) => row.id === "credentials" && row.measured === "none connected" && onlySharedKeySet(env)
    ? { ...row, measured: "none connected (GOOGLE_API_KEY is set and not checked: it may be for another Google service. If it is a Gemini key, run omega chat --backend google)" }
    : row);
}

// Imported last (hoisted) so the lines above keep their numbers.
import { writtenMcpServers } from "../mcp-written-servers.js";

import { checkOwnProvidersOnline } from "./own-provider-online-check.js";
