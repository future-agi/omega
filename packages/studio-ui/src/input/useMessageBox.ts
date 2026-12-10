// The composer's message box keeps what a person typed in the box itself (STUDIO-10X §6.4 Composer): one concern. React
// never writes the box's value on a render, so a keystroke is never undone by a render that carries an older message.
// (Seen in WebKit, s1-u2 fix round 5: as a turn ended, a render with the previous, empty, message was committed during
// the keystroke's own input event and wrote it back over what had just been typed; Enter then said "Type a message
// first".) The page reads the box when it needs the words (Send, ⌘↑, switching to JSON) and writes it only on purpose (a
// recalled input, a sent message cleared). While the box is not drawn (JSON mode) its words wait here, and they are put
// back when it is drawn again.

import { useRef } from "react";

/** The part of the box this needs: its value. */
export type MessageElement = Pick<HTMLTextAreaElement, "value">;

export interface MessageBox {
  /** The box's ref: one stable callback, so React calls it only when the box is drawn or removed, never on a render. */
  readonly ref: (element: MessageElement | null) => void;
  /** What the box holds now, or what waits for it while it is not drawn. */
  readonly read: () => string;
  /** Puts `text` in the box, now or when it is drawn. */
  readonly write: (text: string) => void;
}

export function messageBox(): MessageBox {
  let drawn: MessageElement | null = null;
  let waiting = "";
  return {
    ref: (element) => {
      if (element === null) {
        // Removed (JSON mode): what it held waits for it.
        if (drawn !== null) waiting = drawn.value;
        drawn = null;
        return;
      }
      drawn = element;
      if (element.value !== waiting) element.value = waiting;
    },
    read: () => drawn?.value ?? waiting,
    write: (text) => {
      waiting = text;
      if (drawn !== null && drawn.value !== text) drawn.value = text;
    }
  };
}

/** One message box for the composer's lifetime: the same ref, read and write on every render. */
export function useMessageBox(): MessageBox {
  const box = useRef<MessageBox | null>(null);
  box.current ??= messageBox();
  return box.current;
}
