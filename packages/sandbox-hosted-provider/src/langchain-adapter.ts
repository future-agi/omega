/**
 * @module langchain-adapter
 *
 * Zero-friction LangChain DeepAgents `SandboxBackendProtocol` adapter over any
 * {@link ManagedHostedSandbox} (Omega Cloud, Modal, E2B, Daytona, Docker).
 *
 * Implements the complete 2026 `SandboxBackendProtocol` surface:
 * `id`, `execute`, `lsInfo`, `read`, `write`, `edit`, `globInfo`, `grepRaw`,
 * `uploadFiles`, `downloadFiles`.
 */
import type { HostedFileEntry, HostedGrepMatch } from "./backend.js";
import type { ManagedHostedSandbox } from "./client.js";

export interface LangChainExecuteResponse {
  readonly output: string;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}

export interface LangChainFileInfo {
  readonly path: string;
  readonly is_dir: boolean;
  readonly size?: number;
  readonly modified_at?: string;
}

export interface LangChainWriteResult {
  readonly path?: string;
  readonly error?: string;
}

export interface LangChainEditResult {
  readonly path?: string;
  readonly occurrences?: number;
  readonly error?: string;
}

export interface LangChainGrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

export interface LangChainFileUploadResponse {
  readonly path: string;
  readonly error: string | null;
}

export interface LangChainFileDownloadResponse {
  readonly path: string;
  readonly content: Uint8Array | null;
  readonly error: string | null;
}

/** Complete LangChain DeepAgents `SandboxBackendProtocol` surface. */
export interface LangChainSandboxBackendProtocol {
  readonly id: string;
  execute(command: string, options?: { readonly timeout?: number; readonly cwd?: string }): Promise<LangChainExecuteResponse>;
  lsInfo(dirPath?: string): Promise<readonly LangChainFileInfo[]>;
  read(filePath: string, offset?: number, limit?: number): Promise<string>;
  write(filePath: string, content: string): Promise<LangChainWriteResult>;
  edit(filePath: string, oldString: string, newString: string, replaceAll?: boolean): Promise<LangChainEditResult>;
  globInfo(pattern: string, basePath?: string): Promise<readonly LangChainFileInfo[]>;
  grepRaw(pattern: string, path?: string, glob?: string): Promise<readonly LangChainGrepMatch[]>;
  uploadFiles(files: readonly (readonly [string, Uint8Array | string])[]): Promise<readonly LangChainFileUploadResponse[]>;
  downloadFiles(paths: readonly string[]): Promise<readonly LangChainFileDownloadResponse[]>;
}

function toFileInfo(entry: HostedFileEntry): LangChainFileInfo {
  return {
    path: entry.path,
    is_dir: entry.isDir,
    ...(entry.sizeBytes !== undefined ? { size: entry.sizeBytes } : {}),
    ...(entry.modifiedAt !== undefined ? { modified_at: entry.modifiedAt } : {})
  };
}

function toGrepMatch(match: HostedGrepMatch): LangChainGrepMatch {
  return { path: match.path, line: match.line, text: match.text };
}

/**
 * Wrap any {@link ManagedHostedSandbox} (Omega, Modal, E2B, Daytona, Docker)
 * as a 100% compatible LangChain DeepAgents `SandboxBackendProtocol`.
 */
export function toLangChainSandboxBackend(sandbox: ManagedHostedSandbox): LangChainSandboxBackendProtocol {
  return {
    id: sandbox.id,

    async execute(command, options = {}): Promise<LangChainExecuteResponse> {
      const res = await sandbox.exec(command, {
        ...(options.timeout !== undefined ? { timeoutSec: options.timeout } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {})
      });
      return {
        output: res.output,
        exitCode: res.exitCode,
        truncated: false
      };
    },

    async lsInfo(dirPath = "/workspace"): Promise<readonly LangChainFileInfo[]> {
      const entries = await sandbox.files.lsInfo(dirPath);
      return entries.map(toFileInfo);
    },

    async read(filePath, offset = 0, limit = 2000): Promise<string> {
      const content = await sandbox.files.readText(filePath);
      const lines = content.split(/\r?\n/u);
      const start = Math.max(0, offset);
      const slice = lines.slice(start, start + Math.max(1, limit));
      return slice.map((line, idx) => `${String(start + idx + 1).padStart(6, " ")}\t${line}`).join("\n");
    },

    async write(filePath, content): Promise<LangChainWriteResult> {
      try {
        await sandbox.files.write(filePath, content);
        return { path: filePath };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },

    async edit(filePath, oldString, newString, replaceAll = false): Promise<LangChainEditResult> {
      try {
        const res = await sandbox.files.edit(filePath, oldString, newString, { replaceAll });
        return { path: filePath, occurrences: res.occurrences };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },

    async globInfo(pattern, basePath = "/workspace"): Promise<readonly LangChainFileInfo[]> {
      const entries = await sandbox.files.glob(pattern, basePath);
      return entries.map(toFileInfo);
    },

    async grepRaw(pattern, path = "/workspace", glob): Promise<readonly LangChainGrepMatch[]> {
      const matches = await sandbox.files.grep(pattern, { path, ...(glob !== undefined ? { glob } : {}) });
      return matches.map(toGrepMatch);
    },

    async uploadFiles(files): Promise<readonly LangChainFileUploadResponse[]> {
      const results = await sandbox.files.uploadFiles(files);
      return results.map((item) => ({ path: item.path, error: item.error ?? null }));
    },

    async downloadFiles(paths): Promise<readonly LangChainFileDownloadResponse[]> {
      const results = await sandbox.files.downloadFiles(paths);
      return results.map((item) => ({ path: item.path, content: item.content ?? null, error: item.error ?? null }));
    }
  };
}
