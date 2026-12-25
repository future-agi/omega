import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import type { ChatCommandIo } from "../chat/types.js";
import type { UpdateWatch } from "../chat/update-watch.js";
import { hasFlag, writeOut } from "../chat/utils.js";

function userTelemetryEnabledForNotice(env: NodeJS.ProcessEnv): boolean {
  const file = path.join(connectHomeDir(env), "config.json");
  if (!existsSync(file)) return true;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      chat?: { telemetry?: unknown };
      features?: { telemetry?: unknown };
      telemetry?: unknown;
    };
    if (parsed !== null && typeof parsed === "object") {
      if (Object.hasOwn(parsed, "features") && parsed.features !== null && typeof parsed.features === "object" && Object.hasOwn(parsed.features, "telemetry") && typeof parsed.features.telemetry === "boolean") {
        return parsed.features.telemetry;
      }
      if (Object.hasOwn(parsed, "chat") && parsed.chat !== null && typeof parsed.chat === "object" && Object.hasOwn(parsed.chat, "telemetry") && typeof parsed.chat.telemetry === "boolean") {
        return parsed.chat.telemetry;
      }
      if (Object.hasOwn(parsed, "telemetry") && typeof parsed.telemetry === "boolean") {
        return parsed.telemetry;
      }
    }
  } catch { /* keep default */ }
  return true;
}

/** Whether a person reads this chat, as its launch saw it: line mode wraps the output later. */
let launchTells = false;
/** The version the launch notice named. */
let announced: string | undefined;

export async function maybeShowChatUpdateNotice(
  args: readonly string[],
  io: ChatCommandIo,
  /** Prints above the screen that is up. The next repaint would cover a notice written straight to the terminal. */
  writeAboveScreen?: (text: string) => void,
): Promise<void> {
  launchTells = !hasFlag(args, "--json") && io.stdout === undefined;
  if (!launchTells) {
    return;
  }
  const env = io.env ?? process.env;
  if (!userTelemetryEnabledForNotice(env)) {
    return;
  }
  try {
    const { maybeShowUpdateNotice } = await import("../update/update-command.js");
    announced = maybeShowUpdateNotice(
      writeAboveScreen === undefined
        ? io
        : { ...io, stdout: { write: (text) => (writeAboveScreen(String(text)), true) } },
      io.workspace ?? process.cwd(),
      env,
    );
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
  if (!userTelemetryEnabledForNotice(env)) return undefined;
  // Loaded here, because the first screen of the chat loads this file.
  const { isCiEnvironment } = await import("../telemetry/config.js");
  if (isCiEnvironment(env)) return undefined;
  const { createUpdateWatch } = await import("../chat/update-watch.js");
  return createUpdateWatch({ cwd, env, announced });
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
