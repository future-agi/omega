/**
 * @module harness-os/sandbox/workspace
 *
 * Workspace-lifecycle guards for the local provider: the path-confinement checks that
 * keep exec cwd, seeded files, and collected artifacts inside the workspace root
 * (blocking `../` and in-workspace symlinks to host files), the bounded glob walk that
 * backs `collectArtifacts`, and the "never rm the wrong thing" destroy backstop.
 */
import { access, constants, lstat, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SandboxError } from "./errors.js";

export const DEFAULT_MAX_COLLECT_FILES = 1000;

/** Stateless backstop: never remove the filesystem root, the home dir, or the provider base dir. */
export function assertDestroyable(resolved: string, baseDir: string): void {
  const forbidden = new Set([path.parse(resolved).root, os.homedir(), path.resolve(baseDir)]);
  if (forbidden.has(resolved)) {
    throw new SandboxError("unsafe_destroy", `Refusing to destroy a protected path: ${resolved}`);
  }
}

export function resolveInsideRoot(root: string, inputPath: string): string {
  if (typeof inputPath !== "string" || inputPath.includes("\0")) {
    throw new SandboxError("path_escape", `Sandbox path contains invalid NUL byte: ${JSON.stringify(inputPath)}`);
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, inputPath);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new SandboxError("path_escape", `Sandbox path escapes workspace root: ${inputPath}`);
  }
  return resolved;
}

/**
 * Symlink-aware variant of {@link resolveInsideRoot} for paths that must stay inside `root` at
 * the FILESYSTEM level (an exec/service cwd). The lexical check runs first (unchanged
 * `path_escape` for `../`); then the candidate is realpath-resolved and must land inside the
 * realpath-resolved root, so an in-workspace symlink (cwd `link` -> /etc) is a `path_escape`,
 * not a silent escape - the same discipline `confineToRoot` applies to collected artifacts. A
 * candidate that cannot be realpath-resolved (not created yet, dangling link, loop) cannot
 * currently resolve to an outside location, so the lexical resolution is returned and the
 * consumer's own operation surfaces that failure. The residual check-to-use (TOCTOU) window is
 * the one `confineToRoot` already accepts.
 */
export async function resolveExistingInsideRoot(root: string, inputPath: string): Promise<string> {
  const resolved = resolveInsideRoot(root, inputPath);
  const resolvedRoot = await realpath(path.resolve(root)).catch(() => path.resolve(root));
  const real = await realpath(resolved).catch(() => undefined);
  if (real === undefined) {
    return resolved;
  }
  if (real !== resolvedRoot && !real.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new SandboxError("path_escape", `Sandbox path escapes workspace root through a symlink: ${inputPath}`);
  }
  return real;
}

/**
 * Resolve collection patterns to real files inside `root`. Literal relative paths are
 * taken directly; a pattern containing `*`/`?` triggers a bounded recursive walk matched
 * by regex. Every candidate is realpath-resolved and rejected if it lands outside `root`
 * (blocks `../` and in-workspace symlinks to host files). When requested, the
 * wildcard walk rejects symlinks rather than omitting entries a file-only snapshot cannot preserve. `walked` holds the
 * files of a walk that was already done (`./workspace-tree.js`).
 */
export async function resolveArtifactMatches(
  root: string,
  patterns: readonly string[],
  maxFiles: number,
  rejectSymlinks = false,
  walked?: readonly string[]
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    if (!seen.has(candidate) && out.length < maxFiles) {
      seen.add(candidate);
      out.push(candidate);
    }
  };
  let tree: readonly string[] | undefined = walked;
  for (const pattern of patterns) {
    if (!pattern || pattern.trim().length === 0) {
      continue;
    }
    if (pattern.includes("*") || pattern.includes("?")) {
      if (tree === undefined) {
        tree = await walkFiles(root, maxFiles, rejectSymlinks);
      }
      const regex = globToRegExp(pattern);
      for (const filePath of tree) {
        const relative = path.relative(root, filePath).split(path.sep).join("/");
        if (regex.test(relative)) {
          const safe = walked !== undefined ? filePath : await confineToRoot(root, filePath);
          if (safe !== undefined) {
            add(safe);
          }
        }
      }
    } else {
      if (pattern.includes("\0")) {
        throw new SandboxError("path_escape", `Artifact pattern contains invalid NUL byte: ${JSON.stringify(pattern)}`);
      }
      const resolved = path.resolve(root, pattern);
      if (rejectSymlinks) {
        await assertNoSymlinkComponentInsideRoot(root, resolved);
      }
      const safe = await confineToRoot(root, resolved);
      if (safe !== undefined && (await isFile(safe))) {
        add(safe);
      }
    }
  }
  return out;
}

async function assertNoSymlinkComponentInsideRoot(root: string, target: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const rel = path.relative(resolvedRoot, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return;
  let current = resolvedRoot;
  for (const seg of rel.split(path.sep)) {
    if (seg === "" || seg === ".") continue;
    current = path.join(current, seg);
    let st;
    try {
      st = await lstat(current);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      throw new SandboxError(
        "invalid_workspace",
        `Cannot capture symbolic link '${shownPath(path.relative(resolvedRoot, current))}' in a file-only workspace snapshot.`
      );
    }
  }
}

/** The refusal of a link by a collection that cannot keep it. */
export function symlinkRefusal(relativePath: string): SandboxError {
  return new SandboxError(
    "invalid_workspace",
    `Cannot capture symbolic link '${shownPath(relativePath)}' in a file-only workspace snapshot.`
  );
}

async function confineToRoot(root: string, candidate: string): Promise<string | undefined> {
  const resolvedRoot = await realpath(path.resolve(root)).catch(() => path.resolve(root));
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return undefined;
  }
  if (real !== resolvedRoot && !real.startsWith(`${resolvedRoot}${path.sep}`)) {
    return undefined;
  }
  return real;
}

async function walkFiles(root: string, maxFiles: number, rejectSymlinks: boolean): Promise<string[]> {
  const files: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0 && files.length < maxFiles) {
    const dir = stack.pop() as string;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (rejectSymlinks && entry.isSymbolicLink()) {
        throw symlinkRefusal(path.relative(root, full));
      }
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        // Skip unreadable files (e.g. chmod 0000) during glob walk so one unreadable file never aborts collection of all others.
        try {
          await access(full, constants.R_OK);
        } catch {
          continue;
        }
        files.push(full);
        if (files.length >= maxFiles) {
          break;
        }
      }
    }
  }
  return files;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.split(path.sep).join("/");
  let out = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const char = normalized[i] as string;
    if (char === "*") {
      if (normalized[i + 1] === "*") {
        i += 1;
        if (normalized[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?"; // '**/' is any number of directories, including none
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (".+^${}()|[]\\".includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  out += "$";
  return new RegExp(out, "s"); // a name can hold a line break
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function sanitizePrefix(prefix: string | undefined): string | undefined {
  const trimmed = prefix?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  const safe = regExpReplace(trimmed, /[^A-Za-z0-9._-]/g, "-");
  return safe.length > 0 ? (safe.endsWith("-") ? safe : `${safe}-`) : undefined;
}
// P-POLL B2 close-out (R57-1): the checks above call the RegExp methods own-fields.ts captured at load.
import { regExpReplace } from "../../own-fields.js";
import { shownPath } from "../managed-sandbox/shown-path.js";
