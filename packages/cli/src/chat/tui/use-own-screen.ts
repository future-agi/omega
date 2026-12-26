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
