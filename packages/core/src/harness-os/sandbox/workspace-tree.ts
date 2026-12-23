/**
 * @module harness-os/sandbox/workspace-tree
 *
 * What a workspace on this host holds besides the bytes of its files, read for a snapshot and written back into a
 * fresh workspace. The local and the container provider share it.
 *
 * SECURITY: a snapshot can come from somebody else, and a sandbox can change its files while they are read. So every
 * folder and file is opened without following a link and must then really be at the place it was opened for. On Linux
 * the entries of a folder are reached through its open descriptor, so a folder that is replaced by a link afterwards
 * is not walked. Other systems check the place again right before each use. Rights are set through the open file or
 * folder, never by name.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { SandboxWorkspaceSpec, SandboxWorkspaceTree } from "./types.js";

/** Builds the calling provider's own error. */
export type WorkspaceRefusal = (
  code: "path_escape" | "invalid_workspace",
  message: string,
) => Error;

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
/** The ordinary permission bits: never setuid, setgid or sticky. */
const PERMISSION_BITS = 0o777;

/** An open folder: `at(name)` names one of its entries, through the descriptor where the system can do that. */
interface PinnedFolder {
  readonly handle: FileHandle | undefined;
  readonly at: (name: string) => string;
}

/** Throws unless `handle` is what the canonical path `expected` names, inside `realRoot`. Returns whether `/proc` said so. */
async function assertPlace(
  handle: FileHandle,
  expected: string,
  realRoot: string,
): Promise<boolean> {
  const place =
    process.platform === "linux"
      ? await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined)
      : undefined;
  if (place !== undefined) {
    // A file that was replaced since it was opened is still the file that was there.
    if (place === expected || place === `${expected} (deleted)`) return true;
  } else {
    const real = await realpath(expected);
    const [named, opened] = [
      await lstat(real, { bigint: true }),
      await handle.stat({ bigint: true }),
    ];
    if (isInside(realRoot, real) && named.dev === opened.dev && named.ino === opened.ino)
      return false;
  }
  throw Object.assign(new Error(`The path changed while it was used: ${expected}`), {
    code: "ESTALE",
  });
}

function isInside(root: string, candidate: string): boolean {
  return (
    candidate === root ||
    candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)
  );
}

/** Open the folder at the canonical path `folder`; a link in its place, or in place of a folder above it, is refused. */
async function pinFolder(realRoot: string, folder: string): Promise<PinnedFolder> {
  const byName = (name: string): string => path.join(folder, name);
  if (process.platform === "win32") {
    // No folder descriptors here; the place is checked, then used.
    if (!isInside(realRoot, await realpath(folder)))
      throw new Error(`The path leaves its workspace: ${folder}`);
    return { handle: undefined, at: byName };
  }
  const handle = await open(folder, constants.O_RDONLY | DIRECTORY | NO_FOLLOW);
  try {
    const pinned = await assertPlace(handle, folder, realRoot);
    return { handle, at: pinned ? (name) => `/proc/self/fd/${handle.fd}/${name}` : byName };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** The bytes and permission bits of the regular file at the canonical path `filePath`, both from the one open file. */
export async function readWorkspaceTreeFile(
  realRoot: string,
  filePath: string,
): Promise<{ readonly bytes: Uint8Array; readonly mode: number }> {
  const handle = await open(filePath, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Not a regular file: ${filePath}`);
    await assertPlace(handle, filePath, realRoot);
    return { bytes: await handle.readFile(), mode: info.mode & PERMISSION_BITS };
  } finally {
    await handle.close();
  }
}

/** Every regular file below `realRoot` as a full path, and what the workspace holds besides them. */
export interface WorkspaceTreeWalk {
  readonly files: string[];
  readonly tree: SandboxWorkspaceTree;
}

/**
 * Walk a workspace. `maxEntries` bounds the files and the folders, each. `refuseLink`, when given, builds the error a
 * link ends the walk with; otherwise links are left out. A folder that cannot be read is left out.
 */
export async function walkWorkspaceTree(
  realRoot: string,
  maxEntries: number,
  refuseLink?: (relativePath: string) => Error,
): Promise<WorkspaceTreeWalk> {
  const files: string[] = [];
  const directoryModes = Object.create(null) as Record<string, number>;
  let folders = 0;
  const stack: string[] = [""];
  while (stack.length > 0 && files.length < maxEntries && folders < maxEntries) {
    const relative = stack.pop() as string;
    const full = path.join(realRoot, relative);
    let folder: PinnedFolder;
    try {
      folder = await pinFolder(realRoot, full);
    } catch {
      continue;
    }
    try {
      if (relative !== "" && folder.handle !== undefined) {
        directoryModes[relative.split(path.sep).join("/")] =
          (await folder.handle.stat()).mode & PERMISSION_BITS;
        folders += 1;
      }
      for (const entry of await readdir(folder.at(""), { withFileTypes: true })) {
        const child = path.join(relative, entry.name);
        if (entry.isSymbolicLink() && refuseLink !== undefined) throw refuseLink(child);
        if (entry.isDirectory()) stack.push(child);
        else if (entry.isFile() && files.length < maxEntries)
          files.push(path.join(realRoot, child));
      }
    } finally {
      await folder.handle?.close();
    }
  }
  return { files, tree: { directoryModes } };
}

/** What {@link seedWorkspace} writes besides the files, and how. */
export interface SeedWorkspaceOptions {
  readonly fileModes?: SandboxWorkspaceSpec["fileModes"] | undefined;
  readonly directoryModes?: SandboxWorkspaceSpec["directoryModes"] | undefined;
  readonly refuse: WorkspaceRefusal;
  readonly beforeFile?: () => Promise<void>;
  readonly afterFile?: (index: number) => Promise<void>;
}

/**
 * Fill a fresh workspace: the files, then the folders, then the folders' rights from the inside out. Everything is
 * checked before the first write.
 */
export async function seedWorkspace(
  rootDir: string,
  files: Readonly<Record<string, string | Uint8Array>>,
  options: SeedWorkspaceOptions,
): Promise<void> {
  const { refuse } = options;
  const realRoot = await realpath(rootDir);
  const place = (name: string): string => placeInside(realRoot, name, refuse);
  const fileModes = options.fileModes ?? {};
  const planned = Object.entries(files).map(([name, content]) => {
    const mode = Object.hasOwn(fileModes, name) ? fileModes[name] : undefined;
    if (mode !== undefined) assertMode(name, mode, refuse);
    return { relative: place(name), content, mode };
  });
  const folderModes = new Map<string, number>();
  for (const [name, mode] of Object.entries(options.directoryModes ?? {})) {
    assertMode(name, mode, refuse);
    folderModes.set(place(name), mode);
  }
  const conflict = conflictingPath(
    planned.map((file) => file.relative),
    folderModes.keys(),
    path.sep,
  );
  if (conflict !== undefined) {
    throw refuse("invalid_workspace", `Sandbox path '${conflict}' is both a file and a folder.`);
  }

  let current: { readonly path: string; readonly pinned: PinnedFolder } | undefined;
  const leave = async (): Promise<void> => {
    const left = current;
    current = undefined;
    await left?.pinned.handle?.close();
  };
  /** The open folder at `folder`; a missing one is made inside its own open parent. */
  const enter = async (folder: string): Promise<PinnedFolder> => {
    if (current?.path === folder) return current.pinned;
    await leave();
    let pinned: PinnedFolder;
    try {
      pinned = await pinFolder(realRoot, folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || folder === realRoot) throw error;
      const parent = await enter(path.dirname(folder));
      // Private until its own rights are set at the end.
      await mkdir(parent.at(path.basename(folder)), {
        mode: folderModes.has(path.relative(realRoot, folder)) ? 0o700 : 0o777,
      });
      await leave();
      pinned = await pinFolder(realRoot, folder);
    }
    current = { path: folder, pinned };
    return pinned;
  };

  try {
    for (const [index, { relative, content, mode }] of planned.entries()) {
      await options.beforeFile?.();
      const full = path.join(realRoot, relative);
      const parent = await enter(path.dirname(full));
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW;
      const handle = await open(
        parent.at(path.basename(full)),
        flags,
        mode === undefined ? 0o666 : 0o600,
      );
      try {
        await handle.writeFile(
          typeof content === "string" ? Buffer.from(content, "utf8") : content,
        );
        if (mode !== undefined) await handle.chmod(mode);
      } finally {
        await handle.close();
      }
      await options.afterFile?.(index);
    }
    for (const relative of [...folderModes.keys()].sort())
      await enter(path.join(realRoot, relative));
    for (const [relative, mode] of [...folderModes].sort(([a], [b]) => depth(b) - depth(a))) {
      await (await enter(path.join(realRoot, relative))).handle?.chmod(mode);
      await leave();
    }
  } finally {
    await leave();
  }
}

/** The first path that would have to be a file and a folder at once, if there is one. */
export function conflictingPath(
  files: Iterable<string>,
  folders: Iterable<string>,
  separator: string,
): string | undefined {
  const leaves = new Set(files);
  const above = new Set<string>();
  for (const folder of folders) {
    if (leaves.has(folder)) return folder;
    above.add(folder);
  }
  for (const entry of [...leaves, ...above]) {
    let cut = entry.lastIndexOf(separator);
    while (cut > 0) {
      const parent = entry.slice(0, cut);
      if (leaves.has(parent)) return parent;
      cut = parent.lastIndexOf(separator);
    }
  }
  return undefined;
}

function placeInside(realRoot: string, name: string, refuse: WorkspaceRefusal): string {
  if (name.includes("\0"))
    throw refuse("path_escape", `Sandbox path contains invalid NUL byte: ${JSON.stringify(name)}`);
  const full = path.resolve(realRoot, name);
  if (!isInside(realRoot, full))
    throw refuse("path_escape", `Sandbox path escapes workspace root: ${name}`);
  if (full === realRoot)
    throw refuse("invalid_workspace", `Sandbox path names the workspace itself: '${name}'`);
  return path.relative(realRoot, full);
}

function assertMode(name: string, mode: unknown, refuse: WorkspaceRefusal): void {
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > PERMISSION_BITS) {
    throw refuse("invalid_workspace", `Invalid permission mode for '${name}'.`);
  }
}

function depth(relative: string): number {
  return relative.split(path.sep).length;
}
