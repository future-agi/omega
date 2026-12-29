import type { ChatCommandIo } from "../chat/types.js";
import type { UpdateWatch } from "../chat/update-watch.js";
import { hasFlag, writeOut } from "../chat/utils.js";

/** Whether a person reads this chat, as its launch saw it: line mode wraps the output later. */
let launchTells = false;
/** The full screen is up and a person can type before the look for a new version starts. */
const LOOK_AFTER_MS = 2_000;
/** The version the launch notice named. */
let announced: string | undefined;

export async function maybeShowChatUpdateNotice(
  args: readonly string[],
  io: ChatCommandIo,
  /** Prints above the screen that is up. The next repaint would cover a notice written straight to the terminal. */
  writeAboveScreen?: (text: string) => void,
  laterMs = LOOK_AFTER_MS,
): Promise<void> {
  launchTells = !hasFlag(args, "--json") && io.stdout === undefined;
  if (!launchTells) {
    return;
  }
  const env = io.env ?? process.env;
  try {
    const [{ maybeShowUpdateNotice, sayLooksAreOff, detectInstallMethodBehind }, { looksAreOff }] =
      await Promise.all([
        import("../update/update-command.js"),
        import("../update/auto-update.js"),
      ]);
    const { writeBesideAnswer } = await import("../chat/terminal-io.js");
    const { toldInChat } = await import("../chat/before-chat.js");
    const write =
      writeAboveScreen ??
      ((text: string) => {
        if (!toldInChat(text)) writeBesideAnswer(io, text);
      });
    const above = {
      ...io,
      stdout: {
        write: (text: string): boolean => {
          write(String(text));
          return true;
        },
      },
    };
    if (looksAreOff(env)) return sayLooksAreOff(above, env);
    // Install detection can inspect a checkout with Git. Resolve it asynchronously before the
    // synchronous notice formatter so launch never waits on Git while the TUI is taking input.
    const method = await detectInstallMethodBehind();
    announced = maybeShowUpdateNotice(above, io.workspace ?? process.cwd(), env, {
      detectMethod: () => method,
      ...(writeAboveScreen === undefined ? {} : { laterMs }),
    });
  } catch {
    /* the update check must never block or break chat startup */
  }
}

/** What this open chat says about updates; undefined where nobody reads it or the person turned it off. */
export async function openChatUpdateWatch(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<UpdateWatch | undefined> {
  if ((env.OMEGA_NO_UPDATE_CHECK ?? "").length > 0) return undefined;
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return undefined;
  // Loaded here, because the first screen of the chat loads this file.
  const { looksAreOff } = await import("../update/auto-update.js");
  if (looksAreOff(env)) return undefined;
  const { isCiEnvironment } = await import("../telemetry/config.js");
  if (isCiEnvironment(env)) return undefined;
  const { createUpdateWatch } = await import("../chat/update-watch.js");
  const { detectInstallMethodBehind } = await import("../update/update-command.js");
  const method = await detectInstallMethodBehind();
  await loopTurn();
  return createUpdateWatch({ cwd, env, announced, method });
}

/** Line mode: says it before the prompt, never inside an answer. A one-shot run has no next prompt. */
export function lineModeUpdates(
  io: ChatCommandIo,
  cwd: string,
  savedChat: () => string | undefined,
): (() => Promise<void>) | undefined {
  if (io.oneShot === true || !launchTells) return undefined;
  const opened = openChatUpdateWatch(cwd, io.env ?? process.env).catch(() => undefined);
  return async () => {
    const line = (await opened)?.poll();
    if (line !== undefined) writeOut(io, `\n  ${line(savedChat())}\n`);
  };
}
import { loopTurn } from "../loop-turn.js";
