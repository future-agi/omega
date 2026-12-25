import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { LocalSandbox, type Sandbox, type SandboxBoundedDirectoryListing, type SandboxBoundedListEntriesOptions } from "@omega/core";
import { workspaceRetrievalCaps, type WorkspaceRetrievalOptions } from "./search.js";

export const WORKSPACE_FILE_BYTES = 256_000;
const RESERVED = /(?:^|[._-])(?:credentials?|creds?|secrets?|tokens?|keys?|receipts?)(?:[._-]|$)|\.(?:pem|key|p12|pfx|keystore)$|^id_(?:rsa|ed25519|ecdsa)$|^service[-_]account/i;
/** Conservative application policy: all hidden paths, known secret names and receipt names are private. */
export function protectedWorkspacePath(input: string): boolean {
  return input.split(/[\\/]/).some((part) => part.startsWith(".") && part !== "." || RESERVED.test(part));
}
export async function resolveWorkspace(root: string): Promise<string> {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new Error("workspaceRoot must be an explicit absolute directory");
  const directoryMessage = () => `workspaceRoot must be an existing directory, not a symlink: ${JSON.stringify(root)}. `
    + `If a file or symlink blocks the path, choose another path; create the directory first, e.g. ${process.platform === "win32" ? `mkdir "${root}"` : `mkdir -p '${root.replace(/'/g, "'\\''")}'`}`;
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    // Keep the original filesystem error (including its type, code, errno, syscall and path).
    if (error.code === "ENOENT" || error.code === "ENOTDIR") error.message = directoryMessage();
    throw error;
  });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(directoryMessage());
  return realpath(root);
}

/**
 * Identity (device and inode) of each configured credential path that exists, links followed. Another spelling
 * of the same file or directory (letter case on a case-insensitive filesystem, a macOS firmlink such as
 * `/System/Volumes/Data/...`) defeats a path comparison but not this one.
 */
export async function credentialIdentities(files: readonly string[]): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const file of files) {
    const info = await stat(file, { bigint: true }).catch(() => undefined);
    if (info) ids.add(identityOf(info));
  }
  return ids;
}
export const identityOf = (info: { readonly dev: bigint; readonly ino: bigint }): string => `${info.dev}:${info.ino}`;
/** Whether `dir` or any ancestor of it up to the filesystem root IS a configured credential (by identity). */
export async function underCredential(dir: string, ids: ReadonlySet<string>): Promise<boolean> {
  if (ids.size === 0) return false;
  for (let current = dir; ; current = path.dirname(current)) {
    const info = await lstat(current, { bigint: true }).catch(() => undefined);
    if (info && ids.has(identityOf(info))) return true;
    if (path.dirname(current) === current) return false;
  }
}

/** No shell port is exposed. File bytes and mutations reuse core's sandbox APIs. */
export function createAgentWorkspace(root: string, signal: AbortSignal, protectedFiles: readonly string[] = [], retrieval: WorkspaceRetrievalOptions = {}): Sandbox {
  const retrievalCaps = retrieval.enabled === true ? workspaceRetrievalCaps(retrieval) : undefined;
  const readLimit = retrievalCaps ? Math.max(WORKSPACE_FILE_BYTES, retrievalCaps.perFileBytes + 1) : WORKSPACE_FILE_BYTES;
  const listingLimit = retrievalCaps?.entries ?? 1000;
  const local = new LocalSandbox({
    mode: "local", root, inheritEnv: false, env: {}, secretEnv: [], commandDenylist: ["*"],
    antiLeak: { forbiddenPaths: [".omega", ".git", ...protectedFiles] }
  });
  // Keep native errno/syscall/path for host diagnostics, but never send an absolute host path in the tool message.
  const relativeIoError = (error: unknown, input: string): unknown => {
    if (error instanceof Error && "code" in error && typeof error.code === "string" && /^E[A-Z]+$/.test(error.code)
      && "path" in error && typeof error.path === "string") {
      const display = JSON.stringify(input).slice(1, -1);
      error.message = error.message.split(error.path).join(display);
      if (root !== path.parse(root).root) error.message = error.message.split(root).join(".");
    }
    return error;
  };
  const check = async (input: string, missing = false): Promise<string> => {
    signal.throwIfAborted();
    if (typeof input !== "string" || !input || input.includes("\0") || input.includes("\\") || path.isAbsolute(input)) {
      throw new Error("Workspace paths must be relative and non-empty");
    }
    if (input.split("/").includes("..") || protectedWorkspacePath(input)) throw new Error("Protected workspace path refused");
    const absolute = path.resolve(root, input);
    const contained = root === path.parse(root).root
      ? absolute.startsWith(root)
      : absolute === root || absolute.startsWith(root + path.sep);
    if (!contained) throw new Error("Workspace path escapes root");
    // A configured credential is refused under any spelling: core's matcher compares path forms, this compares
    // identities of the root, its ancestors and every segment below it.
    const credentials = await credentialIdentities(protectedFiles);
    if (await underCredential(root, credentials)) throw new Error("Protected workspace path refused");
    // Refuse all link traversal, including links to another file INSIDE the workspace, and hardlink aliases.
    // Recheck the root too: a host replacing it must not silently move this handle's authority.
    let current = root;
    for (const segment of ["", ...path.relative(root, absolute).split(path.sep).filter(Boolean)]) {
      current = segment ? path.join(current, segment) : current;
      const info = await lstat(current, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (missing && error.code === "ENOENT") return undefined;
        throw relativeIoError(error, path.relative(root, current) || ".");
      });
      signal.throwIfAborted();
      if (info?.isSymbolicLink() || info?.isFile() && info.nlink > 1) throw new Error(`Workspace link traversal refused\n${JSON.stringify(path.relative(root, current) || ".")}`);
      if (info && !info.isFile() && !info.isDirectory()) throw new Error("Workspace special files refused");
      if (info && credentials.has(identityOf(info))) throw new Error("Protected workspace path refused");
    }
    return input;
  };
  const bytes = async (input: string, maxBytes = WORKSPACE_FILE_BYTES + 1): Promise<Uint8Array> => {
    await check(input);
    const result = await local.readFileBytes(input, Math.min(maxBytes, readLimit + 1))
      .catch((error: unknown) => { throw relativeIoError(error, input); });
    signal.throwIfAborted();
    if (result.byteLength > readLimit) throw new Error(`Workspace file exceeds ${readLimit}-byte limit`);
    return result;
  };
  const listing = async (input: string, options: SandboxBoundedListEntriesOptions): Promise<SandboxBoundedDirectoryListing> => {
    await check(input);
    if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 1 || options.maxEntries > listingLimit) {
      throw new Error(`Workspace listing requires maxEntries in 1..${listingLimit}; list a narrower directory`);
    }
    // Filter BEFORE paging: offsets and totals must describe the same visible sequence.
    // One lookahead entry lets us refuse directories beyond our continuable window.
    const result = await local.listEntriesBounded(input, {
      ...options, maxEntries: listingLimit + 1, maxFileMetadataEntries: 0,
      deadlineAtMs: Math.min(options.deadlineAtMs ?? Infinity, Date.now() + (retrievalCaps?.deadlineMs ?? 1000))
    }).catch((error: unknown) => { throw relativeIoError(error, input); });
    signal.throwIfAborted();
    if (!result.complete) return result;
    if (result.truncated || result.entries.length > listingLimit) {
      throw new Error(`Workspace listing exceeds the ${listingLimit}-entry paging window; list a narrower directory`);
    }
    const visible = result.entries.filter((entry) => !protectedWorkspacePath(entry.name) && (entry.kind === "file" || entry.kind === "directory"));
    const truncated = visible.length > options.maxEntries;
    return { entries: visible.slice(0, options.maxEntries), complete: true, truncated,
      totalEntries: visible.length, enumeratedEntries: result.enumeratedEntries,
      ...(retrievalCaps ? { protectedEntriesSkipped: result.entries.filter((entry) => protectedWorkspacePath(entry.name)).length } : {}),
      ...(truncated ? { stopReason: "entry_limit" as const } : {}) };
  };
  return {
    mode: "local",
    async run() { throw new Error("Shell execution is unavailable in Omega Agents Phase 1"); },
    readFileBytes: bytes,
    async readFile(input) { return new TextDecoder("utf-8", { fatal: true }).decode(await bytes(input)); },
    async writeFile(input, content) {
      await check(input, true);
      if (Buffer.byteLength(content) > WORKSPACE_FILE_BYTES || content.includes("\0")) throw new Error("Workspace write exceeds text limits");
      signal.throwIfAborted();
      await local.writeFile(input, content).catch((error: unknown) => { throw relativeIoError(error, input); });
    },
    async realPath(input) { await check(input, true); return path.resolve(root, input); },
    listEntriesBounded: listing,
    async listEntries(input) { return (await listing(input, { maxEntries: 1000 })).entries; },
    async listFiles(input) { return (await listing(input, { maxEntries: 1000 })).entries.map((entry) => entry.name); }
  };
}
