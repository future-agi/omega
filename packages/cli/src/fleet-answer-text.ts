/**
 * The messages of an agent as `omega fleet invoke --stream` prints them: each one whole, and once.
 *
 * A server sends a message twice: as pieces while the model writes it, and whole when it is finished. The pieces are a
 * preview. They can stop before the last words, be missing, or come after the finished message, because a server may put the
 * live text behind everything else. So the finished text decides, and a piece that only repeats it is not printed again.
 */

export interface FleetAnswerText {
  /**
   * Text the model is writing; `id` names its message when the server says one. `goesOn` when the caller knows more than
   * the ids tell: the text goes on with `shown`, or it begins a message. Then text that was held back comes with it.
   */
  piece(text: string, id: string | undefined, goesOn?: boolean): void;
  /** What was printed of the message that is being written. */
  readonly shown: string;
  /** A finished message, whole. */
  finished(whole: string): void;
  /** Text that is no part of a message, such as an error. */
  other(text: string): void;
  /** Nothing more comes. */
  end(): void;
}

interface FinishedMessage {
  readonly whole: string;
  /** No piece of it came before it was finished. */
  readonly behind: boolean;
  /** Its pieces so far, also those that came after it was finished; undefined before the first. */
  pieces: string | undefined;
  id: string | undefined;
}

export function fleetAnswerText(print: (text: string) => void): FleetAnswerText {
  /** The message that is being printed piece by piece. */
  let live: { readonly id: string | undefined; pieces: string } | undefined;
  /** The message that finished last, until another one begins. */
  let last: FinishedMessage | undefined;
  let printed = "";
  let interrupted = false;

  /** Text that does not go on with the message before it begins on a line of its own. */
  const write = (text: string, goesOn: boolean): void => {
    if (text === "") return;
    const newLine = (!goesOn || interrupted) && printed !== "" && !printed.endsWith("\n");
    print(newLine ? `\n${text}` : text);
    printed = text;
    interrupted = false;
  };
  const begin = (text: string, id: string | undefined): void => {
    last = undefined;
    live = { id, pieces: text };
    write(text, false);
  };
  /** What was held back and is more than the finished message, which nobody would see otherwise. */
  const showHeld = (): void => {
    if (last?.behind !== true || last.pieces === undefined) return;
    write(past(last.pieces, last.whole) ?? "", false);
    last = undefined;
  };

  return {
    get shown() {
      return live?.pieces ?? "";
    },
    piece(text, id, goesOn) {
      if (goesOn !== undefined) {
        last = undefined;
        if (!goesOn) return begin(text, id);
        live = { id, pieces: (live?.pieces ?? "") + text };
        return write(text, true);
      }
      if (last !== undefined && (last.pieces === undefined || last.id === id)) {
        const before = last.pieces ?? "";
        last.pieces = before + text;
        last.id = id;
        const rest = past(last.pieces, last.whole);
        if (rest === "") return;
        if (last.behind) {
          // The same words at the start of a new message, or the finished message once more with the next one behind it:
          // the next finished message tells, so what goes past it waits until then.
          if (rest === undefined) begin(last.pieces, id);
          return;
        }
        // The preview had other words than the finished message, which is printed: the rest of that preview is not wanted.
        if (rest === undefined && id !== undefined && past(before, last.whole) === undefined)
          return;
        begin(rest ?? text, id);
        return;
      }
      showHeld();
      if (live !== undefined && live.id === id) {
        live.pieces += text;
        write(text, true);
      } else {
        begin(text, id);
      }
    },
    finished(whole) {
      const shown = live;
      live = undefined;
      last = { whole, behind: shown === undefined, pieces: shown?.pieces, id: shown?.id };
      if (shown === undefined) return write(whole, false);
      const rest = past(shown.pieces, whole);
      if (rest === undefined) return write(whole, false);
      if (rest === "") {
        const missing = whole.trimStart().slice(shown.pieces.trimStart().length);
        if (missing.trim() !== "") write(missing, true);
        return;
      }
      // Its pieces already go on with the next message.
      last = undefined;
      live = { id: shown.id, pieces: rest };
    },
    other(text) {
      showHeld();
      write(text, false);
      interrupted = true;
    },
    end: showHeld,
  };
}

/** What `pieces` hold after the end of `whole`: "" when they are its beginning or all of it, undefined when they are other text. Space around either does not count. */
function past(pieces: string, whole: string): string | undefined {
  const text = pieces.trimStart();
  const all = whole.trim();
  if (all.startsWith(text) || text.trimEnd() === all) return "";
  return text.startsWith(all) ? text.slice(all.length).trimStart() : undefined;
}
