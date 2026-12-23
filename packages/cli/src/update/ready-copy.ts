/**
 * The versions of omega kept inside one global npm install, and the one a new start runs.
 *
 * npm makes `<prefix>/lib/node_modules/<package>` ("npm's copy") and the link `<prefix>/bin/omega`. An update that must
 * not touch a running omega puts its tested copy in `<npm's copy>/.omega-ready/<version>-<random>/`, laid out as npm
 * filled it, and points the link at it in one step. The link alone says what a new start runs; a ready copy it does not
 * name is just disk space. Because the copies are inside npm's folder and the link keeps pointing into it, npm stays in
 * charge: `npm i -g`, `npm update -g` and `npm uninstall -g` replace or remove all of it.
 *
 * Every omega process leaves `.omega-sessions/<pid>` in the copy it runs from (scripts/launcher-env-file.mjs,
 * session-marker.ts). A ready copy is removed only when it is omega's own, the link does not name it, it was left more
 * than ten minutes ago, and no process uses it.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  chmodSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { regExpExec } from "../own-fields.js";

export const READY_DIR = ".omega-ready";
/** The file that proves a staging or ready directory is omega's. */
export const COPY_MARK = "owner";
const RETIRED_MARK = "retired";
const COPY_MARK_TEXT = "omega update staging directory";
const READY_NAME = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-[A-Za-z0-9]{6}$/u;
/** A start that read the link just before it moved has its marker in place long before this. */
const RETIRED_AGE_MS = 10 * 60 * 1000;

/** The package directory of a global npm install, or of a directory npm filled with `--prefix`. */
export function npmPackageDir(prefix: string, packageName: string): string {
  return path.join(prefix, "lib", "node_modules", packageName);
}

/** `packageDir` itself, or npm's copy when it is a ready copy inside it. */
export function npmCopyOf(packageDir: string, packageName: string): string {
  const root = path.resolve(
    packageDir,
    ...["lib", "node_modules", ...packageName.split("/")].map(() => ".."),
  );
  const kept = path.dirname(root);
  return path.basename(kept) === READY_DIR && npmPackageDir(root, packageName) === packageDir
    ? path.dirname(kept)
    : packageDir;
}

/**
 * The path to write into a service file or a plan for an omega that runs from `entry`: a ready copy goes away after a
 * later update, so the install's own command stands in for it. Pure.
 */
export function lastingEntry(entry: string): string {
  const prefix = regExpExec(
    /^(.*)\/lib\/node_modules\/(?:@[^/]+\/)?[^/]+\/\.omega-ready\//u,
    entry,
  )?.[1];
  return prefix === undefined ? entry : path.join(prefix, "bin", "omega");
}

export function manifestOf(dir: string): {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly optionalDependencies?: unknown;
} {
  try {
    const value = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as unknown;
    return value !== null && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** The package directory `<prefix>/bin/omega` starts, when it is this package's; undefined when it is something else. */
export function linkedCopy(prefix: string, packageName: string): string | undefined {
  try {
    const live = realpathSync(npmPackageDir(prefix, packageName));
    let dir = path.dirname(realpathSync(path.join(prefix, "bin", "omega")));
    while (dir === live || dir.startsWith(live + path.sep)) {
      if (manifestOf(dir).name === packageName) return dir;
      dir = path.dirname(dir);
    }
  } catch {
    // no command, or not one we can read
  }
  return undefined;
}

/** The version a new start of omega runs in this npm install; undefined when it cannot be told. */
export function startVersionOf(prefix: string, packageName: string): string | undefined {
  const { version } = manifestOf(
    linkedCopy(prefix, packageName) ?? npmPackageDir(prefix, packageName),
  );
  return typeof version === "string" ? version : undefined;
}

export interface KeptCopy {
  readonly version: string;
  /** The directory npm filled; undefined for npm's own copy. */
  readonly root?: string;
  readonly packageDir: string;
}

/** The ready copies of this install, whether or not the link names one. */
export function readyCopies(
  prefix: string,
  packageName: string,
): readonly (KeptCopy & { readonly root: string })[] {
  const dir = path.join(npmPackageDir(prefix, packageName), READY_DIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const root = path.join(dir, name);
    if (regExpExec(READY_NAME, name) === null || !isOurs(root)) return [];
    const packageDir = npmPackageDir(root, packageName);
    const manifest = manifestOf(packageDir);
    // A copy whose manifest is gone is half removed: keep it listed so the clean-up finishes it.
    return [
      { root, packageDir, version: typeof manifest.version === "string" ? manifest.version : "" },
    ];
  });
}

/** The copy of `version` that is already on this computer: npm's own first, then a ready one. */
export function keptCopyOf(
  prefix: string,
  packageName: string,
  version: string,
): KeptCopy | undefined {
  const own = npmPackageDir(prefix, packageName);
  const { name, version: has } = manifestOf(own);
  if (name === packageName && has === version) return { version, packageDir: own };
  return readyCopies(prefix, packageName).find((copy) => copy.version === version);
}

function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function isOurs(root: string): boolean {
  try {
    const stat = lstatSync(root);
    return (
      stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      readFileSync(path.join(root, COPY_MARK), "utf8").startsWith(COPY_MARK_TEXT)
    );
  } catch {
    return false;
  }
}

/**
 * Remove a staging or ready directory. Its manifest goes first: stopped half way, it is no version any more that a
 * rollback could put back in use. Its marks go last, so the next clean-up still knows it as omega's and goes on.
 */
export function removeCopy(root: string, packageName: string): void {
  const packageDir = npmPackageDir(root, packageName);
  rmSync(path.join(packageDir, "package.json"), { force: true });
  syncDir(packageDir);
  const rest = readdirSync(root).filter((name) => name !== COPY_MARK && name !== RETIRED_MARK);
  if (rest.map((name) => removeTree(path.join(root, name))).every(Boolean))
    rmSync(root, { recursive: true, force: true });
}

/**
 * Delete `dir` as far as this account may, and say whether all of it is gone. One refused entry does not keep the rest.
 * Links go with `unlinkSync`, which never looks at what they point to: since Node 24 `rmSync` does, and leaves a link
 * to a folder, or to nothing, where it is.
 */
export function removeTree(dir: string): boolean {
  if (linkText(dir) !== undefined) return attempt(() => unlinkSync(dir));
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    // something in it may not be read or deleted: go on entry by entry
  }
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) removeTree(full);
      else attempt(() => unlinkSync(full));
    }
  } catch {
    // a directory that cannot be read can still be deleted when it is empty
  }
  return attempt(() => rmdirSync(dir));
}

/** Run `action`; false when it failed. */
export function attempt(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

export function linkText(file: string): string | undefined {
  try {
    return readlinkSync(file);
  } catch {
    return undefined;
  }
}

/** The file that starts the omega in `packageDir`, as its manifest names it. */
export function commandOf(packageDir: string): string | undefined {
  const { bin } = manifestOf(packageDir) as { readonly bin?: unknown };
  const named =
    typeof bin === "string"
      ? bin
      : (bin as Readonly<Record<string, unknown>> | null | undefined)?.["omega"];
  return typeof named === "string" ? path.join(packageDir, named) : undefined;
}

/** Point the symlink `file` at `target` in one step, so the command is never missing. */
export function replaceLink(file: string, target: string): void {
  const next = `${file}.omega-update-${process.pid}`;
  mkdirSync(path.dirname(file), { recursive: true });
  attempt(() => unlinkSync(next)); // one that an update with the same process id left behind
  symlinkSync(target, next);
  renameSync(next, file);
}

/** Make a change inside `dir` reach the disk before what depends on it. Not every file system can; then it is skipped. */
export function syncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // no way to sync a directory here
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The folders an update writes to put a new copy beside the old one: the omega command's, and npm's copy. */
export function besideFolders(prefix: string, packageName: string): readonly string[] {
  const live = npmPackageDir(prefix, packageName);
  const ready = path.join(live, READY_DIR);
  return [path.join(prefix, "bin"), existsSync(ready) ? ready : live];
}

/** Move a filled and tested staging directory in among the ready copies. */
export function keepAsReady(
  staging: string,
  prefix: string,
  packageName: string,
  version: string,
): KeptCopy & { readonly root: string } {
  const live = npmPackageDir(prefix, packageName);
  const mode = statSync(live).mode & 0o777;
  const dir = path.join(live, READY_DIR);
  if (!existsSync(dir)) mkdirSync(dir, { mode });
  chmodSync(staging, mode); // made with 0700, and a second user of this prefix must be able to start it
  const root = path.join(dir, `${version}-${staging.slice(-6)}`);
  renameSync(staging, root);
  syncDir(dir);
  return { version, root, packageDir: npmPackageDir(root, packageName) };
}

/**
 * Let new starts run `copy`: point `<prefix>/bin/omega` at it and check that the command answers with its version. When
 * it does not, the link goes back to what it was. Returns why it could not be done, or undefined; `broken` says that the
 * copy itself was tried and did not start.
 */
export function startWith(
  copy: KeptCopy,
  prefix: string,
  packageName: string,
  probe: (bin: string) => string | undefined,
): { readonly why: string; readonly broken: boolean } | undefined {
  const bin = path.join(prefix, "bin", "omega");
  const before = linkText(bin);
  const old = linkedCopy(prefix, packageName);
  const command = commandOf(copy.packageDir);
  if (before === undefined || old === undefined || command === undefined)
    return { why: `${bin} is not the link npm made for this install`, broken: false };
  try {
    if (copy.root !== undefined) rmSync(path.join(copy.root, RETIRED_MARK), { force: true });
    replaceLink(bin, path.relative(path.dirname(bin), command));
    const reported = probe(bin);
    if (reported !== copy.version) {
      replaceLink(bin, before);
      return {
        why: `the new copy did not start from its place (it reported ${reported ?? "no version"})`,
        broken: true,
      };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "failed";
    return { why: `the omega command ${bin} could not be changed (${code})`, broken: false };
  }
  syncDir(path.dirname(bin));
  for (const left of readyCopies(prefix, packageName))
    if (sameDir(left.packageDir, old) && !sameDir(old, copy.packageDir)) markRetired(left.root);
  return undefined;
}

function markRetired(root: string): void {
  try {
    writeFileSync(path.join(root, RETIRED_MARK), "");
  } catch {
    // the next clean-up writes it
  }
}

/** Remove the ready copies nothing needs any more. Returns how many ready copies are left, the one in use included. */
export function removeOldCopies(
  prefix: string,
  packageName: string,
  inUse: (packageDir: string) => boolean,
): number {
  const linked = linkedCopy(prefix, packageName);
  let left = 0;
  for (const copy of readyCopies(prefix, packageName)) {
    // An unreadable link may name any copy.
    if (linked === undefined || sameDir(copy.packageDir, linked) || inUse(copy.packageDir)) {
      left += 1;
      continue;
    }
    try {
      const since = statSync(path.join(copy.root, RETIRED_MARK), {
        throwIfNoEntry: false,
      })?.mtimeMs;
      if (since === undefined) markRetired(copy.root);
      if (since === undefined || Date.now() - since < RETIRED_AGE_MS) {
        left += 1;
        continue;
      }
      removeCopy(copy.root, packageName);
    } catch {
      left += 1;
    }
  }
  return left;
}
