/**
 * The chat's first screen (tui/fast-boot.tsx) while `chatCommand` runs behind it with all its checks: for `--continue`, a
 * prompt with `--tui` and a provider of the person's own. One of it stands at most, from its first picture until the chat
 * takes its place or the start ends without one.
 *
 * It imports nothing: whoever writes before the chat stands loads this file.
 */
import type { PreparedChatTuiLaunch, PrepareChatTuiHooks } from "./tui/entry.js";

export interface FirstScreen {
  /** Writes above the box, where it stays. */
  readonly say: (text: string) => void;
  /** Which saved chat is opened, once that is known; `undefined` when there is none and a new one starts. */
  readonly opens: (chat: { readonly title?: string } | undefined) => void;
  /** Takes the screen away for good, before something else uses the terminal. */
  readonly leave: () => Promise<void>;
  /** What the chat must not do again, because this screen did it. */
  readonly hooks: PrepareChatTuiHooks;
  /** Puts the chat in its place. Settles with the exit code when the chat has ended. */
  readonly show: (prepared: PreparedChatTuiLaunch) => Promise<number>;
}

/** Under this name `writeOut` (utils.ts) finds the screen that stands. Every start of `omega` loads that file, and this one only a chat. */
const STANDS = Symbol.for("omega.chat.first-screen");

let standing: { readonly screen: FirstScreen; readonly restore: () => void } | undefined;

/** The first screen that stands now, or `undefined`. */
export function firstScreen(): FirstScreen | undefined {
  return standing?.screen;
}

/**
 * From now on `screen` stands, until {@link clearFirstScreen}. What the checks write to stderr goes above its box: written
 * straight to the terminal it would stand in the middle of the picture. What goes to stdout comes through `writeOut`.
 */
export function standFirstScreen(screen: FirstScreen): void {
  clearFirstScreen();
  const { stderr } = process;
  const before = stderr.write;
  const above = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    screen.say(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    const written = rest.at(-1);
    if (typeof written === "function") process.nextTick(written as () => void);
    return true;
  }) as typeof stderr.write;
  stderr.write = above;
  standing = {
    screen,
    restore: () => {
      if (stderr.write === above) stderr.write = before; // never over somebody who wrapped it later
    },
  };
  Object.defineProperty(globalThis, STANDS, { value: screen, configurable: true });
}

export function clearFirstScreen(): void {
  standing?.restore();
  standing = undefined;
  Reflect.deleteProperty(globalThis, STANDS);
}
