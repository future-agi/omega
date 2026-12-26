/**
 * @module files
 *
 * Confined file operations inside one hosted workspace. Every path is first resolved lexically
 * against the workspace root (`path_escape` before any request), then the real path is checked on
 * the sandbox itself so a symbolic link inside the workspace cannot lead out of it.
 */
import { SandboxError } from "@omega/core";
import type { HostedBackend } from "./backend.js";
import { HostedSandboxError } from "./errors.js";
import { resolveInside, shq } from "./shell.js";

/** What the file helpers need to reach one workspace. */
export interface WorkspaceFileContext {
  readonly backend: HostedBackend;
  readonly sandboxId: string;
  readonly rootDir: string;
}

/** Run a short script and return its trimmed output; a non-zero exit is an error naming `what`. */
export async function runPlain(ctx: WorkspaceFileContext, script: string, what: string): Promise<string> {
  const result = await ctx.backend.run(ctx.sandboxId, { script, env: {}, timeoutSec: 30 });
  if (result.exitCode !== 0) {
    throw new HostedSandboxError("spawn_failed", "api_error", ctx.backend.service, `${ctx.backend.service} ${what} failed (exit ${result.exitCode}).`);
  }
  return result.output.trim();
}

/** Resolve each path to its real location; the returned list keeps only those inside the root. */
export async function confinedRealPaths(ctx: WorkspaceFileContext, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const script = [
    `R=$(readlink -f -- ${shq(ctx.rootDir)} 2>/dev/null) || R=${shq(ctx.rootDir)}`,
    `for f in ${paths.map(shq).join(" ")}; do`,
    '  [ -f "$f" ] || continue',
    '  r=$(readlink -f -- "$f" 2>/dev/null) || continue',
    '  case "$r" in "$R"/*) printf "%s\\n" "$r" ;; esac',
    "done"
  ].join("\n");
  const output = await runPlain(ctx, script, "resolve files");
  return output.length === 0 ? [] : output.split("\n");
}

/** The ordinary permission bits of each file, in the order of `paths`; undefined where the sandbox does not tell. */
export async function filePermissions(ctx: WorkspaceFileContext, paths: readonly string[]): Promise<Array<number | undefined>> {
  if (paths.length === 0) return [];
  const script = `for f in ${paths.map(shq).join(" ")}; do printf '%s;' "$(stat -c %a -- "$f" 2>/dev/null)"; done`;
  const modes = (await runPlain(ctx, script, "read permissions")).split(";");
  return paths.map((_, index) => /^[0-7]{1,4}$/.test(modes[index] ?? "") ? Number.parseInt(modes[index]!, 8) & 0o777 : undefined);
}

/** Half of the 128 KiB that Linux takes for one argument: a script is one argument of `sh -c`, and a service may wrap it. */
const MAX_SCRIPT_BYTES = 64 * 1024;

/**
 * Set the permissions of files this provider has just written, as path to mode, in as many scripts as they need.
 * A service may write files as another user than it runs commands as, and only the owner of a file may change its
 * permissions. Such a file keeps those it was written with: its bytes are worth more than its mode.
 */
export async function setFilePermissions(ctx: WorkspaceFileContext, modes: ReadonlyMap<string, number>): Promise<void> {
  // A refused `chmod` neither stops the script nor counts as its exit code.
  const [start, end] = ["exec 2>/dev/null", "true"];
  const frame = start.length + end.length + 1;
  let lines: string[] = [];
  let bytes = frame;
  const send = (): Promise<string> => runPlain(ctx, [start, ...lines, end].join("\n"), "set permissions");
  for (const [path, mode] of modes) {
    const line = `chmod ${mode.toString(8)} -- ${shq(resolveInside(ctx.rootDir, path))}`;
    const size = Buffer.byteLength(line) + 1;
    if (lines.length > 0 && bytes + size > MAX_SCRIPT_BYTES) {
      await send();
      lines = [];
      bytes = frame;
    }
    lines.push(line);
    bytes += size;
  }
  if (lines.length > 0) await send();
}

/** Read one file's bytes. A missing file, or one whose real path leaves the root, is `invalid_workspace`/`path_escape`. */
export async function readConfined(ctx: WorkspaceFileContext, path: string): Promise<Uint8Array> {
  const target = resolveInside(ctx.rootDir, path);
  const [real] = await confinedRealPaths(ctx, [target]);
  if (real === undefined) {
    const exists = await runPlain(ctx, `[ -e ${shq(target)} ] || [ -L ${shq(target)} ] && echo yes || echo no`, "stat file");
    if (exists === "yes") throw new SandboxError("path_escape", `Sandbox path escapes workspace root: ${path}`);
    throw new SandboxError("invalid_workspace", `No such file in the workspace: ${path}`);
  }
  return ctx.backend.readFile(ctx.sandboxId, real);
}

/**
 * Write one file, creating missing parent directories ONLY after verifying that every existing ancestor
 * resolves inside the workspace root (preventing `mkdir -p` through an escaping symlink) and that an
 * existing final-component symlink cannot redirect the write outside the workspace root.
 */
export async function writeConfined(ctx: WorkspaceFileContext, path: string, bytes: Uint8Array): Promise<void> {
  const target = resolveInside(ctx.rootDir, path);
  if (target === ctx.rootDir) throw new SandboxError("invalid_command", "Cannot write the workspace root as a file.");
  const parent = target.slice(0, target.lastIndexOf("/")) || "/";
  const basename = target.slice(target.lastIndexOf("/") + 1);
  // Single exec: canonicalize root, walk up to nearest existing ancestor to verify no escaping symlink before mkdir,
  // create parent, canonicalize parent, and refuse if target itself is a symlink escaping root.
  const script = [
    `R=$(readlink -f -- ${shq(ctx.rootDir)} 2>/dev/null) || exit 3`,
    `P=${shq(parent)}`,
    'cur="$P"',
    'while [ ! -e "$cur" ] && [ ! -L "$cur" ]; do',
    '  next=${cur%/*}; [ -n "$next" ] || next=/',
    '  [ "$next" = "$cur" ] && break',
    '  cur="$next"',
    "done",
    'anc=$(readlink -f -- "$cur" 2>/dev/null) || exit 4',
    'case "$anc" in "$R"|"$R"/*) : ;; *) exit 4 ;; esac',
    'mkdir -p -- "$P" || exit 3',
    'real=$(readlink -f -- "$P" 2>/dev/null) || exit 4',
    'case "$real" in "$R"|"$R"/*) : ;; *) exit 4 ;; esac',
    `tgt="$real"/${shq(basename)}`,
    'if [ -L "$tgt" ]; then',
    '  t=$(readlink -f -- "$tgt" 2>/dev/null) || exit 4',
    '  case "$t" in "$R"/*) : ;; *) exit 4 ;; esac',
    "fi",
    'printf "%s\\n" "$real"'
  ].join("\n");
  const result = await ctx.backend.run(ctx.sandboxId, { script, env: {}, timeoutSec: 30 });
  if (result.exitCode === 4) {
    throw new SandboxError("path_escape", `Sandbox path escapes workspace root: ${path}`);
  }
  if (result.exitCode !== 0) {
    throw new HostedSandboxError("spawn_failed", "api_error", ctx.backend.service, `${ctx.backend.service} prepare directory failed (exit ${result.exitCode}).`);
  }
  const real = result.output.trim();
  await ctx.backend.writeFile(ctx.sandboxId, `${real}/${basename}`, bytes);
}

/** Names in one directory, one level deep, hidden files included. */
export async function listConfined(ctx: WorkspaceFileContext, path: string): Promise<string[]> {
  const target = resolveInside(ctx.rootDir, path);
  const script = `R=$(readlink -f -- ${shq(ctx.rootDir)} 2>/dev/null) || R=${shq(ctx.rootDir)}; d=$(readlink -f -- ${shq(target)} 2>/dev/null) || exit 3
case "$d" in "$R"|"$R"/*) ls -1A -- "$d" ;; *) exit 4 ;; esac`;
  const result = await ctx.backend.run(ctx.sandboxId, { script, env: {}, timeoutSec: 30 });
  if (result.exitCode === 4) throw new SandboxError("path_escape", `Sandbox path escapes workspace root: ${path}`);
  if (result.exitCode !== 0) throw new SandboxError("invalid_workspace", `No such directory in the workspace: ${path}`);
  const text = result.output.trim();
  return text.length === 0 ? [] : text.split("\n");
}

/** Delete one file inside the workspace. */
export async function deleteConfined(ctx: WorkspaceFileContext, path: string): Promise<void> {
  const target = resolveInside(ctx.rootDir, path);
  if (target === ctx.rootDir) throw new SandboxError("path_escape", "Refusing to delete the workspace root.");
  // Resolve root and parent canonically: a final-component symlink is unlinked, never followed.
  const parent = target.slice(0, target.lastIndexOf("/")) || "/";
  const basename = target.slice(target.lastIndexOf("/") + 1);
  const script = `R=$(readlink -f -- ${shq(ctx.rootDir)} 2>/dev/null) || R=${shq(ctx.rootDir)}; p=$(readlink -f -- ${shq(parent)} 2>/dev/null) || exit 3
case "$p" in "$R"|"$R"/*) rm -f -- "$p"/${shq(basename)} ;; *) exit 4 ;; esac`;
  const result = await ctx.backend.run(ctx.sandboxId, { script, env: {}, timeoutSec: 30 });
  if (result.exitCode === 4) throw new SandboxError("path_escape", `Sandbox path escapes workspace root: ${path}`);
  if (result.exitCode !== 0) {
    throw new HostedSandboxError("spawn_failed", "api_error", ctx.backend.service, `${ctx.backend.service} delete file failed (exit ${result.exitCode}).`);
  }
}
