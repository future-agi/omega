/**
 * Where a path that a container opens lies on the host. The line guard writes every path by the rules of the host: there,
 * `/workspace/notes` is `C:\workspace\notes` on Windows, with the drive the process runs on.
 */
import path from "node:path";
import { regExpTest } from "./own-fields.js";
import { LONGEST_PATH, type PathLookup } from "./path-lookups.js";

/** The path rules of one system. */
type PathRules = Pick<typeof path, "sep" | "join" | "resolve">;

/** What reading a link gives for a path that does not exist; no link's target is empty. */
export const MISSING = "";

/** The names in a path, as the host splits one. */
function namesIn(text: string, host: PathRules): string[] {
  return text.split(host.sep === "/" ? "/" : /[\\/]/);
}

/** `resolved` without what the host's rules put before a path that starts with `/`, a drive or a share: a container has neither. */
function withoutDrive(resolved: string, host: PathRules): string {
  if (host.sep === "/") return resolved;
  const given = host.resolve("/");
  if (given.length > 1 && resolved.startsWith(given)) return resolved.slice(given.length);
  return regExpTest(/^[A-Za-z]:[\\/]/, resolved) ? resolved.slice(2) : resolved;
}

/** Whether `resolved` is the host's spelling of a path in the workspace. */
function liesInRoot(resolved: string, root: string, host: PathRules): boolean {
  return (
    resolved === root || resolved.startsWith(root.endsWith(host.sep) ? root : `${root}${host.sep}`)
  );
}

/**
 * The host place of what the container opens at `resolved` (a container path, or the host spelling of a workspace path),
 * each workspace symlink on the way followed as the container follows it: a relative target from the link's directory,
 * an absolute one (`/workspace/...`, `/proc/self/root/...`) from the container's `/`. Undefined outside the workspace mount.
 * `host`: the path rules of the host.
 */
export function containerPathOnHost(
  resolved: string,
  root: string,
  containerRoot: string,
  linkTarget: PathLookup<string>,
  host: PathRules = path,
): Promise<string | undefined> {
  const spelling = spelledInContainer(resolved, root, containerRoot, host);
  return placeOnHost(spelling, root, containerRoot, linkTarget, host);
}

/**
 * The same for a `resolved` that {@link containerPathOnHost} takes for the host's spelling, though it may be the container's: with
 * `D:\` as the workspace, the container's `/workspace/notes` is `D:\workspace\notes` too. Undefined when it is the host's alone.
 */
export async function otherContainerPathOnHost(
  resolved: string,
  root: string,
  containerRoot: string,
  linkTarget: PathLookup<string>,
  host: PathRules = path,
): Promise<string | undefined> {
  if (!liesInRoot(resolved, root, host)) return undefined;
  const spelling = withoutDrive(resolved, host);
  const named = `/${namesIn(spelling, host).filter(Boolean).join("/")}/`;
  return named.startsWith(`${path.posix.resolve(containerRoot)}/`)
    ? placeOnHost(spelling, root, containerRoot, linkTarget, host)
    : undefined;
}

/**
 * Whether the workspace on the host is a folder above the container's own path, or a whole drive: then a path in it may be either
 * one's. In a workspace elsewhere, `/workspace/app` too, a relative word gives a path that only the host has.
 */
export function holdsContainerPath(
  root: string,
  containerRoot: string,
  host: PathRules = path,
): boolean {
  const above = namesIn(withoutDrive(root, host), host).filter(Boolean),
    own = containerRoot.split("/").filter(Boolean);
  return above.length < own.length && above.every((name, index) => name === own[index]);
}

/**
 * The name that leads from `directory`, a folder of the container above its workspace, to the workspace: `workspace` in `/`. A
 * pattern such as `/w*` finds it there, though the host has no such folder. Undefined for any other folder. `directory` is
 * written as for {@link containerPathOnHost}.
 */
export async function nameTowardsWorkspace(
  directory: string,
  root: string,
  containerRoot: string,
  linkTarget: PathLookup<string>,
  host: PathRules = path,
): Promise<string | undefined> {
  const mount = path.posix.resolve(containerRoot);
  // A folder that is the host's spelling of one in the workspace may be the container's own as well: read both ways.
  for (const spelling of new Set([
    spelledInContainer(directory, root, containerRoot, host),
    withoutDrive(directory, host),
  ])) {
    const at = await placeInContainer(spelling, root, containerRoot, linkTarget, host),
      above = at === "/" ? at : `${at}/`;
    if (mount !== at && mount.startsWith(above)) return mount.slice(above.length).split("/")[0];
  }
  return undefined;
}

/** `resolved` from the container's `/` with every `..` kept (`wb/..`, `/workspace/..`): the walk reads each where the container does. */
function spelledInContainer(
  resolved: string,
  root: string,
  containerRoot: string,
  host: PathRules,
): string {
  return liesInRoot(resolved, root, host)
    ? `${containerRoot}/${resolved.slice(root.length)}`
    : withoutDrive(resolved, host);
}

/**
 * Where the container has `folder`, a folder of the workspace on the host: a command line starts there, so `..` leads to the
 * container's own folders, and the name of the workspace below them back into it. A folder outside the workspace stays as it is.
 */
export function folderInContainer(
  folder: string,
  root: string,
  containerRoot: string,
  host: Pick<typeof path, "sep" | "relative" | "isAbsolute"> = path,
): string {
  const names = host.relative(root, folder).split(host.sep);
  return names[0] === ".." || host.isAbsolute(names.join(host.sep))
    ? folder
    : path.posix.join(containerRoot, ...names);
}

/** Follows `spelling`, a path from the container's `/`, to its host place. */
async function placeOnHost(
  spelling: string,
  root: string,
  containerRoot: string,
  linkTarget: PathLookup<string>,
  host: PathRules,
): Promise<string | undefined> {
  const at = await placeInContainer(spelling, root, containerRoot, linkTarget, host);
  return hostPlaceOf(at, root, containerRoot, host);
}

/** The host place of a path of the container without links. Undefined outside the workspace mount. */
function hostPlaceOf(
  containerPath: string,
  root: string,
  containerRoot: string,
  host: PathRules,
): string | undefined {
  const mount = path.posix.resolve(containerRoot),
    inside = mount === "/" ? mount : `${mount}/`;
  if (containerPath === mount) return host.join(root);
  return containerPath.startsWith(inside)
    ? host.join(root, containerPath.slice(inside.length))
    : undefined;
}

/** Follows `spelling`, a path from the container's `/`, link by link to the path it stands for there. */
async function placeInContainer(
  spelling: string,
  root: string,
  containerRoot: string,
  linkTarget: PathLookup<string>,
  host: PathRules,
): Promise<string> {
  const pending = namesIn(spelling, host).reverse();
  let current = "/";
  let hops = 0;
  let missing = Infinity; // the length of a directory that does not exist: no link is below it
  while (pending.length > 0) {
    const part = pending.pop()!;
    if (part === "" || part === ".") continue;
    current =
      part === ".."
        ? path.posix.dirname(current)
        : current === "/"
          ? `/${part}`
          : `${current}/${part}`;
    if (current.length > LONGEST_PATH) continue;
    if (
      current.startsWith("/proc/") &&
      regExpTest(/^\/proc\/(?:self|thread-self|\d+)(?:\/task\/\d+)?\/root$/, current)
    )
      current = "/";
    if (current.length > missing) continue;
    const place =
      current === containerRoot || hops >= 40
        ? undefined
        : hostPlaceOf(current, root, containerRoot, host);
    const target = place === undefined ? undefined : await linkTarget(place);
    missing = target === MISSING ? current.length : Infinity;
    if (target === undefined || target === MISSING) continue;
    hops += 1;
    const names = namesIn(target, host);
    current = names[0] === "" ? "/" : path.posix.dirname(current); // a target that starts with a separator is an absolute one
    pending.push(...names.reverse());
  }
  return current;
}
