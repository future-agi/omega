/**
 * LOCAL-AGENT IMPORT — the readers for Claude Desktop, VS Code, Windsurf and OpenCode. One concern: find the
 * person's own settings of each (`~`, `%APPDATA%`, `~/Library/Application Support`, `$XDG_CONFIG_HOME`) and return
 * the same bundle the other readers do. Read-only, and a file that cannot be read becomes a line in `warnings`.
 *
 * Paths: modelcontextprotocol.io (Claude Desktop), code.visualstudio.com (VS Code user `mcp.json`), docs.devin.ai
 * (Windsurf) and opencode.ai (OpenCode).
 */
import path from "node:path";
import { normalizeMcpServerMap, type McpReferenceContext } from "./mcp-normalize.js";
import { countAgentDefinitionFiles, readInstructionFile, readJsonFile } from "./read-helpers.js";
import { nodeScanFs, type ScanFs } from "./scan-fs.js";
import type { AgentImportables, ImportedInstruction, ImportedMcpServer } from "./types.js";

export interface EditorReadOptions {
  readonly home: string;
  readonly fs?: ScanFs;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** True when the caller pinned `home`: the ambient folders of this machine are then not looked at. */
  readonly homeExplicit?: boolean;
  readonly workspaceRoot?: string;
  readonly platform?: NodeJS.Platform;
}

type Settings = Record<string, unknown>;

function asRecord(value: unknown): Settings | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Settings)
    : undefined;
}

interface EditorScan {
  readonly fs: ScanFs;
  readonly home: string;
  readonly warnings: string[];
  readonly context: McpReferenceContext;
  /** Where programs with a window keep their settings on this system. */
  readonly appData: string;
  readonly localAppData: string | undefined;
}

function editorScan(options: EditorReadOptions): EditorScan {
  const env = options.env ?? {};
  const ambient = (name: string): string | undefined =>
    options.homeExplicit === false ? env[name]?.trim() || undefined : undefined;
  const platform = options.platform ?? process.platform;
  const { home } = options;
  return {
    fs: options.fs ?? nodeScanFs(),
    home,
    warnings: [],
    context: {
      env,
      home,
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
    },
    appData:
      platform === "win32"
        ? (ambient("APPDATA") ?? path.join(home, "AppData", "Roaming"))
        : platform === "darwin"
          ? path.join(home, "Library", "Application Support")
          : (ambient("XDG_CONFIG_HOME") ?? path.join(home, ".config")),
    localAppData:
      platform === "win32"
        ? (ambient("LOCALAPPDATA") ?? path.join(home, "AppData", "Local"))
        : undefined,
  };
}

/** Servers of every file that exists; the first file that names a server wins. */
function serversIn(
  scan: EditorScan,
  files: readonly string[],
  pick: (doc: Settings) => unknown,
): ImportedMcpServer[] {
  const byName = new Map<string, ImportedMcpServer>();
  for (const file of files) {
    const doc = asRecord(readJsonFile(scan.fs, file, scan.warnings));
    if (doc === undefined) continue;
    for (const server of normalizeMcpServerMap(pick(doc), scan.context)) {
      if (!byName.has(server.name)) byName.set(server.name, server);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function bundle(
  scan: EditorScan,
  id: AgentImportables["id"],
  displayName: string,
  configDir: string,
  files: readonly string[],
  mcpServers: readonly ImportedMcpServer[],
  more: Partial<Pick<AgentImportables, "instructions" | "modelPref" | "subagents">> = {},
): AgentImportables {
  return {
    id,
    displayName,
    installed: files.some((file) => scan.fs.isFile(file)) || (more.instructions ?? []).length > 0,
    configDir,
    credentials: "none",
    mcpServers,
    instructions: more.instructions ?? [],
    ...(more.modelPref !== undefined ? { modelPref: more.modelPref } : {}),
    subagents: more.subagents ?? 0,
    warnings: scan.warnings,
  };
}

/** `claude_desktop_config.json`; the Windows Store build keeps its own copy under `%LOCALAPPDATA%`. */
export function readClaudeDesktopImportables(options: EditorReadOptions): AgentImportables {
  const scan = editorScan(options);
  const configDir = path.join(scan.appData, "Claude");
  const storeDirs =
    scan.localAppData === undefined
      ? []
      : [
          ...scan.fs
            .readDir(path.join(scan.localAppData, "Packages"))
            .filter((name) => name.startsWith("Claude_"))
            .map((name) =>
              path.join(scan.localAppData!, "Packages", name, "LocalCache", "Roaming", "Claude"),
            ),
          ...scan.fs
            .readDir(path.join(scan.localAppData, "Claude-Data"))
            .map((name) => path.join(scan.localAppData!, "Claude-Data", name)),
        ];
  const files = [configDir, ...storeDirs].map((dir) =>
    path.join(dir, "claude_desktop_config.json"),
  );
  return bundle(
    scan,
    "claude-desktop",
    "Claude Desktop",
    configDir,
    files,
    serversIn(scan, files, (doc) => doc.mcpServers),
  );
}

/** The user-profile `mcp.json` (`servers`) of VS Code and its Insiders build. */
export function readVsCodeImportables(options: EditorReadOptions): AgentImportables {
  const scan = editorScan(options);
  const files = ["Code", "Code - Insiders"].map((build) =>
    path.join(scan.appData, build, "User", "mcp.json"),
  );
  return bundle(
    scan,
    "vscode",
    "VS Code",
    path.dirname(files[0]!),
    files,
    serversIn(scan, files, (doc) => doc.servers ?? doc.mcpServers),
  );
}

/** Windsurf's `mcp_config.json` (its present and its earlier folder) and its global rules. */
export function readWindsurfImportables(options: EditorReadOptions): AgentImportables {
  const scan = editorScan(options);
  const configDir = path.join(scan.home, ".codeium", "windsurf");
  const present =
    scan.localAppData === undefined
      ? path.join(scan.home, ".config", "devin")
      : path.join(scan.appData, "devin");
  const files = [path.join(present, "mcp_config.json"), path.join(configDir, "mcp_config.json")];
  const rules = readInstructionFile(
    scan.fs,
    path.join(configDir, "memories", "global_rules.md"),
    ".codeium/windsurf/memories/global_rules.md",
  );
  return bundle(
    scan,
    "windsurf",
    "Windsurf",
    configDir,
    files,
    serversIn(scan, files, (doc) => doc.mcpServers),
    {
      instructions: rules === undefined ? [] : [rules],
    },
  );
}

/** OpenCode's `opencode.json` or `opencode.jsonc`, its `AGENTS.md` and its model; servers sit under `mcp` or `mcp.servers`. */
export function readOpenCodeImportables(options: EditorReadOptions): AgentImportables {
  const scan = editorScan(options);
  const configDir = path.join(
    (options.homeExplicit === false ? options.env?.XDG_CONFIG_HOME?.trim() : undefined) ||
      path.join(scan.home, ".config"),
    "opencode",
  );
  const files = ["opencode.jsonc", "opencode.json", "config.json"].map((name) =>
    path.join(configDir, name),
  );
  const mcpServers = serversIn(
    scan,
    files,
    (doc) => asRecord(asRecord(doc.mcp)?.servers) ?? doc.mcp,
  );
  const model = files.flatMap((file) => {
    const value = asRecord(readJsonFile(scan.fs, file))?.model;
    return typeof value === "string" && value.trim() !== "" ? [{ value: value.trim(), file }] : [];
  })[0];
  const slash = model?.value.indexOf("/") ?? -1;
  const instructions: ImportedInstruction[] = [];
  const agents = readInstructionFile(
    scan.fs,
    path.join(configDir, "AGENTS.md"),
    ".config/opencode/AGENTS.md",
  );
  if (agents !== undefined) instructions.push(agents);
  return bundle(scan, "opencode", "OpenCode", configDir, files, mcpServers, {
    instructions,
    subagents:
      countAgentDefinitionFiles(scan.fs, path.join(configDir, "agents")) +
      countAgentDefinitionFiles(scan.fs, path.join(configDir, "agent")),
    ...(model !== undefined
      ? {
          modelPref: {
            model: slash > 0 ? model.value.slice(slash + 1) : model.value,
            ...(slash > 0 ? { provider: model.value.slice(0, slash) } : {}),
            sourcePath: path.basename(model.file),
          },
        }
      : {}),
  });
}
