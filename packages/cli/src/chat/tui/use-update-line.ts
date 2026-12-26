/**
 * The full-screen chat's part of an update: it shows the one line of the update watch (../update-watch.ts) and waits
 * for the right moment to restart (../restart-surface.ts).
 *
 * A line is held back while something runs, a menu or a question is open, or the person is typing. `/restart` waits
 * the same way: for the answer, the background tasks and the queued messages, and then for a pause in the typing.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { openChatUpdateWatch, takeLaunchLine } from "../../chat-command/update-notice.js";
import { isRestartHelp, RESTART_HELP } from "../restart-surface.js";
import type { UpdateWatch } from "../update-watch.js";

const LOOK_MS = 500;
const FIRST_POLL_MS = 3_000;
const POLL_MS = 60_000;
const PAUSE_MS = 3_000;

export interface ChatActivityNow {
  readonly answering: boolean;
  readonly tasks: number;
  readonly queued: number;
  /** A menu, a question or an approval is open. */
  readonly asking: boolean;
}

/** What a restart would wait for, in words; empty when it can go ahead. Pure. */
export function restartWaitsFor(now: ChatActivityNow): readonly string[] {
  const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
  return [
    ...(now.answering ? ["the answer or command that is running"] : []),
    ...(now.tasks > 0 ? [count(now.tasks, "task")] : []),
    ...(now.queued > 0 ? [count(now.queued, "queued message")] : []),
    ...(now.asking ? ["the open question or menu"] : []),
  ];
}

export function restartWaitLine(waits: readonly string[]): string {
  return `Omega will restart when this is done: ${waits.join(", ")}. To stop waiting: /restart cancel`;
}

export interface UpdateLineInput {
  /** False in a demo, a remote chat and wherever nobody can type a command. */
  readonly enabled: boolean;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly activity: ChatActivityNow;
  readonly readDraft: () => string;
  readonly keepDraft: (text: string) => void;
  readonly say: (line: string) => void;
  /** Send `/restart` to the chat's own command. */
  readonly restart: () => void;
}

export interface UpdateLine {
  /** Handles a typed `/restart`, `/restart cancel` or `/restart <the message being written>`. */
  readonly command: (line: string) => void;
  /** The version `/restart` would move this window to. */
  readonly ready: string | undefined;
}

export function useUpdateLine(input: UpdateLineInput): UpdateLine {
  const live = useRef(input);
  live.current = input;
  const armed = useRef(false);
  const [ready, setReady] = useState<string | undefined>(undefined);
  const { enabled } = input;

  useEffect(() => {
    if (!enabled) return undefined;
    let watch: UpdateWatch | undefined;
    let opening = false;
    let waiting: string | undefined;
    let nextPoll = Date.now() + FIRST_POLL_MS;
    let draft = live.current.readDraft();
    let typedAt = 0;
    const look = (): void => {
      const now = Date.now();
      const { activity, say, readDraft, restart } = live.current;
      const text = readDraft();
      if (text !== draft) {
        draft = text;
        typedAt = now;
      }
      if (now >= nextPoll) {
        nextPoll = now + POLL_MS;
        if (watch !== undefined) {
          waiting = watch.poll() ?? waiting;
          setReady(watch.ready());
        } else if (!opening) {
          opening = true;
          void openChatUpdateWatch(live.current.cwd, live.current.env).then(
            (opened) => {
              watch = opened;
              nextPoll = opened === undefined ? Number.POSITIVE_INFINITY : 0;
            },
            () => {
              nextPoll = Number.POSITIVE_INFINITY;
            },
          );
        }
      }
      if (restartWaitsFor(activity).length > 0 || now - typedAt < PAUSE_MS) return;
      const first = takeLaunchLine();
      if (first !== undefined) say(first);
      if (armed.current) {
        armed.current = false;
        restart();
      } else if (waiting !== undefined) {
        const line = waiting;
        waiting = undefined;
        say(line);
      }
    };
    const timer = setInterval(look, LOOK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [enabled]);

  const command = useCallback((line: string): void => {
    const { activity, say, restart } = live.current;
    const rest = line.trim().slice("/restart".length).trim();
    if (rest === "cancel") {
      say(armed.current ? "Omega will not restart." : "Omega was not waiting to restart.");
      armed.current = false;
      return;
    }
    if (isRestartHelp(line)) {
      say(RESTART_HELP);
      return;
    }
    // `/restart` typed in front of a message: the message stays in the input box.
    if (rest.length > 0) live.current.keepDraft(rest);
    const waits = restartWaitsFor(activity);
    if (waits.length === 0) {
      armed.current = false;
      restart();
      return;
    }
    armed.current = true;
    say(restartWaitLine(waits));
  }, []);

  return { command, ready };
}
