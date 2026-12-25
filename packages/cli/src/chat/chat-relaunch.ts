/**
 * item 3: the hand-off `/cd` uses to move a chat to another folder.
 *
 * A chat's folder is fixed for the life of its process: the tool sandbox, directory trust, project
 * instructions, memory and session stores are all built from it at launch. `/cd` therefore carries the
 * conversation into the new folder's session store, records a relaunch request here, and ends the
 * surface. When the surface has restored the terminal (line mode: after its loop; full screen: on its
 * exit path), the request runs `omega chat` again in the new folder on the carried session, with the
 * terminal handed straight to it, and this process exits with the new chat's exit code.
 */
import { spawnSync } from "../own-programs.js";
import { withCarriedSettings, type CarriedSettings } from "./carried-settings.js"; import { withKeptBackend } from "./kept-backend.js";
import { argumentToCopy } from "../copy-line.js";

export interface ChatRelaunchRequest {
  /** The `omega chat` arguments (without `chat`). */
  readonly args: readonly string[];
  /** The folder the new chat runs in. */
  readonly cwd: string;
  /** Its environment, when it is not the one of this chat: the profile of a project stays behind with that project. */
  readonly env?: NodeJS.ProcessEnv;
  /** Whether `--backend` in `args` names a provider that the person did not name (kept-backend.ts). */
  readonly keptBackend?: boolean;
  /** What the person set in this chat and no argument says (cd-settings.ts). */
  readonly carried?: CarriedSettings | undefined;
  /** One line for the terminal, before the new chat opens. */
  readonly note?: string;
}

let pending: ChatRelaunchRequest | undefined;

export function requestChatRelaunch(request: ChatRelaunchRequest): void {
  pending = request;
}

export function pendingChatRelaunch(): ChatRelaunchRequest | undefined {
  return pending;
}

/** The command that starts the chat of `args`, for a caller that starts it itself. */
export function relaunchCommand(args: readonly string[]): string {
  return `omega chat ${args.map((arg) => argumentToCopy(arg) ?? "VALUE").join(" ")}`;
}

/** Return the pending request and clear it. */
export function takeChatRelaunch(): ChatRelaunchRequest | undefined {
  const request = pending;
  pending = undefined;
  return request;
}

/** The process argv that runs `omega chat <args>` again with this process's own entry point. */
export function chatRelaunchArgv(
  request: ChatRelaunchRequest,
  runtime: { readonly execPath: string; readonly argv: readonly string[]; readonly execArgv: readonly string[] } = process
): { readonly command: string; readonly args: readonly string[] } {
  const entry = runtime.argv[1];
  const viaScript = entry !== undefined && entry.length > 0 && entry !== runtime.execPath;
  return {
    command: runtime.execPath,
    args: viaScript ? [...runtime.execArgv, entry, "chat", ...request.args] : ["chat", ...request.args]
  };
}

/**
 * On Windows a read of the console that has begun goes on while this process waits for the new chat, and takes the first
 * line typed there. Closing the stream ends that read; the new chat gets the console itself. A pipe stays open: closing it
 * would take it from the new chat too.
 */
function giveInputUp(stdin: { pause(): unknown; destroy(): unknown } = process.stdin): void {
  stdin.pause();
  stdin.destroy();
}

/**
 * Run the requested chat in the foreground with this terminal and return its exit code. Synchronous on
 * purpose: by now this process has torn its own surface down, and nothing else may read the terminal.
 */
export function runChatRelaunchSync(
  request: ChatRelaunchRequest,
  options: { readonly env?: NodeJS.ProcessEnv; readonly spawn?: typeof spawnSync } = {}
): number {
  const { command, args } = chatRelaunchArgv(request);
  const spawn = options.spawn ?? spawnSync;
  try {
    if (request.note !== undefined) process.stderr.write(`  ${request.note}\n`);
    if (process.platform === "win32" && process.stdin.isTTY) giveInputUp();
    const result = spawn(command, [...args], { cwd: request.cwd, stdio: "inherit", env: withCarriedSettings(withKeptBackend(request.env ?? options.env ?? process.env, request.keptBackend), request.carried) });
    if (result.error !== undefined) {
      process.stderr.write(`omega chat could not start in ${request.cwd}: ${result.error.message}\n`);
      return 1;
    }
    return typeof result.status === "number" ? result.status : 1;
  } catch (error) {
    process.stderr.write(`omega chat could not start in ${request.cwd}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
