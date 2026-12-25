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

/**
 * The host place of what the container opens at `resolved` (a container path, or the host spelling of a workspace path),
 * each workspace symlink on the way followed as the container follows it: a relative target from the link's directory,
 * an absolute one (`/workspace/...`, `/proc/self/root/...`) from the container's `/`. Undefined outside the workspace mount.
 * `host`: the path rules of the host.
 */
export async function containerPathOnHost(
  resolved: string,
  root: string,
  containerRoot: string,
  linkTarget: PathLookup<string>,
  host: PathRules = path,
): Promise<string | undefined> {
  const mount = path.posix.resolve(containerRoot),
    inside = mount === "/" ? mount : `${mount}/`;
  const onHost = (containerPath: string): string | undefined => {
    if (containerPath === mount) return host.join(root);
    return containerPath.startsWith(inside)
      ? host.join(root, containerPath.slice(inside.length))
      : undefined;
  };
  // Spelled from the container's `/` with every `..` kept (`wb/..`, `/workspace/..`): the walk reads each where the container does.
  const inRoot =
    resolved === root || resolved.startsWith(root.endsWith(host.sep) ? root : `${root}${host.sep}`);
  const spelling = inRoot
    ? `${containerRoot}/${resolved.slice(root.length)}`
    : withoutDrive(resolved, host);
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
    const place = current === containerRoot || hops >= 40 ? undefined : onHost(current);
    const target = place === undefined ? undefined : await linkTarget(place);
    missing = target === MISSING ? current.length : Infinity;
    if (target === undefined || target === MISSING) continue;
    hops += 1;
    const names = namesIn(target, host);
    current = names[0] === "" ? "/" : path.posix.dirname(current); // a target that starts with a separator is an absolute one
    pending.push(...names.reverse());
  }
  return onHost(current);
}
