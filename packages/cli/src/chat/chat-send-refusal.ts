import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import { connectBaseHomeDir } from "../connect/store.js";
import { liveSessionMessagesDir, liveSessionsDir } from "./live-sessions.js";
import { linksTo, sandboxCanWrite } from "./omega-folder.js";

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

function inside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
