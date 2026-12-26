import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync, type BigIntStats, type Stats } from "node:fs";
import path from "node:path";

/** With a `BigIntStats` the file numbers are compared exactly. As numbers, those of two neighbours on NTFS can read the same. */
type Exclusion = (absolute: string, stat?: Stats | BigIntStats) => boolean;
interface Snapshot {
  readonly excludes: Exclusion;
  readonly checkNames: () => void;
  readonly beginWalk: () => void;
}

// The scope outlives an individual validation or walk (including in watch mode). Commands
// that never package a project need neither profile lookup nor filesystem inspection.
const scope = new AsyncLocalStorage<() => Snapshot | undefined>();

/**
 * Runs `operation` with the given credential files left out of every project check and bundle it performs.
 * `paths` is called at most once, the first time a check or bundle asks for the exclusions. Each file is matched
 * by its path, its real path and its file identity (`dev:ino`), and packaging stops if one of them changes during
 * the run. `omega deploy` wraps each command in it with the selected profile's credential files.
 */
export function withBundleSecretFiles<T>(paths: () => readonly string[], operation: () => T): T {
  let snapshot: Snapshot | undefined, initialized = false;
  return scope.run(() => {
    if (!initialized) { snapshot = capture(paths()); initialized = true; }
    return snapshot;
  }, operation);
}

/** The same path and file identity exclusions for every reader and final writer in this invocation. */
export function bundleSecretFiles(): Exclusion | undefined {
  const snapshot = scope.getStore()?.();
  snapshot?.checkNames();
  return snapshot?.excludes;
}

// Resolve even a not-yet-created file through its nearest existing ancestor. Only absence
// is benign: an inaccessible selector must not silently turn into an empty exclusion.
function canonical(file: string): string {
  try { return realpathSync.native(file); }
  catch (error) {
    if (error !== null && typeof error === "object" && Object.hasOwn(error, "code") && (error as NodeJS.ErrnoException).code === "ENOENT" && file !== path.dirname(file)) {
      return path.join(canonical(path.dirname(file)), path.basename(file));
    }
    throw new Error("Cannot establish the exclusions for this project bundle.");
  }
}

function identity(stat: BigIntStats | undefined): string | undefined {
  return stat && `${stat.dev}:${stat.ino}`;
}
/** Whether `stat` is the file of `id`; for a `Stats`, as far as its rounded numbers tell. */
function isFile(id: string | undefined, stat: Stats | BigIntStats): boolean {
  if (typeof stat.ino === "bigint" || id === undefined) return id === `${stat.dev}:${stat.ino}`;
  const [dev, ino] = id.split(":");
  return Number(dev) === stat.dev && Number(ino) === stat.ino;
}
function selectedIdentity(file: string): string | undefined {
  try { return identity(statSync(file, { bigint: true, throwIfNoEntry: false })); }
  catch { throw new Error("Cannot establish the exclusions for this project bundle."); }
}

function capture(paths: readonly string[]): Snapshot | undefined {
  if (!paths.length) return undefined;
  const names = new Map<string, string | undefined>();
  const identities = new Set<string>();
  const selected = paths.map((file) => {
    const absolute = path.resolve(file), real = canonical(absolute), id = selectedIdentity(absolute);
    names.set(absolute, id); names.set(real, id);
    if (id !== undefined) identities.add(id);
    return { absolute, real, id };
  });
  let changed = false;
  function refuse(): never {
    changed = true;
    throw new Error("A selected credential file changed while packaging. Retry the deploy.");
  }
  function checkNames() {
    if (changed || selected.some(({ absolute, real }) => canonical(absolute) !== real)) refuse();
  }
  function checkIdentities() {
    if (changed || selected.some(({ absolute, id }) => selectedIdentity(absolute) !== id)) refuse();
  }
  let walked = false;
  function beginWalk() {
    if (walked) checkIdentities(); // watch must not adopt a new selector
    walked = true;
  }
  function excludes(file: string, knownStat?: Stats | BigIntStats): boolean {
    if (changed) refuse();
    const absolute = path.resolve(file);
    if (names.has(absolute)) {
      if (knownStat && !isFile(names.get(absolute), knownStat)) refuse();
      return true;
    }
    const stat = knownStat ?? statSync(absolute, { bigint: true, throwIfNoEntry: false });
    if (!stat) return false;
    if ([...identities].some((id) => isFile(id, stat))) return true;
    // A new hard link can be an alias of a rotated selector, even outside the project.
    // Never substitute its new identity for the one that validation observed.
    if (stat.isFile() && stat.nlink > 1) checkIdentities();
    return false;
  }
  return { checkNames, beginWalk, excludes };
}

export function beginBundleWalk(): void {
  scope.getStore()?.()?.beginWalk();
}

/** Validation and stage readers may have reached the project through a directory alias. */
export function requireBundleInput(file: string, stat?: Stats | BigIntStats, excluded = bundleSecretFiles()): void {
  if (!excluded) return;
  const absolute = path.resolve(file), real = canonical(absolute);
  if (excluded(absolute, stat) || (real !== absolute && excluded(real, stat))) throw new Error("The project requires a file excluded from its bundle.");
}

/** Read from the checked descriptor, not from a second resolution of its pathname. */
export function readBundleInput(file: string): string {
  const excluded = bundleSecretFiles();
  if (!excluded) return decodeProjectText(readFileSync(file));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw new Error("The project requires a regular file as a bundle input.");
    requireBundleInput(file, opened, excluded);
    return decodeProjectText(readFileSync(fd));
  } finally { closeSync(fd); }
}

const allowedSecretScope = new AsyncLocalStorage<ReadonlySet<string>>();

function normalizeAllowedSecretRel(p: string): string {
  let normalized = p.replaceAll("\\", "/");
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith("/")) {
    normalized = normalized.slice(1);
  }
  return normalized;
}

/** Runs `operation` with the given project-relative paths explicitly allowed past bundle content secret scanning. */
export function withBundleAllowedSecretFiles<T>(paths: readonly string[], operation: () => T): T {
  const normalized = new Set(paths.map(normalizeAllowedSecretRel).filter((entry) => entry.length > 0));
  return allowedSecretScope.run(normalized, operation);
}

/** Explicitly allowed project-relative paths for the current deploy invocation. */
export function bundleAllowedSecretFiles(): ReadonlySet<string> | undefined {
  return allowedSecretScope.getStore();
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { decodeProjectText } from "../project-text.js";
