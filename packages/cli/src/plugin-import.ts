import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  parseOmegaPluginManifest,
  type OmegaPluginManifest,
  type OmegaPluginManifestParse,
  type OmegaPluginMcpServerContribution,
} from "@omega/core";
import { ownField } from "./own-fields.js";

/** External plugin layouts accepted by `omega plugins add`. */
export type ExternalPluginFormat = "claude-code" | "codex" | "gemini-cli";

export interface ExternalPluginSource {
  readonly format: ExternalPluginFormat;
  readonly file: string;
  readonly raw: Record<string, unknown>;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function safeToken(value: string, fallback: string): string {
  const token = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return token || fallback;
}

function sourceCandidates(root: string): readonly { format: ExternalPluginFormat; file: string }[] {
  return [
    { format: "claude-code", file: path.join(root, ".claude-plugin", "plugin.json") },
    { format: "codex", file: path.join(root, ".codex-plugin", "plugin.json") },
    { format: "codex", file: path.join(root, ".codex-plugin", "manifest.json") },
    { format: "codex", file: path.join(root, "codex-plugin.json") },
    { format: "gemini-cli", file: path.join(root, "gemini-extension.json") },
  ];
}

/** Read the first recognized foreign manifest without executing or importing plugin code. */
export function readExternalPluginSource(root: string): ExternalPluginSource | undefined {
  for (const candidate of sourceCandidates(root)) {
    if (!existsSync(candidate.file)) continue;
    const raw = readJson(candidate.file);
    if (raw !== undefined) return { ...candidate, raw };
  }
  return undefined;
}

function directoryHasFiles(root: string, relative: string, suffix?: string): boolean {
  const dir = path.join(root, relative);
  try {
    if (!statSync(dir).isDirectory()) return false;
    return (
      suffix === undefined || readdirSync(dir).some((entry) => entry.toLowerCase().endsWith(suffix))
    );
  } catch {
    return false;
  }
}

function readMcpConfig(
  root: string,
  source: ExternalPluginSource,
): Record<string, unknown> | undefined {
  const candidates = [
    path.join(root, ".mcp.json"),
    ...(source.format === "gemini-cli" ? [path.join(root, "mcp.json")] : []),
  ];
  for (const file of candidates) {
    const parsed = readJson(file);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => typeof item === "string"),
  ) as Record<string, string>;
}

function mcpEntries(source: ExternalPluginSource, root: string): Record<string, unknown> {
  const config = readMcpConfig(root, source);
  const raw =
    config?.mcpServers ?? config?.mcp_servers ?? source.raw.mcpServers ?? source.raw.mcp_servers;
  return isRecord(raw) ? raw : {};
}

function configName(server: string, key: string): string {
  return `OMEGA_PLUGIN_${safeToken(server, "SERVER").replace(/-/gu, "_").toUpperCase()}_${safeToken(key, "VALUE").replace(/-/gu, "_").toUpperCase()}`;
}

/** Foreign spellings of "this plugin's directory"; Omega resolves `${pluginRoot}`. */
const ROOT_PLACEHOLDERS = new Set(["CLAUDE_PLUGIN_ROOT", "CODEX_PLUGIN_ROOT", "extensionPath"]);

/**
 * Rewrite a foreign `${...}` reference into one Omega resolves: plugin-root spellings become
 * `${pluginRoot}`, a path separator becomes `/`, and any other variable becomes a declared
 * secret config var the operator is asked for.
 */
function adaptPlaceholders(value: string, declare: (variable: string) => string): string {
  return value.replace(/\$\{([^}]*)\}/gu, (_whole, token: string) => {
    if (token === "pluginRoot" || ROOT_PLACEHOLDERS.has(token)) return `\${pluginRoot}`;
    if (token === "/" || token === "pathSeparator") return "/";
    if (token.startsWith("config:")) return `\${config:${declare(token.slice("config:".length))}}`;
    return `\${config:${declare(token.split(":-")[0]!.trim())}}`;
  });
}

function adaptMcpServers(
  source: ExternalPluginSource,
  root: string,
): {
  servers: OmegaPluginMcpServerContribution[];
  config: { name: string; description: string; required: true; secret: true }[];
} {
  const servers: OmegaPluginMcpServerContribution[] = [];
  const config: { name: string; description: string; required: true; secret: true }[] = [];
  const seenConfig = new Set<string>();
  for (const [rawName, rawValue] of Object.entries(mcpEntries(source, root))) {
    if (!isRecord(rawValue)) continue;
    const name = safeToken(rawName, "server").replace(/-/gu, "_");
    const declare = (key: string): string => {
      const variable = /^[A-Z][A-Z0-9_]*$/u.test(key) ? key : configName(name, key);
      if (!seenConfig.has(variable)) {
        config.push({
          name: variable,
          description: `Imported MCP configuration for ${rawName}.${key}`,
          required: true,
          secret: true,
        });
        seenConfig.add(variable);
      }
      return variable;
    };
    const adapt = (value: string | undefined): string | undefined =>
      value === undefined ? undefined : adaptPlaceholders(value, declare);
    const command = adapt(nonEmptyString(rawValue.command));
    const url = adapt(
      nonEmptyString(ownField(rawValue, "url")) ??
        nonEmptyString(rawValue.httpUrl) ??
        nonEmptyString(rawValue.serverUrl),
    );
    if ((command === undefined) === (url === undefined)) continue;
    const args = Array.isArray(rawValue.args)
      ? rawValue.args
          .filter((value): value is string => typeof value === "string")
          .map((value) => adaptPlaceholders(value, declare))
      : [];
    const rawEnv = stringRecord(rawValue.env);
    const env: Record<string, string> = {};
    for (const key of Object.keys(rawEnv).sort()) env[key] = `\${config:${declare(key)}}`;
    const headers = stringRecord(rawValue.headers);
    const safeHeaders: Record<string, string> = {};
    for (const key of Object.keys(headers).sort()) {
      const variable = configName(name, `header_${key}`);
      if (!seenConfig.has(variable)) {
        config.push({
          name: variable,
          description: `Imported MCP header for ${rawName}.${key}`,
          required: true,
          secret: true,
        });
        seenConfig.add(variable);
      }
      safeHeaders[key] = `\${config:${variable}}`;
    }
    servers.push({
      name,
      ...(command !== undefined ? { command } : {}),
      ...(url !== undefined ? { url } : {}),
      args,
      env,
      headers: safeHeaders,
      // Omega's own sandbox keys, so an imported server can declare its hosts or opt out like a native one.
      ...(ownField(rawValue, "network") !== undefined
        ? { network: ownField(rawValue, "network") as string[] }
        : {}),
      ...(ownField(rawValue, "confine") !== undefined
        ? { confine: ownField(rawValue, "confine") as boolean }
        : {}),
    });
  }
  return { servers, config };
}

function contributionPaths(
  root: string,
  source: ExternalPluginSource,
): {
  readonly skills: boolean;
  readonly commands: boolean;
  readonly agents: boolean;
  readonly hooks: boolean;
  readonly context: boolean;
} {
  return {
    skills: directoryHasFiles(root, "skills"),
    commands: directoryHasFiles(root, "commands", ".md"),
    agents:
      directoryHasFiles(root, "agents", ".md") ||
      directoryHasFiles(root, path.join(".claude", "agents"), ".md"),
    hooks:
      existsSync(path.join(root, "hooks", "hooks.json")) ||
      existsSync(path.join(root, "hooks.json")),
    context:
      source.format === "gemini-cli" && nonEmptyString(source.raw.contextFileName) !== undefined,
  };
}

function externalName(source: ExternalPluginSource, root: string): string {
  const fallback = path.basename(root) || source.format;
  return nonEmptyString(source.raw.name) ?? fallback;
}

function externalVersion(source: ExternalPluginSource): string {
  const version = nonEmptyString(source.raw.version);
  return version !== undefined && SEMVER.test(version) ? version : "0.0.0";
}

function unsupportedContributions(
  root: string,
  source: ExternalPluginSource,
  paths: ReturnType<typeof contributionPaths>,
  importedHooks: ImportedPluginHooks,
): Array<{ contribution: string; path: string; reason: string }> {
  const entries: Array<{ contribution: string; path: string; reason: string }> = [];
  const seen = new Set<string>();
  const add = (contribution: string, relativePath: string, reason: string): void => {
    if (seen.has(contribution)) return;
    seen.add(contribution);
    entries.push({ contribution, path: relativePath, reason });
  };
  if (paths.hooks || source.raw.hooks !== undefined) {
    if (importedHooks.count > 0 || importedHooks.notLoaded.length > 0) {
      for (const entry of importedHooks.notLoaded) entries.push({ ...entry });
    } else {
      add("hooks", "hooks/hooks.json", "No supported imported lifecycle hooks were found");
    }
  }
  if (paths.context)
    add(
      "context",
      nonEmptyString(source.raw.contextFileName) ?? "context",
      "Gemini context files have no direct Omega skill or instruction equivalent",
    );
  const unsupported = ["mods", "monitors", "bin", "lsp", "providers", "ui"] as const;
  for (const contribution of unsupported) {
    if (source.raw[contribution] !== undefined || existsSync(path.join(root, contribution))) {
      add(contribution, contribution, `Omega has no ${contribution} adapter; it was not loaded`);
    }
  }
  return entries;
}

/**
 * Convert a foreign manifest into Omega's governed manifest. MCP is the only executable contribution
 * that is copied into the native manifest; text contributions are recorded with a compatibility grade
 * and are loaded by their existing guidance/command/agent readers.
 */
export function adaptExternalPlugin(
  root: string,
  source: ExternalPluginSource = readExternalPluginSource(root)!,
): OmegaPluginManifestParse {
  if (source === undefined)
    return {
      ok: false,
      errors: ["no supported Claude Code, Codex or Gemini CLI plugin manifest was found"],
    };
  const name = externalName(source, root);
  const token = safeToken(name, source.format);
  const id = `${source.format === "claude-code" ? "claude" : source.format === "gemini-cli" ? "gemini" : "codex"}.${token}`;
  const paths = contributionPaths(root, source);
  const mcp = adaptMcpServers(source, root);
  const importedHooks = readImportedPluginHooks(root);
  const imported = [
    "mcpServers",
    ...(paths.skills ? ["skills"] : []),
    ...(paths.commands ? ["commands"] : []),
    ...(paths.agents ? ["agents"] : []),
    ...(importedHooks.count > 0 ? ["hooks"] : []),
  ];
  const notLoaded = unsupportedContributions(root, source, paths, importedHooks);
  const compatibility = {
    source: source.format,
    grade: notLoaded.length === 0 ? ("full" as const) : ("partial" as const),
    imported,
    notLoaded,
  };
  const contributes: Record<string, unknown> = { mcpServers: mcp.servers };
  if (paths.skills) contributes.skills = { path: "skills" };
  if (paths.commands) contributes.commands = { path: "commands" };
  if (paths.agents) contributes.agents = { path: "agents" };
  if (paths.hooks) contributes.hooks = { path: "hooks/hooks.json" };
  if (paths.context) contributes.context = { file: source.raw.contextFileName };
  return parseOmegaPluginManifest({
    manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
    id,
    name,
    version: externalVersion(source),
    description: nonEmptyString(source.raw.description) ?? `Imported ${source.format} plugin`,
    ...(nonEmptyString(source.raw.homepage) !== undefined
      ? { homepage: nonEmptyString(source.raw.homepage) }
      : {}),
    ...(nonEmptyString(source.raw.author) !== undefined
      ? { publisher: nonEmptyString(source.raw.author) }
      : {}),
    engines: { omega: "*" },
    config: mcp.config,
    contributes,
    compatibility,
  });
}

// Lifecycle hooks -----------------------------------------------------------------------------------------------------
// Only read and rewritten here, in the shape of `.omega/hooks.json`. Nothing of it runs before it went through the same
// parser and the same question to the person as a hook of the project (chat/lifecycle-hooks.ts, chat/folder-things.ts).

/** One command hook, as `.omega/hooks.json` has it. */
export interface ImportedPluginHook {
  readonly name: string;
  readonly matcher?: string | readonly string[];
  readonly type: "command";
  readonly command: string | readonly string[];
  readonly timeoutMs?: number;
}

/** One markdown prompt command discovered from an imported plugin's `commands/*.md` directory. */
export interface ImportedPluginCommand {
  readonly name: string;
  readonly summary: string;
}

/** Read prompt commands from an imported plugin's `commands/*.md` directory using the same naming rules as chat startup. */
export function readImportedPluginCommands(root: string): readonly ImportedPluginCommand[] {
  const dir = path.join(root, "commands");
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(".md"))
      .sort();
  } catch {
    return [];
  }
  const commands: ImportedPluginCommand[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    let prompt: string;
    try {
      prompt = readFileSync(path.join(dir, file), "utf8").trim();
    } catch {
      continue;
    }
    if (!prompt) continue;
    const rawName = path
      .basename(file, path.extname(file))
      .toLowerCase()
      .replace(/[^a-z0-9-]/gu, "-")
      .replace(/^-+|-+$/gu, "");
    if (!rawName || seen.has(rawName)) continue;
    seen.add(rawName);
    commands.push({ name: rawName, summary: `Imported command: ${rawName}` });
  }
  return commands;
}

/** Hooks that Omega can run are told about on their own, with their commands. */
export function withoutRunningHooks(contributions: readonly string[], root: string): readonly string[] {
  return contributions.filter((one) => one !== "hooks" || readImportedPluginHooks(root).count === 0);
}

/** Filter out imported contribution points that Omega actually loads (running hooks and imported markdown commands). */
export function withoutLoadedImportedContributions(
  contributions: readonly string[],
  root: string,
  isImported: boolean,
): readonly string[] {
  return contributions.filter((one) => {
    if (one === "hooks") return readImportedPluginHooks(root).count === 0;
    if (one === "commands" && isImported) return readImportedPluginCommands(root).length === 0;
    return true;
  });
}

/**
 * Re-evaluate a stored external plugin's compatibility summary against the live hook importer so
 * plugins installed before hook execution shipped do not keep reporting hooks as unimplemented.
 */
export function truthfulPluginCompatibility(
  compatibility: OmegaPluginManifest["compatibility"] | undefined,
  root: string,
): OmegaPluginManifest["compatibility"] | undefined {
  if (compatibility === undefined) return undefined;
  const hooks = readImportedPluginHooks(root);
  if (hooks.count === 0) return compatibility;
  const imported = compatibility.imported.includes("hooks")
    ? compatibility.imported
    : [...compatibility.imported, "hooks"];
  const notLoaded = [
    ...compatibility.notLoaded.filter((item) => item.contribution !== "hooks"),
    ...hooks.notLoaded,
  ];
  return {
    ...compatibility,
    grade: notLoaded.length === 0 ? "full" : "partial",
    imported,
    notLoaded,
  };
}

export interface ImportedPluginHooks {
  /** A document for `parseLifecycleHooksConfig`. */
  readonly config: { readonly hooks: Readonly<Record<string, readonly ImportedPluginHook[]>> };
  readonly count: number;
  /** What stays out, or is taken over otherwise than it was written, and why. */
  readonly notLoaded: readonly { readonly contribution: "hooks"; readonly path: string; readonly reason: string }[];
}

/** The events of the other tools, under the names that Omega gives the same moment. */
const HOOK_EVENTS: Readonly<Record<ExternalPluginFormat, Readonly<Record<string, string>>>> = {
  "claude-code": sameNames([
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
    "Notification",
  ]),
  codex: sameNames(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]),
  "gemini-cli": {
    SessionStart: "SessionStart",
    BeforeAgent: "UserPromptSubmit",
    BeforeTool: "PreToolUse",
    AfterTool: "PostToolUse",
    AfterAgent: "Stop",
    Notification: "Notification",
  },
};

/** Their tools, and the ones of Omega that do the same work. */
const HOOK_TOOLS: Readonly<Record<string, readonly string[]>> = {
  Bash: ["shell", "terminal_exec"],
  Edit: ["edit_file"],
  MultiEdit: ["edit_file"],
  Write: ["file_write"],
  Read: ["file_read"],
  Glob: ["find_files"],
  Grep: ["grep"],
  LS: ["file_list"],
  WebFetch: ["web_fetch", "web_fetch_many"],
  WebSearch: ["web_search"],
  apply_patch: ["edit_file", "file_write"],
  run_shell_command: ["shell", "terminal_exec"],
  replace: ["edit_file"],
  write_file: ["file_write"],
  read_file: ["file_read"],
  glob: ["find_files"],
  search_file_content: ["grep"],
  list_directory: ["file_list"],
  web_fetch: ["web_fetch", "web_fetch_many"],
  google_web_search: ["web_search"],
};

/** The longest a hook of Omega may take (chat/lifecycle-hooks.ts, MAX_HOOK_TIMEOUT_MS; plugin-import-hooks.test.ts holds them together). */
const HOOK_TIMEOUT_LIMIT_MS = 30_000;
const HOOK_FILE_LIMIT_BYTES = 256 * 1024;
/** Values of the other tools that nothing in Omega stands for: a hook that asks for one would get an empty text. */
const UNKNOWN_HOOK_VALUES = /\$\{?(CLAUDE_PLUGIN_DATA|CLAUDE_ENV_FILE|PLUGIN_DATA)\b/u;

function sameNames(names: readonly string[]): Readonly<Record<string, string>> {
  return Object.fromEntries(names.map((name) => [name, name]));
}

/** The hooks of the plugin at `root` that Omega can run, and every other one with the reason. It starts nothing. */
export function readImportedPluginHooks(
  root: string,
  source: ExternalPluginSource | undefined = readExternalPluginSource(root),
  platform: NodeJS.Platform = process.platform,
): ImportedPluginHooks {
  const hooks: Record<string, ImportedPluginHook[]> = {};
  const notLoaded: { contribution: "hooks"; path: string; reason: string }[] = [];
  if (source === undefined) return { config: { hooks }, count: 0, notLoaded };
  const events = HOOK_EVENTS[source.format];
  const plugin = externalName(source, root);
  let count = 0;
  for (const { file, raw } of hookDocuments(root, source, notLoaded)) {
    const leaveOut = (where: string, reason: string): void =>
      void notLoaded.push({ contribution: "hooks", path: `${file} ${where}`, reason });
    const byEvent = isRecord(ownField(raw, "hooks")) ? ownField(raw, "hooks") : raw;
    for (const [event, rules] of Object.entries(byEvent as Record<string, unknown>)) {
      if (byEvent === raw && !Array.isArray(rules)) continue; // "description" and the like beside the events
      const here = ownField(events, event);
      if (here === undefined) {
        leaveOut(event, "Omega has no such moment");
        continue;
      }
      if (!Array.isArray(rules)) {
        leaveOut(event, "it is no list of hooks");
        continue;
      }
      for (const [at, rule] of rules.entries()) {
        const where = `${event}[${at}]`;
        if (!isRecord(rule)) {
          leaveOut(where, "it is no hook");
          continue;
        }
        const isAboutTools = here === "PreToolUse" || here.startsWith("PostToolUse");
        const written = ownField(rule, "matcher");
        const { matcher, unknown } = isAboutTools ? hookTools(written) : hookMatcher(here, written);
        if (matcher === null) {
          leaveOut(where, `Omega has no tool for its matcher ${JSON.stringify(written)}`);
          continue;
        }
        if (unknown.length > 0) leaveOut(where, `it is loaded, but Omega has no tool for ${unknown.map((one) => JSON.stringify(one)).join(", ")} in its matcher`);
        const nested = ownField(rule, "hooks");
        for (const [n, hook] of (Array.isArray(nested) ? nested : [rule]).entries()) {
          const one = Array.isArray(nested) ? `${where}.hooks[${n}]` : where;
          const command = isRecord(hook) ? hookCommand(hook, root, platform) : { reason: "it is no hook" };
          if ("reason" in command) {
            leaveOut(one, command.reason);
            continue;
          }
          const timeoutMs = hookTimeout(hook as Record<string, unknown>, source.format);
          if (timeoutMs !== undefined && timeoutMs > HOOK_TIMEOUT_LIMIT_MS)
            leaveOut(one, `it is loaded, but may take ${HOOK_TIMEOUT_LIMIT_MS / 1000} s here and not ${Math.round(timeoutMs / 1000)} s`);
          (hooks[here] ??= []).push({
            name: hookName(plugin, event),
            ...(matcher !== undefined ? { matcher } : {}),
            type: "command",
            command: command.command,
            ...(timeoutMs !== undefined ? { timeoutMs: Math.min(timeoutMs, HOOK_TIMEOUT_LIMIT_MS) } : {}),
          });
          count += 1;
        }
      }
    }
  }
  return { config: { hooks }, count, notLoaded };
}

/** At most 120 signs, which is all that `.omega/hooks.json` takes. */
const hookName = (plugin: string, event: string): string => [...`${plugin}: ${event}`].filter((_, at) => at < 120).join("");

/** The files with hooks: the usual one, and what the manifest names or holds itself. A file outside the plugin is none of it. */
function hookDocuments(
  root: string,
  source: ExternalPluginSource,
  notLoaded: { contribution: "hooks"; path: string; reason: string }[],
): readonly { readonly file: string; readonly raw: Record<string, unknown> }[] {
  const documents: { file: string; raw: Record<string, unknown> }[] = [];
  const read = new Set<string>();
  const add = (named: string, isNamed: boolean): void => {
    const file = path.normalize(named);
    if (read.has(file)) return;
    read.add(file);
    const leaveOut = (reason: string): void => void notLoaded.push({ contribution: "hooks", path: file, reason });
    const place = insideOf(root, file);
    if (place === undefined) {
      if (isNamed || existsSync(path.join(root, file))) leaveOut("the file is missing, or lies outside the plugin");
      return;
    }
    const raw = statSync(place).size > HOOK_FILE_LIMIT_BYTES ? undefined : readJson(place);
    if (raw === undefined) leaveOut("the file is no JSON object, or is too large");
    else documents.push({ file, raw });
  };
  add(path.join("hooks", "hooks.json"), false);
  add("hooks.json", false);
  const named = ownField(source.raw, "hooks");
  for (const one of Array.isArray(named) ? named : [named]) {
    if (typeof one === "string") add(one, true);
    else if (isRecord(one)) documents.push({ file: path.relative(root, source.file), raw: one });
  }
  return documents;
}

/** `relative` below `root`, links followed. Undefined when it is not there or leads out. */
function insideOf(root: string, relative: string): string | undefined {
  try {
    const top = realpathSync(root);
    const place = realpathSync(path.resolve(top, relative));
    const way = path.relative(top, place);
    return way === ".." || way.startsWith(`..${path.sep}`) || path.isAbsolute(way) ? undefined : place;
  } catch {
    return undefined;
  }
}

const isForAll = (matcher: unknown): boolean => matcher === undefined || matcher === "" || matcher === "*" || matcher === ".*";

/** `matcher` undefined: every tool; null: none that Omega has. `unknown`: the parts of it that have no counterpart. */
interface HookMatcher {
  readonly matcher: string | readonly string[] | undefined | null;
  readonly unknown: readonly string[];
}

/** A guard for some tools that Omega has and some that it has not runs for the first ones: without it those would have no guard at all. */
function hookTools(matcher: unknown): HookMatcher {
  if (isForAll(matcher)) return { matcher: undefined, unknown: [] };
  if (typeof matcher !== "string") return { matcher: null, unknown: [] };
  const names = new Set<string>();
  const unknown: string[] = [];
  for (const part of matcher.split("|").map((one) => one.trim())) {
    const tools = ownField(HOOK_TOOLS, part);
    if (tools === undefined) unknown.push(part);
    else for (const name of tools) names.add(name);
  }
  if (names.size === 0) return { matcher: null, unknown };
  return { matcher: names.size === 1 ? [...names][0]! : [...names], unknown };
}

/** The matcher of a moment that is about no tool. Omega has one such moment, the start of a chat, and calls it by no more than that. */
const hookMatcher = (event: string, matcher: unknown): HookMatcher => ({
  matcher: isForAll(matcher) || (event === "SessionStart" && typeof matcher === "string" && matcher.split("|").includes("startup")) ? undefined : null,
  unknown: [],
});

function hookTimeout(hook: Record<string, unknown>, format: ExternalPluginFormat): number | undefined {
  const given = ownField(hook, "timeout");
  if (typeof given !== "number" || !Number.isFinite(given) || given <= 0) return undefined;
  return Math.max(1, Math.round(format === "gemini-cli" ? given : given * 1000)); // the others count in seconds
}

/** A text in single quotes for `sh`: nothing in it has a meaning there. */
const inShellQuotes = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The line as the other tool would run it. There a plugin finds its folder and the project in the environment; a hook of Omega gets
 * a clean one, so the line sets them itself, in quotes, and stays as it was written.
 */
function hookCommand(
  hook: Record<string, unknown>,
  root: string,
  platform: NodeJS.Platform,
): { readonly command: string | readonly string[] } | { readonly reason: string } {
  const type = ownField(hook, "type");
  if (type !== undefined && type !== "command") return { reason: `Omega runs only commands, and this is ${JSON.stringify(type)}` };
  const written = ownField(hook, "command");
  const args = ownField(hook, "args");
  if (typeof written !== "string" || written.trim() === "" || written.includes("\u0000")) return { reason: "it has no command" };
  if (args !== undefined) return { reason: "it has its arguments apart from the command" };
  const unknown = UNKNOWN_HOOK_VALUES.exec(written)?.[1];
  if (unknown !== undefined) return { reason: `it needs ${unknown}, which Omega does not have` };
  if (platform === "win32") return { reason: "on Windows Omega does not run the hooks of plugins for other tools" };
  const line = written.replaceAll("${/}", "/").replaceAll("${workspacePath}", "${OMEGA_WORKSPACE_ROOT}");
  const folder = inShellQuotes(root);
  const names = ["CLAUDE_PLUGIN_ROOT", "CODEX_PLUGIN_ROOT", "PLUGIN_ROOT", "extensionPath"];
  const set = [...names.map((name) => `${name}=${folder}`), `CLAUDE_PROJECT_DIR="$OMEGA_WORKSPACE_ROOT"`, `GEMINI_PROJECT_DIR="$OMEGA_WORKSPACE_ROOT"`];
  const whole = [set.join(" "), "export CLAUDE_PLUGIN_ROOT CODEX_PLUGIN_ROOT PLUGIN_ROOT extensionPath CLAUDE_PROJECT_DIR GEMINI_PROJECT_DIR", line].join("\n");
  return whole.length > HOOK_COMMAND_LIMIT ? { reason: `its command is longer than ${HOOK_COMMAND_LIMIT} signs` } : { command: ["sh", "-c", whole] };
}

/** Less than MAX_HOOK_COMMAND_CHARS of chat/lifecycle-hooks.ts, with `sh -c` in it. */
const HOOK_COMMAND_LIMIT = 4_000;

// Marketplaces --------------------------------------------------------------------------------------------------------
// A marketplace is a repository with `.claude-plugin/marketplace.json`, which names plugins and where each of them lies. What is
// found here is only a folder: `omega plugins add` shows it, asks and keeps its fingerprint as for any other folder.

/** `owner/repo:plugin`, with a branch or tag behind `#`; or a folder of this computer in place of the repository. */
export interface MarketplaceReference {
  readonly repository?: { readonly url: string; readonly label: string; readonly ref?: string };
  readonly folder?: string;
  readonly plugin: string;
}

const REPOSITORY = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_][A-Za-z0-9._-]*)$/u;
const GIT_REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u;
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

const gitHub = (repository: string): string => `https://github.com/${repository}.git`;
const isRef = (ref: string): boolean => regExpTest(GIT_REF, ref) && !ref.includes("..");

/** Undefined for a text that names no plugin of a marketplace: a folder, or an entry of the Hub. */
export function parseMarketplaceReference(value: string, cwd: string = process.cwd()): MarketplaceReference | undefined {
  const cut = value.lastIndexOf(":");
  const plugin = value.substring(cut + 1);
  const [place = "", ref, ...more] = value.substring(0, Math.max(0, cut)).split("#");
  if (cut <= 0 || value.startsWith("hub:") || !regExpTest(PLUGIN_NAME, plugin) || more.length > 0) return undefined;
  if (/^\.{0,2}[\\/]/u.test(place) || /^[A-Za-z]:[\\/]/u.test(place) || place === "." || place === "..")
    return ref === undefined ? { folder: path.resolve(cwd, place), plugin } : undefined;
  if (!regExpTest(REPOSITORY, place) || (ref !== undefined && !isRef(ref))) return undefined;
  return { repository: { url: gitHub(place), label: place, ...(ref !== undefined ? { ref } : {}) }, plugin };
}

export type MarketplaceEntry =
  /** A folder of the marketplace itself. */
  | { readonly kind: "folder"; readonly root: string }
  /** Another repository, and the folder in it. */
  | { readonly kind: "repository"; readonly url: string; readonly ref?: string; readonly folder: string }
  | { readonly kind: "none"; readonly reason: string };

/** Where the marketplace at `root` says that `plugin` lies. It reads one file and follows nothing out of `root`. */
export function findMarketplacePlugin(root: string, plugin: string): MarketplaceEntry {
  const none = (reason: string): MarketplaceEntry => ({ kind: "none", reason });
  const file = [".claude-plugin", ".codex-plugin", path.join(".agents", "plugins")]
    .map((folder) => insideOf(root, path.join(folder, "marketplace.json")))
    .find((one) => one !== undefined);
  const market = file === undefined ? undefined : readJson(file);
  const listed = market === undefined ? undefined : ownField(market, "plugins");
  if (!Array.isArray(listed)) return none("it has no .claude-plugin/marketplace.json with a list of plugins");
  const entries = listed.filter(isRecord);
  const entry = entries.find((one) => ownField(one, "name") === plugin);
  if (entry === undefined) {
    const names = entries.map((one) => ownField(one, "name")).filter((name): name is string => typeof name === "string" && regExpTest(PLUGIN_NAME, name));
    return none(`it has no plugin named ${plugin}. It has: ${names.filter((_, at) => at < 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}`);
  }
  const source = ownField(entry, "source");
  if (typeof source === "string") {
    const metadata = ownField(market!, "metadata");
    const base = isRecord(metadata) ? nonEmptyString(ownField(metadata, "pluginRoot")) : undefined;
    const place = insideOf(root, base !== undefined && !source.startsWith("./") ? path.join(base, source) : source);
    return place === undefined || !statSync(place).isDirectory()
      ? none(`the folder of ${plugin} is missing, or lies outside the marketplace`)
      : { kind: "folder", root: place };
  }
  if (!isRecord(source)) return none(`it does not say where ${plugin} lies`);
  const kind = ownField(source, "source");
  const repository = nonEmptyString(ownField(source, "repo"));
  const address = nonEmptyString(ownField(source, "url"));
  const url = repository !== undefined && regExpTest(REPOSITORY, repository) ? gitHub(repository) : address !== undefined && isPlainHttps(address) ? address : undefined;
  if ((kind !== "github" && kind !== "url" && kind !== "git-subdir") || url === undefined)
    return none(`${plugin} comes from a source that Omega does not take plugins from (${JSON.stringify(kind)})`);
  const ref = nonEmptyString(ownField(source, "sha")) ?? nonEmptyString(ownField(source, "ref"));
  if (ref !== undefined && !isRef(ref)) return none(`the version of ${plugin} is no name of a branch, a tag or a commit`);
  return { kind: "repository", url, ...(ref !== undefined ? { ref } : {}), folder: nonEmptyString(ownField(source, "path")) ?? "." };
}

/** An address with https and nothing in it that signs in. */
function isPlainHttps(address: string): boolean {
  try {
    const { protocol, username, password } = new URL(address);
    return protocol === "https:" && username === "" && password === "";
  } catch {
    return false;
  }
}

/** Runs git in `cwd` and gives what it printed. */
export type MarketplaceGit = (args: readonly string[], cwd: string) => Promise<string>;

export type MarketplacePluginFolder =
  | { readonly ok: true; readonly root: string; /** The folder made for it, to delete when the person says no. Absent for one of theirs. */ readonly made?: string; readonly commit?: string }
  | { readonly ok: false; readonly reason: string };

/**
 * The folder of a marketplace's plugin on this computer. A repository is fetched into a new folder below `into`, without its
 * history, its submodules or any program of its own; the plugin stays there, because an installed plugin runs from its folder.
 */
export async function fetchMarketplacePlugin(
  reference: MarketplaceReference,
  options: { readonly into: string; readonly git?: MarketplaceGit },
): Promise<MarketplacePluginFolder> {
  const { plugin, repository } = reference;
  const git = options.git ?? runGit;
  const made: string[] = [];
  const fetchInto = async (url: string, ref: string | undefined): Promise<{ readonly root: string; readonly commit: string }> => {
    mkdirSync(options.into, { recursive: true, mode: 0o700 });
    const root = mkdtempSync(path.join(options.into, `${safeToken(plugin, "plugin")}-`));
    made.push(root);
    await git(["init", "--quiet"], root);
    await git(["fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", url, ref ?? "HEAD"], root);
    await git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], root);
    const commit = (await git(["rev-parse", "HEAD"], root)).trim();
    if (ref !== undefined && regExpTest(COMMIT, ref) && ref !== commit) throw new Error(`it gave another version than ${ref}`);
    return { root, commit };
  };
  const discard = (kept?: string): void => {
    for (const folder of made) if (folder !== kept) rmSync(folder, { recursive: true, force: true });
  };
  const label = repository?.label ?? reference.folder ?? "";
  try {
    const market = repository === undefined ? undefined : await fetchInto(repository.url, repository.ref);
    const entry = findMarketplacePlugin(market?.root ?? reference.folder!, plugin);
    if (entry.kind === "none") {
      discard();
      return { ok: false, reason: `${label}: ${entry.reason}` };
    }
    const own = entry.kind === "repository" ? await fetchInto(entry.url, entry.ref) : market;
    const root = entry.kind === "folder" ? entry.root : insideOf(own!.root, entry.folder);
    if (root === undefined || !statSync(root).isDirectory()) {
      discard();
      return { ok: false, reason: `${label}: the folder of ${plugin} is missing, or lies outside its repository` };
    }
    discard(own?.root);
    return { ok: true, root, ...(own !== undefined ? { made: own.root, commit: own.commit } : {}) };
  } catch (error) {
    discard();
    return { ok: false, reason: `${label} could not be fetched: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}` };
  }
}

const GIT_LIMIT_MS = 120_000;

/** Loaded when it is needed: this module is read at each start, and hardly any start fetches something. */
async function runGit(args: readonly string[], cwd: string): Promise<string> {
  const { execGit } = await import("./chat/git-exec.js");
  return execGit(args, { cwd, timeoutMs: GIT_LIMIT_MS, env: { GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" } });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { maskCaughtErrorText } from "./environment-variable-name.js";
import { regExpTest } from "./own-fields.js";
