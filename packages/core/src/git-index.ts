/**
 * @module git-index
 *
 * The names in the index of a repository. Git looks at each of them on the disk, so one that leads out of the project leads git there.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

/** Windows finds `Node_Modules` under `node_modules` too. */
export const inCapitals = (name: string): string => name.toUpperCase();

/**
 * Names that git itself never puts in: Windows finds something else under them, or something outside of the project. Those are
 * `/x`, `a//x`, `..\x`, `C:x`, `../x` and `a./x`, and the short name of a folder, `LONGNA~1/x`. For bytes that are no UTF-8 git on
 * Windows makes signs that nobody knows here.
 */
const STRANGE = /^\/|\/\/|[\\:]|[. ]\/|(?:~\d|\uFFFD)[^/]*\//;

/**
 * The names as {@link inCapitals}, and the folders around them with a slash at the end. Undefined when the index cannot be read
 * whole, or holds a name that leads elsewhere. `idSize`: how many bytes the name of an object has there (git-leads-away.ts).
 */
export function namesInIndex(
  file: string,
  idSize: number,
  isHere: (place: string) => boolean,
  isShared = false,
): ReadonlySet<string> | undefined {
  if (!isHere(file)) return undefined;
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const isNone = (code === "ENOENT" || code === "ENOTDIR") && !isShared;
    return isNone ? new Set() : undefined;
  }
  const found = tryRead(bytes, idSize);
  if (found === undefined || found.isStrange) return undefined;
  if (found.shared === undefined) return found.names;
  // The rest is in another file, which has no such part of its own.
  const other = path.join(path.dirname(file), `sharedindex.${found.shared}`);
  const rest = isShared ? undefined : namesInIndex(other, idSize, isHere, true);
  return rest && new Set([...rest, ...found.names]);
}

interface Read {
  readonly names: ReadonlySet<string>;
  readonly isStrange: boolean;
  readonly shared: string | undefined;
}
function tryRead(bytes: Buffer, idSize: number): Read | undefined {
  try {
    return readWith(bytes, idSize);
  } catch {
    return undefined; // it ends too early
  }
}

const TIMES_AND_SIZES = 40;
const MODE_AT = 24;
const REPOSITORY = 0o160000;
const HAS_MORE_FLAGS = 0x4000;
const LONGEST_SAID = 0xfff;
const NOT_ON_DISK = 0x4000;
const NOT_ADDED_YET = 0x2000;
function readWith(bytes: Buffer, idSize: number): Read | undefined {
  const version = bytes.readUInt32BE(4);
  if (bytes.toString("latin1", 0, 4) !== "DIRC" || version < 2 || version > 4) return undefined;
  const names = new Set<string>();
  let isStrange = false;
  const starts: { readonly at: number; readonly isWhole: boolean }[] = [];
  let name = Buffer.alloc(0);
  let at = 12;
  for (let left = bytes.readUInt32BE(8); left > 0; left -= 1) {
    const start = at;
    const flagsAt = start + TIMES_AND_SIZES + idSize;
    const flags = bytes.readUInt16BE(flagsAt);
    const isLonger = (flags & HAS_MORE_FLAGS) !== 0;
    const more = isLonger ? bytes.readUInt16BE(flagsAt + 2) : 0;
    if ((more & ~(NOT_ON_DISK | NOT_ADDED_YET)) !== 0) return undefined;
    at = flagsAt + (isLonger ? 4 : 2);
    let kept = 0;
    if (version === 4) {
      let byte = bytes.readUInt8(at++);
      let cut = byte & 127;
      while ((byte & 128) !== 0) {
        byte = bytes.readUInt8(at++);
        cut = (cut + 1) * 128 + (byte & 127);
      }
      kept = name.length - cut;
    }
    const end = bytes.indexOf(0, at);
    if (end < 0 || kept < 0) return undefined;
    starts.push({ at: start, isWhole: kept === 0 });
    name = Buffer.concat([name.subarray(0, kept), bytes.subarray(at, end)]);
    // Git goes by the length in the flags, and would find other names where it is not the one up to the zero.
    if ((flags & LONGEST_SAID) !== Math.min(name.length, LONGEST_SAID)) return undefined;
    at = version === 4 ? end + 1 : start + ((end - start + 8) & ~7);
    const isFolder = (bytes.readUInt32BE(start + MODE_AT) & 0o170000) === REPOSITORY;
    let way = name.toString("utf8") + (isFolder ? "/" : "");
    isStrange ||= STRANGE.test(way);
    way = inCapitals(way);
    names.add(way);
    for (let cut = way.lastIndexOf("/"); cut > 0; cut = way.lastIndexOf("/", cut - 1)) {
      const folder = way.slice(0, cut + 1);
      if (cut < way.length - 1 && names.has(folder)) break;
      names.add(folder);
    }
  }
  // What follows are parts with a name of their own. `link` says which file holds the rest.
  let shared: string | undefined;
  const endOfNames = at;
  while (at + 8 + idSize <= bytes.length) {
    const part = bytes.toString("latin1", at, at + 4);
    const from = at + 8;
    at = from + bytes.readUInt32BE(at + 4);
    if (part === "link") shared = bytes.toString("hex", from, from + idSize);
    // Git can read the names in blocks, side by side, from the places that these two parts give. Those must be the same names.
    if (part === "EOIE" && bytes.readUInt32BE(from) !== endOfNames) return undefined;
    if (part === "IEOT") {
      let count = 0;
      for (let block = from + 4; block < at; block += 8) {
        const first = starts[count];
        if (first?.isWhole !== true || first.at !== bytes.readUInt32BE(block)) return undefined;
        count += bytes.readUInt32BE(block + 4);
      }
      if (count !== starts.length) return undefined;
    }
  }
  if (at !== bytes.length - idSize) return undefined;
  if (shared !== undefined && /^0*$/.test(shared)) shared = undefined;
  return { names, isStrange, shared };
}
