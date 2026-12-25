import { readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";

// Omega's own folder (`~/.omega`, or `$OMEGA_HOME`) and the commands that can write to it.

function realPath(target: string): string {
  const missing: string[] = [];
  for (let existing = path.resolve(target); ; existing = path.dirname(existing)) {
    try {
      return path.join(realpathSync.native(existing), ...missing);
    } catch {
      if (path.dirname(existing) === existing) return path.resolve(target);
      missing.unshift(path.basename(existing));
    }
  }
}

function inside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** A folder of Omega's: its place in the folder above it, and the folder that place leads to. */
function places(folder: string): readonly string[] {
  return [
    ...new Set([
      path.join(realPath(path.dirname(folder)), path.basename(folder)),
      realPath(folder),
    ]),
  ];
}

/** The links on the way to `target`, each at its real place. Who can replace one decides where the way leads. */
function linksTo(target: string): readonly string[] {
  const links: string[] = [];
  const partsOf = (at: string): string[] => at.split(path.sep).filter((part) => part !== "");
  let at = path.parse(path.resolve(target)).root;
  let parts = partsOf(path.relative(at, path.resolve(target)));
  while (parts.length > 0 && links.length < 40) {
    const next = path.join(at, parts.shift()!);
    try {
      const to = path.resolve(at, readlinkSync(next));
      links.push(next);
      at = path.parse(to).root;
      parts = [...partsOf(path.relative(at, to)), ...parts];
    } catch {
      at = next;
    }
  }
  return links;
}

/**
 * Whether a command run by this sandbox can write to one of these folders. `true` where nothing confines the command's
 * writes (confinement off, full access in a container, no mechanism on this host), where the sandbox's report does not say
 * that the folder is protected, and where a link that leads to it can be replaced.
 */
export function sandboxCanWrite(sandbox: LocalSandbox, folders: readonly string[]): boolean {
  try {
    const { shell } = sandbox.describeConfinement();
    if (shell.writeConfinement !== "enforced") return true;
    const mount = shell.mountNamespace;
    const rules = shell.mechanism === "macos-seatbelt" ? shell.kernelRules : undefined;
    const isProtected = (root: string, folder: string): boolean =>
      rules !== undefined
        ? [
            ...rules.secretPaths,
            ...rules.toolchainConfigPaths,
            ...rules.statePaths,
            ...rules.readOnlyPaths,
          ].includes(folder)
        : mount?.enforced === true &&
          // The folders above a hidden path are held in place, those above a read-only one are not.
          (mount.hiddenPaths.includes(folder) ||
            (path.dirname(folder) === root && mount.readOnlyPaths.includes(folder)));
    const roots = shell.writableRoots.map(realPath);
    return folders
      .flatMap((folder) => [...places(folder), ...linksTo(folder)])
      .some((folder) =>
        roots.some(
          (root) => inside(folder, root) || (inside(root, folder) && !isProtected(root, folder)),
        ),
      );
  } catch {
    return true;
  }
}
