/** Shows a text and asks a yes-or-no question about it on the terminal, and keeps both right when the window changes size. */
import { typedNothingToStop } from "@omega/agent-harness/pasted-input";
import { lineModeTrustAnswerReader } from "./chat/directory-trust-line-card.js";
import { CONSENT_ANSWERS, CONSENT_SCROLL_UP, known } from "./consent-text.js";
import { askAfterReading } from "./plugin-server-preview.js";

/** How long the window must keep its size before the text is printed again: dragging an edge sends many changes. */
const RESIZE_SETTLES_MS = 300;

/**
 * Shows `text` one screen at a time and asks ({@link askAfterReading}). A window that changes size while a question is open
 * may have dropped, cut or redrawn rows in a way Omega cannot see, so the question is withdrawn, what was typed is
 * discarded, and the text is shown and asked about again, from its start, for the new size.
 */
export async function askOnTerminal(
  text: string,
  question: string,
  write: (text: string) => void,
  output: NodeJS.WriteStream = process.stdout,
): Promise<boolean> {
  try {
    for (;;) {
      const { columns, rows } = output;
      const resized = new AbortController();
      const onResize = (): void => {
        if (output.columns !== columns || output.rows !== rows) resized.abort();
      };
      output.on("resize", onResize);
      let yes: boolean;
      try {
        yes = await askAfterReading({
          text,
          question: `${question}${known(columns) && known(rows) ? "" : ` ${CONSENT_SCROLL_UP}`}${CONSENT_ANSWERS}`,
          screen: { rows: known(rows) ? rows : 24, columns: known(columns) ? columns : 80 },
          write,
          readAnswer: lineModeTrustAnswerReader({}, write, {
            freshOnly: true,
            signal: resized.signal,
          }),
        });
      } finally {
        output.off("resize", onResize);
      }
      if (!resized.signal.aborted) return yes;
      // What is typed while the size settles was typed at the old text; Ctrl-C and Ctrl-D still end the command.
      for (let size = ""; size !== `${output.columns}x${output.rows}`; ) {
        size = `${output.columns}x${output.rows}`;
        if (!(await typedNothingToStop(process.stdin, RESIZE_SETTLES_MS, true))) return false;
      }
    }
  } finally {
    // Raw mode is kept from one reading to the next, so that no key falls between them.
    if (process.stdin.isTTY === true) process.stdin.setRawMode(false);
  }
}
