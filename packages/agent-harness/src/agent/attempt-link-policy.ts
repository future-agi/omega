import { lstatSync, readdirSync, readlinkSync, realpathSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

type LinkText = Readonly<{ original: string; text: string }>;
type PhysicalTarget = Readonly<{ path: string } & ({ missing: false } | { missing: true; viaLink: boolean })>;
type RelativeToWorkdir = (path: string, ancestor: string) => string | undefined;

const hasTrailingSeparator = (path: string): boolean => path.endsWith(sep) || path.endsWith("/");
const componentSeparator = sep === "\\" ? /[\\/]/u : "/";
const MAX_LINK_HOPS = 40;

/** Keep `..` in the target text so the kernel can resolve the component to its left first. */
function linkTargetPath(parent: string, text: string): string {
  return isAbsolute(text) ? text : `${parent}${sep}${text}`;
}

/** Resolve the parent components physically without following a link at the final name. */
function physicalParentEntry(path: string): string | undefined {
  const leaf = basename(path);
  if (leaf === "" || leaf === "." || leaf === "..") return undefined;
  try { return join(realpathSync.native(dirname(path)), leaf); } catch { return undefined; }
}

/** Resolve a target as the kernel sees it, allowing a missing leaf under a verified physical parent. */
function physicalTarget(target: string): PhysicalTarget | undefined {
  try { return { path: realpathSync.native(target), missing: false }; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  try {
    for (let hops = 0; hops <= MAX_LINK_HOPS; hops++) {
      const candidate = physicalParentEntry(target);
      if (candidate === undefined) return undefined;
      const stat = lstatSync(candidate, { throwIfNoEntry: false });
      const trailing = hasTrailingSeparator(target);
      if (stat === undefined) return trailing ? undefined : { path: candidate, missing: true, viaLink: hops > 0 };
      if (!stat.isSymbolicLink() || hops === MAX_LINK_HOPS) return undefined;
      target = linkTargetPath(dirname(candidate), readlinkSync(candidate));
      if (trailing && !hasTrailingSeparator(target)) target += sep;
    }
  } catch { return undefined; }
  return undefined;
}

function* ancestors(path: string): Iterable<string> {
  for (;;) {
    yield path;
    const parent = dirname(path);
    if (parent === path) return;
    path = parent;
  }
}

function entryIdentity({ dev, ino }: BigIntStats): string {
  return `${dev}:${ino}`;
}

/**
 * Find where an unresolved absolute link enters the workdir: the shortest written prefix whose physical location is in the
 * workdir. Returns its in-workdir path and suffix, `null` if no prefix is in the workdir, or undefined if `..` follows
 * the first in-workdir prefix or the first unresolvable prefix.
 */
function unresolvedEntry(text: string, relativeToWorkdir: RelativeToWorkdir): Readonly<{ inside: string; suffix: string }> | null | undefined {
  for (let end = text.indexOf("/", 1); ; end = text.indexOf("/", end + 1)) {
    const prefix = end < 0 ? text : text.slice(0, end);
    const suffix = end < 0 ? "" : text.slice(end + 1).replace(/^\/+/u, "");
    let physical: string;
    try { physical = realpathSync.native(prefix); } catch {
      return suffix.split(componentSeparator).includes("..") ? undefined : null;
    }
    const inside = relativeToWorkdir(physical, physical);
    if (inside !== undefined) return suffix.split(componentSeparator).includes("..") ? undefined : { inside, suffix };
    if (end < 0) return null;
  }
}

/** A preserved link may climb from its own directory, but not after a component that could itself be a link. */
function safeRelativeShape(text: string, parent: string): boolean {
  if (isAbsolute(text)) return false;
  let depth = parent === "." ? 0 : parent.split(sep).length;
  let sawName = false;
  for (const part of text.split(componentSeparator)) {
    if (part === "..") {
      if (sawName || --depth < 0) return false;
    } else if (part !== "" && part !== ".") {
      sawName = true;
    }
  }
  return true;
}

/** Whether a written prefix resolves inside the workdir; undefined if it does not resolve. */
type PrefixInside = (prefix: string) => boolean | undefined;

/** Resolve written prefixes without normalizing their components. */
function relativePrefixesStayInside(text: string, directory: string, inside: PrefixInside, allowUnresolved: boolean): boolean {
  let prefix = directory;
  for (const part of text.split(componentSeparator).slice(0, -1)) {
    prefix += `${sep}${part}`;
    const found = inside(prefix);
    if (found === false || (found === undefined && !allowUnresolved)) return false;
  }
  return true;
}

/**
 * Plan every inherited link before publishing any copies. The link text comes from the snapshot, but its target is
 * checked against the original directory by filesystem identity (device and inode), so a case or Unicode normalization
 * variant or a second mount with matching device and inode is classified like the physical path. A hard link to a
 * workdir file also counts as inside. Refuse links to the workdir root or an ancestor. A missing leaf is verified only
 * under a resolved parent and without a trailing separator on the original text or any followed hop.
 * For an inside target, keep relative text only if its `..` components precede any name and stay within the workdir,
 * its physical target is lexically inside, and each intermediate written prefix resolves inside. For relative text with
 * an unverifiable target or a final-link chain to a missing outside leaf, apply the same shape check and refuse any
 * resolvable intermediate prefix outside the workdir.
 * For absolute text with an unverifiable target or a final-link chain to a missing outside leaf, rebase the shortest
 * written prefix resolving inside the workdir and keep its suffix, or keep the text if no prefix resolves inside. Refuse
 * `..` in the suffix after that prefix or the first unresolvable prefix. Rewrites preserve an original trailing separator.
 * Copy isolation is not a process sandbox: the planner follows links met while resolving inherited links, but does not
 * scan outside directories for backlinks, and outside directories can change after setup.
 * Undefined indicates a read or containment refusal.
 */
export function planAttemptLinks(snapshot: string, workdir: string): ReadonlyMap<string, LinkText> | undefined {
  try {
    const stat = (path: string) => lstatSync(path, { bigint: true });
    const workdirChain = new Map(Array.from(ancestors(workdir), (path) => [path, stat(path)] as const));
    const statEntry = (path: string) => workdirChain.get(path) ?? stat(path);
    const identity = (path: string) => entryIdentity(statEntry(path));
    const workdirIdentity = identity(workdir);
    const forbiddenTargets = new Set(Array.from(workdirChain.values(), entryIdentity));
    // Workdir directories, and files with more than one name, by identity; each is read only when a target looks outside.
    const walkWorkdir = (keep: (entry: BigIntStats) => boolean, files: boolean): Map<string, string> => {
      const found = new Map<string, string>();
      const walk = (rel: string): void => {
        let listed;
        // An unreadable directory cannot be listed here; its entries keep the outside classification.
        try { listed = readdirSync(join(workdir, rel), { withFileTypes: true }); } catch { return; }
        for (const entry of listed) {
          if (!entry.isDirectory() && !(files && entry.isFile())) continue;
          const inner = join(rel, entry.name);
          let entryStat: BigIntStats;
          try { entryStat = stat(join(workdir, inner)); } catch { continue; }
          if (keep(entryStat) && !found.has(entryIdentity(entryStat))) found.set(entryIdentity(entryStat), inner);
          if (entryStat.isDirectory()) walk(inner);
        }
      };
      walk("");
      return found;
    };
    let dirs: Map<string, string> | undefined, linkedFiles: Map<string, string> | undefined;
    const workdirDirs = () => dirs ??= new Map([[workdirIdentity, ""], ...walkWorkdir((entry) => entry.isDirectory(), false)]);
    const workdirLinkedFiles = () => linkedFiles ??= walkWorkdir((entry) => entry.isFile() && entry.nlink > 1n, true);
    const sameEntry = (path: string, other: string): boolean => {
      const left = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      const right = lstatSync(other, { bigint: true, throwIfNoEntry: false });
      return left !== undefined && right !== undefined && entryIdentity(left) === entryIdentity(right);
    };
    const relativeToWorkdir: RelativeToWorkdir = (path, firstAncestor) => {
      for (const ancestor of ancestors(firstAncestor)) {
        if (identity(ancestor) === workdirIdentity) return relative(ancestor, path);
      }
      // Another name for a workdir directory (such as a bind mount) or a hard link to a workdir file.
      const leaf = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (leaf?.isFile() && leaf.nlink > 1n) {
        const named = workdirLinkedFiles().get(entryIdentity(leaf));
        if (named !== undefined) return named;
      }
      const probe = leaf?.isDirectory() ? path : firstAncestor;
      for (const ancestor of ancestors(probe)) {
        const named = workdirDirs().get(identity(ancestor));
        if (named === undefined) continue;
        // The names below the matched directory must reach the same entry in the workdir; a nested mount can differ.
        if (!sameEntry(join(workdir, named, relative(ancestor, probe)), probe)) continue;
        return join(named, relative(ancestor, path));
      }
      return undefined;
    };
    const lexicallyInside = (path: string): boolean => {
      const rel = relative(workdir, path);
      return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
    };
    // A resolved path under the physical workdir is inside; other spellings are matched by identity. Links share prefixes.
    const prefixes = new Map<string, boolean | undefined>();
    const physicallyInside: PrefixInside = (prefix) => {
      if (prefixes.has(prefix)) return prefixes.get(prefix);
      let found: boolean | undefined;
      try {
        const path = realpathSync.native(prefix);
        found = lexicallyInside(path) || relativeToWorkdir(path, path) !== undefined;
      } catch { found = undefined; }
      prefixes.set(prefix, found);
      return found;
    };
    // Rebased text names entries as the copy stores them; a case- or normalization-folded spelling may not resolve there.
    const listings = new Map<string, Map<string, string[]>>();
    const namesByIdentity = (dir: string): Map<string, string[]> => {
      let names = listings.get(dir);
      if (names !== undefined) return names;
      names = new Map();
      for (const other of readdirSync(dir)) {
        let id: string;
        try { id = entryIdentity(stat(join(dir, other))); } catch { continue; }
        names.set(id, [...names.get(id) ?? [], other]);
      }
      listings.set(dir, names);
      return names;
    };
    const fold = (name: string): string => name.normalize("NFC").toLowerCase();
    const stored = (rel: string): string => {
      if (rel === "" || lstatSync(join(snapshot, rel), { throwIfNoEntry: false }) !== undefined) return rel;
      let real = workdir, out = "";
      for (const name of rel.split(sep)) {
        const entry = lstatSync(join(real, name), { bigint: true, throwIfNoEntry: false });
        let match = name;
        if (entry !== undefined && lstatSync(join(snapshot, out, name), { throwIfNoEntry: false }) === undefined) {
          const names = namesByIdentity(real).get(entryIdentity(entry)) ?? [];
          match = names.find((other) => fold(other) === fold(name)) ?? names[0] ?? name;
        }
        out = join(out, match);
        real = join(real, match);
      }
      return out;
    };
    const links = new Map<string, LinkText>();
    function visit(dir: string): boolean {
      for (const entry of readdirSync(join(snapshot, dir), { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (!visit(path)) return false; continue; }
        if (!entry.isSymbolicLink()) continue;
        const original = readlinkSync(join(snapshot, path));
        const parent = dirname(path);
        const absolute = isAbsolute(original);
        const directory = join(workdir, parent);
        const targetPath = linkTargetPath(directory, original);
        const target = physicalTarget(targetPath);
        if (target !== undefined && !target.missing && forbiddenTargets.has(identity(target.path))) return false;
        const inside = target === undefined ? undefined : relativeToWorkdir(target.path, dirname(target.path));
        let text = original;
        // A link to a missing outside leaf can still depend on an in-workdir hop that a worker may retarget.
        if (target === undefined || (target.missing && target.viaLink && inside === undefined)) {
          if (!absolute) {
            if (!safeRelativeShape(original, parent) || !relativePrefixesStayInside(original, directory, physicallyInside, true)) return false;
          } else {
            const entered = unresolvedEntry(original, relativeToWorkdir);
            if (entered === undefined) return false;
            if (entered !== null) {
              const start = relative(join(snapshot, parent), join(snapshot, stored(entered.inside)));
              text = [start, entered.suffix].filter((part) => part !== "").join(sep) || ".";
            }
          }
        } else if (inside === undefined) {
          if (!absolute) text = target.path;
        } else if (!safeRelativeShape(original, parent) || !lexicallyInside(target.path) ||
                   !relativePrefixesStayInside(original, directory, physicallyInside, false)) {
          // Keep relative text only if its shape is safe, its target is lexically inside, and its intermediate prefixes resolve inside.
          const named = physicalParentEntry(targetPath);
          const hop = named === undefined ? undefined : relativeToWorkdir(named, dirname(named));
          text = relative(join(snapshot, parent), join(snapshot, stored(hop ?? inside))) || ".";
        }
        if (text !== original && hasTrailingSeparator(original) && !hasTrailingSeparator(text)) text += sep;
        links.set(path, { original, text });
      }
      return true;
    }
    return visit("") ? links : undefined;
  } catch { return undefined; }
}
