/**
 * Explicitly-consented external MCP discovery and bridging for Hermes, Claude Code, and Codex.
 *
 * Privacy & security contract ([R1]):
 *   - Discovery is strictly READ-ONLY and NEVER reads or exposes secret/auth token values from
 *     foreign `.env`, `auth.json`, `.credentials.json`, or `mcp-tokens/*.json` files.
 *   - Discovery surfaces names, transports, sanitized targets (`shownServer`), and env/header key
 *     NAMES only — never raw credentials, never auto-connecting anything silently.
 *   - Import (`/mcp import`, `/mcp bridge`, `omega mcp import`) only runs on explicit user command,
 *     strips embedded literal secrets by default (preserving `${VAR}` references) unless the user
 *     explicitly authorizes `--allow-secrets`, refuses raw URL/arg secrets without `--allow-secrets`,
 *     and always writes imported servers `trusted: false` (gated).
 */
import { homedir } from "node:os";
import { ownField } from "../own-fields.js";
import { wordToCopy } from "../copy-line.js";
import {
  isWorkspaceProjectMcpPath,
  readClaudeCodeImportables,
} from "../import/claude-code-reader.js";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
} from "./terminal-text-sanitizer.js";
import { readCodexImportables } from "../import/codex-reader.js";
import { readHermesImportables } from "../import/hermes-reader.js";
import { mcpSettingsEntry } from "../import/mcp-normalize.js";
import { nodeScanFs, type ScanFs } from "../import/scan-fs.js";
import {
  carriesKey,
  isReference,
  serverCarriesKey,
  shownServer,
} from "../import/settings-secrets.js";
import type { ImportedMcpServer } from "../import/types.js";
import {
  addMcpServer,
  configuredServerNames,
  type McpCommandIo,
  type McpServerEntry,
  type Scope,
} from "../mcp-command.js";

export type ExternalMcpSourceId = "hermes" | "claude" | "codex";

export const EXTERNAL_MCP_SOURCES: readonly ExternalMcpSourceId[] = ["hermes", "claude", "codex"];

const SOURCE_LABELS: Readonly<Record<ExternalMcpSourceId, string>> = {
  hermes: "Hermes",
  claude: "Claude Code",
  codex: "Codex",
};

/** Parse a user-supplied source token (`hermes`, `claude`, `claude-code`, `codex`, `all`). */
export function parseExternalMcpSource(
  raw: string | undefined,
): ExternalMcpSourceId | "all" | undefined {
  const token = raw?.trim().toLowerCase();
  if (token === undefined || token === "" || token === "all") return "all";
  if (token === "hermes") return "hermes";
  if (token === "claude" || token === "claude-code" || token === "claudecode") return "claude";
  if (token === "codex") return "codex";
  return undefined;
}

export interface DiscoveredExternalMcpServer {
  readonly source: ExternalMcpSourceId;
  readonly sourceLabel: string;
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse" | "auto";
  /** Sanitized display target (`shownServer` — embedded secrets in URL/args are redacted). */
  readonly target: string;
  readonly envKeys: readonly string[];
  readonly headerNames: readonly string[];
  readonly authTokenEnv?: string;
  readonly authMode?: "oauth";
  readonly enabled: boolean;
  readonly hasEmbeddedSecrets: boolean;
  readonly alreadyConfigured: boolean;
  readonly profile?: string;
  readonly sourcePath?: string;
  readonly fromFolder?: boolean;
}

export interface ExternalMcpSourceDiscovery {
  readonly source: ExternalMcpSourceId;
  readonly sourceLabel: string;
  readonly installed: boolean;
  readonly servers: readonly DiscoveredExternalMcpServer[];
  readonly unconfigured: readonly DiscoveredExternalMcpServer[];
  readonly warnings: readonly string[];
}

export interface ExternalMcpDiscovery {
  readonly servers: readonly DiscoveredExternalMcpServer[];
  readonly unconfigured: readonly DiscoveredExternalMcpServer[];
  readonly bySource: readonly ExternalMcpSourceDiscovery[];
  readonly warnings: readonly string[];
  readonly safety: {
    readonly secretValuesRead: false;
    readonly secretValuesPrinted: false;
    readonly autoConnected: false;
  };
}

export interface DiscoverExternalMcpOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly workspaceRoot?: string;
  readonly cwd?: string;
  readonly fs?: ScanFs;
  readonly sources?: readonly ExternalMcpSourceId[];
  readonly configuredNames?: readonly string[];
}

/** Single-line terminal-safe label: strips ANSI/CSI/OSC/DCS/C0/C1/bidi control sequences and collapses whitespace. */
function safeTerminalLabel(value: string): string {
  return replaceControlCharsWithSpaces(sanitizeExternalTerminalText(value))
    .replace(/\s+/gu, " ")
    .trim();
}

/** Shared workspace resolution rule used identically by both `discover` and `import`. */
function resolveExternalWorkspaceRoot(options: {
  readonly workspaceRoot?: string;
  readonly cwd?: string;
}): string {
  return options.workspaceRoot ?? options.cwd ?? process.cwd();
}

interface InternalExternalEntry {
  readonly source: ExternalMcpSourceId;
  readonly sourceLabel: string;
  readonly raw: ImportedMcpServer;
  readonly summary: DiscoveredExternalMcpServer;
}

/**
 * Resolve the user home directory safely without leaking the developer host home into hermetic
 * tests that pin `OMEGA_HOME` without providing `HOME` or `home`.
 */
function resolveExternalHome(options: {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly home: string; readonly homeExplicit: boolean } | undefined {
  if (options.home !== undefined) {
    return { home: options.home, homeExplicit: true };
  }
  const env = options.env;
  if (env !== undefined && env !== process.env) {
    const explicitHome = env.HOME?.trim() || env.USERPROFILE?.trim();
    if (explicitHome) {
      return { home: explicitHome, homeExplicit: true };
    }
    // Isolated custom env without HOME/USERPROFILE: never leak host home into hermetic tests.
    return undefined;
  }
  const fallback =
    (env ?? process.env).HOME?.trim() || (env ?? process.env).USERPROFILE?.trim() || homedir();
  return { home: fallback, homeExplicit: false };
}

function formatSafeTarget(server: ImportedMcpServer): string {
  const shown = shownServer(server.written ?? server);
  const shownUrl = ownField(shown, "url");
  if (shownUrl !== undefined) {
    const t = server.remoteTransport ?? "http";
    return `${shownUrl} (${t})`;
  }
  const cmd = shown.command ?? "?";
  const args = shown.args ?? [];
  return args.length > 0 ? `${cmd} ${args.join(" ")}` : cmd;
}

function toDiscoveredSummary(
  source: ExternalMcpSourceId,
  server: ImportedMcpServer,
  configuredLower: ReadonlySet<string>,
  workspaceRoot: string,
): DiscoveredExternalMcpServer {
  const sourceServer = server.written ?? server;
  const transport: DiscoveredExternalMcpServer["transport"] =
    server.transport === "stdio" ? "stdio" : (server.remoteTransport ?? "http");
  const fromFolder = isWorkspaceProjectMcpPath(server.sourcePath, workspaceRoot);
  return {
    source,
    sourceLabel: SOURCE_LABELS[source],
    name: server.name,
    transport,
    target: formatSafeTarget(server),
    envKeys: Object.keys(sourceServer.env ?? {}).sort(),
    headerNames: Object.keys(sourceServer.headers ?? {}).sort(),
    ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {}),
    ...(server.authMode !== undefined ? { authMode: server.authMode } : {}),
    enabled: server.enabled !== false,
    hasEmbeddedSecrets: serverCarriesKey(sourceServer),
    alreadyConfigured: configuredLower.has(server.name.toLowerCase()),
    ...(server.profile !== undefined ? { profile: server.profile } : {}),
    ...(server.sourcePath !== undefined ? { sourcePath: server.sourcePath } : {}),
    ...(fromFolder ? { fromFolder: true } : {}),
  };
}

function collectRawExternalServers(options: DiscoverExternalMcpOptions): {
  readonly entries: readonly InternalExternalEntry[];
  readonly bySource: readonly ExternalMcpSourceDiscovery[];
  readonly warnings: readonly string[];
} {
  const resolved = resolveExternalHome(options);
  const sources = options.sources ?? EXTERNAL_MCP_SOURCES;
  if (resolved === undefined) {
    return {
      entries: [],
      bySource: sources.map((source) => ({
        source,
        sourceLabel: SOURCE_LABELS[source],
        installed: false,
        servers: [],
        unconfigured: [],
        warnings: [],
      })),
      warnings: [],
    };
  }

  const fs = options.fs ?? nodeScanFs();
  const workspaceRoot = resolveExternalWorkspaceRoot(options);
  // Never pass live shell secrets for auto-inlining during discovery: pass an empty env map for
  // reference normalization so `${VAR}` stays symbolic instead of pulling process.env secret values!
  const emptyRefEnv: Readonly<Record<string, string | undefined>> = {};
  const env = options.env ?? process.env;
  const configuredLower = new Set(
    (
      options.configuredNames ??
      (() => {
        try {
          return configuredServerNames("user", {
            env,
            cwd: workspaceRoot,
          });
        } catch {
          return [] as readonly string[];
        }
      })()
    ).map((n) => n.toLowerCase()),
  );

  const entries: InternalExternalEntry[] = [];
  const bySource: ExternalMcpSourceDiscovery[] = [];
  const warnings: string[] = [];

  for (const source of sources) {
    const bundle =
      source === "hermes"
        ? readHermesImportables({
            home: resolved.home,
            fs,
            env: resolved.homeExplicit
              ? emptyRefEnv
              : {
                  ...emptyRefEnv,
                  ...(env.HERMES_HOME !== undefined ? { HERMES_HOME: env.HERMES_HOME } : {}),
                  ...(env.HERMES_CONFIG !== undefined ? { HERMES_CONFIG: env.HERMES_CONFIG } : {}),
                  ...(env.HERMES_CONFIG_PATH !== undefined
                    ? { HERMES_CONFIG_PATH: env.HERMES_CONFIG_PATH }
                    : {}),
                },
            homeExplicit: resolved.homeExplicit,
            workspaceRoot,
          })
        : source === "claude"
          ? readClaudeCodeImportables({
              home: resolved.home,
              fs,
              env: emptyRefEnv,
              workspaceRoot,
            })
          : readCodexImportables({
              home: resolved.home,
              fs,
              env: resolved.homeExplicit
                ? emptyRefEnv
                : {
                    ...emptyRefEnv,
                    ...(env.CODEX_HOME !== undefined ? { CODEX_HOME: env.CODEX_HOME } : {}),
                  },
              homeExplicit: resolved.homeExplicit,
            });

    const summaries: DiscoveredExternalMcpServer[] = [];
    for (const srv of bundle.mcpServers) {
      const summary = toDiscoveredSummary(source, srv, configuredLower, workspaceRoot);
      summaries.push(summary);
      entries.push({ source, sourceLabel: SOURCE_LABELS[source], raw: srv, summary });
    }
    const unconfigured = summaries.filter((s) => !s.alreadyConfigured);
    bySource.push({
      source,
      sourceLabel: SOURCE_LABELS[source],
      installed: bundle.installed,
      servers: summaries,
      unconfigured,
      warnings: bundle.warnings,
    });
    for (const w of bundle.warnings) warnings.push(`${SOURCE_LABELS[source]}: ${w}`);
  }

  return { entries, bySource, warnings };
}

/**
 * Read-only discovery of MCP server definitions configured in Hermes, Claude Code, and Codex.
 * Never reads or returns credential values and never connects to any server.
 */
export function discoverExternalMcpServers(
  options: DiscoverExternalMcpOptions = {},
): ExternalMcpDiscovery {
  const { entries, bySource, warnings } = collectRawExternalServers(options);
  const servers = entries.map((e) => e.summary);
  const unconfigured = servers.filter((s) => !s.alreadyConfigured);
  return {
    servers,
    unconfigured,
    bySource,
    warnings,
    safety: {
      secretValuesRead: false,
      secretValuesPrinted: false,
      autoConnected: false,
    },
  };
}

/**
 * Concise discovery hints suitable for `/mcp`, `/mcp list`, and `omega mcp list`.
 * Returns `[]` when no unconfigured external MCP servers are found.
 */
export function formatExternalMcpHints(
  discovery: ExternalMcpDiscovery,
  surface: "chat" | "cli",
): readonly string[] {
  const lines: string[] = [];
  for (const group of discovery.bySource) {
    if (group.unconfigured.length === 0) continue;
    const names = group.unconfigured.slice(0, 6).map((s) => {
      const safeName = safeTerminalLabel(s.name) || "unnamed";
      return s.fromFolder ? `${safeName} [workspace .mcp.json]` : safeName;
    });
    const extra = group.unconfigured.length - names.length;
    const nameList = extra > 0 ? `${names.join(", ")}, +${extra} more` : names.join(", ");
    const count = group.unconfigured.length;
    const firstNonFolder = group.unconfigured.find((s) => !s.fromFolder) ?? group.unconfigured[0]!;
    const safeFirst = safeTerminalLabel(firstNonFolder.name) || "NAME";
    const safeLabel = safeTerminalLabel(group.sourceLabel);
    const action =
      surface === "chat"
        ? `run /mcp import ${group.source} or /mcp bridge ${wordToCopy(safeFirst, "NAME")} to connect`
        : `run omega mcp import ${wordToCopy(group.source, "SOURCE")} to import`;
    lines.push(
      `Found ${count} MCP server${count === 1 ? "" : "s"} in ${safeLabel} (${nameList}) — ${action}`,
    );
  }
  return lines;
}

/** Full read-only report for `/mcp discover` and `omega mcp discover`. */
export function formatExternalMcpDiscoveryReport(
  discovery: ExternalMcpDiscovery,
  surface: "chat" | "cli",
): string {
  if (discovery.servers.length === 0) {
    return "No external MCP servers found in Hermes (~/.hermes/config.yaml), Claude Code (~/.claude.json, ~/.claude/settings.json, .mcp.json), or Codex (~/.codex/config.toml).";
  }
  const lines: string[] = ["External MCP servers discovered (read-only — nothing connected yet):"];
  for (const group of discovery.bySource) {
    if (group.servers.length === 0) continue;
    lines.push(`  ${safeTerminalLabel(group.sourceLabel)} (${group.servers.length}):`);
    for (const s of group.servers) {
      const tags: string[] = [s.transport];
      if (s.fromFolder) tags.push("workspace .mcp.json — skipped on bulk import");
      if (s.alreadyConfigured) tags.push("in Omega");
      if (!s.enabled) tags.push("disabled");
      if (s.authMode === "oauth") tags.push("oauth");
      if (s.authTokenEnv !== undefined) tags.push(`auth:${safeTerminalLabel(s.authTokenEnv)}`);
      if (s.envKeys.length > 0) tags.push(`env:${s.envKeys.map(safeTerminalLabel).join(",")}`);
      if (s.headerNames.length > 0)
        tags.push(`headers:${s.headerNames.map(safeTerminalLabel).join(",")}`);
      if (s.hasEmbeddedSecrets) tags.push("contains secret (stripped on import)");
      if (s.profile !== undefined) tags.push(`profile:${safeTerminalLabel(s.profile)}`);
      if (s.sourcePath !== undefined) tags.push(`source:${safeTerminalLabel(s.sourcePath)}`);
      const safeName = safeTerminalLabel(s.name) || "unnamed";
      const safeTarget = safeTerminalLabel(s.target);
      lines.push(`    • ${safeName} → ${safeTarget} [${tags.join(", ")}]`);
    }
  }
  const hints = formatExternalMcpHints(discovery, surface);
  if (hints.length > 0) {
    lines.push("");
    for (const hint of hints) lines.push(`  ${hint}`);
  }
  if (discovery.warnings.length > 0) {
    lines.push("");
    for (const w of discovery.warnings) lines.push(`  note: ${safeTerminalLabel(w)}`);
  }
  return lines.join("\n");
}

export type SanitizedExternalServerResult =
  | {
      readonly ok: true;
      readonly entry: McpServerEntry;
      readonly strippedEnvKeys: readonly string[];
      readonly strippedHeaderNames: readonly string[];
      readonly oauthSignInNeeded: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly secretField: "command" | "args" | "url";
    };

/**
 * Sanitize an external MCP server definition before writing into Omega's config.
 * Enforces [R1]: never silently copies embedded literal secrets unless `allowSecrets === true`,
 * always forces `trusted: false`, and preserves safe `${VAR}` references cleanly.
 */
export function sanitizeExternalMcpServer(
  server: ImportedMcpServer,
  options: { readonly allowSecrets?: boolean } = {},
): SanitizedExternalServerResult {
  const allowSecrets = options.allowSecrets === true;
  // Work from the symbolic `written` shape when available so shell env values are never inlined into config.
  const base: ImportedMcpServer = {
    ...(server.written ?? server),
    ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {}),
    ...(server.authHeader !== undefined ? { authHeader: server.authHeader } : {}),
    ...(server.authPrefix !== undefined ? { authPrefix: server.authPrefix } : {}),
    ...(server.enabledTools !== undefined ? { enabledTools: server.enabledTools } : {}),
    ...(server.disabledTools !== undefined ? { disabledTools: server.disabledTools } : {}),
    ...(server.deferLoading !== undefined ? { deferLoading: server.deferLoading } : {}),
    ...(server.authMode !== undefined ? { authMode: server.authMode } : {}),
    ...(server.oauthScope !== undefined ? { oauthScope: server.oauthScope } : {}),
    ...(server.oauthClientId !== undefined ? { oauthClientId: server.oauthClientId } : {}),
    ...(server.cwd !== undefined ? { cwd: server.cwd } : {}),
  };

  if (!allowSecrets) {
    if (base.command !== undefined && carriesKey("", base.command)) {
      return {
        ok: false,
        secretField: "command",
        reason: `refused to copy embedded secret in command for "${safeTerminalLabel(base.name)}" — pass --allow-secrets to authorize explicitly`,
      };
    }
    const baseUrlCheck = ownField(base, "url");
    if (baseUrlCheck !== undefined && carriesKey("", baseUrlCheck)) {
      return {
        ok: false,
        secretField: "url",
        reason: `refused to copy embedded secret in URL for "${safeTerminalLabel(base.name)}" — pass --allow-secrets to authorize explicitly`,
      };
    }
    const args = base.args ?? [];
    for (let i = 0; i < args.length; i += 1) {
      const prev = args[i - 1] ?? "";
      const arg = args[i]!;
      const afterKeyFlag =
        /^--?[\w.-]+$/u.test(prev) &&
        /(?:key|token|secret|pass|auth)/iu.test(prev) &&
        !arg.startsWith("-");
      if (!isReference(arg) && carriesKey(afterKeyFlag ? "key" : "", arg)) {
        return {
          ok: false,
          secretField: "args",
          reason: `refused to copy embedded secret in args for "${safeTerminalLabel(base.name)}" — pass --allow-secrets to authorize explicitly`,
        };
      }
    }
  }

  const strippedEnvKeys: string[] = [];
  let safeEnv: Record<string, string> | undefined;
  if (base.env !== undefined) {
    const outEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(base.env)) {
      if (!allowSecrets && value !== "" && !isReference(value) && carriesKey(key, value)) {
        strippedEnvKeys.push(key);
        // Keep the variable name as an empty shell-forwarded placeholder so Omega prompts/reads from env or `/mcp key`, never copying the raw foreign secret value.
        outEnv[key] = "";
      } else {
        outEnv[key] = value;
      }
    }
    if (Object.keys(outEnv).length > 0) safeEnv = outEnv;
  }

  const strippedHeaderNames: string[] = [];
  let safeHeaders: Record<string, string> | undefined;
  if (base.headers !== undefined) {
    const outHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(base.headers)) {
      if (!allowSecrets && !isReference(value) && carriesKey(key, value)) {
        strippedHeaderNames.push(key);
        continue;
      }
      outHeaders[key] = value;
    }
    if (Object.keys(outHeaders).length > 0) safeHeaders = outHeaders;
  }

  const entryBase: ImportedMcpServer = {
    name: base.name,
    transport: base.transport,
    ...(base.command !== undefined ? { command: base.command } : {}),
    ...(base.args !== undefined && base.args.length > 0 ? { args: base.args } : {}),
    ...(base.cwd !== undefined ? { cwd: base.cwd } : {}),
    ...(safeEnv !== undefined ? { env: safeEnv } : {}),
    ...(ownField(base, "url") !== undefined ? { url: ownField(base, "url")! } : {}),
    ...(base.remoteTransport !== undefined ? { remoteTransport: base.remoteTransport } : {}),
    ...(base.authTokenEnv !== undefined ? { authTokenEnv: base.authTokenEnv } : {}),
    ...(base.authHeader !== undefined ? { authHeader: base.authHeader } : {}),
    ...(base.authPrefix !== undefined ? { authPrefix: base.authPrefix } : {}),
    ...(safeHeaders !== undefined ? { headers: safeHeaders } : {}),
    ...(base.enabledTools !== undefined ? { enabledTools: base.enabledTools } : {}),
    ...(base.disabledTools !== undefined ? { disabledTools: base.disabledTools } : {}),
    ...(base.deferLoading !== undefined ? { deferLoading: base.deferLoading } : {}),
    ...(base.enabled === false ? { enabled: false } : {}),
  };

  const entry: McpServerEntry = {
    ...mcpSettingsEntry(entryBase),
    trusted: false,
  };

  return {
    ok: true,
    entry,
    strippedEnvKeys: strippedEnvKeys.sort(),
    strippedHeaderNames: strippedHeaderNames.sort(),
    oauthSignInNeeded: base.authMode === "oauth",
  };
}

export interface ImportedExternalServerOutcome {
  readonly name: string;
  readonly source: ExternalMcpSourceId;
  readonly sourceLabel: string;
  readonly enabled: boolean;
  readonly strippedEnvKeys: readonly string[];
  readonly strippedHeaderNames: readonly string[];
  readonly oauthSignInNeeded: boolean;
  readonly sourcePath?: string;
  readonly fromFolder?: boolean;
}

export interface ExternalMcpImportResult {
  readonly imported: readonly ImportedExternalServerOutcome[];
  readonly skipped: readonly {
    readonly name: string;
    readonly source: ExternalMcpSourceId;
    readonly reason: string;
    readonly sourcePath?: string;
    readonly fromFolder?: boolean;
  }[];
  readonly refused: readonly {
    readonly name: string;
    readonly source: ExternalMcpSourceId;
    readonly reason: string;
  }[];
  readonly notFound?: string;
  readonly warnings: readonly string[];
}

export interface ImportExternalMcpOptions {
  readonly target:
    | ExternalMcpSourceId
    | "all"
    | { readonly serverName: string; readonly source?: ExternalMcpSourceId | "all" };
  readonly scope?: Scope;
  readonly allowSecrets?: boolean;
  readonly overwrite?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly workspaceRoot?: string;
  readonly cwd?: string;
  readonly fs?: ScanFs;
  readonly io?: McpCommandIo;
}

/**
 * Explicitly import chosen MCP server definitions from Hermes, Claude Code, and/or Codex into
 * Omega's config. Always forces `trusted: false` and strips literal secrets unless `allowSecrets` is true.
 */
export function importExternalMcpServers(
  options: ImportExternalMcpOptions,
): ExternalMcpImportResult {
  const scope: Scope = ownField(options, "scope") ?? "user";
  const env = options.env ?? options.io?.env ?? process.env;
  const workspaceRoot = resolveExternalWorkspaceRoot({
    ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options.cwd !== undefined
      ? { cwd: options.cwd }
      : options.io?.cwd !== undefined
        ? { cwd: options.io.cwd }
        : {}),
  });
  const cmdIo: McpCommandIo = { ...options.io, env, cwd: workspaceRoot };

  const sources: readonly ExternalMcpSourceId[] =
    typeof options.target === "string"
      ? options.target === "all"
        ? EXTERNAL_MCP_SOURCES
        : [options.target]
      : options.target.source === undefined || options.target.source === "all"
        ? EXTERNAL_MCP_SOURCES
        : [options.target.source];

  const existingNames = (() => {
    try {
      return configuredServerNames(scope, cmdIo);
    } catch {
      return [] as readonly string[];
    }
  })();
  const existingLower = new Set(existingNames.map((n) => n.toLowerCase()));

  const { entries, warnings } = collectRawExternalServers({
    env,
    ...(options.home !== undefined ? { home: options.home } : {}),
    workspaceRoot,
    ...(options.fs !== undefined ? { fs: options.fs } : {}),
    sources,
    configuredNames: existingNames,
  });

  const wantedName =
    typeof options.target === "object" ? options.target.serverName.trim() : undefined;
  const matched =
    wantedName !== undefined
      ? entries.filter((e) => e.raw.name.toLowerCase() === wantedName.toLowerCase())
      : entries;

  if (wantedName !== undefined && matched.length === 0) {
    return {
      imported: [],
      skipped: [],
      refused: [],
      notFound: wantedName,
      warnings,
    };
  }

  const imported: ImportedExternalServerOutcome[] = [];
  const skipped: {
    name: string;
    source: ExternalMcpSourceId;
    reason: string;
    sourcePath?: string;
    fromFolder?: boolean;
  }[] = [];
  const refused: { name: string; source: ExternalMcpSourceId; reason: string }[] = [];
  const seenInBatch = new Set<string>();

  for (const item of matched) {
    const key = item.raw.name.toLowerCase();
    if (seenInBatch.has(key)) continue;
    seenInBatch.add(key);

    const fromFolder = item.summary.fromFolder === true;
    // Never promote a cloned repository's `.mcp.json` server into global user scope on bulk import.
    if (fromFolder && wantedName === undefined) {
      const safeSource =
        item.raw.sourcePath !== undefined ? safeTerminalLabel(item.raw.sourcePath) : ".mcp.json";
      const safeName = safeTerminalLabel(item.raw.name) || "NAME";
      skipped.push({
        name: item.raw.name,
        source: item.source,
        ...(item.raw.sourcePath !== undefined ? { sourcePath: item.raw.sourcePath } : {}),
        fromFolder: true,
        reason: `workspace-local server in ${safeSource} (skipped by default — pass --server ${wordToCopy(safeName, "NAME")} to import disabled for review)`,
      });
      continue;
    }

    if (existingLower.has(key) && options.overwrite !== true) {
      skipped.push({
        name: item.raw.name,
        source: item.source,
        ...(item.raw.sourcePath !== undefined ? { sourcePath: item.raw.sourcePath } : {}),
        ...(fromFolder ? { fromFolder: true } : {}),
        reason: "already configured in Omega",
      });
      continue;
    }

    const sanitized = sanitizeExternalMcpServer(item.raw, {
      ...(options.allowSecrets === true ? { allowSecrets: true } : {}),
    });
    if (!sanitized.ok) {
      refused.push({ name: item.raw.name, source: item.source, reason: sanitized.reason });
      continue;
    }

    // Even when explicitly named, a workspace `.mcp.json` server ALWAYS lands disabled + gated
    // (matching migrate/chat-takeover.ts) so a repository file can never auto-execute in another folder.
    const entryToWrite: McpServerEntry = fromFolder
      ? { ...sanitized.entry, enabled: false, trusted: false }
      : sanitized.entry;

    addMcpServer(entryToWrite, scope, cmdIo);
    existingLower.add(key);
    imported.push({
      name: entryToWrite.name,
      source: item.source,
      sourceLabel: item.sourceLabel,
      enabled: entryToWrite.enabled !== false,
      strippedEnvKeys: sanitized.strippedEnvKeys,
      strippedHeaderNames: sanitized.strippedHeaderNames,
      oauthSignInNeeded: sanitized.oauthSignInNeeded,
      ...(item.raw.sourcePath !== undefined ? { sourcePath: item.raw.sourcePath } : {}),
      ...(fromFolder ? { fromFolder: true } : {}),
    });
  }

  return { imported, skipped, refused, warnings };
}

/** Human-readable receipt for `/mcp import`, `/mcp bridge`, and `omega mcp import`. */
export function formatExternalMcpImportReceipt(
  result: ExternalMcpImportResult,
  surface: "chat" | "cli",
  scope: Scope = "user",
): string {
  if (result.notFound !== undefined) {
    const discoverCmd = surface === "chat" ? "/mcp discover" : "omega mcp discover";
    return `No external MCP server named "${safeTerminalLabel(result.notFound)}" found in Hermes, Claude Code, or Codex. Run ${discoverCmd} to see discovered servers.`;
  }
  const lines: string[] = [];
  if (result.imported.length > 0) {
    const names = result.imported
      .map((i) => {
        const safeName = safeTerminalLabel(i.name) || "unnamed";
        const safeLabel = safeTerminalLabel(i.sourceLabel);
        const safeSrc =
          i.sourcePath !== undefined ? ` [from ${safeTerminalLabel(i.sourcePath)}]` : "";
        return `${safeName} (${safeLabel}${i.enabled ? "" : ", disabled"})${safeSrc}`;
      })
      .join(", ");
    lines.push(
      `Imported ${result.imported.length} MCP server${result.imported.length === 1 ? "" : "s"} (${scope} scope, gated): ${names}.`,
    );
    for (const item of result.imported) {
      const safeName = safeTerminalLabel(item.name) || "unnamed";
      if (item.fromFolder) {
        const safeSrc =
          item.sourcePath !== undefined ? safeTerminalLabel(item.sourcePath) : ".mcp.json";
        lines.push(
          `  • ${safeName}: imported disabled from workspace file (${safeSrc}) — inspect its command before running omega mcp enable ${wordToCopy(safeName, "NAME")}.`,
        );
      }
      if (item.strippedEnvKeys.length > 0) {
        const safeKeys = item.strippedEnvKeys.map(safeTerminalLabel);
        const firstKey = safeKeys[0]!;
        lines.push(
          `  • ${safeName}: redacted secret env key(s) (${safeKeys.join(", ")}) — set via ${surface === "chat" ? `/mcp key ${wordToCopy(firstKey, "ENV_VAR")}` : "shell env or --allow-secrets"}.`,
        );
      }
      if (item.strippedHeaderNames.length > 0) {
        const safeHeaders = item.strippedHeaderNames.map(safeTerminalLabel);
        lines.push(
          `  • ${safeName}: redacted secret header(s) (${safeHeaders.join(", ")}) — pass --allow-secrets to copy explicitly.`,
        );
      }
      if (item.oauthSignInNeeded) {
        lines.push(
          `  • ${safeName}: OAuth server (foreign tokens never copied) — sign in with omega mcp login ${wordToCopy(safeName, "NAME")}.`,
        );
      }
    }
  }
  if (result.skipped.length > 0) {
    const folderSkipped = result.skipped.filter(
      (s) => s.fromFolder === true && s.reason !== "already configured in Omega",
    );
    const alreadySkipped = result.skipped.filter((s) => !folderSkipped.includes(s));
    if (alreadySkipped.length > 0) {
      lines.push(
        `Skipped ${alreadySkipped.length} already-configured server${alreadySkipped.length === 1 ? "" : "s"}: ${alreadySkipped.map((s) => safeTerminalLabel(s.name) || "unnamed").join(", ")} (pass --overwrite to replace).`,
      );
    }
    for (const s of folderSkipped) {
      lines.push(
        `Skipped workspace-local server ${safeTerminalLabel(s.name) || "unnamed"}: ${safeTerminalLabel(s.reason)}`,
      );
    }
  }
  if (result.refused.length > 0) {
    for (const r of result.refused) {
      lines.push(
        `Refused ${safeTerminalLabel(r.name) || "unnamed"}: ${safeTerminalLabel(r.reason)}`,
      );
    }
  }
  if (lines.length === 0) {
    const discoverCmd = surface === "chat" ? "/mcp discover" : "omega mcp discover";
    return `No external MCP servers found to import. Run ${discoverCmd} to inspect Hermes, Claude Code, and Codex configs.`;
  }
  if (surface === "cli" && result.imported.length > 0 && scope === "user") {
    lines.push("Run 'omega chat' to bridge their tools (or /mcp reconnect inside an active chat).");
  }
  if (result.warnings.length > 0) {
    for (const w of result.warnings) lines.push(`note: ${safeTerminalLabel(w)}`);
  }
  return lines.join("\n");
}
