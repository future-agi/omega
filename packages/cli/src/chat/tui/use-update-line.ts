/**
 * The full screen's part of an update: it says the one line of the update watch (../update-watch.ts), and only when
 * nothing runs, no question or menu is open, the message box is empty and nobody has typed for a moment.
 */
import { useEffect, useRef } from "react";
import type { UpdateLine, UpdateWatch } from "../update-watch.js";

const LOOK_MS = 500;
const FIRST_POLL_MS = 3_000;
const POLL_MS = 60_000;
const PAUSE_MS = 3_000;

export interface UpdateLineInput {
  /** False in a demo and in a chat that runs somewhere else. */
  readonly enabled: boolean;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Something runs or waits, or a question or a menu is open. */
  readonly busy: boolean;
  readonly readDraft: () => string;
  /** The saved chat that is open, or undefined when nothing of it is saved. */
  readonly savedChat: () => string | undefined;
  readonly say: (line: string) => void;
}

export function useUpdateLine(input: UpdateLineInput): void {
  const live = useRef(input);
  live.current = input;
  const { enabled } = input;
  useEffect(() => {
    if (!enabled) return undefined;
    let watch: UpdateWatch | undefined;
    let waiting: UpdateLine | undefined;
    let nextPoll = Date.now() + FIRST_POLL_MS;
    let draft = live.current.readDraft();
    let typedAt = 0;
    const open = async (): Promise<void> => {
      const { openChatUpdateWatch } = await import("../../chat-command/update-notice.js");
      watch = await openChatUpdateWatch(live.current.cwd, live.current.env);
      if (watch !== undefined) nextPoll = 0;
    };
    const timer = setInterval(() => {
      const now = Date.now();
      const { busy, readDraft, savedChat, say } = live.current;
      const text = readDraft();
      if (text !== draft) typedAt = now;
      draft = text;
      if (now >= nextPoll) {
        nextPoll = watch === undefined ? Number.POSITIVE_INFINITY : now + POLL_MS;
        if (watch === undefined) open().catch(() => undefined);
        else waiting = watch.poll() ?? waiting;
      }
      if (waiting === undefined || busy || text.length > 0 || now - typedAt < PAUSE_MS) return;
      const line = waiting(savedChat());
      waiting = undefined;
      say(line);
    }, LOOK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [enabled]);
}

/** The id for `omega chat --session`, as in the line the chat ends with; undefined when no message of it is saved. */
export function savedChatId(
  chat: { readonly recordId: string; readonly sessionId: string } | undefined,
  messages: readonly { readonly role: string; readonly text: string }[],
): string | undefined {
  if (chat === undefined || chat.recordId.startsWith("chat-ephemeral-")) return undefined;
  return messages.some(({ role, text }) => role === "user" && !/^[/!]/u.test(text))
    ? chat.sessionId
    : undefined;
}
