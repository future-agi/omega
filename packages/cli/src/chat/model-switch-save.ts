import { setProjectChatModelChoice } from "./config.js";
import { isTypedAtTerminal } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";
/**
 * Keeps the model a line-mode `/model` switched to for the project, under the backend name the chat runs on, so the next
 * chat there starts on it, as after a switch in the full screen. Only a switch a person types at a terminal is kept: one
 * that comes from a pipe, a script or a prompt argument counts for that run only. A write that fails leaves the switch as
 * it is and says nothing about saving.
 */
export function saveSwitchedModel(
  io: Pick<ChatCommandIo, "isTty" | "oneShot" | "stdin" | "stdinIsTty" | "stdout">,
  workspaceRoot: string,
  backend: string | undefined,
  model: string,
): { readonly savedForProject?: true } {
  if (backend === undefined || !isTypedAtTerminal(io)) return {};
  try {
    setProjectChatModelChoice(workspaceRoot, backend.trim(), model);
    return { savedForProject: true };
  } catch {
    return {};
  }
}
