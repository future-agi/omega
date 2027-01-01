import { goOnAfterStop } from "./after-stop.js";
import { existsSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { McpClient } from "@omega/core";
import type { McpProbeTarget } from "./chat/mcp-probe.js";
import { connectHomeDir } from "./connect/store.js";
import { defaultOpenBrowser } from "./open-browser.js";
import { forgetEarlierMcpServer, holdBackMcpServerChanges, recordEarlierMcpServers } from "./chat/mcp-earlier-servers.js";
import { acceptMcpSurface, repinMcpSurfaceAfterApproval } from "./chat/mcp-surface.js";
import { mergePluginMcpServers } from "./chat/plugin-mcp-servers.js";
import { leftOutMcpServers, readChatConfigFileForWrite, UnreadableConfigError } from "./chat/config.js";
import { processAncestry, type ProcessEntry } from "./chat/tool-call-ancestry.js";
import { applyMcpToolToggle, buildMcpToolChecklist, type McpToolSelectionConfig } from "./chat/mcp-tool-selection.js";
import { ownField, regExpExec } from "./own-fields.js";
import { REDACTED_VALUE, shownServer } from "./import/settings-secrets.js";
import {
  McpOAuthError,
  loginMcpServer,
  logoutMcpServer,
  mcpLoginReceiptLine,
  mcpLogoutReceiptLine,
  resolveMcpOAuthProvider,
  type McpLoginResult,
  type McpLogoutResult,
  type McpServerOAuthConfig
} from "./chat/mcp-oauth.js";

/**
 * `omega mcp` — manage the MCP (Model Context Protocol) servers whose tools the chat agent bridges
 * in. Omega already has a working stdio MCP client (core `McpStdioClient` + `importMcpTools`) and the
 * chat command auto-loads every server in the `mcpServers` config array; this command makes that
 * surface DISCOVERABLE and MANAGED (add/list/get/remove) instead of hand-edited JSON — the parity gap
 * vs `claude mcp …`. It reads/writes the exact same config files `loadChatConfig` consumes:
 *   - user scope    → ~/.omega/config.json            (default; machine-wide)
 *   - project scope → <cwd>/.omega/chat.config.json   (--scope project; checked-in per repo)
 * After `omega mcp add …` in USER scope, the next `omega chat` bridges that server's tools
 * automatically, and `omega run` / `omega worker` (run-mcp.ts, when a spec names their tools; `--no-mcp` never) or core's
 * `loadOmegaMcpServers` + `connectOmegaMcpServers` bridge them. PROJECT-scope servers are recorded but never auto-spawned: the chat config loader
 * drops them as a safety floor (chat/config.ts), so every surface here says so for that scope.
 */

export interface McpServerEntry {
  name: string;
  /** stdio transport: the command to spawn (omit for an http server). */
  command?: string;
  args?: readonly string[];
  /** Working directory for a local stdio server; absent means Omega's current directory. */
  cwd?: string;
  pluginId?: string;
  env?: Record<string, string>;
  /** http (remote) transport: the Streamable-HTTP endpoint URL, or the event-stream URL with `transport: "sse"`. */
  url?: string;
  /** http: `"sse"` (the HTTP+SSE transport) or `"auto"` (Streamable HTTP with the SSE fallback); absent means Streamable HTTP. */
  transport?: "http" | "sse" | "auto";
  /** http: env var holding the bearer token (resolved at chat time, never stored). */
  authTokenEnv?: string;
  /** http: extra headers. */
  headers?: Record<string, string>;
  authHeader?: string;
  authPrefix?: string;
  authQueryParam?: string;
  nonSecretHeaders?: readonly string[];
  trusted?: boolean;
  /** W1-08 — when false, chat skips this server at startup (config kept). Toggle: `omega mcp enable|disable <name>`. */
  enabled?: boolean;
  /** W2-07 — per-tool allowlist: when present, only these raw server-reported tool names bridge. */
  enabledTools?: readonly string[];
  /** W2-07 — per-tool blocklist: these raw tool names never bridge (wins over enabledTools). */
  disabledTools?: readonly string[];
  /** Omega MCP v3.1 — keep this server eager when smart loading is enabled. */
  deferLoading?: boolean | readonly string[];
  /** W3-01 — OAuth 2.1 provider details for `omega mcp login <name>` (http servers). Tokens live in the 0600 token store, never here. */
  oauth?: McpServerOAuthConfig;
}

export interface McpCommandIo {
  readonly stdout?: (text: string) => void;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv; readonly platform?: NodeJS.Platform; // seam: the shell the hints are written for
  /** W2-06 test seam — `omega mcp test` probes through this instead of really spawning/connecting. */
  readonly mcpClientFactory?: (server: McpProbeTarget) => McpClient;
  /** W3-01 `omega mcp login` seams (tests drive the OAuth flow offline; prod uses real browser/network). */
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly oauthFetch?: typeof fetch;
  readonly readPaste?: (prompt: string) => Promise<string>; readonly pickOAuthRedirectUri?: () => Promise<string>; // seam: discovery's pinned redirect
  /** Test seam: the processes above this one (chat/tool-call-ancestry.ts). */
  readonly ancestry?: () => readonly ProcessEntry[] | undefined;
  readonly driveOAuthCallback?: (authorizeUrl: string, redirectUri: string) => { code?: string; state?: string };
}

export type Scope = "user" | "project";

/** The settings file is there but is no JSON: writing to it would lose what a person has in it. */
export class McpSettingsUnreadableError extends Error {
  constructor(readonly file: string, readonly reason: string) {
    super(`the Omega settings file is not valid JSON, so nothing was written: ${reason}`);
    this.name = "McpSettingsUnreadableError";
  }
}

export async function mcpCommand(args: readonly string[], io: McpCommandIo = {}): Promise<number> {
  try {
    return noted(await runMcpCommand(args, io), args, io);
  } catch (error) {
    // Printed here, not thrown on: the message names the file.
    if (error instanceof UnreadableConfigError) {
      (io.stdout ?? ((t: string) => process.stdout.write(t)))(`omega mcp: ${error.message}\n`);
      return 1;
    }
    if (!(error instanceof McpSettingsUnreadableError)) throw error;
    (io.stdout ?? ((t: string) => process.stdout.write(t)))(`${error.file} is not valid JSON, so nothing was written: ${error.reason}. Correct that file, then run this again.\n`);
    return 1;
  }
}

async function runMcpCommand(args: readonly string[], io: McpCommandIo): Promise<number> {
  const out = io.stdout ?? ((t: string) => process.stdout.write(t));
  const sub = args[0];
  const rest = sub === "add" || sub === "add-json" ? longAddFlags(args.slice(1)) : args.slice(1);
  const scope: Scope = valueAfter(rest, "--scope") === "project" ? "project" : "user";
  const file = scopeFile(scope, io); const unread = unreadServerRefusal(sub, rest, file); if (unread !== undefined) { out(unread); return 1; }

  if (sub === undefined || sub === "list" || sub === "ls") {
    // W1-09 — fail closed on unknown flags (QA #6 class) instead of silently ignoring them.
    const unknown = unknownFlags(rest, MCP_LIST_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp list", unknown, MCP_LIST_FLAGS, "listed"));
      return 2;
    }
    const diskServers = readServers(file);
    const mergedServers = scope === "user"
      ? mergePluginMcpServers(diskServers, { env: io.env ?? process.env, displayOnly: true }).servers
      : diskServers;
    // W1-09 — `--json` emits the machine receipt the chat surfaces advertise (`omega mcp list --json`).
    // Secret VALUES never print: env/header entries are reduced to their key names, and a key in an
    // argument or an address is hidden.
    if (rest.includes("--json")) {
      out(`${JSON.stringify({
        protocol: "omega-mcp-list/v1",
        scope,
        file,
        total: mergedServers.length,
        servers: mergedServers.map((s) => ({
          name: s.name,
          transport: s.url !== undefined ? s.transport ?? "http" : "stdio",
          ...shownServer({ ...s, args: s.args !== undefined && s.args.length > 0 ? s.args : undefined }),
          ...(s.cwd !== undefined ? { cwd: s.cwd } : {}),
          envKeys: Object.keys(s.env ?? {}).sort(),
          headerNames: Object.keys(s.headers ?? {}).sort(),
          ...(s.authTokenEnv !== undefined ? { authTokenEnv: s.authTokenEnv } : {}),
          ...(s.enabledTools !== undefined ? { enabledTools: s.enabledTools } : {}),
          ...(s.disabledTools !== undefined ? { disabledTools: s.disabledTools } : {}),
          trusted: s.trusted === true,
          enabled: s.enabled !== false,
          ...(s.pluginId !== undefined ? { pluginId: s.pluginId } : {})
        })),
        ...(scope === "user"
          ? await (async () => {
              const { discoverExternalMcpServers } = await import("./chat/mcp-external-bridge.js");
              const ext = discoverExternalMcpServers({
                env: io.env ?? process.env,
                workspaceRoot: io.cwd ?? process.cwd(),
                configuredNames: mergedServers.map((s) => s.name),
              });
              return ext.unconfigured.length > 0 ? { externalDiscovered: ext.unconfigured } : {};
            })()
          : {}),
        safety: { secretValuesPrinted: false, serverAutoStart: false }
      })}\n`);
      return 0;
    }
    if (diskServers.length === 0 && existsSync(file)) {
      try { if (readTextFileSync(file).trim() !== "") readJsonFileSync(file); } catch (error) {
        out(`${file} cannot be read, so its MCP servers are missing here and in chat: ${(error as Error).message}\nFix that place in the file, then run omega mcp list again.\n`);
        return 0;
      }
    }
    if (mergedServers.length === 0) {
      out(`No MCP servers configured (${scope} scope: ${file}).\n` +
          `Add one:  omega mcp add <name> <command> [args…] [--cwd DIR] [--env K=V] [--trusted]\n` +
          `Example:  omega mcp add filesystem npx -y @modelcontextprotocol/server-filesystem ${(io.platform ?? process.platform) === "win32" ? "." : "/tmp"}\n`);
      if (scope === "user") {
        const { discoverExternalMcpServers, formatExternalMcpHints } = await import("./chat/mcp-external-bridge.js");
        const ext = discoverExternalMcpServers({
          env: io.env ?? process.env,
          workspaceRoot: io.cwd ?? process.cwd(),
          configuredNames: [],
        });
        const hints = formatExternalMcpHints(ext, "cli");
        if (hints.length > 0) {
          out(`\n${hints.join("\n")}\n`);
        }
      }
      return 0;
    }
    out(`MCP servers (${scope} scope):\n`);
    for (const s of mergedServers) {
      const shown = shownServer(s);
      const target = shown.url
        ? `${shown.url} (${s.transport ?? "http"})`
        : consentCommandLine(shown.command ?? "?", shown.args ?? []);
      const flags = [
        ...(s.enabled === false ? ["disabled"] : []),
        s.trusted ? "trusted" : "gated",
        ...(s.pluginId !== undefined ? [`plugin:${s.pluginId}`] : []),
        ...(s.env ? [`${Object.keys(s.env).length} env`] : []),
        ...(s.authTokenEnv ? [`auth:${s.authTokenEnv}`] : []),
        ...(s.enabledTools !== undefined ? [`${s.enabledTools.length} allowed`] : []),
        ...(s.disabledTools !== undefined ? [`${s.disabledTools.length} blocked`] : [])
      ].join(", ");
      out(`${outsideLines([`  • ${s.name}  →  ${target}${s.cwd ? ` (cwd: ${s.cwd})` : ""}   [${flags}]`])}\n`);
    }
    out(scope === "project"
      ? `\nnote: project-scope servers never auto-load (safety floor) — copy to user scope to run them. ` +
        `Manage with: omega mcp get|enable|disable <name> --scope project.\n`
      : `\nThese load automatically on the next 'omega chat' (disabled servers are skipped, config kept). ` +
        `Manage with: omega mcp get|enable|disable <name>.\n`);
    if (scope === "user") {
      const { discoverExternalMcpServers, formatExternalMcpHints } = await import("./chat/mcp-external-bridge.js");
      const ext = discoverExternalMcpServers({
        env: io.env ?? process.env,
        workspaceRoot: io.cwd ?? process.cwd(),
        configuredNames: mergedServers.map((s) => s.name),
      });
      const hints = formatExternalMcpHints(ext, "cli");
      if (hints.length > 0) {
        out(`\n${hints.join("\n")}\n`);
      }
    }
    for (const note of mcpStoreNotes(io.env)) out(`\nnote: ${note}\n`); return 0;
  }

  if (sub === "add") {
    // Everything after a literal `--` is positional passthrough (server command args), never flags.
    const { pre, post } = splitPassthrough(rest);
    // QA #6: an unknown `--flag` used to be silently dropped while its VALUE stayed positional, so
    // `omega mcp add demo echo hello --workspace /tmp/x` registered `echo hello /tmp/x` with a
    // success receipt. Fail closed instead: name the flag and list what this command supports.
    const unknown = unknownFlags(pre, MCP_ADD_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp add", unknown, MCP_ADD_FLAGS) +
          `Server-command arguments that start with '--' go after a literal '--':\n` +
          `  omega mcp add <name> ${(io.platform ?? process.platform) === "win32" ? `"--"` : "--"} <command> --port 8080${(io.platform ?? process.platform) === "win32" ? "   (keep the quotes: PowerShell drops a bare --)" : ""}\n`);
      return 2;
    }
    // `--scope` after `--` is passthrough, so resolve add's target file from the pre-`--` flags only.
    const addScope: Scope = valueAfter(pre, "--scope") === "project" ? "project" : "user";
    const addFile = scopeFile(addScope, io);
    const positional = [...positionals(pre), ...post];
    const name = positional[0];
    const transport = valueAfter(pre, "--transport");
    const cwd = valueAfter(pre, "--cwd");
    const positionalUrl = (pre.includes("--transport") || positional.length === 2) && typeof positional[1] === "string" && /^https?:\/\//i.test(positional[1]) ? positional[1] : undefined;
    const url = valueAfter(pre, "--url") ?? positionalUrl; const localTransport = transport === "stdio" && !url; // "stdio" is a local command, the default
    if (!name) {
      out(`usage:\n  omega mcp add <name> <command> [args…] [--cwd DIR] [--env K=V]… [--trusted] [-- <args…>]   (stdio/local)\n  omega mcp add <name> --url <https://…> [--transport http|sse|auto] [--auth-token-env ENV] [--header K=V]…  (remote/http)\n`);
      return 2;
    }
    if (pre.includes("--transport") && !localTransport && (!url || (transport !== "http" && transport !== "sse" && transport !== "auto"))) {
      out(`Nothing was added: --transport takes http, sse or auto, and needs --url.\n` +
          `  omega mcp add <name> --url <https://…/sse> --transport sse   (a server that speaks the HTTP+SSE transport)\n` +
          `  omega mcp add <name> --url <https://…/mcp> --transport auto  (try Streamable HTTP, fall back to SSE)\n`);
      return 2;
    }
    if (url) {
      if (!isWebAddress(url)) { out(webAddressError("added", url)); return 2; }
      if (cwd !== undefined) {
        out("Nothing was added: --cwd applies to local stdio servers, not --url servers.\n");
        return 2;
      }
      // Remote (Streamable HTTP) server.
      const headers = collectKeyVals(pre, "--header");
      const authTokenEnv = valueAfter(pre, "--auth-token-env");
      // W3-01 — optional OAuth 2.1 provider details so `omega mcp login <name>` can authorize this server.
      const oauth = collectOAuthConfig(pre);
      const entry: McpServerEntry = {
        name,
        url,
        // Streamable HTTP is the default, so only the other transports are written.
        ...remoteTransport(url, transport),
        ...(authTokenEnv ? { authTokenEnv } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(oauth !== undefined ? { oauth } : {}),
        ...(pre.includes("--trusted") ? { trusted: true } : {})
      };
      const earlier = savedServer(addFile, name), written = upsert(addFile, entry, io);
      repinAdded(name, addScope, io);
      const oauthTail = written.oauth !== undefined ? ` OAuth configured — run 'omega mcp login ${wordToCopy(name, "NAME")}' to authorize.` : "";
      out(`Added remote MCP server '${safeMcpLabel(name)}' → ${safeMcpLabel(url)} (${written.transport ?? "http"}, ${addScope} scope, ${written.trusted ? "trusted" : "gated"}).${trustedServerNote(written.trusted)}${oauthTail}${addScopeTail(addScope)}${replacedNote(name, replacedServer(earlier, written))}${unreadHeadersNote(pre)}${signInTail(written)}`); writeShortMcpCredentialWarnings("omega mcp add", written, io.env ?? process.env, false);
      return 0;
    }
    const command = positional[1];
    const commandArgs = positional.slice(2);
    if (!command) {
      out(`usage: omega mcp add <name> <command> [args…] [--cwd DIR] [--env KEY=VALUE]… [--trusted] [-- <args…>]  (or --url <…> for a remote server)\n`);
      return 2;
    }
    const address = localTransport || positionals(pre).length < 2 ? undefined : addressWithoutScheme(command, serverFolder(cwd, io)); const env = collectKeyVals(pre, "--env");
    const entry: McpServerEntry = {
      name,
      command,
      ...(commandArgs.length ? { args: commandArgs } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(pre.includes("--trusted") ? { trusted: true } : {})
    };
    const earlier = savedServer(addFile, name), written = upsert(addFile, entry, io);
    repinAdded(name, addScope, io);
    out(`Added MCP server '${safeMcpLabel(name)}' (${addScope} scope, ${written.trusted ? "trusted" : "gated"}).${trustedServerNote(written.trusted)}${addScopeTail(addScope)}${replacedNote(name, replacedServer(earlier, written))}`); if (address !== undefined) (io.stderr ?? ((text: string) => process.stderr.write(text)))(addressNote(name, command, address, pre, commandArgs.length > 0)); writeShortMcpCredentialWarnings("omega mcp add", written, io.env ?? process.env, false);
    return 0;
  }

  if (sub === "connect") {
    const unknown = unknownFlags(rest, MCP_CONNECT_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp connect", unknown, MCP_CONNECT_FLAGS, "connected"));
      return 2;
    }
    const connectScope: Scope = valueAfter(rest, "--scope") === "project" ? "project" : "user";
    const connectFile = scopeFile(connectScope, io);
    const json = rest.includes("--json");
    const pos = positionals(rest);
    const urlFlag = valueAfter(rest, "--url");
    const url = urlFlag ?? pos.find((a) => /^https?:\/\//i.test(a)); if (url && !isWebAddress(url)) { out(webAddressError("connected", url)); return 2; }
    if (!url) {
      out(`usage: omega mcp connect --url <https://…/mcp> [--name <name>] [--auth bearer|oauth] [--auth-token-env ENV] [--transport http|sse|auto] [--scope user|project] [--json]\n`);
      return 2;
    }
    const name = valueAfter(rest, "--name") ?? pos.find((a) => !/^https?:\/\//i.test(a)) ?? "future-agi-mcp";
    const authMode = valueAfter(rest, "--auth")?.toLowerCase();
    if (authMode !== undefined && authMode !== "bearer" && authMode !== "oauth") {
      out(`Nothing was connected: --auth takes bearer or oauth (got '${maskEchoedField(authMode)}').\n`);
      return 2;
    }
    const transport = valueAfter(rest, "--transport");
    if (rest.includes("--transport") && transport !== "http" && transport !== "sse" && transport !== "auto") {
      out(`Nothing was connected: --transport takes http, sse or auto.\n`);
      return 2;
    }
    const headers = collectKeyVals(rest, "--header");
    const authTokenEnv = valueAfter(rest, "--auth-token-env") ?? (authMode === "bearer" ? "AGENTCC_API_KEY" : undefined);
    const oauth = collectOAuthConfig(rest);
    const entry: McpServerEntry = {
      name,
      url,
      ...remoteTransport(url, transport),
      ...(authTokenEnv ? { authTokenEnv } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(oauth !== undefined ? { oauth } : {}),
      ...(rest.includes("--trusted") ? { trusted: true } : {})
    };
    const earlier = savedServer(connectFile, name), replaced = replacedServer(earlier, upsert(connectFile, entry, io));
    repinAdded(entry.name, connectScope, io);
    if (json) {
      out(`${JSON.stringify({ protocol: "omega-mcp-connect/v1", scope: connectScope, server: redactServerSecrets(entry), ...(replaced !== undefined ? { replaced } : {}) })}\n`);
    } else {
      const oauthTail = oauth !== undefined ? ` OAuth configured — run 'omega mcp login ${wordToCopy(name, "NAME")}' to authorize.` : "";
      out(`Connected remote MCP server '${safeMcpLabel(name)}' → ${safeMcpLabel(url)} (${entry.transport ?? "http"}, ${connectScope} scope, ${entry.trusted ? "trusted" : "gated"}).${trustedServerNote(entry.trusted)}${oauthTail}${addScopeTail(connectScope)}${replacedNote(name, replaced)}${unreadHeadersNote(rest)}`);
      writeShortMcpCredentialWarnings("omega mcp connect", entry, io.env ?? process.env, false);
    }
    return 0;
  }

  if (sub === "add-json") {
    const explicitName = positionals(rest).find((a) => !a.trim().startsWith("{"));
    const jsonStart = rest.findIndex((a) => a.trim().startsWith("{"));
    if (jsonStart === -1) {
      out(`usage: omega mcp add-json <name> '{"command":"npx","args":["-y","pkg"],"env":{},"trusted":false}'\n`);
      return 2;
    }
    const tail = rest.slice(jsonStart);
    const flagAt = tail.findIndex((t) => t.startsWith("--"));
    // QA #6 (same class as `add`): a typo'd flag outside the JSON blob must fail closed, not be
    // silently dropped while its value corrupts the parsed name/blob boundary.
    const outsideJson = [...rest.slice(0, jsonStart), ...(flagAt === -1 ? [] : tail.slice(flagAt))];
    const unknown = unknownFlags(outsideJson, MCP_ADD_JSON_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp add-json", unknown, MCP_ADD_JSON_FLAGS));
      return 2;
    }
    const jsonStr = (flagAt === -1 ? tail : tail.slice(0, flagAt)).join(" ");
    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsonText(jsonStr) as Record<string, unknown>;
    } catch (error) {
      out(`Invalid JSON: ${maskCaughtErrorText(error, (error as Error).message)}\n`);
      return 2;
    }
    const selected = selectMcpJsonConfig(parsed, explicitName);
    if (selected === undefined) {
      out(`add-json requires a server name and a config with a "command" string, or a "url" that starts with https://.\n`);
      return 2;
    }
    const entry = normalizeMcpJsonEntry(selected.name, selected.config);
    const url = entry !== undefined && Object.hasOwn(entry, "url") ? entry.url : undefined;
    if (entry === undefined || (entry.command === undefined && !isWebAddress(url))) {
      out(`add-json requires a "command" string, or a "url" that starts with https://.\n`);
      return 2;
    }
    const earlier = savedServer(file, entry.name), written = upsert(file, entry, io);
    repinAdded(entry.name, scope, io);
    out(`Added MCP server '${entry.name}' from JSON (${scope} scope).${trustedServerNote(entry.trusted)}${scope === "project" ? addScopeTail(scope) : "\n"}${replacedNote(entry.name, replacedServer(earlier, written))}${url !== undefined ? signInTail(entry) : ""}`); writeShortMcpCredentialWarnings("omega mcp add-json", entry, io.env ?? process.env, false);
    return 0;
  }

  if (sub === "edit" || sub === "update") {
    const unknown = unknownFlags(rest, MCP_EDIT_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError(`omega mcp ${maskEchoedSpan(sub)}`, unknown, MCP_EDIT_FLAGS, "changed"));
      return 2;
    }
    const name = positionals(rest)[0];
    const sets = valuesFor(rest, "--set");
    if (!name || sets.length === 0) {
      out(`usage: omega mcp ${maskEchoedSpan(sub)} <name> --set key=value [--set key=value …] [--scope user|project] [--json]\n`);
      return 2;
    }
    const servers = readServers(file);
    const named = mcpServerNamed(servers, name);
    if (named === undefined) {
      out(`No MCP server '${maskEchoedField(name)}' in ${maskEchoedSpan(scope)} scope.\n`);
      return 1;
    }
    const updated = applyMcpEdits(named, sets);
    if (updated === undefined) {
      out(`Nothing was changed: each --set must use a supported MCP field and a valid value.\n`);
      return 2;
    }
    servers[servers.indexOf(named)] = updated;
    writeServers(file, servers, io);
    if (rest.includes("--json")) {
      out(`${JSON.stringify({ protocol: "omega-mcp-edit/v1", scope, name: updated.name, changed: sets.map((set) => set.slice(0, set.indexOf("="))), server: redactServerSecrets(updated) })}\n`);
    } else {
      out(`Updated MCP server '${updated.name}' (${scope} scope): ${sets.map((set) => set.slice(0, set.indexOf("="))).join(", ")}.\n`);
    }
    return 0;
  }

  if (sub === "get") {
    // W1-09 — fail closed on unknown flags; `--json` emits the receipt other surfaces advertise.
    const unknown = unknownFlags(rest, MCP_GET_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp get", unknown, MCP_GET_FLAGS, "shown"));
      return 2;
    }
    const json = rest.includes("--json");
    const name = positionals(rest)[0];
    const diskEntry = readServers(file).find((s) => s.name === name);
    const pluginEntry = diskEntry === undefined && scope === "user"
      ? mergePluginMcpServers(readServers(file), { env: io.env ?? process.env, displayOnly: true }).plugins.servers.find((s) => s.name === name)
      : undefined;
    const entry: McpServerEntry | undefined = diskEntry ?? (pluginEntry === undefined ? undefined : {
      name: pluginEntry.name,
      ...(pluginEntry.command !== undefined ? { command: pluginEntry.command } : {}),
      ...(pluginEntry.args !== undefined ? { args: [...pluginEntry.args] } : {}),
      ...(pluginEntry.cwd !== undefined ? { cwd: pluginEntry.cwd } : {}),
      ...(pluginEntry.env !== undefined ? { env: { ...pluginEntry.env } } : {}),
      ...(Object.hasOwn(pluginEntry, "url") && pluginEntry.url !== undefined ? { url: pluginEntry.url } : {}),
      ...(pluginEntry.transport !== undefined && pluginEntry.transport !== "stdio" ? { transport: pluginEntry.transport } : {}),
      ...(pluginEntry.authTokenEnv !== undefined ? { authTokenEnv: pluginEntry.authTokenEnv } : {}),
      ...(pluginEntry.headers !== undefined ? { headers: { ...pluginEntry.headers } } : {}),
      ...(pluginEntry.trusted !== undefined ? { trusted: pluginEntry.trusted } : {}),
      ...(pluginEntry.enabled !== undefined ? { enabled: pluginEntry.enabled } : {}),
      ...(pluginEntry.enabledTools !== undefined ? { enabledTools: [...pluginEntry.enabledTools] } : {}),
      ...(pluginEntry.pluginId !== undefined ? { pluginId: pluginEntry.pluginId } : {})
    });
    if (!entry) {
      if (json) {
        out(`${JSON.stringify({ protocol: "omega-mcp-get/v1", scope, name: maskEchoedField(name ?? null), found: false })}\n`);
      } else {
        out(`No MCP server '${maskEchoedField(name)}' in ${maskEchoedSpan(scope)} scope.\n`);
      }
      return 1;
    }
    // Secret VALUES never print (same rule as `list`/`test`): env and header values are masked, their
    // names stay visible. The config file itself is unchanged.
    const shown = redactServerSecrets(entry);
    if (json) {
      out(`${JSON.stringify({ protocol: "omega-mcp-get/v1", scope, found: true, server: shown, safety: { secretValuesPrinted: false } })}\n`);
      return 0;
    }
    out(JSON.stringify(shown, null, 2) + "\n");
    return 0;
  }

  // W1-08 — non-destructive toggle: `enabled:false` keeps the whole entry (command/args/env/auth) and
  // the chat bridge skips it at startup. The inverse of the old, destructive "remove to disable" advice.
  if (sub === "enable" || sub === "disable") {
    // W1-09 — unknown flags fail closed here too (the toggle writes config; a typo'd flag must not slip by).
    const unknown = unknownFlags(rest, MCP_TOGGLE_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError(`omega mcp ${maskEchoedSpan(sub)}`, unknown, MCP_TOGGLE_FLAGS, "changed"));
      return 2;
    }
    const name = positionals(rest)[0];
    if (!name) {
      out(`usage: omega mcp ${maskEchoedSpan(sub)} <name> [--scope user|project]\n`);
      return 2;
    }
    const result = setMcpServerEnabled(name, sub === "enable", scope, io);
    if (!result.found) {
      const pluginServer = scope === "user"
        ? mergePluginMcpServers(readServers(file), { env: io.env ?? process.env, displayOnly: true }).plugins.servers.find(
            (s) => s.name.toLowerCase() === name.toLowerCase() && s.pluginId !== undefined
          )
        : undefined;
      if (pluginServer !== undefined) {
        out(`MCP server '${safeMcpLabel(pluginServer.name)}' is managed by plugin ${safeMcpLabel(pluginServer.pluginId)} — run: omega plugins ${maskEchoedSpan(sub)} ${safeMcpLabel(pluginServer.pluginId)}\n`);
        return 1;
      }
      out(`No MCP server '${maskEchoedField(name)}' in ${maskEchoedSpan(scope)} scope.\n`);
      return 1;
    }
    if (sub === "disable") {
      out(`Disabled '${safeMcpLabel(result.name)}' (config kept). Chat skips it until you enable.\n` +
          `Re-enable: omega mcp enable ${wordToCopy(result.name, "NAME")}\n`);
    } else if (scope === "project") {
      out(`Enabled '${safeMcpLabel(result.name)}' (project scope).${addScopeTail(scope)}`);
    } else {
      out(`Enabled '${safeMcpLabel(result.name)}'. Tools load on the next 'omega chat' — or /mcp enable ${safeMcpLabel(result.name)} inside the chat TUI loads them now.\n`);
    }
    return 0;
  }

  // Inspect and update one server's per-tool selection. The probe is read-only; only
  // the selection arrays are written, so command/env/auth settings remain untouched.
  if (sub === "tools") {
    const unknown = unknownFlags(rest, MCP_TOOLS_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp tools", unknown, MCP_TOOLS_FLAGS, "changed"));
      return 2;
    }
    const json = rest.includes("--json");
    const name = positionals(rest)[0];
    if (!name) {
      out(`usage: omega mcp tools <server> [--enable a,b] [--disable c] [--scope user|project] [--json]\n`);
      return 2;
    }
    const entry = mcpServerNamed(readServers(file), name);
    if (entry === undefined) {
      if (json) {
        out(`${JSON.stringify({ protocol: "omega-mcp-tools/v1", scope, name: maskEchoedField(name), found: false })}\n`);
      } else {
        out(`No MCP server '${maskEchoedField(name)}' in ${maskEchoedSpan(scope)} scope.\n`);
      }
      return 1;
    }
    const enabledValues = valuesFor(rest, "--enable");
    const disabledValues = valuesFor(rest, "--disable");
    if ((rest.includes("--enable") && enabledValues.length === 0) || (rest.includes("--disable") && disabledValues.length === 0)) {
      out(`usage: omega mcp tools <server> [--enable a,b] [--disable c] [--scope user|project] [--json]\n`);
      return 2;
    }
    const splitNames = (values: readonly string[]): string[] => values.flatMap((value) => value.split(",").map((tool) => tool.trim()).filter(Boolean));
    const enabledNames = splitNames(enabledValues);
    const disabledNames = splitNames(disabledValues);
    const current: McpToolSelectionConfig = {
      ...(entry.enabledTools !== undefined ? { enabledTools: [...entry.enabledTools] } : {}),
      ...(entry.disabledTools !== undefined ? { disabledTools: [...entry.disabledTools] } : {})
    };
    let selection = current;
    for (const tool of enabledNames) selection = applyMcpToolToggle(selection, tool, true).selection;
    for (const tool of disabledNames) selection = applyMcpToolToggle(selection, tool, false).selection;
    const changed = JSON.stringify(selection) !== JSON.stringify(current);
    if (changed) setMcpServerToolSelection(entry.name, selection, scope, io);

    const { probeMcpServer } = await import("./chat/mcp-probe.js");
    const probe = await probeMcpServer(entry, {
      env: io.env ?? process.env,
      ...(io.mcpClientFactory !== undefined ? { mcpClientFactory: io.mcpClientFactory } : {}),
      surface: "line"
    });
    const tools = buildMcpToolChecklist(probe.connected ? probe.toolNames : [], selection).map((item) => ({
      name: item.tool,
      grade: item.grade,
      enabled: item.checked
    }));
    const status = probe.connected ? (changed ? "updated" : "listed") : "unavailable";
    if (json) {
      out(`${JSON.stringify({
        protocol: "omega-mcp-tools/v1",
        scope,
        server: entry.name,
        status,
        connected: probe.connected,
        selection,
        tools,
        ...(probe.connected ? {} : { error: probe.headline })
      })}\n`);
    } else {
      out(`MCP tools "${safeMcpLabel(entry.name)}" (${scope} scope)${changed ? " — selection saved" : ""}:\n`);
      if (tools.length === 0) {
        out(`  ${probe.connected ? "No tools reported." : `Unavailable: ${safeMcpLabel(probe.headline)}`}\n`);
      } else {
        for (const tool of tools) out(`  ${tool.enabled ? "✓" : "○"} ${safeMcpLabel(tool.name)} [${tool.grade}]\n`);
      }
      out(`Use --enable a,b or --disable c to change selection.\n`);
    }
    return probe.connected ? 0 : 1;
  }

  // W2-06 — `omega mcp test <name>`: live probe of ONE configured server (connect → list tools →
  // latency), reusing the same prober `/mcp add` runs before it writes config. Reads config only;
  // writes nothing. Exit 0 = connected, 1 = not connected / unknown server, 2 = bad invocation.
  if (sub === "test") {
    const unknown = unknownFlags(rest, MCP_TEST_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp test", unknown, MCP_TEST_FLAGS, "probed"));
      return 2;
    }
    const json = rest.includes("--json");
    const name = positionals(rest)[0];
    if (!name) {
      out(`usage: omega mcp test <name> [--scope user|project] [--json]\n`);
      return 2;
    }
    const entry = mcpServerNamed(readServers(file), name);
    if (!entry) {
      if (json) {
        out(`${JSON.stringify({ protocol: "omega-mcp-test/v1", scope, name: maskEchoedField(name), found: false })}\n`);
      } else {
        out(`No MCP server '${maskEchoedField(name)}' in ${maskEchoedSpan(scope)} scope.\n`);
      }
      return 1;
    }
    // Lazy import keeps this module cycle-free at load time (probe → failure-hints → connectors → here).
    const { probeMcpServer, formatMcpTestReport, mcpTestJsonReceipt } = await import("./chat/mcp-probe.js");
    const probeEnv = io.env ?? process.env; if (!json && Object.hasOwn(entry, "command") && entry.command !== undefined && io.stdout === undefined && process.stderr.isTTY) process.stderr.write("Starting the server. The first start downloads it, which can take a minute.\n");
    const result = await probeMcpServer(entry, {
      env: probeEnv,
      ...(io.mcpClientFactory !== undefined ? { mcpClientFactory: io.mcpClientFactory } : {}),
      surface: "line"
    });
    if (json) {
      out(`${JSON.stringify(mcpTestJsonReceipt(scope, entry, result, probeEnv))}\n`); writeShortMcpCredentialWarnings("omega mcp test", entry, probeEnv, true);
    } else {
      out(wrapOutside(formatMcpTestReport(entry, result, scope, probeEnv), terminalColumns())); writeShortMcpCredentialWarnings("omega mcp test", entry, probeEnv, false);
    }
    return result.connected ? 0 : 1;
  }

  // W3-01 — `omega mcp login <name>`: run the server's OAuth 2.1 flow (PKCE loopback, or `--paste` for
  // headless), store the token 0600, and write a `grant` receipt. Restart-surviving: the bridge reads
  // the stored token as the bearer on the next chat. `omega mcp logout <name>` revokes it (+ receipt).
  if (sub === "login" || sub === "logout") {
    const loginFlags = sub === "login" ? MCP_LOGIN_FLAGS : MCP_LOGOUT_FLAGS;
    const unknown = unknownFlags(rest, loginFlags);
    if (unknown.length > 0) {
      out(unknownFlagError(`omega mcp ${maskEchoedSpan(sub)}`, unknown, loginFlags, sub === "login" ? "authorized" : "revoked"));
      return 2;
    }
    const env = io.env ?? process.env;
    const json = rest.includes("--json");
    const loginUrl = sub === "login" ? valueAfter(rest, "--url") : undefined;
    const explicitName = sub === "login" ? valueAfter(rest, "--name") : undefined;
    const name = explicitName ?? positionals(rest)[0] ?? (loginUrl !== undefined ? "future-agi-mcp" : undefined);
    if (!name) {
      out(`usage: omega mcp ${maskEchoedSpan(sub)} <name> [--scope user|project]${maskEchoedSpan(sub === "login" ? " [--url <https://…>] [--paste] [--json]" : " [--json]")}\n`);
      return 2;
    }
    let entry = mcpServerNamed(readServers(file), name)
      ?? (loginUrl !== undefined ? readServers(file).find((s) => ownField(s, "url") === loginUrl) : undefined);
    if (!entry && sub === "login" && loginUrl !== undefined) {
      const oauth = collectOAuthConfig(rest);
      entry = { name, url: loginUrl, ...(oauth !== undefined ? { oauth } : {}) };
      upsert(file, entry, io);
    } else if (entry && sub === "login" && loginUrl !== undefined) {
      const oauth = collectOAuthConfig(rest);
      if (oauth !== undefined) {
        entry = { ...entry, url: loginUrl, oauth };
        upsert(file, entry, io);
      }
    }
    if (!entry) {
      out(`No MCP server '${maskEchoedField(name)}' in ${maskEchoedSpan(scope)} scope.\n`);
      return 1;
    }
    if (sub === "logout") { const [refused] = mcpStoreNotes(env, false); if (refused !== undefined) { out(`${refused}\n`); return 1; }
      const result: McpLogoutResult = logoutMcpServer(entry.name, env);
      out(json ? `${JSON.stringify({ protocol: "omega-mcp-logout/v1", ...result, receipt: result.receipt?.entryId ?? null })}\n` : `${mcpLogoutReceiptLine(result)}\n`);
      return 0;
    }
    const resolved = await resolveOrDiscoverMcpOAuth(entry, file, scope, io, out); // URL-only servers discover OAuth
    if (!resolved.ok) {
      out(`${maskEchoedSpan(resolved.reason)}\n`);
      return 2;
    }
    // `--oauth-scope` without `--url` adds scopes to this sign-in (a server that asked for more), on top of the
    // configured ones and those the stored token already holds; the saved config is left as it is.
    const extraScopes = sub === "login" && loginUrl === undefined ? valuesFor(rest, "--oauth-scope") : [];
    const provider = extraScopes.length === 0
      ? resolved.provider
      : { ...resolved.provider, scopes: [...new Set([...(getMcpToken(entry.name, env)?.scopes ?? []), ...resolved.provider.scopes, ...extraScopes])] };
    try {
      assertMcpTokensCanBeSaved(env); const result: McpLoginResult = await loginMcpServer({
        server: entry.name,
        provider,
        env,
        paste: rest.includes("--paste"),
        openBrowser: io.openBrowser ?? defaultOpenBrowser,
        ...(io.oauthFetch !== undefined ? { fetch: io.oauthFetch } : {}),
        readPaste: io.readPaste ?? defaultReadPaste,
        ...(io.driveOAuthCallback !== undefined ? { driveCallback: io.driveOAuthCallback } : {}),
        beforeSave: () => nameLoginClient(file, entry, resolved.oauth, io),
        log: (line) => out(`${line}\n`)
      });
      out(json ? `${JSON.stringify({ protocol: "omega-mcp-login/v1", server: result.server, scopes: result.scopes, receipt: result.receipt.entryId })}\n` : `${mcpLoginReceiptLine(result)}\n`);
      return 0;
    } catch (error) {
      out(`Login failed for '${maskEchoedSpan(entry.name)}': ${maskCaughtErrorText(error, error instanceof McpOAuthError ? error.message : error instanceof Error ? error.message : String(error))}\n${busyRedirectHint(error, entry)}`);
      return 1;
    }
  }

  // A server that changed a tool since it was first used has that tool held back until the user accepts the change.
  if (sub === "trust") {
    const unknown = unknownFlags(rest, MCP_TRUST_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp trust", unknown, MCP_TRUST_FLAGS, "accepted"));
      return 2;
    }
    const target = rest.includes("--reset") ? "--reset" : positionals(rest)[0];
    if (target === undefined || positionals(rest).length > (target === "--reset" ? 0 : 1)) {
      out("usage: omega mcp trust <name>|--reset [--json]\n");
      return 2;
    }
    const result = acceptMcpSurface(target, io.env ?? process.env, io.ancestry ?? processAncestry);
    out(rest.includes("--json")
      ? `${JSON.stringify({ protocol: "omega-mcp-trust/v1", ...(target === "--reset" ? { reset: true } : { name: maskEchoedField(target) }), ...result, note: maskForDisplay(result.note) })}\n`
      : `omega mcp trust: ${maskForDisplay(result.note)}\n`);
    return result.ok ? 0 : 1;
  }
  if (sub === "remove" || sub === "rm") {
    // W1-09 — fail closed on unknown flags; `--json` emits the removal receipt.
    const unknown = unknownFlags(rest, MCP_REMOVE_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp remove", unknown, MCP_REMOVE_FLAGS, "removed"));
      return 2;
    }
    const json = rest.includes("--json");
    const name = positionals(rest)[0];
    const before = readServers(file);
    const after = before.filter((s) => s.name !== name);
    if (after.length === before.length) {
      const pluginServer = scope === "user" && name !== undefined
        ? mergePluginMcpServers(before, { env: io.env ?? process.env, displayOnly: true }).plugins.servers.find(
            (s) => s.name.toLowerCase() === name.toLowerCase() && s.pluginId !== undefined
          )
        : undefined;
      if (pluginServer !== undefined) {
        if (json) {
          out(`${JSON.stringify({
            protocol: "omega-mcp-remove/v1",
            scope,
            name: pluginServer.name,
            removed: false,
            pluginId: pluginServer.pluginId,
            note: `managed by plugin ${pluginServer.pluginId} — run: omega plugins remove ${pluginServer.pluginId}`
          })}\n`);
        } else {
          out(`MCP server '${safeMcpLabel(pluginServer.name)}' is managed by plugin ${safeMcpLabel(pluginServer.pluginId)} — run: omega plugins remove ${safeMcpLabel(pluginServer.pluginId)}\n`);
        }
        return 1;
      }
      if (json) {
        out(`${JSON.stringify({ protocol: "omega-mcp-remove/v1", scope, name: maskEchoedField(name ?? null), removed: false })}\n`);
      } else {
        out(`No MCP server '${maskEchoedField(name)}' in ${maskEchoedSpan(scope)} scope.\n`);
      }
      return 1;
    }
    writeServers(file, after, io);
    if (scope === "user" && name !== undefined) forgetEarlierMcpServer(name, io.env ?? process.env);
    if (json) {
      out(`${JSON.stringify({ protocol: "omega-mcp-remove/v1", scope, file, name, removed: true, remaining: after.length })}\n`);
      return 0;
    }
    out(`Removed MCP server '${safeMcpLabel(name)}' (${scope} scope).\n`);
    return 0;
  }

  if (sub === "discover") {
    const unknown = unknownFlags(rest, MCP_DISCOVER_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp discover", unknown, MCP_DISCOVER_FLAGS, "discovered"));
      return 2;
    }
    const json = rest.includes("--json");
    const rawSource = valueAfter(rest, "--source") ?? positionals(rest)[0];
    const {
      discoverExternalMcpServers,
      formatExternalMcpDiscoveryReport,
      parseExternalMcpSource,
    } = await import("./chat/mcp-external-bridge.js");
    const parsedSource = parseExternalMcpSource(rawSource);
    if (parsedSource === undefined) {
      out(`Nothing was discovered: unknown MCP origin "${maskEchoedField(rawSource ?? "")}" (use hermes, claude, codex, or all).\n`);
      return 2;
    }
    const discovery = discoverExternalMcpServers({
      env: io.env ?? process.env,
      workspaceRoot: io.cwd ?? process.cwd(),
      ...(parsedSource !== "all" ? { sources: [parsedSource] } : {}),
    });
    if (json) {
      out(`${JSON.stringify({ protocol: "omega-mcp-discover/v1", source: parsedSource, ...discovery })}\n`);
    } else {
      out(`${formatExternalMcpDiscoveryReport(discovery, "cli")}\n`);
    }
    return 0;
  }

  if (sub === "import") {
    const unknown = unknownFlags(rest, MCP_IMPORT_FLAGS);
    if (unknown.length > 0) {
      out(unknownFlagError("omega mcp import", unknown, MCP_IMPORT_FLAGS, "imported"));
      return 2;
    }
    const json = rest.includes("--json");
    const allowSecrets = rest.includes("--allow-secrets");
    const overwrite = rest.includes("--overwrite");
    const serverName = valueAfter(rest, "--server");
    const pos = positionals(rest);
    const {
      formatExternalMcpImportReceipt,
      importExternalMcpServers,
      parseExternalMcpSource,
    } = await import("./chat/mcp-external-bridge.js");
    const parsedSource = parseExternalMcpSource(pos[0]);
    if (parsedSource === undefined) {
      out(`Nothing was imported: unknown MCP origin "${maskEchoedField(pos[0] ?? "")}" (use hermes, claude, codex, or all).\n`);
      return 2;
    }
    const target = serverName !== undefined
      ? { serverName, source: parsedSource }
      : parsedSource;
    const result = importExternalMcpServers({
      target,
      scope,
      allowSecrets,
      overwrite,
      env: io.env ?? process.env,
      workspaceRoot: io.cwd ?? process.cwd(), cwd: io.cwd ?? process.cwd(),
      io,
    });
    if (json) {
      out(`${JSON.stringify({
        protocol: "omega-mcp-import/v1",
        scope,
        source: parsedSource,
        ...(serverName !== undefined ? { server: serverName } : {}),
        allowSecrets,
        ...result,
        safety: { secretValuesPrinted: false, autoConnected: false },
      })}\n`);
    } else {
      out(`${formatExternalMcpImportReceipt(result, "cli", scope)}\n`);
    }
    if (result.notFound !== undefined) return 1;
    if (result.imported.length === 0 && result.refused.length > 0) return 1;
    return 0;
  }

  if (sub === "help" || sub === "--help" || sub === "-h") {
    out(mcpHelpText());
    return 0;
  }

  {
    const mcpSubs = ["list", "discover", "import", "add", "add-json", "get", "edit", "update", "tools", "enable", "disable", "test", "login", "logout", "remove", "serve"] as const;
    const target = sub.toLowerCase();
    let best: string | undefined;
    let bestDist = 3;
    for (const candidate of mcpSubs) {
      if (Math.abs(candidate.length - target.length) > 2) continue;
      let prev = Array.from({ length: candidate.length + 1 }, (_, i) => i);
      for (let i = 1; i <= target.length; i += 1) {
        const curr = [i];
        for (let j = 1; j <= candidate.length; j += 1) {
          curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (target[i - 1] === candidate[j - 1] ? 0 : 1));
        }
        prev = curr;
      }
      const dist = prev[candidate.length]!;
      if (dist > 0 && dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
    const hint = best !== undefined ? ` Did you mean "${best}"?` : "";
    out(`Unknown mcp command: ${maskEchoedSpan(sub)}.${hint}\n\n`);
  }
  out(mcpHelpText());
  return 2;
}

function mcpHelpText(): string {
  return (
      `omega mcp — manage Model Context Protocol servers for 'omega chat'.\n\n` +
      `  omega mcp list [--scope user|project] [--json]\n` +
      `  omega mcp discover [--source hermes|claude|codex|all] [--json]   (read-only scan of Hermes/Claude/Codex MCP configs)\n` +
      `  omega mcp import [hermes|claude|codex|all] [--server <name>] [--allow-secrets] [--overwrite] [--scope …] [--json]\n` +
      `  omega mcp add <name> <command> [args…] [--cwd DIR] [--env KEY=VAL]… [--trusted] [--scope …] [-- <args…>]\n` +
      `  omega mcp add <name> --url <https://…> [--transport http|sse|auto] [--auth-token-env ENV] [--header K=V]… [--scope …]\n` +
      `  omega mcp add-json <name> '{"command":"…"|"url":"…",…}' [--scope …]\n` +
      `  omega mcp get <name> [--scope …] [--json]\n` +
      `  omega mcp edit <name> --set key=value [--set key=value …] [--scope …] [--json]\n` +
      `  omega mcp tools <name> [--enable a,b] [--disable c] [--scope …] [--json]\n` +
      `  omega mcp enable <name> [--scope …]\n` +
      `  omega mcp disable <name> [--scope …]   (config kept; chat skips it until enabled)\n` +
      `  omega mcp test <name> [--scope …] [--json]   (live probe: transport/auth/latency/tool count)\n` +
      `  omega mcp trust <name>|--reset [--json]   (accept a tool the server changed; --reset pins every server afresh)\n` +
      `  omega mcp login <name> [--paste] [--scope …] [--json]   (OAuth 2.1: PKCE loopback, or --paste for headless)\n` +
      `  omega mcp logout <name> [--scope …] [--json]   (revoke the stored token; keeps the receipt trail)\n` +
      `  omega mcp remove <name> [--scope …] [--json]\n` + `  omega mcp serve --spec <file> [--http [--port <n>]] [--backend <vendor>]   (serve an agent to MCP clients; see 'omega mcp serve --help')\n\n` +
      `OAuth on a remote server: 'omega mcp login <name>' discovers it from the URL and registers a client; or set it by hand:\n` +
      `  omega mcp add <name> --url <https://…> --oauth-authorize <URL> --oauth-token <URL> --oauth-client-id <ID> [--oauth-scope <s>]…\n\n` +
      `User-scope servers (the default) are bridged into the chat agent's governed tool set on the next\n` +
      `'omega chat' (or immediately via '/mcp reconnect <name>' inside a running chat — no restart).\n` +
      `'omega run' and 'omega worker' bridge them when a spec names their tools ('--mcp config' always,\n` +
      `'--no-mcp' never); in code, @omega/core's\n` +
      `connectOmegaMcpServers(await loadOmegaMcpServers()) does the same.\n` +
      `Project-scope servers (--scope project) are recorded but never auto-load (safety floor) — copy one\n` +
      `to user scope to run it. 'get' masks env and header values; the config file keeps them.\n`
  );
}

/**
 * W1-09 — the tail of every `add` success receipt must be TRUE per scope: user-scope servers load on
 * the next chat (or `/mcp reconnect` live); project-scope servers are dropped by the loader as an S0
 * security floor (`mergeChatConfigs` never auto-spawns checked-in servers), so say so at WRITE time.
 */
function addScopeTail(scope: Scope): string {
  return scope === "project"
    ? `\nnote: project-scope servers never auto-load (safety floor) — copy to user scope to run them.\n`
    : ` Run 'omega chat' to use its tools.\n`;
}

export function scopeFile(scope: Scope, io: McpCommandIo): string {
  if (scope === "project") {
    return path.join(io.cwd ?? process.cwd(), ".omega", "chat.config.json");
  }
  return path.join(connectHomeDir(io.env ?? process.env), "config.json");
}

/**
 * Add (or replace) an MCP server in the scoped config, exactly as `omega mcp add` does. Exported so
 * other surfaces (onboarding connector setup) write through the SAME path/shape — no parallel registry.
 */
export function addMcpServer(entry: McpServerEntry, scope: Scope, io: McpCommandIo = {}): void {
  upsert(scopeFile(scope, io), entry, io);
  repinAdded(entry.name, scope, io);
}

/** Take the entries out for which `drop` says so, and return their names. */
export function removeMcpServers(drop: (entry: McpServerEntry) => boolean, scope: Scope, io: McpCommandIo = {}): readonly string[] {
  const file = scopeFile(scope, io);
  const servers = readServers(file);
  const gone = servers.filter(drop);
  if (gone.length > 0) writeServers(file, servers.filter((entry) => !gone.includes(entry)), io);
  return gone.map((entry) => entry.name);
}

/** Names of the MCP servers configured in the given scope. */
export function configuredServerNames(scope: Scope, io: McpCommandIo = {}): readonly string[] {
  return (writtenServers(scopeFile(scope, io)) ?? []).flatMap((s) => s.name ?? []); // with those not understood: their names are taken too
}

/** The full configured server entries from disk (not just names) — used by in-session hot-reconnect (MCP.4). */
export function configuredServers(scope: Scope, io: McpCommandIo = {}): readonly McpServerEntry[] {
  return readServers(scopeFile(scope, io));
}

/**
 * The server a typed name means: the one with exactly that name, else the only one that matches without regard to
 * capital letters. When several match only that way it is none of them, so no command acts on the wrong one.
 */
export function mcpServerNamed<T extends { readonly name: string }>(servers: readonly T[], typed: string): T | undefined {
  const exact = servers.find((server) => server.name === typed);
  if (exact !== undefined) return exact;
  const alike = servers.filter((server) => server.name.toLowerCase() === typed.trim().toLowerCase());
  return alike.length === 1 ? alike[0] : undefined;
}

/**
 * W1-08 — flip a configured server's `enabled` flag WITHOUT touching anything else in its entry
 * (command/args/env/auth all kept). Enable deletes the key (enabled is the default), disable stores
 * `enabled: false`. The name is read as {@link mcpServerNamed} reads it. Exported so the
 * chat TUI toggle writes through the SAME path/shape as `omega mcp enable|disable` — no parallel state.
 */
export function setMcpServerEnabled(
  name: string,
  enabled: boolean,
  scope: Scope,
  io: McpCommandIo = {}
): { readonly found: boolean; readonly changed: boolean; readonly name: string } {
  const file = scopeFile(scope, io);
  const servers = readServers(file);
  const target = mcpServerNamed(servers, name);
  if (target === undefined) {
    return { found: false, changed: false, name };
  }
  const currentlyEnabled = target.enabled !== false;
  if (currentlyEnabled === enabled) {
    return { found: true, changed: false, name: target.name };
  }
  if (enabled) {
    delete target.enabled;
  } else {
    target.enabled = false;
  }
  writeServers(file, servers, io);
  return { found: true, changed: true, name: target.name };
}

/** Save only a server's per-tool selection, preserving transport and credentials. */
export function setMcpServerToolSelection(
  name: string,
  selection: McpToolSelectionConfig,
  scope: Scope,
  io: McpCommandIo = {}
): { readonly found: boolean; readonly changed: boolean; readonly name: string } {
  const file = scopeFile(scope, io);
  const servers = readServers(file);
  const target = mcpServerNamed(servers, name);
  if (target === undefined) return { found: false, changed: false, name };
  const before = JSON.stringify({ enabledTools: target.enabledTools, disabledTools: target.disabledTools });
  if (selection.enabledTools === undefined) delete target.enabledTools;
  else target.enabledTools = [...selection.enabledTools];
  if (selection.disabledTools === undefined) delete target.disabledTools;
  else target.disabledTools = [...selection.disabledTools];
  const after = JSON.stringify({ enabledTools: target.enabledTools, disabledTools: target.disabledTools });
  if (before !== after) writeServers(file, servers, io);
  return { found: true, changed: before !== after, name: target.name };
}

/** The mask `get` prints in place of an env or header value. */

/** A copy of the entry with every env value and header value masked (names kept, empty values kept). */
function redactServerSecrets(entry: McpServerEntry): McpServerEntry {
  const mask = (values: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === "" ? "" : REDACTED_VALUE]));
  return {
    ...entry,
    ...shownServer(entry),
    ...(entry.env !== undefined ? { env: mask(entry.env) } : {}),
    ...(entry.headers !== undefined ? { headers: mask(entry.headers) } : {})
  };
}

function readRaw(file: string): Record<string, unknown> {
  try {
    const parsed = readJsonFileSync(file);
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The settings to change: like {@link readRaw}, but a file with something in it that is no JSON stops the change. */
function readRawToChange(file: string): Record<string, unknown> {
  let text = "";
  try {
    text = readTextFileSync(file);
  } catch {
    // Missing or not readable: the reader below starts an empty file, or refuses.
  }
  try {
    if (text.trim() !== "") parseJsonText(text);
  } catch (error) {
    throw new McpSettingsUnreadableError(file, (error as Error).message);
  }
  return readChatConfigFileForWrite(file, false); // refuses JSON that is no object: writing over it would lose what is in it
}

/** Read the configured servers the way `pickChatConfig` does: `chat.mcpServers` if a chat object exists, else top-level. */
export function readServers(file: string): McpServerEntry[] {
  return (writtenServers(file) ?? []).flatMap(({ server }) => server ?? []);
}

/** Adding a server by hand approves what it offers now, so its next start pins that. Project-scope servers never start. */
function repinAdded(name: string, scope: Scope, io: McpCommandIo): void {
  if (scope !== "user") return;
  repinMcpSurfaceAfterApproval([name], io.env ?? process.env, io.ancestry ?? processAncestry);
  holdBackMcpServerChanges(name, io.env ?? process.env);
}

function writeServers(file: string, servers: McpServerEntry[], io: McpCommandIo): void {
  const raw = readRawToChange(file);
  // Preserve whichever shape the file already uses (nested `chat` object or flat; a list or a map of servers), so we
  // don't strand the value where pickChatConfig won't read it, and keep the entries nobody asked to change.
  const host = mcpServersHost(raw);
  const next = Array.isArray(host) ? { refusal: '"chat" is a list' } : withMcpServers(host.mcpServers, servers);
  if ("refusal" in next) throw new UnreadableConfigError(`nothing was written to ${file}: ${next.refusal}. Correct that file, then run this again.`);
  host.mcpServers = next.value;
  if (file === scopeFile("user", io)) recordEarlierMcpServers(io.env ?? process.env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileOnDiskSync(file, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
}

function mcpUrlOrigin(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** The same server: one URL origin for remote servers, one command line (and directory) for stdio servers. */
function sameMcpTarget(existing: McpServerEntry, incoming: McpServerEntry): boolean {
  const existingUrl = ownField(existing, "url");
  const incomingUrl = ownField(incoming, "url");
  if (incomingUrl !== undefined || existingUrl !== undefined) {
    return incomingUrl !== undefined && existingUrl !== undefined && mcpUrlOrigin(existingUrl) === mcpUrlOrigin(incomingUrl);
  }
  return existing.command === incoming.command && existing.cwd === incoming.cwd &&
    JSON.stringify(existing.args ?? []) === JSON.stringify(incoming.args ?? []);
}

function mergeMcpServerEntry(existing: McpServerEntry, incoming: McpServerEntry): McpServerEntry {
  const { trusted: _trusted, ...kept } = existing;
  return {
    ...kept,
    ...incoming,
    // Flags are partial edits. Keep values the caller did not repeat, while allowing a repeated
    // key to update just that key instead of discarding the rest of the configured headers/env.
    ...(existing.env !== undefined || incoming.env !== undefined
      ? { env: { ...existing.env, ...incoming.env } }
      : {}),
    ...(existing.headers !== undefined || incoming.headers !== undefined
      ? { headers: { ...existing.headers, ...incoming.headers } }
      : {}),
    ...(existing.oauth !== undefined || incoming.oauth !== undefined
      ? { oauth: { ...withoutOldClientAuth(existing.oauth, incoming.oauth?.clientId), ...incoming.oauth } }
      : {})
  };
}

/**
 * Add or re-add a server and return the entry written. Re-adding the same target keeps the settings
 * the caller did not repeat; a different command line or URL origin starts from the new entry alone,
 * so no credential follows the name to a new host or binary. Trust is never carried over: it holds
 * only when this add passes --trusted.
 */
function upsert(file: string, entry: McpServerEntry, io: McpCommandIo): McpServerEntry {
  const servers = readServers(file);
  const index = servers.findIndex((server) => server.name === entry.name);
  const existing = index === -1 ? undefined : servers[index]!;
  const written = existing !== undefined && sameMcpTarget(existing, entry) ? mergeMcpServerEntry(existing, entry) : entry;
  if (index === -1) servers.push(written);
  else servers[index] = written;
  writeServers(file, servers, io);
  return written;
}

/** What a saved server took the place of, as `omega mcp connect --json` reports it. No value of a setting is in it. */
export interface ReplacedMcpServer {
  /** The earlier address or command line, with every key hidden. */
  readonly target: string;
  /** Settings that the earlier entry had and the saved one has not: `env NAME`, `header NAME` or the name of a field. */
  readonly noLongerSet: readonly string[];
  /** The earlier entry was disabled and the saved one is not. */
  readonly enabledAgain: boolean;
}

const savedServer = (file: string, name: string): McpServerEntry | undefined =>
  readServers(file).find((server) => server.name === name);

/** Both entries as the settings file had and has them; undefined when there was none, or when it is still the same. */
function replacedServer(earlier: McpServerEntry | undefined, saved: McpServerEntry): ReplacedMcpServer | undefined {
  if (earlier === undefined || isDeepStrictEqual(earlier, saved)) return undefined;
  const gone = (label: string, had: Readonly<Record<string, string>> = {}, has: Readonly<Record<string, string>> = {}): string[] =>
    Object.keys(had).filter((key) => !Object.hasOwn(has, key)).map((key) => `${label} ${key}`);
  const saidElsewhere = new Set(["name", "command", "args", "url", "transport", "env", "headers", "enabled"]);
  const shown = shownServer(earlier);
  return {
    target: ownField(shown, "url") ?? consentCommandLine(ownField(shown, "command") ?? "?", ownField(shown, "args") ?? []),
    noLongerSet: [
      ...gone("env", earlier.env, saved.env),
      ...gone("header", earlier.headers, saved.headers),
      ...Object.keys(earlier).filter((field) => !saidElsewhere.has(field) && !Object.hasOwn(saved, field))
    ],
    enabledAgain: earlier.enabled === false && saved.enabled !== false
  };
}

/** The line for a person, or "" when nothing was replaced. */
function replacedNote(name: string, replaced: ReplacedMcpServer | undefined): string {
  if (replaced === undefined) return "";
  const { target, noLongerSet, enabledAgain } = replaced;
  const lost = noLongerSet.length > 0 ? ` No longer set: ${noLongerSet.join(", ")}.` : "";
  return `${outsideLines([`Replaced the earlier '${name}' (${target}).${lost}${enabledAgain ? " It was disabled and is enabled now." : ""}`])}\n`;
}

type McpRecord = Record<string, unknown>;

function asMcpRecord(value: unknown): McpRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as McpRecord : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  const record = asMcpRecord(value);
  if (record === undefined) return undefined;
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === "string") result[key] = raw;
    else if (typeof raw === "number" || typeof raw === "boolean") result[key] = String(raw);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function stringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value as string[] : undefined;
}

/** Accept direct entries and the `{mcpServers: {name: entry}}` maps emitted by other MCP clients. */
export function selectMcpJsonConfig(
  parsed: McpRecord,
  explicitName: string | undefined
): { readonly name: string; readonly config: unknown } | undefined {
  const map = asMcpRecord(parsed.mcpServers) ?? asMcpRecord(parsed.servers);
  if (map !== undefined) {
    const name = explicitName ?? (Object.keys(map).length === 1 ? Object.keys(map)[0] : undefined);
    if (name === undefined || !Object.hasOwn(map, name)) return undefined;
    return { name, config: map[name] };
  }
  const name = explicitName ?? (typeof parsed.name === "string" ? parsed.name : undefined);
  return name === undefined ? undefined : { name, config: parsed };
}

/** Normalize the common stdio/remote manifest shapes without copying secrets into output receipts. */
export function normalizeMcpJsonEntry(name: string, raw: unknown): McpServerEntry | undefined {
  const config = asMcpRecord(raw);
  if (config === undefined || name.trim().length === 0) return undefined;
  const command = typeof config.command === "string" && config.command.length > 0 ? config.command : undefined;
  const urlValue = ownField(config, "url") ?? ownField(config, "serverUrl") ?? ownField(config, "server_url") ?? ownField(config, "endpoint");
  const url = typeof urlValue === "string" && urlValue.length > 0 ? urlValue : undefined;
  if (command === undefined && url === undefined) return undefined;
  if (command !== undefined && url !== undefined) return undefined;
  const transportValue = config.transport ?? config.type;
  const transport = transportValue === "sse" || transportValue === "auto"
    ? transportValue
    : transportValue === undefined && url !== undefined && remoteTransport(url, undefined).transport !== undefined
      ? "auto" as const // an address that ends in /sse also tries the older SSE transport
      : undefined; // HTTP is what an entry without a transport uses
  const oauth = asMcpRecord(config.oauth);
  const oauthScopes = oauth === undefined ? undefined : stringArray(oauth.scopes);
  const oauthConfig: McpServerOAuthConfig | undefined = oauth === undefined ? undefined : {
    ...(typeof oauth.authorizeUrl === "string" ? { authorizeUrl: oauth.authorizeUrl } : {}),
    ...(typeof oauth.tokenUrl === "string" ? { tokenUrl: oauth.tokenUrl } : {}),
    ...(typeof oauth.clientId === "string" ? { clientId: oauth.clientId } : {}),
    ...(oauth.clientAuth === "client_secret_basic" || oauth.clientAuth === "client_secret_post" ? { clientAuth: oauth.clientAuth } : {}),
    ...(oauthScopes !== undefined ? { scopes: oauthScopes } : {}),
    ...(typeof oauth.resource === "string" ? { resource: oauth.resource } : {}),
    ...(typeof oauth.redirectUri === "string" ? { redirectUri: oauth.redirectUri } : {})
  };
  const env = stringRecord(config.env);
  const headers = stringRecord(config.headers);
  const authTokenEnv = typeof config.authTokenEnv === "string" ? config.authTokenEnv : typeof config.auth_token_env === "string" ? config.auth_token_env : undefined;
  const args = stringArray(config.args);
  const enabledTools = stringArray(config.enabledTools);
  const disabledTools = stringArray(config.disabledTools);
  const nonSecretHeaders = stringArray(config.nonSecretHeaders);
  const deferLoading = typeof config.deferLoading === "boolean" || stringArray(config.deferLoading) !== undefined ? config.deferLoading as boolean | readonly string[] : undefined;
  return {
    name,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(command !== undefined && typeof config.cwd === "string" && config.cwd.length > 0 ? { cwd: config.cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(transport !== undefined && url !== undefined ? { transport } : {}),
    ...(authTokenEnv !== undefined ? { authTokenEnv } : {}),
    ...(typeof config.authHeader === "string" ? { authHeader: config.authHeader } : {}),
    ...(typeof config.authPrefix === "string" ? { authPrefix: config.authPrefix } : {}),
    ...(typeof config.authQueryParam === "string" ? { authQueryParam: config.authQueryParam } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(nonSecretHeaders !== undefined ? { nonSecretHeaders } : {}),
    ...(typeof config.trusted === "boolean" ? { trusted: config.trusted } : {}),
    ...(typeof config.enabled === "boolean" ? { enabled: config.enabled } : {}),
    ...(enabledTools !== undefined ? { enabledTools } : {}),
    ...(disabledTools !== undefined ? { disabledTools } : {}),
    ...(deferLoading !== undefined ? { deferLoading } : {}),
    ...(oauthConfig !== undefined && Object.keys(oauthConfig).length > 0 ? { oauth: oauthConfig } : {})
  };
}

function parseBooleanEdit(value: string): boolean | undefined {
  return value === "true" ? true : value === "false" ? false : undefined;
}

/** Trust and credentials bound to one server identity (command line or URL origin), never carried to another. */
const MCP_TARGET_BOUND_FIELDS = ["trusted", "env", "headers", "authTokenEnv", "authHeader", "authPrefix", "authQueryParam", "oauth"] as const;

/**
 * Apply repeatable `--set key=value` edits while retaining every unrelated server setting. An edit that
 * points the entry at a different server (another command, args or URL origin, by the same rule as
 * re-adding) starts that server without the old trust and credentials: only what this same edit sets
 * again applies to it.
 */
function applyMcpEdits(server: McpServerEntry, edits: readonly string[]): McpServerEntry | undefined {
  const edited = applyMcpEditsTo(server, edits);
  if (edited === undefined || sameMcpTarget(server, edited)) return edited;
  const base: McpServerEntry = { ...server };
  for (const field of MCP_TARGET_BOUND_FIELDS) delete base[field];
  return applyMcpEditsTo(base, edits);
}

function applyMcpEditsTo(server: McpServerEntry, edits: readonly string[]): McpServerEntry | undefined {
  const next: McpServerEntry = { ...server };
  const changed = new Set<string>();
  const stringFields = new Set(["command", "url", "transport", "authTokenEnv", "authHeader", "authPrefix", "authQueryParam"]);
  const arrayFields = new Set(["args", "enabledTools", "disabledTools", "nonSecretHeaders"]);
  for (const edit of edits) {
    const equals = edit.indexOf("=");
    if (equals <= 0) return undefined;
    const key = edit.slice(0, equals);
    const value = edit.slice(equals + 1);
    changed.add(key);
    if (stringFields.has(key)) {
      if (key === "transport" && !["http", "sse", "auto", "stdio"].includes(value)) return undefined;
      if (value.length === 0) delete next[key as keyof McpServerEntry];
      else (next as unknown as Record<string, unknown>)[key] = value;
      continue;
    }
    if (key === "trusted" || key === "enabled") {
      const parsed = parseBooleanEdit(value);
      if (parsed === undefined) return undefined;
      if (key === "enabled" && parsed) delete next.enabled;
      else (next as unknown as Record<string, unknown>)[key] = parsed;
      continue;
    }
    if (arrayFields.has(key)) {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { return undefined; }
      const values = stringArray(parsed);
      if (values === undefined) return undefined;
      (next as unknown as Record<string, unknown>)[key] = values;
      continue;
    }
    if (key === "env" || key === "headers" || key === "oauth") {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { return undefined; }
      if (key === "oauth") {
        if (asMcpRecord(parsed) === undefined) return undefined;
        next.oauth = parsed as McpServerOAuthConfig;
      } else {
        const values = stringRecord(parsed);
        if (values === undefined) return undefined;
        (next as unknown as Record<string, unknown>)[key] = values;
      }
      continue;
    }
    const nested = /^(env|headers|oauth)\.([A-Za-z0-9_.-]+)$/.exec(key);
    if (nested !== null) {
      const container = nested[1]!;
      const field = nested[2]!;
      if (container === "oauth") {
        next.oauth = { ...withoutOldClientAuth(next.oauth, field === "clientId" ? value : undefined), [field]: value };
      } else {
        const current = { ...((next as unknown as Record<string, unknown>)[container] as Record<string, string> | undefined) };
        if (value.length === 0) delete current[field]; else current[field] = value;
        (next as unknown as Record<string, unknown>)[container] = current;
      }
      continue;
    }
    return undefined;
  }
  if (changed.has("url")) {
    delete next.command;
    delete next.args;
  } else if (changed.has("command")) {
    delete next.url;
    delete next.transport;
    delete next.authTokenEnv;
    delete next.authHeader;
    delete next.authPrefix;
    delete next.authQueryParam;
    delete next.headers;
    delete next.oauth;
  }
  if ((next.command === undefined) === (ownField(next, "url") === undefined)) return undefined;
  return next;
}

/** W3-01 — the OAuth-provider flags `omega mcp add` accepts on an http server (for `omega mcp login`). */
const MCP_OAUTH_FLAGS: readonly string[] = ["--oauth-authorize", "--oauth-token", "--oauth-client-id", "--oauth-scope", "--oauth-redirect", "--oauth-resource"];
/** Flags that consume the next argv token as their value. */
const VALUE_FLAGS = new Set(["--env", "--scope", "--url", "--name", "--auth", "--transport", "--header", "--auth-token-env", "--set", "--cwd", "--enable", "--disable", "--source", "--server", ...MCP_OAUTH_FLAGS]);
const MCP_CONNECT_FLAGS: readonly string[] = ["--scope", "--url", "--name", "--auth", "--auth-token-env", "--transport", "--header", "--trusted", "--json", ...MCP_OAUTH_FLAGS];
/** Every flag `omega mcp add` understands; anything else fails closed (QA #6). */
const MCP_ADD_FLAGS: readonly string[] = ["--scope", "--env", "--cwd", "--trusted", "--url", "--transport", "--auth-token-env", "--header", ...MCP_OAUTH_FLAGS];
/** Every flag `omega mcp add-json` understands. */
const MCP_ADD_JSON_FLAGS: readonly string[] = ["--scope"];
/** `edit`/`update` retain the entry and change only the requested fields. */
const MCP_EDIT_FLAGS: readonly string[] = ["--scope", "--set", "--json"];
/** W1-09 — every verb fails closed on unknown flags; these are the read/manage verbs' full flag sets. */
const MCP_LIST_FLAGS: readonly string[] = ["--scope", "--json"];
const MCP_GET_FLAGS: readonly string[] = ["--scope", "--json"];
const MCP_REMOVE_FLAGS: readonly string[] = ["--scope", "--json"];
const MCP_TOGGLE_FLAGS: readonly string[] = ["--scope"];
/** W2-06 — `omega mcp test` probes read-only; it takes the same read-verb flag set. */
const MCP_TEST_FLAGS: readonly string[] = ["--scope", "--json"];
/** Inspect and update one server's raw per-tool selection. */
const MCP_TOOLS_FLAGS: readonly string[] = ["--scope", "--json", "--enable", "--disable"];
/** W3-01 — `omega mcp login` (PKCE loopback or `--paste`); logout takes `--json` too. */
const MCP_LOGIN_FLAGS: readonly string[] = ["--scope", "--url", "--name", "--paste", "--json", ...MCP_OAUTH_FLAGS];
const MCP_LOGOUT_FLAGS: readonly string[] = ["--scope", "--json"];
const MCP_TRUST_FLAGS: readonly string[] = ["--reset", "--json"];
const MCP_DISCOVER_FLAGS: readonly string[] = ["--source", "--json"];
const MCP_IMPORT_FLAGS: readonly string[] = ["--scope", "--server", "--allow-secrets", "--overwrite", "--json"];

/** Split argv at the first literal `--`: flags may only appear in `pre`; `post` is pure passthrough. */
function splitPassthrough(args: readonly string[]): { readonly pre: readonly string[]; readonly post: readonly string[] } {
  const at = args.indexOf("--");
  return at === -1
    ? { pre: args, post: [] }
    : { pre: args.slice(0, at), post: args.slice(at + 1) };
}

/** `--flags` in argv that are not in `known` (skipping the values of known value-taking flags). */
function unknownFlags(args: readonly string[], known: readonly string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (!a.startsWith("--") || a === "--") continue;
    if (known.includes(a)) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    if (!found.includes(a)) found.push(a);
  }
  return found;
}

/** Error text for a rejected unknown flag: what happened (verb-accurate), then the exact supported list. */
function unknownFlagError(command: string, unknown: readonly string[], supported: readonly string[], outcome = "added"): string {
  return `Nothing was ${outcome}: unknown flag${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} for '${command}'.\n` +
         `Supported flags: ${supported.join(", ")}\n`;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const v = args[i + 1];
  return v && !v.startsWith("--") ? v : undefined;
}

/** Collect repeated `--flag KEY=VALUE` pairs into a record. */
function collectKeyVals(args: readonly string[], flag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1]) {
      const pair = splitKeyVal(args[i + 1]!, flag);
      if (pair !== undefined) out[pair.key] = pair.value;
    }
  }
  return out;
}

/** Every occurrence of a value-taking flag, in order (for repeatable flags like `--oauth-scope`). */
function valuesFor(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) {
      const v = args[i + 1];
      if (v !== undefined && !v.startsWith("--")) values.push(v);
    }
  }
  return values;
}

/** W3-01 — assemble the optional `oauth` block from `--oauth-*` add flags (undefined when none given). */
function collectOAuthConfig(args: readonly string[]): McpServerOAuthConfig | undefined {
  const authorizeUrl = valueAfter(args, "--oauth-authorize");
  const tokenUrl = valueAfter(args, "--oauth-token");
  const clientId = valueAfter(args, "--oauth-client-id");
  const scopes = valuesFor(args, "--oauth-scope");
  const redirectUri = valueAfter(args, "--oauth-redirect");
  const resource = valueAfter(args, "--oauth-resource");
  if (authorizeUrl === undefined && tokenUrl === undefined && clientId === undefined && scopes.length === 0 && redirectUri === undefined && resource === undefined) {
    return undefined;
  }
  return {
    ...(authorizeUrl !== undefined ? { authorizeUrl } : {}),
    ...(tokenUrl !== undefined ? { tokenUrl } : {}),
    ...(clientId !== undefined ? { clientId } : {}),
    ...(scopes.length > 0 ? { scopes } : {}),
    ...(redirectUri !== undefined ? { redirectUri } : {}),
    ...(resource !== undefined ? { resource } : {})
  };
}

/** Default paste-mode reader for `omega mcp login --paste`: prompt on the terminal and read one line. */
export async function defaultReadPaste(prompt: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<string> {
  const rl = goOnAfterStop(createInterface({ input, output }));
  try {
    return await new Promise<string>((resolve, reject) => {
      const fail = (why: string): void => {
        output.write("\n");
        reject(new McpOAuthError(why));
      };
      const ended = (): void => fail("the input ended before a code was pasted, so nobody is signed in. Run it again in a terminal where you can paste the code.");
      rl.once("close", ended);
      rl.once("SIGINT", () => { rl.off("close", ended); fail("Aborted with Ctrl+C"); });
      // Also a last line without a line end, which comes just before the close.
      rl.once("line", (line) => { rl.off("close", ended); resolve(line); });
      rl.setPrompt(prompt);
      rl.prompt();
    });
  } finally {
    rl.close();
  }
}

/** Non-flag positional tokens, skipping the VALUES of value-taking flags. */
function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * What trusting a server changes for its read-only tools, printed where `omega mcp add --trusted` (or `add-json` with
 * `"trusted": true`) grants it: core believes a trusted server's read-only claims (`mcpToolAnnotations`
 * gives a tool marked read-only and not destructive `risk: "low"` and `approval: { mode: "never" }`), so the runtime runs
 * it without asking any gate, and plan mode's posture refuses every MCP tool (`planModeRefuses`, `approval-gate.ts`).
 */
function trustedServerNote(trusted: boolean | undefined): string {
  return trusted === true
    ? " Tools it marks read-only and not destructive run without an approval card in the default, auto-edit and full-access modes, and /mode plan refuses them."
    : "";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskForDisplay, maskEchoedSpan } from "./environment-variable-name.js";
import { writeShortMcpCredentialWarnings } from "./mcp-credential-floor.js";

/**
 * resolve a login-ready provider; for a URL-only server (no complete `oauth` block) discover the
 * authorization server (RFC 9728 / RFC 8414), register a client (RFC 7591) when no client id was given,
 * and keep the result on the entry so later logins and token refreshes use the same client. Fields the user
 * configured win over discovered ones. A client that was registered with a secret is registered again when the
 * token store no longer holds that secret (a logout, a copied config). The entry names it only after the sign-in
 * ({@link nameLoginClient}): the secret is stored with the token, so before that no other login could use the client.
 */
export async function resolveOrDiscoverMcpOAuth(
  entry: McpServerEntry, file: string, scope: string, io: McpCommandIo, out: (text: string) => void
): Promise<ReturnType<typeof resolveMcpOAuthProvider> & { readonly oauth?: McpServerOAuthConfig }> {
  const entryUrl = ownField(entry, "url");
  const withSecret = ownField(entry.oauth ?? {}, "clientAuth") !== undefined;
  let resolved: ReturnType<typeof resolveMcpOAuthProvider> = { ok: false, reason: `Omega has to register with "${entry.name}" again to sign in, and could not. Try again: omega mcp login ${wordToCopy(entry.name, "NAME")}` };
  try {
    const stored = resolveMcpOAuthProvider({ name: entry.name, ...(entryUrl !== undefined ? { url: entryUrl } : {}), ...(entry.oauth !== undefined ? { oauth: entry.oauth } : {}) }, io.env ?? process.env);
    if (stored.ok) return { ...stored, oauth: entry.oauth! };
    if (typeof entryUrl !== "string") return stored;
    if (!withSecret) resolved = stored;
    const { clientId: _lost, clientAuth: _marker, ...again } = entry.oauth ?? {};
    const discovered = await discoverMcpOAuthConfig({
      serverUrl: entryUrl,
      ...(entry.oauth !== undefined ? { configured: withSecret ? again : entry.oauth } : {}),
      ...(io.oauthFetch !== undefined ? { fetch: io.oauthFetch } : {}),
      ...(io.pickOAuthRedirectUri !== undefined ? { pickRedirectUri: io.pickOAuthRedirectUri } : {})
    });
    const { oauth, clientSecret: given } = discovered;
    if (given === undefined) saveLoginClient(file, entry.name, oauth, io);
    out(
      `Discovered OAuth for '${maskEchoedSpan(entry.name)}' at ${maskEchoedSpan(discovered.issuer)}` +
      `${discovered.registered ? ` and registered client ${maskEchoedSpan(oauth.clientId ?? "")}` : ""}${given === undefined ? ` (saved to ${maskEchoedSpan(scope)} scope)` : ""}.\n`
    );
    const { clientAuth: _given, ...client } = oauth; // the secret is at hand, not in the store yet
    const found = resolveMcpOAuthProvider({ name: entry.name, url: entryUrl, oauth: client });
    return found.ok ? { ok: true, provider: { ...found.provider, ...(given !== undefined ? { clientSecret: given } : {}) }, oauth } : found;
  } catch (error) {
    const why = error instanceof McpOAuthDiscoveryError ? error.message : error instanceof Error ? error.message : String(error);
    out(`OAuth discovery failed for '${maskEchoedSpan(entry.name)}': ${maskCaughtErrorText(error, why)}\n`);
    return resolved;
  }
}

/**
 * Before a sign-in is stored, the settings have to name the client it belongs to. They do not yet for one that was
 * registered with a secret, nor when a second login of the same server named its own client while this one waited for
 * the browser. The entry is read again, so that a change made meanwhile is kept. When it
 * throws, the sign-in is not used: the page in the browser and the terminal both say so.
 */
export function nameLoginClient(file: string, entry: McpServerEntry, oauth: McpServerOAuthConfig | undefined, io: McpCommandIo): void {
  readRawToChange(file); // settings that cannot be read are the reason then, not a missing server
  const current = readServers(file).find((server) => server.name === entry.name);
  if (current === undefined || ownField(current, "url") !== ownField(entry, "url")) {
    throw new McpOAuthError("the server was removed or got another address while Omega waited for the sign-in, so the sign-in is not used.");
  }
  const client = (of: McpServerOAuthConfig | undefined): string => JSON.stringify([of?.clientId, of?.authorizeUrl, of?.tokenUrl]);
  if (oauth !== undefined && client(ownField(current, "oauth")) !== client(oauth)) saveLoginClient(file, entry.name, oauth, io);
}

/** The whole `oauth` block of a sign-in takes the place of the old one: a client has a secret or not, whatever the last one had. */
function saveLoginClient(file: string, name: string, oauth: McpServerOAuthConfig, io: McpCommandIo): void {
  writeServers(file, readServers(file).map((server) => (server.name === name ? { ...server, oauth } : server)), io);
}

/** the pinned loopback redirect port is taken: say how to get a new one instead of a bare EADDRINUSE. */
function busyRedirectHint(error: unknown, entry: McpServerEntry): string {
  if ((error as { code?: unknown } | null)?.code !== "EADDRINUSE") return "";
  const redirect = entry.oauth?.redirectUri ?? "the redirect";
  return (
    `The login listens on ${maskEchoedSpan(redirect)}, and another program holds that port. Close it and retry, or re-add the server ` +
    `(omega mcp remove ${wordToCopy(maskEchoedSpan(entry.name), "NAME")}, then omega mcp add ${wordToCopy(maskEchoedSpan(entry.name), "NAME")} --url <URL>) so the next login registers a new port.\n`
  );
}

// Imported last (hoisted) so the lines above keep their numbers.
import { McpOAuthDiscoveryError, discoverMcpOAuthConfig } from "./chat/mcp-oauth-discovery.js";
import { assertMcpTokensCanBeSaved, getMcpToken, mcpStoreNotes } from "./chat/mcp-token-store.js";
import { parseJsonText, readJsonFileSync, readTextFileSync } from "./json-file.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { consentCommandLine, outsideLines, terminalColumns, wrapOutside } from "./consent-text.js";
import { replaceControlCharsWithSpaces, sanitizeExternalTerminalText } from "./chat/terminal-text-sanitizer.js";
function safeMcpLabel(value: string | undefined): string { return value === undefined ? "" : replaceControlCharsWithSpaces(sanitizeExternalTerminalText(value)).replace(/\s+/gu, " ").trim(); }

/**
 * One `KEY=VALUE` pair. A header may also be written `Name: value`, as curl and other MCP clients take it: the first
 * of `:` and `=` ends the name, which can hold neither.
 */
export function splitKeyVal(text: string, flag: string): { readonly key: string; readonly value: string } | undefined {
  const eq = text.indexOf("=");
  const colon = flag === "--header" ? text.indexOf(":") : -1;
  if (colon > 0 && (eq === -1 || colon < eq)) return { key: text.slice(0, colon).trim(), value: text.slice(colon + 1).trim() };
  return eq > 0 ? { key: text.slice(0, eq), value: text.slice(eq + 1) } : undefined;
}

/** Say that a header was left out, without its text, which may be the key itself. */
function unreadHeadersNote(args: readonly string[]): string {
  const unread = valuesFor(args, "--header").filter((header) => splitKeyVal(header, "--header") === undefined).length;
  return unread === 0 ? "" : `note: ${unread} --header left out: write it as --header "Name: value" and add the server again.\n`;
}

const SHORT_ADD_FLAGS: Readonly<Record<string, string>> = Object.assign(Object.create(null) as Record<string, string>, {
  "-t": "--transport", "-H": "--header", "-s": "--scope", "-e": "--env"
});

/**
 * The short flags of a copied `mcp add` line, written out. Only up to the server's command: from there on (and after
 * `--`) every word belongs to that command, so `npx -y …` and `docker run -e …` stay as typed. A server named by its
 * address has no command, so the flags after the address count too.
 */
export function longAddFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  let words = 0;
  let remote = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const flag = words < 2 || remote ? SHORT_ADD_FLAGS[arg] ?? arg : arg;
    if (arg === "--") return [...out, ...args.slice(i)];
    out.push(flag);
    if (flag.startsWith("--")) {
      if (VALUE_FLAGS.has(flag) && i + 1 < args.length) out.push(args[(i += 1)]!);
      continue;
    }
    words += 1;
    if (words === 2) remote = /^https?:\/\/[^/]/i.test(arg);
  }
  return out;
}

/** Whether the MCP client can call this address: it reads it with `new URL`, which also takes blanks around it and `http:host`. */
function isWebAddress(text: unknown): text is string {
  return typeof text === "string" && URL.canParse(text) && /^https?:$/.test(new URL(text).protocol);
}

function webAddressError(outcome: string, url: string): string {
  const guess = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/|$)/i.test(url) ? ` Did you mean https://${url} ?` : "";
  return `Nothing was ${outcome}: --url takes the server's full address, starting with https://.${maskEchoedSpan(guess)}\n`;
}

/** The transport to save: the one asked for; without one, an address that ends in /sse also tries the older SSE transport. */
export function remoteTransport(url: string, transport: string | undefined): { transport?: "sse" | "auto" } {
  if (transport === "sse" || transport === "auto") return { transport };
  return transport === undefined && /\/sse\/?(?:[?#]|$)/i.test(url) ? { transport: "auto" } : {};
}

/** A server added without any key may want a sign-in; only the server knows, so the line says "if". */
function signInTail(entry: McpServerEntry): string {
  const known = entry.authTokenEnv !== undefined || entry.headers !== undefined || entry.oauth !== undefined;
  return known ? "" : `If the server asks you to sign in: omega mcp login ${wordToCopy(entry.name, "NAME")}\n`;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { mcpServersHost, withMcpServers, writtenMcpServerNotes, writtenMcpServers, type WrittenMcpServer } from "./mcp-written-servers.js";

function writtenServers(file: string): readonly WrittenMcpServer[] | undefined {
  return writtenMcpServers(mcpServersHost(readRaw(file)).mcpServers);
}

const NAMES_ONE_SERVER = new Set(["get", "edit", "update", "enable", "disable", "tools", "test", "login", "logout", "remove", "rm"]);

/** What to say about a named server that is in the file and not understood. A script that asked for JSON gets its usual answer and the note. */
function unreadServerRefusal(sub: string | undefined, rest: readonly string[], file: string): string | undefined {
  if (sub === undefined || !NAMES_ONE_SERVER.has(sub) || rest.includes("--json")) return undefined;
  const name = positionals(rest)[0]?.toLowerCase();
  const named = (writtenServers(file) ?? []).filter((entry) => entry.name?.toLowerCase() === name);
  if (name === undefined || named.length === 0 || named.some((entry) => entry.server !== undefined)) return undefined;
  return `${maskEchoedSpan(named[0]!.label)} in ${file} is not understood: ${named[0]!.problem}. Correct it there, then run this again.\n`;
}

/** Name, on stderr, what the settings file holds that Omega does not read. */
function noted(code: number, args: readonly string[], io: McpCommandIo): number {
  const flags = args[0] === "add" ? splitPassthrough(args).pre : args;
  const file = scopeFile(valueAfter(flags, "--scope") === "project" ? "project" : "user", io);
  const write = io.stderr ?? ((text: string) => process.stderr.write(text));
  if (code !== 2 && !["help", "--help", "-h", "trust"].includes(args[0] ?? "list")) {
    for (const note of writtenMcpServerNotes(mcpServersHost(readRaw(file)).mcpServers, file, maskEchoedSpan)) write(`${note}\n`);
    for (const { message } of leftOutMcpServers(readRaw(file))) write(`note: ${message.replace("~/.omega/config.json", () => file)}\n`);
  }
  return code;
}

export interface McpCommandIo {
  readonly stderr?: (text: string) => void;
}

/** A host name with a dot, `localhost` or an IPv4 address, an optional port, and a path: `example.com/mcp`. */
const HOST_WITH_PATH = /^(?:(?:[a-z0-9-]+\.)+[a-z]{2,}|(localhost|\d{1,3}(?:\.\d{1,3}){3}))(?::\d{1,5})?\//i;

/**
 * The full address of a "command" that reads as a remote server's address without its `https://`. Undefined when it does
 * not, or when there is such a program: a command with a slash is a path from `cwd`, the folder the server starts in.
 */
export function addressWithoutScheme(command: string, cwd = process.cwd()): string | undefined {
  const host = regExpExec(HOST_WITH_PATH, command);
  const endings = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  if (host === null || endings.some((ending) => existsSync(path.resolve(cwd, `${command}${ending}`)))) return undefined;
  return `${host[1] === undefined ? "https" : "http"}://${command}`;
}

/**
 * What `omega mcp add` says on stderr about such a "command". The server is saved as typed, as every version did, so a
 * script goes on; the line shown adds it as the remote server it reads like, with the options that were typed left to name.
 */
function addressNote(name: string, command: string, address: string, typed: readonly string[], hasArgs: boolean): string {
  const scope = valueAfter(typed, "--scope") === "project" ? " --scope project" : "";
  const others = [...new Set(typed.filter((word) => word.startsWith("--") && word !== "--scope" && word !== "--env" && word !== "--cwd"))];
  const word = (text: string): string => maskEchoedSpan(shellWord(text));
  return `note: there is no program ${maskEchoedSpan(command)}${valueAfter(typed, "--cwd") === undefined ? "" : " below --cwd"}, and it reads like a web address. For a remote server write the whole address:\n` +
    `  omega mcp add ${word(name)} ${word(address)}${scope}\n` +
    (others.length > 0 ? `Add your other options again at the end: ${others.join(", ")}\n` : "") +
    (hasArgs ? "The words after the address went to the saved command. A remote server takes none.\n" : "") +
    (valueAfter(typed, "--env") !== undefined ? "A remote server takes no --env: a key goes in --header or --auth-token-env.\n" : "");
}

/** The folder a local server starts in: its `--cwd`, read from the current folder, else the current folder. */
function serverFolder(cwd: string | undefined, io: McpCommandIo): string {
  return path.resolve(io.cwd ?? process.cwd(), typeof cwd === "string" ? cwd : ".");
}

/** The oauth block without the mark for a client secret, when `clientId` names another client than the block does. */
function withoutOldClientAuth(oauth: McpServerOAuthConfig | undefined, clientId: string | undefined): McpServerOAuthConfig | undefined {
  if (oauth === undefined || clientId === undefined || clientId === oauth.clientId) return oauth;
  const { clientAuth: _other, ...kept } = oauth;
  return kept;
}

/** One word as a POSIX shell reads it back. Not taken from deploy-pasteable.js: `omega code-worker` loads this file and answers for the flags read in what it loads. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
import { wordToCopy } from "./copy-line.js";
import { writeFileOnDiskSync } from "./replace-file.js";
