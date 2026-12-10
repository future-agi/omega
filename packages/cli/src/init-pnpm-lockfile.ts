import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * The pnpm-lock.yaml `omega init` writes for a project that links a checkout by path (link: specs, its own pnpm workspace).
 * A project with overrides and no lockfile fails a frozen install (`pnpm install --frozen-lockfile`, as CI runs it) with
 * ERR_PNPM_LOCKFILE_CONFIG_MISMATCH, so the scaffold comes with a lockfile pnpm accepts as is: the default settings, the same
 * overrides as pnpm-workspace.yaml, one importer whose specifiers are package.json's, and the registry packages (with their
 * integrity) copied from the linked checkout's own pnpm-lock.yaml, so nothing is resolved over the network.
 *
 * Undefined, and no lockfile is written, wherever that cannot be done exactly: a spec that is not link: (a registry or file:
 * dependency would need resolving), a checkout without a v9 lockfile, a registry range none of its locked versions meets, or
 * a locked package that does not resolve from the registry by its integrity alone.
 * The lockfile read is the one at the checkout's own root (`checkoutRoot`, as a realpath), not one in a folder above it.
 */
export function initPnpmLockfile(input: {
  /** The project folder as pnpm sees it (a realpath): link: versions are written relative to it. */
  readonly projectDir: string;
  /** The Omega checkout (or runtime image) the plan links: its own pnpm-lock.yaml is the only one read. */
  readonly checkoutRoot: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
  readonly overrides: Readonly<Record<string, string>>;
}): string | undefined {
  const linked = Object.entries(input.dependencies);
  if (linked.length === 0 || ![...linked, ...Object.entries(input.overrides)].every(([, spec]) => spec.startsWith("link:") && path.isAbsolute(spec.slice(5)))) return undefined;
  const checkout = checkoutLockfile(input.checkoutRoot);
  if (checkout === undefined) return undefined;
  const packages = new Map<string, string[]>(), snapshots = new Map<string, string[]>();
  const devVersions: Array<readonly [string, string, string]> = [];
  for (const [name, range] of Object.entries(input.devDependencies)) {
    const version = highestLocked(checkout, name, range);
    if (version === undefined || !addClosure(checkout, `${name}@${version}`, packages, snapshots)) return undefined;
    devVersions.push([name, range, version]);
  }
  // A link: version is the path from the project to the package; one with no relative path (another Windows drive) gets no lockfile.
  const links = linked.map(([name, spec]) => [name, spec, path.relative(input.projectDir, spec.slice(5))] as const);
  if (links.some(([, , relative]) => path.isAbsolute(relative))) return undefined;
  const key = (name: string) => JSON.stringify(name);
  const overrides = Object.entries(input.overrides);
  const lines = [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: true",
    "  excludeLinksFromLockfile: false",
    "",
    ...(overrides.length === 0 ? [] : ["overrides:", ...overrides.map(([name, spec]) => `  ${key(name)}: ${JSON.stringify(spec)}`), ""]),
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    ...links.flatMap(([name, spec, relative]) => [`      ${key(name)}:`, `        specifier: ${JSON.stringify(spec)}`,
      `        version: ${JSON.stringify(`link:${relative.split(path.sep).join("/")}`)}`]),
    ...(devVersions.length === 0 ? [] : ["    devDependencies:", ...devVersions.flatMap(([name, range, version]) =>
      [`      ${key(name)}:`, `        specifier: ${JSON.stringify(range)}`, `        version: ${JSON.stringify(version)}`])]),
    "",
    ...section("packages", packages),
    ...section("snapshots", snapshots)
  ];
  return lines.join("\n");
}

/** One lockfile section: its entries in key order, each as the checkout's lockfile wrote it, a blank line after each. */
function section(name: string, entries: ReadonlyMap<string, readonly string[]>): string[] {
  if (entries.size === 0) return [];
  return [`${name}:`, "", ...[...entries.keys()].sort((a, b) => unquote(a) < unquote(b) ? -1 : unquote(a) > unquote(b) ? 1 : 0)
    .flatMap((entry) => [...entries.get(entry)!, ""])];
}

interface CheckoutLockfile {
  /** Entry key (unquoted, e.g. `@types/node@22.19.19`) to its lines, key line first, as written. */
  readonly packages: ReadonlyMap<string, readonly string[]>;
  readonly snapshots: ReadonlyMap<string, readonly string[]>;
}

/**
 * The pnpm-lock.yaml (v9) at the checkout's root. The file's real folder must be the checkout's real folder: a lockfile in a
 * parent folder (another repository, a shared writable folder) or a symlink out of the checkout is not read. The read itself
 * follows no link and waits on no FIFO, and reads only a regular file, so a lockfile swapped for a link after the check is refused.
 */
function checkoutLockfile(checkoutRoot: string): CheckoutLockfile | undefined {
  let text: string, fd: number | undefined;
  try {
    const realCheckout = realpathSync(checkoutRoot), file = path.join(realCheckout, "pnpm-lock.yaml");
    if (!existsSync(file) || path.dirname(realpathSync(file)) !== realCheckout) return undefined;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return undefined;
    text = readFileSync(fd, "utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
  const lines = text.split(/\r?\n/u);
  if (lines[0] !== "lockfileVersion: '9.0'") return undefined;
  return { packages: entriesOf(lines, "packages"), snapshots: entriesOf(lines, "snapshots") };
}

/** A top-level section's entries: a two-space key line (`  name@1.2.3:` or `  name@1.2.3: {}`) and its deeper lines. */
function entriesOf(lines: readonly string[], name: string): Map<string, string[]> {
  const entries = new Map<string, string[]>();
  const start = lines.indexOf(`${name}:`);
  if (start === -1) return entries;
  let current: string[] | undefined;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/u.test(line)) break;
    const keyed = /^ {2}(\S.*?):(?: \{\})?$/u.exec(line);
    if (keyed !== null) { current = [line]; entries.set(unquote(keyed[1]!), current); }
    else if (line.startsWith("    ") && current !== undefined) current.push(line);
  }
  return entries;
}

function unquote(key: string): string {
  return /^'.*'$/u.test(key) ? key.slice(1, -1).replace(/''/gu, "'") : key;
}

/** The highest version of `name` the checkout locks (no prerelease, no peer suffix) that meets a `^x.y.z` range. */
function highestLocked(checkout: CheckoutLockfile, name: string, range: string): string | undefined {
  const wanted = /^\^(\d+)\.(\d+)\.(\d+)$/u.exec(range);
  if (wanted === null) return undefined;
  const [major, minor, patch] = wanted.slice(1).map(Number) as [number, number, number];
  let best: readonly [number, number, number] | undefined;
  for (const key of checkout.packages.keys()) {
    if (!key.startsWith(`${name}@`)) continue;
    const found = /^(\d+)\.(\d+)\.(\d+)$/u.exec(key.slice(name.length + 1));
    if (found === null) continue;
    const version = found.slice(1).map(Number) as [number, number, number];
    const meets = major > 0 ? version[0] === major && compare(version, [major, minor, patch]) >= 0
      : version[0] === 0 && version[1] === minor && version[2] >= patch;
    if (meets && checkout.snapshots.has(key) && (best === undefined || compare(version, best) > 0)) best = version;
  }
  return best?.join(".");
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index]! - b[index]!;
  return 0;
}

/** Copies a snapshot, its package and everything its snapshot depends on (dependencies and optionalDependencies). */
function addClosure(checkout: CheckoutLockfile, root: string, packages: Map<string, string[]>, snapshots: Map<string, string[]>): boolean {
  const queue = [root];
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (snapshots.has(key)) continue;
    // A patched package needs the checkout's patch settings, which a scaffold does not carry: no lockfile then.
    if (key.includes("patch_hash=")) return false;
    const snapshot = checkout.snapshots.get(key), packageKey = key.replace(/\(.*\)$/u, ""), entry = checkout.packages.get(packageKey);
    if (snapshot === undefined || entry === undefined) return false;
    // A copied package resolves from the registry, by integrity only: a tarball, git or directory resolution means no lockfile.
    if (entry.filter((line) => /^ {4}resolution:/u.test(line)).length !== 1 || !entry.some((line) => REGISTRY_RESOLUTION.test(line))) return false;
    snapshots.set(key, [...snapshot]);
    packages.set(packageKey, [...entry]);
    let inDependencies = false;
    for (const line of snapshot.slice(1)) {
      if (/^ {4}\S/u.test(line)) { inDependencies = /^ {4}(?:dependencies|optionalDependencies):$/u.test(line); continue; }
      if (!inDependencies) continue;
      // Every dependency line must be read; one this reader does not understand (a quoted path with a space) means no lockfile.
      const dependency = /^ {6}(\S.*?): (\S+)$/u.exec(line);
      if (dependency === null) return false;
      if (dependency[2]!.startsWith("link:") || dependency[2]!.startsWith("file:")) return false;
      queue.push(`${unquote(dependency[1]!)}@${unquote(dependency[2]!)}`);
    }
  }
  return true;
}

/** A registry package's resolution as pnpm writes it: its integrity and nothing else (no tarball, repo, commit or directory). */
const REGISTRY_RESOLUTION = /^ {4}resolution: \{integrity: sha(?:256|384|512)-[A-Za-z0-9+/=]+\}$/u;
