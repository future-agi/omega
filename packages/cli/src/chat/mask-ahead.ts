import type { DurableRunStore, Message } from "@omega/core";
import { ChatSessionStoreV2 } from "./session-store-v2.js";

/** How long the chat gets for itself between two slices of the work, and how often a busy chat is asked again (ms). */
const BETWEEN_SLICES_MS = 4;
const WHILE_BUSY_MS = 250;
/** The opened chat draws its last messages first (ms). */
const BEFORE_FIRST_SLICE_MS = 300;

/** `idle`: nothing runs. `busy`: a command runs, wait. `over`: a turn began or the chat ends, stop for good. */
export type ChatActivity = "idle" | "busy" | "over";

/**
 * The first save of an opened chat masks every message of it, seconds for a long one, and the person's first question
 * waits for that save. This does that work while nothing else runs, so the save finds it done. What is not done when the
 * person sends is masked by the save, as without this. Nothing is written here, and it never keeps the process alive.
 */
export async function maskChatAhead(
  store: DurableRunStore | undefined,
  history: readonly Message[],
  activity: () => ChatActivity,
): Promise<void> {
  if (!(store instanceof ChatSessionStoreV2) || history.length === 0) return;
  const saved = history.flatMap(({ role, content }) =>
    (role === "user" || role === "assistant") && typeof content === "string" ? [content] : [],
  );
  let pause = BEFORE_FIRST_SLICE_MS;
  await store.maskAhead(saved, async () => {
    for (;;) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, pause).unref();
      });
      const now = activity();
      if (now !== "busy") {
        pause = BETWEEN_SLICES_MS;
        return now === "idle";
      }
      pause = WHILE_BUSY_MS;
    }
  });
}
