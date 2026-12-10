/**
 * @module chunked-transfer
 *
 * Chunked, SHA-256 integrity-verified binary and text file upload/download over any {@link HostedBackend}.
 *
 * Prevents `ARG_MAX` / `E2BIG` failures, partial-write corruption, and silent binary truncation by:
 * 1. Splitting uploads into bounded chunks (default 64 KiB) written to an isolated staging file;
 * 2. Computing end-to-end SHA-256 digests on both client and sandbox;
 * 3. Atomically renaming the staged file into place ONLY when byte length + SHA-256 match exactly;
 * 4. Always cleaning up the staging file on mismatch, error, or abort so zero temp files leak.
 */
import { createHash, randomBytes } from "node:crypto";
import { SandboxError } from "@omega/core";
import type { HostedBackend } from "./backend.js";
import { HostedSandboxError } from "./errors.js";
import { resolveInside, shq } from "./shell.js";

export const DEFAULT_TRANSFER_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_TRANSFER_WORKSPACE_ROOT = "/workspace";

export interface VerifiedUploadOptions {
  /** Maximum raw bytes per chunk (default 64 KiB). */
  readonly chunkBytes?: number;
  /** Workspace root to confine remotePath inside (default `"/workspace"`). */
  readonly workspaceRoot?: string;
  /** Abort signal to cancel an in-flight upload cleanly with staging cleanup. */
  readonly signal?: AbortSignal;
}

export interface VerifiedUploadReceipt {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly chunks: number;
  readonly verified: true;
}

export interface VerifiedDownloadOptions {
  /** Maximum raw bytes per chunk (default 64 KiB). */
  readonly chunkBytes?: number;
  /** Workspace root to confine remotePath inside (default `"/workspace"`). */
  readonly workspaceRoot?: string;
  /** Expected SHA-256 hex digest (optional; fails closed if remote file differs). */
  readonly expectedSha256?: string;
  /** Abort signal to cancel an in-flight download. */
  readonly signal?: AbortSignal;
}

export interface VerifiedDownloadResult {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly chunks: number;
  readonly verified: true;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function confineRemotePath(remotePath: string, workspaceRoot?: string): { rootDir: string; targetPath: string } {
  const rawRoot = workspaceRoot ?? DEFAULT_TRANSFER_WORKSPACE_ROOT;
  if (typeof rawRoot !== "string" || !rawRoot.startsWith("/") || rawRoot.includes("\0") || rawRoot.includes("\n") || rawRoot.includes("\r")) {
    throw new SandboxError("path_escape", `Invalid workspace root: ${JSON.stringify(rawRoot)}`);
  }
  const rootDir = rawRoot.replace(/\/+$/u, "") || "/";
  const targetPath = resolveInside(rootDir, remotePath);
  return { rootDir, targetPath };
}

/** Portable POSIX sha256 snippet supporting GNU `sha256sum`, BSD `shasum -a 256`, and `python3`. */
function sha256ShellExpr(pathExpr: string): string {
  return `if command -v sha256sum >/dev/null 2>&1; then sha256sum -- ${pathExpr} | awk '{print $1}'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- ${pathExpr} | awk '{print $1}'; else python3 -c "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())" ${pathExpr}; fi`;
}

/**
 * Upload arbitrary binary or text bytes in bounded chunks with end-to-end SHA-256 verification
 * and atomic rename on the sandbox. Enforces strict lexical + canonical (`readlink -f`) workspace
 * confinement, rejects symlinks and directory collisions, and always removes staging files on error.
 */
export async function uploadFileVerified(
  backend: HostedBackend,
  sandboxId: string,
  remotePath: string,
  content: Uint8Array | string,
  options: VerifiedUploadOptions = {}
): Promise<VerifiedUploadReceipt> {
  const { rootDir, targetPath } = confineRemotePath(remotePath, options.workspaceRoot);
  if (targetPath === rootDir) {
    throw new HostedSandboxError("invalid_command", "bad_request", backend.service, `Cannot upload a file over workspace root directory: ${remotePath}.`);
  }
  const parent = targetPath.slice(0, targetPath.lastIndexOf("/")) || "/";
  const basename = targetPath.slice(targetPath.lastIndexOf("/") + 1);
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const chunkSize = Math.max(1024, Math.floor(options.chunkBytes ?? DEFAULT_TRANSFER_CHUNK_BYTES));
  const expectedSha = sha256Hex(bytes);
  const nonce = randomBytes(8).toString("hex");

  let stagingPath: string | undefined;

  const cleanupStaging = async (): Promise<void> => {
    if (stagingPath === undefined) return;
    await backend.run(sandboxId, {
      script: `rm -f -- ${shq(stagingPath)}`,
      env: {},
      timeoutSec: 10
    }).catch(() => undefined);
  };

  const checkAborted = (): void => {
    if (options.signal?.aborted === true) {
      throw new HostedSandboxError("spawn_failed", "timeout", backend.service, `Upload of ${remotePath} aborted.`);
    }
  };

  try {
    checkAborted();
    // Canonical confinement check: verify nearest existing ancestor is inside rootDir, create parent,
    // verify real parent is inside rootDir, refuse symlink or existing directory at destination.
    const prepScript = [
      "set -e",
      `R=$(readlink -f -- ${shq(rootDir)} 2>/dev/null) || exit 3`,
      `P=${shq(parent)}`,
      'cur="$P"',
      'while [ ! -e "$cur" ] && [ ! -L "$cur" ]; do',
      '  next=${cur%/*}; [ -n "$next" ] || next=/',
      '  [ "$next" = "$cur" ] && break',
      '  cur="$next"',
      "done",
      'if [ -L "$cur" ]; then exit 4; fi',
      'anc=$(readlink -f -- "$cur" 2>/dev/null) || exit 4',
      'case "$anc" in "$R"|"$R"/*) : ;; *) exit 4 ;; esac',
      'mkdir -p -- "$P" || exit 3',
      'real=$(readlink -f -- "$P" 2>/dev/null) || exit 4',
      'case "$real" in "$R"|"$R"/*) : ;; *) exit 4 ;; esac',
      `tgt="$real"/${shq(basename)}`,
      'if [ -L "$tgt" ]; then exit 4; fi',
      'if [ -d "$tgt" ]; then exit 5; fi',
      `stage="$real"/.${shq(basename)}.omega-stage-${nonce}`,
      bytes.length > chunkSize ? ': > "$stage"' : ":",
      'printf "READY:%s\\n" "$real"'
    ].join("\n");

    const prep = await backend.run(sandboxId, {
      script: prepScript,
      env: {},
      timeoutSec: 15,
      ...(options.signal === undefined ? {} : { signal: options.signal })
    });
    if (prep.exitCode === 4) {
      throw new SandboxError("path_escape", `Sandbox upload path escapes workspace root or traverses a symlink: ${remotePath}`);
    }
    if (prep.exitCode === 5) {
      throw new HostedSandboxError("invalid_command", "bad_request", backend.service, `Destination path is an existing directory: ${remotePath}`);
    }
    if (prep.exitCode !== 0) {
      throw new HostedSandboxError("spawn_failed", "api_error", backend.service, `Failed to prepare parent directory for ${remotePath}.`);
    }
    const readyMatch = /READY:([^\r\n]+)/u.exec(prep.output);
    if (readyMatch === null) {
      throw new HostedSandboxError("spawn_failed", "api_error", backend.service, `Failed to resolve canonical parent directory for ${remotePath}.`);
    }
    const realParent = readyMatch[1]!;
    const realTarget = `${realParent}/${basename}`;
    stagingPath = `${realParent}/.${basename}.omega-stage-${nonce}`;

    const commitAndVerify = async (chunks: number): Promise<VerifiedUploadReceipt> => {
      checkAborted();
      const verify = await backend.run(sandboxId, {
        script: [
          "set -e",
          `if [ -L ${shq(realTarget)} ]; then rm -f -- ${shq(stagingPath!)}; exit 4; fi`,
          `if [ -d ${shq(realTarget)} ]; then rm -f -- ${shq(stagingPath!)}; exit 5; fi`,
          `SZ=$(wc -c < ${shq(stagingPath!)} | tr -d ' ')`,
          `H=$(${sha256ShellExpr(shq(stagingPath!))})`,
          `if [ "$SZ" = "${bytes.length}" ] && [ "$H" = ${shq(expectedSha)} ]; then`,
          `  mv -f -- ${shq(stagingPath!)} ${shq(realTarget)} && printf 'OK:%s:%s\\n' "$SZ" "$H"`,
          "else",
          `  rm -f -- ${shq(stagingPath!)}; printf 'MISMATCH:%s:%s\\n' "$SZ" "$H"; exit 9`,
          "fi"
        ].join("\n"),
        env: {},
        timeoutSec: 30,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      });
      if (verify.exitCode === 4) {
        throw new SandboxError("path_escape", `Destination became a symlink during upload: ${remotePath}`);
      }
      if (verify.exitCode === 5) {
        throw new HostedSandboxError("invalid_command", "bad_request", backend.service, `Destination path is an existing directory: ${remotePath}`);
      }
      if (verify.exitCode !== 0 || !verify.output.includes(`OK:${bytes.length}:${expectedSha}`)) {
        throw new HostedSandboxError(
          "spawn_failed",
          "api_error",
          backend.service,
          `SHA-256 verification failed uploading ${remotePath} (${verify.output.trim().slice(0, 120)}).`
        );
      }
      return { path: targetPath, sizeBytes: bytes.length, sha256: expectedSha, chunks, verified: true };
    };

    // Small payloads that fit in a single chunk write directly to verified staging path, then verify + atomic rename.
    if (bytes.length <= chunkSize) {
      await backend.writeFile(sandboxId, stagingPath, bytes);
      return await commitAndVerify(1);
    }

    // Multi-chunk transfer: append chunks via base64 into verified staging file, verify SHA-256 + length, atomic mv.
    let chunks = 0;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      checkAborted();
      const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
      const b64 = Buffer.from(slice).toString("base64");
      const res = await backend.run(sandboxId, {
        script: `printf '%s' ${shq(b64)} | base64 -d >> ${shq(stagingPath)}`,
        env: {},
        timeoutSec: 30,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      });
      if (res.exitCode !== 0) {
        throw new HostedSandboxError("spawn_failed", "api_error", backend.service, `Chunk ${chunks} upload failed for ${remotePath} (exit ${res.exitCode}).`);
      }
      chunks += 1;
    }

    return await commitAndVerify(chunks);
  } catch (error) {
    await cleanupStaging();
    throw error;
  }
}

/**
 * Download a file in bounded chunks with strict lexical + canonical (`readlink -f`) workspace
 * confinement, symlink rejection, and remote+local SHA-256 verification.
 */
export async function downloadFileVerified(
  backend: HostedBackend,
  sandboxId: string,
  remotePath: string,
  options: VerifiedDownloadOptions = {}
): Promise<VerifiedDownloadResult> {
  const { rootDir, targetPath } = confineRemotePath(remotePath, options.workspaceRoot);
  const chunkSize = Math.max(1024, Math.floor(options.chunkBytes ?? DEFAULT_TRANSFER_CHUNK_BYTES));
  const checkAborted = (): void => {
    if (options.signal?.aborted === true) {
      throw new HostedSandboxError("spawn_failed", "timeout", backend.service, `Download of ${remotePath} aborted.`);
    }
  };
  checkAborted();

  // Canonical confinement + symlink rejection + readability + SHA-256 metadata in one atomic shell call.
  const meta = await backend.run(sandboxId, {
    script: [
      "set -e",
      `R=$(readlink -f -- ${shq(rootDir)} 2>/dev/null) || exit 3`,
      `T=${shq(targetPath)}`,
      'if [ -L "$T" ]; then exit 4; fi',
      'if [ ! -e "$T" ]; then exit 2; fi',
      'real=$(readlink -f -- "$T" 2>/dev/null) || exit 4',
      'case "$real" in "$R"/*) : ;; *) exit 4 ;; esac',
      '[ -f "$real" ] || exit 2',
      '[ -r "$real" ] || exit 6',
      'SZ=$(wc -c < "$real" | tr -d " ")',
      `H=$(${sha256ShellExpr('"$real"')})`,
      'printf "META:%s:%s:%s\\n" "$SZ" "$H" "$real"'
    ].join("\n"),
    env: {},
    timeoutSec: 30,
    ...(options.signal === undefined ? {} : { signal: options.signal })
  });
  if (meta.exitCode === 4) {
    throw new SandboxError("path_escape", `Sandbox download path escapes workspace root or is a symlink: ${remotePath}`);
  }
  if (meta.exitCode === 6) {
    throw new HostedSandboxError("invalid_workspace", "bad_request", backend.service, `Remote file is unreadable (permission denied): ${remotePath}.`);
  }
  if (meta.exitCode !== 0) {
    throw new HostedSandboxError("invalid_workspace", "not_found", backend.service, `Remote file not found or unreadable: ${remotePath}.`);
  }
  const m = /META:(\d+):([0-9a-f]{64}):([^\r\n]+)/u.exec(meta.output);
  if (m === null) {
    throw new HostedSandboxError("spawn_failed", "api_error", backend.service, `Could not read SHA-256 metadata for ${remotePath}.`);
  }
  const remoteSize = Number.parseInt(m[1]!, 10);
  const remoteSha = m[2]!;
  const realPath = m[3]!;
  if (options.expectedSha256 !== undefined && remoteSha !== options.expectedSha256.toLowerCase()) {
    throw new HostedSandboxError(
      "spawn_failed",
      "api_error",
      backend.service,
      `Remote SHA-256 mismatch for ${remotePath}: expected ${options.expectedSha256}, got ${remoteSha}.`
    );
  }

  // Fast path: fits in one chunk -> use backend.readFile on canonical path and verify SHA-256 + byte length.
  if (remoteSize <= chunkSize) {
    checkAborted();
    const bytes = await backend.readFile(sandboxId, realPath);
    const localSha = sha256Hex(bytes);
    if (bytes.length !== remoteSize || localSha !== remoteSha) {
      throw new HostedSandboxError(
        "spawn_failed",
        "api_error",
        backend.service,
        `Downloaded file integrity mismatch for ${remotePath}: expected ${remoteSize}B/${remoteSha}, got ${bytes.length}B/${localSha}.`
      );
    }
    return { path: targetPath, bytes, sizeBytes: bytes.length, sha256: localSha, chunks: 1, verified: true };
  }

  // Multi-chunk download using dd + base64 on canonical path with full end-to-end SHA-256 check.
  const buffers: Buffer[] = [];
  let chunks = 0;
  for (let offset = 0; offset < remoteSize; offset += chunkSize) {
    checkAborted();
    const skipBlocks = Math.floor(offset / chunkSize);
    const res = await backend.run(sandboxId, {
      script: `set -e; dd if=${shq(realPath)} bs=${chunkSize} skip=${skipBlocks} count=1 2>/dev/null | base64 | tr -d '\\n'`,
      env: {},
      timeoutSec: 30,
      ...(options.signal === undefined ? {} : { signal: options.signal })
    });
    if (res.exitCode !== 0) {
      throw new HostedSandboxError("spawn_failed", "api_error", backend.service, `Chunk ${chunks} download failed for ${remotePath}.`);
    }
    buffers.push(Buffer.from(res.output.replace(/\s+/gu, ""), "base64"));
    chunks += 1;
  }

  const combined = Uint8Array.from(Buffer.concat(buffers));
  const localSha = sha256Hex(combined);
  if (combined.length !== remoteSize || localSha !== remoteSha) {
    throw new HostedSandboxError(
      "spawn_failed",
      "api_error",
      backend.service,
      `Chunked download integrity mismatch for ${remotePath}: expected ${remoteSize}B/${remoteSha}, got ${combined.length}B/${localSha}.`
    );
  }
  return { path: targetPath, bytes: combined, sizeBytes: combined.length, sha256: localSha, chunks, verified: true };
}
