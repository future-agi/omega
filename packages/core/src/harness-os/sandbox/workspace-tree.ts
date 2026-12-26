/**
 * @module harness-os/sandbox/workspace-tree
 *
 * What a workspace on this host holds besides the bytes of its files, read for a snapshot and written back into a
 * fresh workspace. The local and the container provider share it.
 *
 * SECURITY: a snapshot can come from somebody else, and a sandbox can change its files while they are read. So every
 * folder and file is opened without following a link and must then really be at the place it was opened for. On Linux
 * the entries of a folder are reached through its open descriptor, so a folder that is replaced by a link afterwards
 * is not walked. Other systems check the place again right before each use. Rights and times are set through the open
 * file or folder, never by name. Links are made after everything else is written, and are never opened.
 */
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  symlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import type {
  SandboxWorkspaceLeftOut,
  SandboxWorkspaceSpec,
  SandboxWorkspaceTree,
} from "./types.js";
import { isImageInterpreter, linksThatLeave, SNAPSHOT_WORKSPACE_ROOT } from "./workspace-links.js";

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

/** Where the links of a workspace lead. */
export interface WorkspaceLinkPlace {
  /** The workspace as its own programs name it; the first one is written into restored links. */
  readonly roots: readonly [string, ...string[]];
  /** The workspace belongs to a container, whose image has an interpreter to link to. */
  readonly imageInterpreters: boolean;
}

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
  throw Object.assign(new Error(`The path changed while it was used: ${shownPath(expected)}`), {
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
      throw new Error(`The path leaves its workspace: ${shownPath(folder)}`);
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

/** The regular file at the canonical path `filePath`, all from the one open file. */
export async function readWorkspaceTreeFile(
  realRoot: string,
  filePath: string,
): Promise<{ readonly bytes: Uint8Array; readonly mode: number; readonly modifiedMs: number }> {
  const handle = await open(filePath, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Not a regular file: ${shownPath(filePath)}`);
    await assertPlace(handle, filePath, realRoot);
    return {
      bytes: await handle.readFile(),
      mode: info.mode & PERMISSION_BITS,
      modifiedMs: wholeMs(info.mtimeMs),
    };
  } finally {
    await handle.close();
  }
}

/**
 * A time as a snapshot holds it. A restored time comes back a hair too early, since it is set as a fraction of a
 * second; without the allowance it would lose a millisecond with every sleep.
 */
function wholeMs(ms: number): number {
  return Math.floor(ms + 0.01);
}

/** Every regular file below `realRoot` as a full path, and what the workspace holds besides them. */
export interface WorkspaceTreeWalk {
  readonly files: string[];
  /** The times of the files are not in it: {@link readWorkspaceTreeFile} tells each. */
  readonly tree: SandboxWorkspaceTree & {
    readonly modifiedTimes: Record<string, number>;
    readonly leftOut: SandboxWorkspaceLeftOut[];
  };
}

/**
 * Walk a workspace. `maxEntries` bounds the files, the folders and the links, each. A link that leaves the workspace,
 * a folder that cannot be read, a pipe and a socket are named in `leftOut`. `refuseLink`, when given, builds the error
 * that any link ends the walk with instead.
 */
export async function walkWorkspaceTree(
  realRoot: string,
  maxEntries: number,
  place: WorkspaceLinkPlace,
  refuseLink?: (relativePath: string) => Error,
): Promise<WorkspaceTreeWalk> {
  const files: string[] = [];
  const directoryModes = Object.create(null) as Record<string, number>;
  const modifiedTimes = Object.create(null) as Record<string, number>;
  const links = Object.create(null) as Record<string, string>;
  const leftOut: SandboxWorkspaceLeftOut[] = [];
  /** The links as they are, to name one that is not kept. */
  const targets = new Map<string, string>();
  let folders = 0;
  const stack: string[] = [""];
  while (
    stack.length > 0 &&
    files.length < maxEntries &&
    folders < maxEntries &&
    targets.size < maxEntries
  ) {
    const relative = stack.pop() as string;
    const full = path.join(realRoot, relative);
    let folder: PinnedFolder;
    try {
      folder = await pinFolder(realRoot, full);
    } catch (error) {
      // Without its root nothing is known of a workspace, so it must not look empty.
      if (relative === "") throw error;
      leftOut.push({ path: posix(relative) });
      continue;
    }
    try {
      // The names in a folder can be read while its files cannot be opened.
      if ((await lstat(folder.at(".")).catch(() => undefined)) === undefined) {
        leftOut.push({ path: posix(relative) });
        continue;
      }
      if (relative !== "" && folder.handle !== undefined) {
        const info = await folder.handle.stat();
        directoryModes[posix(relative)] = info.mode & PERMISSION_BITS;
        modifiedTimes[posix(relative)] = wholeMs(info.mtimeMs);
        folders += 1;
      }
      // In bytes: a name on Linux need not be valid UTF-8, and then its text can be the name of another entry.
      for (const entry of await readdir(folder.at(""), {
        withFileTypes: true,
        encoding: "buffer",
      })) {
        const name = entry.name.toString("utf8");
        const child = path.join(relative, name);
        if (!Buffer.from(name, "utf8").equals(entry.name)) {
          leftOut.push({ path: posix(child) });
          continue;
        }
        if (entry.isSymbolicLink()) {
          if (refuseLink !== undefined) throw refuseLink(child);
          const bytes = await readlink(folder.at(name), "buffer").catch(() => undefined);
          if (bytes === undefined) continue; // gone since the folder was read
          const target = bytes.toString("utf8");
          targets.set(posix(child), target);
          // A target that is not valid UTF-8 would come back as another one, so it is not kept.
          const exact = Buffer.from(target, "utf8").equals(bytes);
          links[posix(child)] = exact ? snapshotTarget(target, place) : LEAVES;
        } else if (entry.isDirectory()) stack.push(child);
        else if (!entry.isFile())
          leftOut.push({ path: posix(child) }); // a pipe, a socket or a device
        else if (files.length < maxEntries) files.push(path.join(realRoot, child));
      }
    } finally {
      await folder.handle?.close();
    }
  }
  // Windows needs a special right to make a link, so there none is kept.
  const leaving =
    process.platform === "win32"
      ? new Set(targets.keys())
      : linksThatLeave(links, place.imageInterpreters);
  for (const link of leaving) {
    leftOut.push({ path: link, target: targets.get(link)! });
    delete links[link];
  }
  return { files, tree: { directoryModes, modifiedTimes, links, leftOut } };
}

/** A target that leaves every workspace. */
const LEAVES = "/";

/** A target as a snapshot holds it; {@link LEAVES} for one that is neither in the workspace nor in the image. */
function snapshotTarget(target: string, place: WorkspaceLinkPlace): string {
  if (!path.isAbsolute(target)) return target;
  for (const root of place.roots) {
    if (isInside(root, target)) return `${SNAPSHOT_WORKSPACE_ROOT}${target.slice(root.length)}`;
  }
  return place.imageInterpreters && isImageInterpreter(target) ? target : LEAVES;
}

function posix(relative: string): string {
  return relative.split(path.sep).join("/");
}

/** What {@link seedWorkspace} writes besides the files, and how. */
export interface SeedWorkspaceOptions {
  readonly fileModes?: SandboxWorkspaceSpec["fileModes"] | undefined;
  readonly directoryModes?: SandboxWorkspaceSpec["directoryModes"] | undefined;
  readonly modifiedTimes?: SandboxWorkspaceSpec["modifiedTimes"] | undefined;
  readonly links?: SandboxWorkspaceSpec["links"] | undefined;
  readonly linkPlace: WorkspaceLinkPlace;
  readonly refuse: WorkspaceRefusal;
  readonly beforeFile?: () => Promise<void>;
  readonly afterFile?: (index: number) => Promise<void>;
}

/**
 * Fill a fresh workspace: the files, the folders, the links, and last the folders' rights and times from the inside
 * out. Everything is checked before the first write.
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
    return { relative: place(name), content, mode, modifiedMs: undefined as number | undefined };
  });
  const folderModes = new Map<string, number>();
  for (const [name, mode] of Object.entries(options.directoryModes ?? {})) {
    assertMode(name, mode, refuse);
    folderModes.set(place(name), mode);
  }
  const links = plannedLinks(options, place);
  const conflict = conflictingPath(
    planned.map((file) => file.relative),
    links.keys(),
    folderModes.keys(),
    path.sep,
  );
  if (conflict !== undefined) {
    throw refuse(
      "invalid_workspace",
      `Sandbox path '${shownPath(conflict)}' cannot be a file, a folder and a link at once.`,
    );
  }
  const plannedFiles = new Map(planned.map((file) => [file.relative, file]));
  const folderTimes = new Map<string, number>();
  for (const [name, modifiedMs] of Object.entries(options.modifiedTimes ?? {})) {
    const relative = place(name);
    const file = plannedFiles.get(relative);
    if (!isModifiedTime(modifiedMs) || (file === undefined && !folderModes.has(relative))) {
      throw refuse("invalid_workspace", `Invalid modification time for '${shownPath(name)}'.`);
    }
    if (file === undefined) folderTimes.set(relative, modifiedMs);
    else file.modifiedMs = modifiedMs;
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
    for (const [index, { relative, content, mode, modifiedMs }] of planned.entries()) {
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
        // As a `Date`: Node takes a negative number, a time before 1970, for the present.
        if (modifiedMs !== undefined)
          await handle.utimes(new Date(modifiedMs), new Date(modifiedMs));
      } finally {
        await handle.close();
      }
      await options.afterFile?.(index);
    }
    for (const relative of [...folderModes.keys()].sort())
      await enter(path.join(realRoot, relative));
    // Nothing is written after this that a link could lead astray, and `symlink` itself replaces and follows nothing.
    for (const [relative, target] of links) {
      const full = path.join(realRoot, relative);
      await symlink(target, (await enter(path.dirname(full))).at(path.basename(full)));
    }
    for (const [relative, mode] of [...folderModes].sort(([a], [b]) => depth(b) - depth(a))) {
      const { handle } = await enter(path.join(realRoot, relative));
      const modifiedMs = folderTimes.get(relative);
      if (modifiedMs !== undefined)
        await handle?.utimes(new Date(modifiedMs), new Date(modifiedMs));
      await handle?.chmod(mode);
      await leave();
    }
  } finally {
    await leave();
  }
}

/** The links to make, as relative path to target; refused when one leaves the workspace. */
function plannedLinks(
  options: SeedWorkspaceOptions,
  place: (name: string) => string,
): Map<string, string> {
  const { linkPlace, refuse } = options;
  const links = Object.create(null) as Record<string, string>;
  for (const [name, target] of Object.entries(options.links ?? {})) {
    if (typeof target !== "string")
      throw refuse("invalid_workspace", `Invalid link target for '${shownPath(name)}'.`);
    links[posix(place(name))] = target;
  }
  for (const link of linksThatLeave(links, true)) {
    throw refuse(
      "path_escape",
      `Sandbox link escapes workspace root: ${shownPath(link)} -> ${shownPath(links[link]!)}`,
    );
  }
  // Without an image there is no interpreter to link to.
  const dead =
    process.platform === "win32"
      ? new Set(Object.keys(links))
      : linkPlace.imageInterpreters
        ? undefined
        : linksThatLeave(links, false);
  const planned = new Map<string, string>();
  for (const [link, target] of Object.entries(links)) {
    if (dead?.has(link)) continue;
    const inside =
      target === SNAPSHOT_WORKSPACE_ROOT || target.startsWith(`${SNAPSHOT_WORKSPACE_ROOT}/`);
    planned.set(
      place(link),
      inside ? `${linkPlace.roots[0]}${target.slice(SNAPSHOT_WORKSPACE_ROOT.length)}` : target,
    );
  }
  return planned;
}

/** Whether `value` is a modification time a snapshot can hold: whole milliseconds, in the range of a date. */
export function isModifiedTime(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 8.64e15;
}

/** The first path that would have to be two of a file, a link and a folder at once, if there is one. */
export function conflictingPath(
  files: Iterable<string>,
  links: Iterable<string>,
  folders: Iterable<string>,
  separator: string,
): string | undefined {
  const leaves = new Set(files);
  for (const link of links) {
    if (leaves.has(link)) return link;
    leaves.add(link);
  }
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
    throw refuse("path_escape", `Sandbox path escapes workspace root: ${shownPath(name)}`);
  if (full === realRoot)
    throw refuse(
      "invalid_workspace",
      `Sandbox path names the workspace itself: '${shownPath(name)}'`,
    );
  return path.relative(realRoot, full);
}

function assertMode(name: string, mode: unknown, refuse: WorkspaceRefusal): void {
  if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > PERMISSION_BITS) {
    throw refuse("invalid_workspace", `Invalid permission mode for '${shownPath(name)}'.`);
  }
}

function depth(relative: string): number {
  return relative.split(path.sep).length;
}
import { shownPath } from "../managed-sandbox/shown-path.js";
