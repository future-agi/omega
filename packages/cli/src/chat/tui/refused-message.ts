import { useEffect, useRef } from "react";
import type { CollapsedPaste } from "./paste-collapse.js";

/** A line of the message box, with the pastes in it. */
export interface HeldLine {
  readonly text: string;
  readonly pastes: readonly CollapsedPaste[];
}
/**
 * A message that was not sent, because the managed rules do not allow the model in use. It stands in the message box. A `/`
 * typed there takes its place, so that a command can be typed at once, and the message comes back: when the command is
 * deleted again, or after it ran, as soon as the model in use is permitted.
 */
export interface RefusedMessage {
  /** The box shows `line` now. */
  hold(line: HeldLine): void;
  /** Whether the box shows it, untouched. */
  shows(text: string): boolean;
  /** A command is typed in its place. */
  setAside(): void;
  /** The text in the box changed. */
  edited(text: string): void;
  /** A command was sent. */
  commandSent(): void;
  /** Another message was refused: the one that is set aside, to stand before it. */
  take(): HeldLine | undefined;
  /** A message was sent. */
  sent(): void;
}

export function useRefusedMessage(box: {
  readonly read: () => string;
  /** Whether the rules allow the model in use now. */
  readonly permitted: () => boolean;
  /** Puts the message back into the box. `refused`: its model is not permitted yet. */
  readonly restore: (line: HeldLine, refused: boolean) => void;
}): RefusedMessage {
  const boxRef = useRef(box);
  boxRef.current = box;
  const held = useRef<{ line: HeldLine; at: "box" | "aside" | "after a command" } | undefined>(
    undefined,
  );
  const back = (refused: boolean): void => {
    const line = held.current?.line;
    held.current = undefined;
    if (line !== undefined) boxRef.current.restore(line, refused);
  };
  // After each paint: the command may have chosen another model, and the rules may have changed.
  useEffect(() => {
    if (held.current?.at !== "after a command") return;
    if (boxRef.current.read() === "" && boxRef.current.permitted()) back(false);
  });
  const refused = useRef<RefusedMessage>({
    hold: (line) => {
      held.current = { line, at: "box" };
    },
    shows: (text) => held.current?.at === "box" && held.current.line.text === text,
    setAside: () => {
      if (held.current?.at === "box") held.current.at = "aside";
    },
    edited: (text) => {
      if (text !== "" || held.current?.at !== "aside") return;
      // After the key press that emptied the box.
      queueMicrotask(() => {
        if (held.current?.at === "aside" && boxRef.current.read() === "") back(true);
      });
    },
    commandSent: () => {
      if (held.current?.at === "aside") held.current.at = "after a command";
    },
    take: () => {
      const line = held.current?.at === "box" ? undefined : held.current?.line;
      held.current = undefined;
      return line;
    },
    sent: () => {
      held.current = undefined;
    },
  });
  return refused.current;
}
