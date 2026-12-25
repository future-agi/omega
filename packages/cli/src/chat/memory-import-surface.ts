/** Local import of Claude Code and Codex auto-memory into governed Omega memory. */

import { randomUUID } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, MemoryRecord, MemoryStore } from "@omega/core";
import { createMemoryWriteGate, screenMemoryRecordFactWrite } from "@omega/memory";
import { ownField } from "../own-fields.js";
import { splitMemoryRules, type MemoryRuleBlock } from "./memory-import-rules.js";

export type AutoMemoryPlatform = "claude" | "codex";
type AutoMemorySourceStatus = "present" | "missing" | "unreadable";

export interface AutoMemoryFileStatus {
  readonly path: string;
  readonly bytes?: number;
  readonly modifiedAt?: string;
}

export interface AutoMemorySourceStatusRow {
  readonly platform: AutoMemoryPlatform;
  readonly directory: string;
  readonly status: AutoMemorySourceStatus;
  readonly files: readonly AutoMemoryFileStatus[];
  readonly fileCount: number;
  readonly error?: string;
}

export interface AutoMemoryStatus {
  readonly protocol: "omega-chat-auto-memory-status/v0";
  readonly claude: AutoMemorySourceStatusRow;
  readonly codex: AutoMemorySourceStatusRow;
  readonly files: number;
  readonly next: readonly string[];
}

export interface AutoMemoryImportSkip {
  readonly sourceFile: string;
  readonly entry: number;
  readonly reason:
    | Extract<MemoryRuleBlock, { dropped: string }>["dropped"]
    | "duplicate"
    | "too_large"
    | "unreadable"
    | "write_blocked"
    | "write_failed";
}

export interface AutoMemoryImportResult {
  readonly protocol: "omega-chat-auto-memory-import/v0";
  readonly platform: AutoMemoryPlatform;
  readonly batchId: string;
  readonly scannedFiles: number;
  readonly scannedEntries: number;
  readonly imported: number;
  readonly readBack: number;
  readonly skipped: readonly AutoMemoryImportSkip[];
  readonly source: AutoMemorySourceStatusRow;
  readonly safety: {
    readonly localOnly: true;
    readonly modelTurn: false;
    readonly liveNetwork: false;
    readonly writesMemory: true;
    readonly writeGate: true;
  };
}

interface ScannedSource extends AutoMemorySourceStatusRow {
  readonly root: string;
  readonly filesOnDisk: readonly {
    readonly absolutePath: string;
    readonly displayPath: string;
    readonly modifiedAt: string;
  }[];
}

const MAX_ENTRY_CHARS = 16_000;
const MAX_FILE_BYTES = 1_000_000;

export async function inspectAutoMemorySources(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AutoMemoryStatus> {
  const sources = await scanSources(workspaceRoot, env);
  return {
    protocol: "omega-chat-auto-memory-status/v0",
    claude: publicSource(sources.claude),
    codex: publicSource(sources.codex),
    files: sources.claude.fileCount + sources.codex.fileCount,
    next: ["/import claude memory", "/import codex memory"],
  };
}

export async function importAutoMemory(
  platform: AutoMemoryPlatform,
  workspaceRoot: string,
  workspaceId: string,
  memory: MemoryStore,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AutoMemoryImportResult> {
  const sources = await scanSources(workspaceRoot, env);
  const source = sources[platform];
  const batchId = randomUUID();
  // The runtime's own write gate (memoryWriteGate: true in the chat runtime): a detected secret refuses the entry,
  // personal data is masked. The target store's gate may be off, so the import screens every entry itself.
  const gate = createMemoryWriteGate();
  const skipped: AutoMemoryImportSkip[] = [];
  let scannedEntries = 0;
  let imported = 0;
  const existing = await memory.list().catch(() => [] as MemoryRecord[]);
  const seen = new Set(
    existing
      .filter((record) => ownField(record, "workspaceId") === workspaceId)
      .map((record) => normalizeEntry(record.content)),
  );

  for (const file of source.filesOnDisk) {
    let text: string;
    try {
      const fileStat = await stat(file.absolutePath);
      if (!fileStat.isFile() || fileStat.size > MAX_FILE_BYTES) {
        skipped.push({ sourceFile: file.displayPath, entry: 0, reason: "too_large" });
        continue;
      }
      text = await readFile(file.absolutePath, "utf8");
    } catch {
      skipped.push({ sourceFile: file.displayPath, entry: 0, reason: "unreadable" });
      continue;
    }
    const entries = splitMemoryRules(text);
    scannedEntries += entries.length;
    const sourceDate = dateForMemory(text, file.modifiedAt);
    for (const [index, block] of entries.entries()) {
      if ("dropped" in block) {
        skipped.push({ sourceFile: file.displayPath, entry: index + 1, reason: block.dropped });
        continue;
      }
      const content = block.text;
      if (content.length > MAX_ENTRY_CHARS) {
        skipped.push({ sourceFile: file.displayPath, entry: index + 1, reason: "too_large" });
        continue;
      }
      const normalized = normalizeEntry(content);
      if (seen.has(normalized)) {
        skipped.push({ sourceFile: file.displayPath, entry: index + 1, reason: "duplicate" });
        continue;
      }
      // Active at once, as a learned convention: /learned lists it and /rollback <id> removes it.
      const metadata: JsonObject = {
        origin: "omega-auto-memory-import",
        learned: true,
        import: {
          batchId,
          platform,
          sourceFile: file.displayPath,
          sourceDate,
          status: "active",
        },
        provenance: {
          protocol: "omega-memory-provenance/v0",
          source: "import",
          writtenAt: new Date().toISOString(),
          note: `${file.displayPath} (${sourceDate})`,
        },
      };
      let screened: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
      try {
        screened = screenMemoryRecordFactWrite(gate, {
          scope: "workspace",
          workspaceId,
          agentId: "omega-chat",
          content,
          tags: ["import", "convention", platform],
          kind: "procedural",
          importance: 0.6,
          metadata,
        });
      } catch (error) {
        skipped.push({
          sourceFile: file.displayPath,
          entry: index + 1,
          reason: isWriteBlocked(error) ? "write_blocked" : "write_failed",
        });
        continue;
      }
      try {
        await memory.put(screened, { deduplicate: true });
        seen.add(normalized);
        imported += 1;
      } catch (error) {
        skipped.push({
          sourceFile: file.displayPath,
          entry: index + 1,
          reason: isWriteBlocked(error) ? "write_blocked" : "write_failed",
        });
      }
    }
  }

  const after = await memory.list().catch(() => [] as MemoryRecord[]);
  const readBack = after.filter((record) => {
    const importedMetadata = record.metadata?.import;
    return (
      typeof importedMetadata === "object" &&
      importedMetadata !== null &&
      (importedMetadata as { readonly batchId?: unknown }).batchId === batchId
    );
  }).length;
  return {
    protocol: "omega-chat-auto-memory-import/v0",
    platform,
    batchId,
    scannedFiles: source.fileCount,
    scannedEntries,
    imported,
    readBack,
    skipped,
    source: publicSource(source),
    safety: {
      localOnly: true,
      modelTurn: false,
      liveNetwork: false,
      writesMemory: true,
      writeGate: true,
    },
  };
}

/** Where Claude Code keeps per-project auto-memory, as shown to the user. */
const CLAUDE_PROJECTS_DISPLAY = path.posix.join("~", ".claude", "projects");

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function scanSources(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly claude: ScannedSource; readonly codex: ScannedSource }> {
  const home = env.HOME ?? env.USERPROFILE;
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim();
  if (home === undefined || home.length === 0) {
    return {
      claude: missingSource("claude", `${CLAUDE_PROJECTS_DISPLAY}/<repo>/memory`),
      codex: missingSource("codex", "~/.codex/memories"),
    };
  }
  const absoluteWorkspace = path.resolve(workspaceRoot);
  const encoded = absoluteWorkspace.replaceAll(path.sep, "-");
  const codexBase = path.join(home, ".codex", "memories");
  const codexProject = path.join(codexBase, encoded);
  const codexRoot = (await isDirectory(codexProject)) ? codexProject : codexBase;
  return {
    claude: await scanClaudeMemory(
      absoluteWorkspace,
      claudeHome ? path.join(claudeHome, "projects") : path.join(home, ".claude", "projects"),
      claudeHome ? `${claudeHome}/projects` : CLAUDE_PROJECTS_DISPLAY,
    ),
    codex: await scanSource(
      "codex",
      codexRoot,
      codexRoot === codexBase ? "~/.codex/memories" : `~/.codex/memories/${encoded}`,
    ),
  };
}

/** The longest folder name Claude Code writes whole. It cuts a longer one there and adds a dash and a hash. */
const CLAUDE_FOLDER_NAME_MAX = 200;

/** Claude Code's folder name for a path: a dash for every character but ASCII letters and digits. */
function claudeFolderName(directory: string): string {
  const name = process.platform === "darwin" ? directory.normalize("NFC") : directory;
  return name.replace(/[^a-zA-Z0-9]/g, "-");
}

/** The first line of a small file of git's, or "" when it cannot be read. */
async function gitLine(file: string): Promise<string> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text.slice(0, 4_096).split("\n", 1)[0]!.trim();
}

/**
 * The folder Claude Code names a project after: its git repository, so that subfolders and worktrees share one
 * memory. A worktree leads to the checkout it belongs to. Outside a repository it is `directory` itself.
 */
async function claudeProjectRoot(directory: string): Promise<string> {
  for (let folder = directory; ; folder = path.dirname(folder)) {
    const git = path.join(folder, ".git");
    const entry = await stat(git).catch(() => undefined);
    if (entry?.isDirectory()) return folder;
    if (entry?.isFile()) {
      const link = await gitLine(git);
      const gitDir = path.resolve(folder, link.startsWith("gitdir:") ? link.slice(7).trim() : ".");
      const common = await gitLine(path.join(gitDir, "commondir"));
      const shared = path.resolve(gitDir, common);
      return common !== "" && path.basename(shared) === ".git" ? path.dirname(shared) : folder;
    }
    if (path.dirname(folder) === folder) return directory;
  }
}

/** The memory Claude Code keeps for `workspace` under `projects`: the first of its possible folders that holds one. */
async function scanClaudeMemory(
  workspace: string,
  projects: string,
  display: string,
): Promise<ScannedSource> {
  const real = await realpath(workspace).catch(() => workspace);
  const folders = [await claudeProjectRoot(real), real, workspace];
  // Last, the names of earlier versions, which kept a dot or an underscore.
  const names = new Set([
    ...folders.map(claudeFolderName),
    ...folders.map((folder) => folder.replaceAll(path.sep, "-")),
  ]);
  const sources: ScannedSource[] = [];
  for (const name of names) {
    const folder = await claudeFolderOnDisk(projects, name);
    const root = path.join(projects, folder, "memory");
    const source = await scanSource("claude", root, `${display}/${folder}/memory`);
    if (source.fileCount > 0) return source;
    sources.push(source);
  }
  return sources.find((source) => source.status !== "missing") ?? sources[0]!;
}

/** `name`, or for one that Claude Code cut the only folder that begins like it. */
async function claudeFolderOnDisk(projects: string, name: string): Promise<string> {
  if (name.length <= CLAUDE_FOLDER_NAME_MAX) return name;
  const start = `${name.slice(0, CLAUDE_FOLDER_NAME_MAX)}-`;
  const entries = await readdir(projects).catch(() => []);
  const fitting = entries.filter((entry) => entry.startsWith(start));
  return fitting.length === 1 ? fitting[0]! : name;
}

async function scanSource(
  platform: AutoMemoryPlatform,
  root: string,
  displayRoot: string,
): Promise<ScannedSource> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const status = ["ENOENT", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "") ? "missing" : "unreadable";
    return {
      platform,
      directory: displayRoot,
      status,
      files: [],
      fileCount: 0,
      root,
      filesOnDisk: [],
      ...(status === "unreadable" ? { error: "directory could not be read" } : {}),
    };
  }
  const filesOnDisk = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".md")
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const absolutePath = path.join(root, entry.name);
        try {
          const fileStat = await stat(absolutePath);
          return {
            absolutePath,
            displayPath: `${displayRoot}/${entry.name}`,
            modifiedAt: fileStat.mtime.toISOString(),
          };
        } catch {
          // Kept, so the import reports the file as unreadable instead of leaving it out.
          return {
            absolutePath,
            displayPath: `${displayRoot}/${entry.name}`,
            modifiedAt: new Date(0).toISOString(),
          };
        }
      }),
  );
  return {
    platform,
    directory: displayRoot,
    status: "present",
    files: filesOnDisk.map((file) => ({ path: file.displayPath, modifiedAt: file.modifiedAt })),
    fileCount: filesOnDisk.length,
    root,
    filesOnDisk,
  };
}

function missingSource(platform: AutoMemoryPlatform, directory: string): ScannedSource {
  return {
    platform,
    directory,
    status: "missing",
    files: [],
    fileCount: 0,
    root: "",
    filesOnDisk: [],
  };
}

function publicSource(source: ScannedSource): AutoMemorySourceStatusRow {
  return {
    platform: source.platform,
    directory: source.directory,
    status: source.status,
    files: source.files,
    fileCount: source.fileCount,
    ...(source.error !== undefined ? { error: source.error } : {}),
  };
}

function normalizeEntry(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function dateForMemory(text: string, modifiedAt: string): string {
  const match =
    /(?:^|\n)\s*(?:date|created|updated)\s*:\s*(\d{4}-\d{2}-\d{2})\b/i.exec(text) ??
    /^\s*[-*+]\s*\[?(\d{4}-\d{2}-\d{2})\b/.exec(text);
  return match?.[1] ?? modifiedAt.slice(0, 10);
}

function isWriteBlocked(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === "MEMORY_WRITE_BLOCKED"
  );
}
