import { realpathSync } from "node:fs";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import { connectBaseHomeDir } from "../connect/store.js";
import { liveSessionsDir } from "./live-sessions.js";
import { sandboxCanWrite } from "./omega-folder.js";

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
    const folders = channelFolders(env);
    const hidden = shell.mountNamespace?.enforced === true ? shell.mountNamespace.hiddenPaths : [];
    // A command that does not see the folder reaches neither the socket nor the file, also where its writes are not confined.
    if (folders.every((folder) => hidden.some((place) => inside(place, realpathSync(folder)))))
      return undefined;
    if (!sandboxCanWrite(sandbox, folders)) return undefined;
    if (shell.writeConfinement === "enforced") {
      return "this chat's folder holds Omega's own folder, and on this host a command in the chat could send prompts too. Start the chat in a project folder";
    }
  } catch {
    // What the sandbox does is not known: the same as no isolation.
  }
  return "this host gives the shell no isolation, so a command in the chat could send prompts too. `omega doctor sandbox` says what is missing";
}

/** The Omega home, which the sandbox protects as one, and the socket's folder where a link leads that out of it. */
function channelFolders(env: NodeJS.ProcessEnv): readonly string[] {
  const home = connectBaseHomeDir(env);
  const folder = realpathSync(liveSessionsDir(env));
  return inside(realpathSync(home), folder) ? [home] : [home, folder];
}

function inside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
