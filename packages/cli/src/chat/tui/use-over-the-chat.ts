import { useStdout } from "ink";
import { useInsertionEffect } from "react";

/**
 * While `open`, the rows that a list needs are taken from the last ones of the chat, which are written again when it closes.
 * Without that a list pushes the chat into the scrollback of the terminal, nothing brings it back from there, and the input
 * line stays that much higher after the list has closed. For lists that a person opens for a moment, not for questions: the
 * chat above those is what the person decides on. An insertion effect runs before Ink draws the same commit.
 */
export function useOverTheChat(open: boolean): void {
  const { drawOverPrinted } = useStdout();
  useInsertionEffect(() => {
    if (!open) return;
    drawOverPrinted(true);
    return () => drawOverPrinted(false);
  }, [open, drawOverPrinted]);
}
