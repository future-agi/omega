import { accessSync, constants, existsSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import { connectBaseHomeDir } from "../connect/store.js";
import { liveSessionMessagesDir, liveSessionsDir } from "./live-sessions.js";

/**
 * Why a chat with this sandbox takes no prompt from another program, or undefined when it does. The chat tells its own
 * client from a command by a file that only the client can make beside the socket. Where a command could make it too, the
 * chat cannot tell, so it takes no prompt. Where the person turned the sandbox off, a command may do all that the person
 * may, this too. Windows has no isolation that could be turned on, so a refusal there would have no way out.
 */
export function chatSendRefusal(
  sandbox: LocalSandbox,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const { shell } = sandbox.describeConfinement();
    if (shell.requested === "off") return undefined;
    const home = connectBaseHomeDir(env);
    const inHome = [liveSessionsDir(env), path.dirname(liveSessionMessagesDir(process.pid, env))];
    const folders = channelFolders(home, inHome);
    const hidden = shell.mountNamespace?.enforced === true ? shell.mountNamespace.hiddenPaths : [];
    const isHidden = (at: string): boolean => hidden.some((place) => inside(place, at));
    // A command that does not see the folder reaches nothing in it, also where its writes are not confined. A link on the
    // way there it could replace, and so lead the chat to a folder of its own.
    if (
      folders.every((folder) => isHidden(realpathSync(folder))) &&
      [home, ...inHome].flatMap(linksTo).every((link) => isHidden(link) || isOutOfReach(link))
    )
      return undefined;
    if (!sandboxCanWrite(sandbox, folders)) return undefined;
    if (shell.writeConfinement === "enforced") {
      return "this chat's folder holds Omega's own folder or lies in it, and on this host a command in the chat could send prompts too. Start the chat in a project folder";
    }
  } catch {
    // What the sandbox does is not known: the same as no isolation.
  }
  return "this host gives the shell no isolation, so a command in the chat could send prompts too. `omega doctor sandbox` says what is missing";
}

/** The Omega home, which the sandbox protects as one, and the folders in it that a link leads out of it. */
function channelFolders(home: string, inHome: readonly string[]): readonly string[] {
  const linked = inHome
    .filter((folder) => existsSync(folder))
    .map((folder) => realpathSync(folder))
    .filter((folder) => !inside(realpathSync(home), folder));
  return [home, ...linked];
}

/** Whether this user can put nothing else at this place: every folder above it belongs to another user and is closed. */
function isOutOfReach(place: string): boolean {
  for (let folder = path.dirname(place); ; folder = path.dirname(folder)) {
    if (statSync(folder).uid === process.getuid?.()) return false;
    try {
      accessSync(folder, constants.W_OK);
      return false;
    } catch {
      if (path.dirname(folder) === folder) return true;
    }
  }
}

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
function sandboxCanWrite(sandbox: LocalSandbox, folders: readonly string[]): boolean {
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
