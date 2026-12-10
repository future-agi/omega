import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readlinkSync, readSync, type Stats } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

/** A complete UTF-8 file edit, relative to the pristine root. Null denotes an absent file. */
export interface SwarmChange { readonly path: string; readonly before: string | null; readonly after: string | null }
/** A custom critic sees the goal and bounded file edits, rather than a workspace handle. */
export type SwarmCritic = (goal: string, changes: readonly SwarmChange[]) => Promise<{ pass: boolean; failures: readonly string[] }>;

const MAX_ENTRIES = 16_384;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CHANGE_BYTES = 1024 * 1024;
const MAX_CHANGES = 256;
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;
const O_PATH = 0o10000000; // Linux only; pin searchable ancestors without opening them for reading.
const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const refuse = (): never => { throw new Error("Change set not representable"); };
/** A scan limit, hit even by content the attempt left unchanged. */
export type SwarmScanLimit = "size_limit" | "entry_limit";
class ScanLimitError extends Error {
  constructor(readonly reason: SwarmScanLimit) { super(`Change set scan over its ${reason}`); }
}
const overLimit = (reason: SwarmScanLimit): void => { throw new ScanLimitError(reason); };
type Item = { mode: number; liveMode: number; uid: number; gid: number; data?: Buffer };
type ReviewCapture = { pristine: ReadonlyMap<string, string>; copy: ReadonlyMap<string, string> };

/** Includes the exact file bytes used to construct the review edit, with live metadata for digest comparison. */
function reviewDigest(items: ReadonlyMap<string, Item>): ReadonlyMap<string, string> {
  return new Map(Array.from(items, ([path, item]) => {
    const mode = (item.liveMode & 0o7777).toString(8);
    const type = item.liveMode & constants.S_IFMT;
    if (type === constants.S_IFLNK) return [path, `link:${item.data!.toString("utf8")}`];
    if (type === constants.S_IFDIR) return [path, `dir:${mode}`];
    return [path, `file:${mode}:${createHash("sha256").update(item.data!).digest("hex")}`];
  }));
}

function stable(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
    a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Pin each directory during traversal. Child lookups use its descriptor, so a concurrent rename cannot substitute a link. */
function manifest(root: string, limits: { entries: number; bytes: number }, modes?: ReadonlyMap<string, number>): Map<string, Item> {
  const result = new Map<string, Item>();
  const dirPath = (fd: number) => `${process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"}/${fd}`;
  function visit(path: string, rel: string, depth: number): void {
    if (++limits.entries > MAX_ENTRIES) overLimit("entry_limit");
    if (depth > 64 || rel.length > 4096 || rel.includes("�")) refuse();
    const stat = lstatSync(path);
    if (depth === 0 && !stat.isDirectory()) refuse();
    // A read-only snapshot reports the mode it had before it was locked.
    const item: Item = { mode: modes?.get(rel ? join(root, rel) : root) ?? stat.mode, liveMode: stat.mode, uid: stat.uid, gid: stat.gid };
    result.set(rel, item);
    if (stat.isSymbolicLink()) {
      item.data = readlinkSync(path, { encoding: "buffer" });
      if (!stable(stat, lstatSync(path))) refuse();
      return;
    }
    if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) refuse();
    if (!stat.isDirectory() && stat.size > MAX_FILE_BYTES) overLimit("size_limit");
    const fd = openSync(path, O_NOFOLLOW | O_RDONLY | O_NONBLOCK | (stat.isDirectory() ? O_DIRECTORY : 0));
    try {
      if (!stable(stat, fstatSync(fd))) refuse();
      if (stat.isDirectory()) {
        const dir = opendirSync(dirPath(fd));
        try {
          for (let e = dir.readSync(); e !== null; e = dir.readSync()) visit(join(dirPath(fd), e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1);
        } finally { dir.closeSync(); }
      } else {
        limits.bytes += stat.size;
        if (limits.bytes > MAX_SCAN_BYTES) overLimit("size_limit");
        item.data = Buffer.alloc(stat.size);
        for (let offset = 0; offset < stat.size;) {
          const got = readSync(fd, item.data, offset, stat.size - offset, offset);
          if (got === 0) refuse();
          offset += got;
        }
      }
      if (!stable(stat, fstatSync(fd))) refuse();
    } finally { closeSync(fd); }
  }
  // Pin the root's parent chain too: a private copy can be moved after its task returns.
  const parts = resolve(root).split(sep).filter(Boolean);
  const name = parts.pop();
  if (!name) refuse();
  const flags = O_DIRECTORY | O_NOFOLLOW | (process.platform === "linux" ? O_PATH : O_RDONLY);
  let parent = openSync(sep, flags);
  try {
    for (const component of parts) {
      const next = openSync(join(dirPath(parent), component), flags);
      closeSync(parent);
      parent = next;
    }
    visit(join(dirPath(parent), name!), "", 0);
  } finally { closeSync(parent); }
  return result;
}

/**
 * Undefined means the critic cannot judge the entire edit. No partial or truncated change set is returned. `pristineModes`
 * holds the original modes of a locked pristine snapshot, by absolute path. `onLimit` hears a scan limit that stopped the read.
 */
export function readSwarmChanges(pristine: string, copy: string, graderPaths: readonly string[] = [],
  pristineModes?: ReadonlyMap<string, number>, onLimit?: (reason: SwarmScanLimit) => void,
  onCapture?: (capture: ReviewCapture) => void): readonly SwarmChange[] | undefined {
  try {
    const roots = [resolve(pristine), resolve(copy)];
    const contains = (a: string, b: string) => b === a || b.startsWith(a.endsWith(sep) ? a : a + sep);
    if (["/tests", "/solution", ...graderPaths].some((g) => roots.some((r) => contains(r, resolve(g)) || contains(resolve(g), r)))) return undefined;
    const limits = { bytes: 0, entries: 0 };
    const a = manifest(pristine, limits, pristineModes), b = manifest(copy, limits);
    const changes: SwarmChange[] = [];
    let size = 0;
    for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      const left = a.get(path), right = b.get(path);
      if (left && right) {
        if (left.mode !== right.mode || left.uid !== right.uid || left.gid !== right.gid) return undefined;
        if (left.data === undefined || left.data.equals(right.data!)) continue;
      }
      const mode = (left ?? right)!.mode;
      if ((mode & constants.S_IFMT) !== constants.S_IFREG) return undefined;
      // An added file has no mode field; only an ordinary, non-executable file is expressible.
      if (!left && (mode & 0o7777) !== (0o666 & ~process.umask())) return undefined;
      size += (left?.data?.length ?? 0) + (right?.data?.length ?? 0) + Buffer.byteLength(path);
      if (size > MAX_CHANGE_BYTES || changes.length >= MAX_CHANGES) return undefined;
      const text = (item?: Item) => {
        if (!item) return null;
        const value = decode(item.data!);
        if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/u.test(value)) refuse();
        return value;
      };
      changes.push(Object.freeze({ path, before: text(left), after: text(right) }));
    }
    onCapture?.({ pristine: reviewDigest(a), copy: reviewDigest(b) });
    return Object.freeze(changes);
  } catch (error) {
    if (error instanceof ScanLimitError) onLimit?.(error.reason);
    return undefined;
  }
}
