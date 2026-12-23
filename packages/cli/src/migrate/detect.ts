import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectLocalAgentImportables } from "../import/local-agent-scan.js";
import { normalizeMcpServer, type McpReferenceContext } from "../import/mcp-normalize.js";
import { SettingsJsonError, normalizeInstructionText, parseSettingsJson } from "../import/read-helpers.js";
import { carriesKey, shownAddress, shownCommand } from "../import/settings-secrets.js";
import type { AgentImportables, ImportedMcpServer } from "../import/types.js";
import { carryServer } from "./chat-takeover.js";
import { withoutSecretsInTexts } from "./mcp-secrets.js";
import type {
  DetectedFrameworkConfig,
  DetectedInstruction,
  DetectedMcpServer,
  DetectedMigrationSource,
  DetectedProviderPref,
  DetectedRuleOrHook,
  MigrationDetectionReport,
  MigrationSourceId
} from "./types.js";

const SOURCE_LABELS: Readonly<Record<MigrationSourceId, string>> = {
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  codex: "Codex CLI",
  cursor: "Cursor",
  windsurf: "Windsurf",
  "gemini-cli": "Gemini CLI",
  "claude-desktop": "Claude Desktop",
  vscode: "VS Code",
  langgraph: "LangGraph",
  crewai: "CrewAI",
  mem0: "Mem0",
  composio: "Composio"
};

const SECRET_KEY_RE = /key|token|secret|password|passwd|auth|bearer|credential|cookie|pass$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPathWithinRoot(candidatePath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isConfinedNonSymlinkPath(filePath: string, allowedRoots?: readonly string[]): boolean {
  if (filePath.includes("\0")) return false;
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink()) return false;
    if (allowedRoots && allowedRoots.length > 0) {
      const canonicalFile = realpathSync(filePath);
      const contained = allowedRoots.some((root) => {
        try {
          const canonicalRoot = realpathSync(root);
          return isPathWithinRoot(canonicalFile, canonicalRoot);
        } catch {
          return false;
        }
      });
      if (!contained) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readTextSafe(filePath: string, allowedRoots?: readonly string[]): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    if (!isConfinedNonSymlinkPath(filePath, allowedRoots)) return undefined;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 2_000_000) return undefined;
    return readTextFileSync(filePath);
  } catch {
    return undefined;
  }
}

/** `warnings` gets one line when the file is there but broken; it names the place and never quotes the file. */
function readJsonSafe(filePath: string, allowedRoots?: readonly string[], warnings?: string[]): Record<string, unknown> | undefined {
  const raw = readTextSafe(filePath, allowedRoots);
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed = parseSettingsJson(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SettingsJsonError) warnings?.push(`${filePath} was not read: ${error.message}. Correct it, then run this again.`);
    return undefined;
  }
}

function displayRelPath(filePath: string, workspaceRoot: string, homeDir: string): string {
  const abs = path.resolve(filePath);
  const absWs = path.resolve(workspaceRoot);
  const absHome = path.resolve(homeDir);
  if (abs.startsWith(absWs + path.sep) || abs === absWs) {
    return path.relative(absWs, abs) || ".";
  }
  if (abs.startsWith(absHome + path.sep)) {
    return `~/${path.relative(absHome, abs)}`;
  }
  return abs;
}

/**
 * Convert an arbitrary env map into a safe reference map:
 * - Already `${VAR}` references are preserved. `$VAR` is one only in Gemini CLI, whose reader writes it as `${VAR}`.
 * - Secret-looking keys or raw credential values are NEVER copied literally; they become `${KEY}`.
 * - Benign non-secret values (like `NODE_ENV=production`) are preserved safely.
 */
function sanitizeEnvMap(rawEnv: unknown): {
  readonly envKeys: readonly string[];
  readonly safeEnv: Readonly<Record<string, string>>;
} {
  if (!isRecord(rawEnv)) return { envKeys: [], safeEnv: {} };
  const keys: string[] = [];
  const safeEnv: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawEnv)) {
    if (typeof val !== "string") continue;
    keys.push(key);
    const trimmed = val.trim();
    if (/^(?:\$\{(?:env:)?[A-Z0-9_]+\}|\{env:[A-Z0-9_]+\})$/i.test(trimmed)) {
      safeEnv[key] = trimmed;
    } else if (SECRET_KEY_RE.test(key) || trimmed.length >= 20 || trimmed.includes(":-") || carriesKey(key, trimmed)) {
      safeEnv[key] = `\${${key}}`;
    } else {
      safeEnv[key] = trimmed;
    }
  }
  return { envKeys: keys, safeEnv };
}

/**
 * A server as the screen, `--json` and `.omega/mcp.json` show it. A key can stand anywhere in an address or an
 * argument, so only the program or the host is shown, and always as written: a reference stays a name.
 */
function describeServer(sourceId: MigrationSourceId, sourcePath: string, server: ImportedMcpServer, fromFolder: boolean): DetectedMcpServer {
  const { command, url, env } = server.written ?? {};
  const { envKeys, safeEnv } = sanitizeEnvMap(env);
  const detected: DetectedMcpServer = {
    sourceId,
    sourcePath,
    name: server.name,
    transport: server.url === undefined ? "stdio" : server.remoteTransport === "sse" ? "sse" : "http",
    ...(command !== undefined ? { command: shownCommand(command, existsSync) } : {}),
    ...(url !== undefined ? { url: shownAddress(url) } : {}),
    envKeys,
    safeEnv,
    ...(fromFolder ? { fromFolder } : {})
  };
  carryServer(detected, server);
  return detected;
}

/** What every detector needs besides the two folders. */
interface DetectContext {
  readonly references: McpReferenceContext;
  readonly warnings: string[];
}

function extractMcpServersFromRecord(
  sourceId: MigrationSourceId,
  sourcePath: string,
  container: unknown,
  context: DetectContext
): DetectedMcpServer[] {
  if (!isRecord(container)) return [];
  const fromFolder = isPathWithinRoot(sourcePath, context.references.workspaceRoot!);
  const references = { ...context.references, fromFolder, ...(sourceId === "gemini-cli" ? { shortReferences: true } : {}) };
  return Object.entries(container).flatMap(([name, rawEntry]) => {
    const server = normalizeMcpServer(name, rawEntry, references);
    return server === undefined ? [] : [describeServer(sourceId, sourcePath, server, fromFolder)];
  });
}

/**
 * Lightweight, zero-dependency TOML reader for `~/.codex/config.toml` supporting:
 * - top-level `key = "value"` (`model`, `model_provider`)
 * - `[mcp_servers.<name>]` and `[mcp_servers.<name>.env]` sections
 */
export function parseSimpleCodexToml(raw: string): {
  readonly model?: string;
  readonly provider?: string;
  readonly mcpServers: Record<string, { command?: string; args?: string[]; url?: string; env?: Record<string, string> }>;
} {
  let model: string | undefined;
  let provider: string | undefined;
  const mcpServers: Record<string, { command?: string; args?: string[]; url?: string; env?: Record<string, string> }> = {};
  let section = "";

  const stripQuotes = (v: string): string => {
    const t = v.trim();
    if ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };

  for (const rawLine of raw.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (!line) continue;
    const secMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (secMatch) {
      section = secMatch[1]!.trim();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/u.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1]!.trim();
    const valRaw = kvMatch[2]!.trim();

    if (section === "") {
      if (key === "model") model = stripQuotes(valRaw);
      if (key === "model_provider" || key === "provider") provider = stripQuotes(valRaw);
      continue;
    }

    const mcpMatch = /^mcp_servers\.([A-Za-z0-9_-]+)(?:\.(env))?$/u.exec(section);
    if (mcpMatch) {
      const srvName = mcpMatch[1]!;
      const sub = mcpMatch[2];
      const srv = (mcpServers[srvName] ??= {});
      if (sub === "env") {
        srv.env ??= {};
        srv.env[key] = stripQuotes(valRaw);
      } else if (key === "command") {
        srv.command = stripQuotes(valRaw);
      } else if (key === "url") {
        srv.url = stripQuotes(valRaw);
      } else if (key === "args" && valRaw.startsWith("[") && valRaw.endsWith("]")) {
        const inner = valRaw.slice(1, -1).trim();
        srv.args = inner.length === 0
          ? []
          : inner.split(",").map((part) => stripQuotes(part)).filter((part) => part.length > 0);
      }
    }
  }

  return {
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    mcpServers
  };
}

function makeInstruction(
  sourceId: MigrationSourceId,
  filePath: string,
  title: string,
  content: string,
  workspaceRoot: string,
  homeDir: string
): DetectedInstruction {
  const trimmed = content.trim();
  // Outside the open folder; or, when that folder is the home folder, inside another tool's folder there.
  const own = !isPathWithinRoot(filePath, workspaceRoot) ||
    (isPathWithinRoot(homeDir, workspaceRoot) && isPathWithinRoot(filePath, homeDir) && path.dirname(filePath) !== workspaceRoot);
  return {
    ...(own ? { own } : {}),
    sourceId,
    sourcePath: filePath,
    displayPath: displayRelPath(filePath, workspaceRoot, homeDir),
    title,
    content: trimmed,
    chars: trimmed.length,
    lines: trimmed.length === 0 ? 0 : trimmed.split(/\r?\n/u).length
  };
}

function listFilesWithExt(dirPath: string, ext: string, allowedRoots?: readonly string[]): string[] {
  try {
    if (!existsSync(dirPath)) return [];
    if (!isConfinedNonSymlinkPath(dirPath, allowedRoots)) return [];
    const st = statSync(dirPath);
    if (!st.isDirectory()) return [];
    return readdirSync(dirPath)
      .filter((name) => name.toLowerCase().endsWith(ext))
      .sort()
      .map((name) => path.join(dirPath, name))
      .filter((full) => isConfinedNonSymlinkPath(full, allowedRoots));
  } catch {
    return [];
  }
}

function detectClaudeCode(workspaceRoot: string, homeDir: string, context: DetectContext): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];
  const providerPrefs: DetectedProviderPref[] = [];

  const settingsCandidates: readonly { readonly p: string; readonly root: string }[] = [
    { p: path.join(homeDir, ".claude", "settings.json"), root: homeDir },
    { p: path.join(workspaceRoot, ".claude", "settings.json"), root: workspaceRoot }
  ];
  for (const { p, root } of settingsCandidates) {
    const json = readJsonSafe(p, [root], root === workspaceRoot ? context.warnings : undefined);
    if (!json) continue;
    files.push(p);
    if (typeof json["model"] === "string" && json["model"].trim().length > 0) {
      providerPrefs.push({
        sourceId: "claude-code",
        sourcePath: p,
        provider: "anthropic",
        model: json["model"].trim()
      });
    }
    if (isRecord(json["hooks"])) {
      for (const [hookEvent, hookSpec] of Object.entries(json["hooks"])) {
        rulesAndHooks.push({
          sourceId: "claude-code",
          sourcePath: p,
          kind: "hook",
          name: hookEvent,
          summary: `Claude Code hook (${hookEvent})`,
          payload: { event: hookEvent, spec: withoutSecretsInTexts(hookSpec) }
        });
      }
    }
    if (isRecord(json["permissions"])) {
      const allow = Array.isArray(json["permissions"]["allow"]) ? json["permissions"]["allow"] : [];
      const deny = Array.isArray(json["permissions"]["deny"]) ? json["permissions"]["deny"] : [];
      if (allow.length > 0 || deny.length > 0) {
        rulesAndHooks.push({
          sourceId: "claude-code",
          sourcePath: p,
          kind: "permission",
          name: "claude-permissions",
          summary: `${allow.length} allow / ${deny.length} deny rules`,
          payload: { allow: withoutSecretsInTexts(allow), deny: withoutSecretsInTexts(deny) }
        });
      }
    }
    if (isRecord(json["mcpServers"])) {
      mcpServers.push(...extractMcpServersFromRecord("claude-code", p, json["mcpServers"], context));
    }
  }

  for (const { p: mdPath, root } of [
    { p: path.join(workspaceRoot, "CLAUDE.md"), root: workspaceRoot },
    { p: path.join(homeDir, ".claude", "CLAUDE.md"), root: homeDir }
  ]) {
    const text = readTextSafe(mdPath, [root]);
    if (text !== undefined && text.trim().length > 0) {
      files.push(mdPath);
      instructions.push(makeInstruction("claude-code", mdPath, "Claude Code Instructions", text, workspaceRoot, homeDir));
    }
  }

  for (const { p: mcpPath, root } of [
    { p: path.join(workspaceRoot, ".mcp.json"), root: workspaceRoot },
    { p: path.join(homeDir, ".claude.json"), root: homeDir }
  ]) {
    const json = readJsonSafe(mcpPath, [root], root === workspaceRoot ? context.warnings : undefined);
    if (!json) continue;
    const servers = extractMcpServersFromRecord("claude-code", mcpPath, json["mcpServers"], context);
    if (servers.length > 0) {
      files.push(mcpPath);
      mcpServers.push(...servers);
    }
  }

  for (const { p: cmdDir, root } of [
    { p: path.join(workspaceRoot, ".claude", "commands"), root: workspaceRoot },
    { p: path.join(homeDir, ".claude", "commands"), root: homeDir }
  ]) {
    for (const cmdFile of listFilesWithExt(cmdDir, ".md", [root])) {
      const text = readTextSafe(cmdFile, [root]);
      if (text === undefined) continue;
      files.push(cmdFile);
      const base = path.basename(cmdFile, ".md");
      rulesAndHooks.push({
        sourceId: "claude-code",
        sourcePath: cmdFile,
        kind: "command",
        name: `/${base}`,
        summary: `Custom slash command (${text.trim().split(/\r?\n/u)[0]?.slice(0, 64) ?? base})`,
        payload: { name: base, body: text.trim() }
      });
    }
  }

  return {
    id: "claude-code",
    label: SOURCE_LABELS["claude-code"],
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks,
    providerPrefs,
    frameworkConfigs: []
  };
}

function detectOpenCode(workspaceRoot: string, homeDir: string, context: DetectContext): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];
  const providerPrefs: DetectedProviderPref[] = [];

  const configCandidates: readonly { readonly p: string; readonly root: string }[] = [
    { p: path.join(workspaceRoot, "opencode.json"), root: workspaceRoot },
    { p: path.join(workspaceRoot, "opencode.jsonc"), root: workspaceRoot },
    { p: path.join(workspaceRoot, ".opencode", "opencode.json"), root: workspaceRoot },
    { p: path.join(workspaceRoot, ".opencode", "opencode.jsonc"), root: workspaceRoot },
    { p: path.join(homeDir, ".config", "opencode", "opencode.json"), root: homeDir }
  ];

  for (const { p: cfgPath, root } of configCandidates) {
    const json = readJsonSafe(cfgPath, [root], root === workspaceRoot ? context.warnings : undefined);
    if (!json) continue;
    files.push(cfgPath);
    if (typeof json["model"] === "string" && json["model"].trim().length > 0) {
      const rawModel = json["model"].trim();
      const slash = rawModel.indexOf("/");
      providerPrefs.push({
        sourceId: "opencode",
        sourcePath: cfgPath,
        ...(slash > 0 ? { provider: rawModel.slice(0, slash), model: rawModel } : { model: rawModel })
      });
    }
    const mcpContainer = isRecord(json["mcp"]) && isRecord(json["mcp"]["servers"]) ? json["mcp"]["servers"] : json["mcp"] ?? json["mcpServers"];
    mcpServers.push(...extractMcpServersFromRecord("opencode", cfgPath, mcpContainer, context));

    if (Array.isArray(json["instructions"])) {
      for (const item of json["instructions"]) {
        if (typeof item !== "string") continue;
        const resolved = path.isAbsolute(item) ? item : path.resolve(workspaceRoot, item);
        const text = readTextSafe(resolved, [workspaceRoot]);
        if (text !== undefined && text.trim().length > 0) {
          files.push(resolved);
          instructions.push(makeInstruction("opencode", resolved, `OpenCode Instruction (${path.basename(resolved)})`, text, workspaceRoot, homeDir));
        }
      }
    }
  }

  const openCodeDir = path.join(workspaceRoot, ".opencode");
  for (const sub of ["commands", "agent", "agents"]) {
    for (const md of listFilesWithExt(path.join(openCodeDir, sub), ".md", [workspaceRoot])) {
      const text = readTextSafe(md, [workspaceRoot]);
      if (text === undefined) continue;
      files.push(md);
      const base = path.basename(md, ".md");
      rulesAndHooks.push({
        sourceId: "opencode",
        sourcePath: md,
        kind: sub === "commands" ? "command" : "rule",
        name: sub === "commands" ? `/${base}` : base,
        summary: `OpenCode ${sub} definition`,
        payload: { sub, name: base, body: text.trim() }
      });
    }
  }

  return {
    id: "opencode",
    label: SOURCE_LABELS.opencode,
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks,
    providerPrefs,
    frameworkConfigs: []
  };
}

function detectCodex(workspaceRoot: string, homeDir: string, context: DetectContext): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const providerPrefs: DetectedProviderPref[] = [];

  const tomlPath = path.join(homeDir, ".codex", "config.toml");
  const rawToml = readTextSafe(tomlPath, [homeDir]);
  if (rawToml !== undefined) {
    files.push(tomlPath);
    const parsed = parseSimpleCodexToml(rawToml);
    if (parsed.model || parsed.provider) {
      providerPrefs.push({
        sourceId: "codex",
        sourcePath: tomlPath,
        ...(parsed.provider !== undefined ? { provider: parsed.provider } : { provider: "openai" }),
        ...(parsed.model !== undefined ? { model: parsed.model } : {})
      });
    }
    mcpServers.push(...extractMcpServersFromRecord("codex", tomlPath, parsed.mcpServers, context));
  }

  for (const { p: agentsMd, root } of [
    { p: path.join(workspaceRoot, "AGENTS.md"), root: workspaceRoot },
    { p: path.join(homeDir, ".codex", "AGENTS.md"), root: homeDir }
  ]) {
    const text = readTextSafe(agentsMd, [root]);
    if (text !== undefined && text.trim().length > 0) {
      files.push(agentsMd);
      instructions.push(makeInstruction("codex", agentsMd, "Codex AGENTS.md", text, workspaceRoot, homeDir));
    }
  }

  return {
    id: "codex",
    label: SOURCE_LABELS.codex,
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks: [],
    providerPrefs,
    frameworkConfigs: []
  };
}

function detectCursorOrWindsurf(
  id: "cursor" | "windsurf",
  workspaceRoot: string,
  homeDir: string,
  context: DetectContext
): DetectedMigrationSource {
  const files: string[] = [];
  const instructions: DetectedInstruction[] = [];
  const mcpServers: DetectedMcpServer[] = [];
  const rulesAndHooks: DetectedRuleOrHook[] = [];

  const rulesFile = path.join(workspaceRoot, id === "cursor" ? ".cursorrules" : ".windsurfrules");
  const rulesText = readTextSafe(rulesFile, [workspaceRoot]);
  if (rulesText !== undefined && rulesText.trim().length > 0) {
    files.push(rulesFile);
    instructions.push(makeInstruction(id, rulesFile, `${SOURCE_LABELS[id]} Rules`, rulesText, workspaceRoot, homeDir));
  }

  const dotDir = id === "cursor" ? ".cursor" : ".windsurf";
  for (const { p: mcpPath, root } of [
    { p: path.join(workspaceRoot, dotDir, "mcp.json"), root: workspaceRoot },
    { p: path.join(homeDir, dotDir, "mcp.json"), root: homeDir }
  ]) {
    const json = readJsonSafe(mcpPath, [root], root === workspaceRoot ? context.warnings : undefined);
    if (!json) continue;
    const servers = extractMcpServersFromRecord(id, mcpPath, json["mcpServers"] ?? json["servers"], context);
    if (servers.length > 0) {
      files.push(mcpPath);
      mcpServers.push(...servers);
    }
  }

  const mdcDir = path.join(workspaceRoot, dotDir, "rules");
  for (const ext of [".mdc", ".md"]) {
    for (const ruleFile of listFilesWithExt(mdcDir, ext, [workspaceRoot])) {
      const text = readTextSafe(ruleFile, [workspaceRoot]);
      if (text === undefined || text.trim().length === 0) continue;
      files.push(ruleFile);
      const base = path.basename(ruleFile);
      instructions.push(makeInstruction(id, ruleFile, `${SOURCE_LABELS[id]} Rule (${base})`, text, workspaceRoot, homeDir));
      rulesAndHooks.push({
        sourceId: id,
        sourcePath: ruleFile,
        kind: "rule",
        name: base,
        summary: `${SOURCE_LABELS[id]} scoped rule (${text.trim().split(/\r?\n/u).length} lines)`,
        payload: { file: base, chars: text.trim().length }
      });
    }
  }

  return {
    id,
    label: SOURCE_LABELS[id],
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions,
    mcpServers,
    rulesAndHooks,
    providerPrefs: [],
    frameworkConfigs: []
  };
}

function detectFrameworkSource(
  id: "langgraph" | "crewai" | "mem0" | "composio",
  workspaceRoot: string,
  homeDir: string
): DetectedMigrationSource {
  const files: string[] = [];
  const frameworkConfigs: DetectedFrameworkConfig[] = [];

  const candidates: Record<"langgraph" | "crewai" | "mem0" | "composio", readonly string[]> = {
    langgraph: [path.join(workspaceRoot, "langgraph.json")],
    crewai: [
      path.join(workspaceRoot, "crewai.yaml"),
      path.join(workspaceRoot, "crew.yaml"),
      path.join(workspaceRoot, "config", "agents.yaml"),
      path.join(workspaceRoot, "src", "config", "agents.yaml")
    ],
    mem0: [
      path.join(workspaceRoot, "mem0.json"),
      path.join(workspaceRoot, ".mem0", "config.json"),
      path.join(workspaceRoot, "mem0.yaml")
    ],
    composio: [
      path.join(workspaceRoot, "composio.json"),
      path.join(workspaceRoot, ".composio", "config.json"),
      path.join(homeDir, ".composio", "config.json")
    ]
  };

  for (const candidate of candidates[id]) {
    const allowedRoot = candidate.startsWith(homeDir + path.sep) ? homeDir : workspaceRoot;
    const text = readTextSafe(candidate, [allowedRoot]);
    if (text === undefined) continue;
    files.push(candidate);
    const json = candidate.endsWith(".json") ? readJsonSafe(candidate, [allowedRoot]) : undefined;
    let summary = `${SOURCE_LABELS[id]} configuration detected`;
    let metadata: Record<string, unknown> = { format: path.extname(candidate).slice(1) || "text", bytes: text.length };

    if (id === "langgraph" && json) {
      const graphs = isRecord(json["graphs"]) ? Object.keys(json["graphs"]) : [];
      summary = `LangGraph (${graphs.length} graph${graphs.length === 1 ? "" : "s"}: ${graphs.slice(0, 4).join(", ") || "none"})`;
      metadata = { graphs, dependenciesCount: Array.isArray(json["dependencies"]) ? json["dependencies"].length : 0 };
    } else if (id === "crewai") {
      const agentHeaders = text
        .split(/\r?\n/u)
        .filter((l) => /^[a-zA-Z0-9_-]+:\s*$/u.test(l))
        .map((l) => l.replace(/:\s*$/u, ""));
      summary = `CrewAI YAML (${agentHeaders.length} role/entry key${agentHeaders.length === 1 ? "" : "s"})`;
      metadata = { keys: agentHeaders.slice(0, 12) };
    } else if (id === "mem0") {
      const vectorStore = json && isRecord(json["vector_store"]) ? String(json["vector_store"]["provider"] ?? "configured") : "configured";
      summary = `Mem0 memory config (vector store: ${vectorStore}) → Omega BAR-Mem`;
      metadata = { vectorStore };
    } else if (id === "composio") {
      const apps = json && Array.isArray(json["apps"]) ? json["apps"].filter((x): x is string => typeof x === "string") : [];
      summary = `Composio toolkit (${apps.length > 0 ? apps.slice(0, 5).join(", ") : "config"}) → Omega 2,235 native tools`;
      metadata = { apps };
    }

    frameworkConfigs.push({
      sourceId: id,
      sourcePath: candidate,
      displayPath: displayRelPath(candidate, workspaceRoot, homeDir),
      summary,
      metadata
    });
  }

  return {
    id,
    label: SOURCE_LABELS[id],
    detected: files.length > 0,
    files: [...new Set(files)],
    instructions: [],
    mcpServers: [],
    rulesAndHooks: [],
    providerPrefs: [],
    frameworkConfigs
  };
}

/** A tool whose settings the import readers know, plus the one file it reads from the open folder. */
function detectBySettingsFile(id: "gemini-cli" | "vscode" | "claude-desktop", workspaceRoot: string, context: DetectContext): DetectedMigrationSource {
  const file = id === "claude-desktop" ? undefined : path.join(workspaceRoot, id === "vscode" ? ".vscode" : ".gemini", id === "vscode" ? "mcp.json" : "settings.json");
  const json = file === undefined ? undefined : readJsonSafe(file, [workspaceRoot], context.warnings);
  const mcpServers = json === undefined ? [] : extractMcpServersFromRecord(id, file!, json["servers"] ?? json["mcpServers"], context);
  return {
    id,
    label: SOURCE_LABELS[id],
    detected: mcpServers.length > 0,
    files: mcpServers.length > 0 ? [file!] : [],
    instructions: [],
    mcpServers,
    rulesAndHooks: [],
    providerPrefs: [],
    frameworkConfigs: []
  };
}

/** Add what the import readers found in the person's own settings. The plan decides about a name the folder has too. */
function withOwnSettings(source: DetectedMigrationSource, own: AgentImportables | undefined, workspaceRoot: string, homeDir: string): DetectedMigrationSource {
  if (own === undefined) return source;
  const mcpServers = own.mcpServers.map((server) => {
    const seen = source.mcpServers.find((item) => item.name === server.name && !isPathWithinRoot(item.sourcePath, workspaceRoot));
    return describeServer(source.id, seen?.sourcePath ?? own.configDir, server, false);
  });
  const names = new Set(mcpServers.map((server) => server.name));
  const known = new Set(source.instructions.map((item) => normalizeInstructionText(item.content)));
  const instructions = own.instructions.filter((item) => !known.has(item.content)).map((item) =>
    makeInstruction(source.id, path.join(own.id === "codex" ? own.configDir : homeDir, item.sourcePath), `${own.displayName} Instructions`, item.content, workspaceRoot, homeDir));
  const pref = source.providerPrefs.length === 0 ? own.modelPref : undefined;
  const files = [...source.files, ...instructions.map((item) => item.sourcePath)];
  const added = mcpServers.length > 0 || instructions.length > 0 || pref !== undefined;
  return {
    ...source,
    detected: source.detected || added,
    files: added && files.length === 0 ? [own.configDir] : files,
    instructions: [...source.instructions, ...instructions],
    mcpServers: [...mcpServers, ...source.mcpServers.filter((server) => !names.has(server.name) || (server.fromFolder === true && workspaceRoot !== homeDir))],
    providerPrefs: pref === undefined ? source.providerPrefs : [{
      sourceId: source.id,
      sourcePath: path.join(own.configDir, path.basename(pref.sourcePath)),
      ...(pref.provider !== undefined ? { provider: pref.provider } : {}),
      model: pref.model
    }]
  };
}

/**
 * Auto-detect existing local & project setups across Claude Code, OpenCode, Codex CLI,
 * Cursor, Windsurf, Gemini CLI, Claude Desktop, VS Code, LangGraph, CrewAI, Mem0, and Composio.
 *
 * Strictly READ-ONLY: never creates, edits, or touches any source file.
 */
export function detectMigrationSources(options: {
  readonly workspaceRoot: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly filterSources?: readonly MigrationSourceId[];
}): MigrationDetectionReport {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const env = options.env ?? process.env;
  const homeDir = path.resolve(
    options.homeDir ?? env["HOME"] ?? env["USERPROFILE"] ?? os.homedir()
  );

  const context: DetectContext = { references: { env, home: homeDir, workspaceRoot }, warnings: [] };
  const own = collectLocalAgentImportables({ home: homeDir, homeExplicit: options.homeDir !== undefined, env, workspaceRoot });
  const tools = [
    detectClaudeCode(workspaceRoot, homeDir, context),
    detectOpenCode(workspaceRoot, homeDir, context),
    detectCodex(workspaceRoot, homeDir, context),
    detectCursorOrWindsurf("cursor", workspaceRoot, homeDir, context),
    detectCursorOrWindsurf("windsurf", workspaceRoot, homeDir, context),
    detectBySettingsFile("gemini-cli", workspaceRoot, context),
    detectBySettingsFile("claude-desktop", workspaceRoot, context),
    detectBySettingsFile("vscode", workspaceRoot, context)
  ].map((source) => withOwnSettings(source, own.find((bundle) => bundle.id === source.id), workspaceRoot, homeDir));

  const all: DetectedMigrationSource[] = [
    ...tools,
    detectFrameworkSource("langgraph", workspaceRoot, homeDir),
    detectFrameworkSource("crewai", workspaceRoot, homeDir),
    detectFrameworkSource("mem0", workspaceRoot, homeDir),
    detectFrameworkSource("composio", workspaceRoot, homeDir)
  ];

  const filterSet: ReadonlySet<string> | undefined =
    options.filterSources !== undefined && options.filterSources.length > 0
      ? new Set(options.filterSources)
      : undefined;
  const sources = filterSet ? all.filter((s) => filterSet.has(s.id)) : all;

  return {
    workspaceRoot,
    homeDir,
    detectedAt: new Date().toISOString(),
    sources,
    totalDetectedSources: sources.filter((s) => s.detected).length,
    totalInstructions: sources.reduce((acc, s) => acc + s.instructions.length, 0),
    totalMcpServers: sources.reduce((acc, s) => acc + s.mcpServers.length, 0),
    totalRulesAndHooks: sources.reduce((acc, s) => acc + s.rulesAndHooks.length, 0),
    totalProviderPrefs: sources.reduce((acc, s) => acc + s.providerPrefs.length, 0),
    totalFrameworkConfigs: sources.reduce((acc, s) => acc + s.frameworkConfigs.length, 0),
    warnings: [...own.filter((bundle) => filterSet === undefined || filterSet.has(bundle.id)).flatMap((bundle) => bundle.warnings), ...context.warnings]
  };
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readTextFileSync } from "../json-file.js";
