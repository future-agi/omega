/**
 * A view as high as the window, on the terminal's second screen. The chat stays on the first one exactly as it was, so
 * nothing of the view is left in what a person scrolls back to, and the chat does not jump when the view closes.
 *
 * The order matters, because Ink counts the rows it wrote: first the chat's own rows are taken away (nothing is drawn),
 * then the screens change, then the view is drawn; and the same way back.
 */
import { useEffect, useLayoutEffect, useState } from "react";
import { useStdout } from "ink";

const ENTER = "\u001b[?1049h\u001b[H";
const LEAVE = "\u001b[?1049l";

let onOwnScreen = false;

/** Whether the terminal shows its second screen for a view: whoever ends the program has to switch back. */
export function viewHasOwnScreen(): boolean {
  return onOwnScreen;
}

let chatIsThere: boolean | undefined;

/** Whether the chat itself is on the second screen, or was when it ended; undefined before there is a chat. */
export function chatHasOwnScreen(): boolean | undefined {
  return chatIsThere;
}

/** A new chat begins: nothing is known about its screen yet. */
export function forgetChatScreen(): void {
  chatIsThere = undefined;
}

/**
 * The chat itself goes to the second screen and back, at once. It ends where it is: the owner of the terminal switches
 * back then. `cameBack` runs on the first screen before anything is drawn there.
 */
export function useChatScreen(own: boolean, options: { readonly started: boolean; readonly cameBack: () => void }): ScreenPhase {
  const { stdout, holdFrames, paintPending } = useStdout();
  const [on, setOn] = useState(options.started);
  useLayoutEffect(() => {
    chatIsThere = on; // and it stays: whoever gives the terminal back asks when the chat is gone already
  }, [on]);
  useLayoutEffect(() => {
    if (own === on) return;
    paintPending(true);
    holdFrames(true);
    if (stdout.isTTY === true) stdout.write(own ? ENTER : `\u001b[H\u001b[J${LEAVE}`);
    if (!own) options.cameBack();
    holdFrames(false, own ? "second" : "first");
    setOn(own);
  }, [own, on]);
  return own !== on ? "between" : on ? "view" : "chat";
}

/** `chat` and `view` are drawn; in `between` nothing is. */
export type ScreenPhase = "chat" | "between" | "view";

export function useOwnScreen(open: boolean, options: { readonly already: boolean }): ScreenPhase {
  const { stdout, holdFrames, paintPending } = useStdout();
  // The chat in full-screen mode is on the second screen already.
  const switches = !options.already && stdout.isTTY === true;
  const [on, setOn] = useState(false);

  useLayoutEffect(() => {
    if (!switches || open === on) return;
    // Also when the window has just changed its size: else the chat's old frame would stay on the first screen.
    paintPending(true);
    holdFrames(true);
    stdout.write(open ? ENTER : LEAVE);
    onOwnScreen = open;
    holdFrames(false, open ? "second" : "first");
    setOn(open);
  }, [open, on, switches]);

  useEffect(
    () => () => {
      if (!onOwnScreen) return;
      stdout.write(LEAVE);
      onOwnScreen = false;
    },
    [],
  );

  if (!switches) return open ? "view" : "chat";
  return open !== on ? "between" : open ? "view" : "chat";
}
