import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { render } from "ink-testing-library";
import { Composer, applyComposerKey, type ComposerKey } from "./Composer.js";
import { defaultTuiTheme } from "../theme.js";

/**
 * W5-01 · INPUT INTEGRITY — the composer must never eat what the operator gave it.
 *
 * Three separate ways this surface has lost input, each measured on the real product and each pinned
 * here by a test that fails when the mechanism behind it is removed (not merely one that passes):
 *
 *  1. FAST TYPING. The draft is a controlled prop, and React commits state asynchronously, so
 *     keystrokes arriving inside one commit window all derive from the same stale base and overwrite
 *     each other. Measured live at ~15 keys/s: 30% of a 67-character prompt was lost. The mechanism
 *     that fixes it is the authoritative `draftRef`; the burst test below is written so the PROP being
 *     read again would drop characters.
 *  2. HISTORY RECALL. ↑ overwrites the line with an older entry and ↓ used to hard-code the empty
 *     string on the way back, so a trip through history destroyed the half-written thought. Measured
 *     on the real TUI through the PTY harness (`composer-consent-live-drive.mjs`): after ↑ then ↓ the
 *     composer was EMPTY.
 *  3. PASTE. A paste is inserted verbatim, and a clipboard very often holds terminal output —
 *     `git diff`, a failing test log — carrying ANSI escape sequences. Verbatim insertion hands those
 *     bytes back to the terminal on the next repaint and ships them to the model inside the message.
 */

const noKeys: ComposerKey = {
  return: false, shift: false, backspace: false, delete: false,
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
  ctrl: false, meta: false, tab: false, escape: false
};
const k = (over: Partial<ComposerKey>): ComposerKey => ({ ...noKeys, ...over });

const ESC = String.fromCharCode(27);
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const LEFT = `${ESC}[D`;
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;

/** Controlled wrapper — exactly how App wires the composer (value in the parent, echoed back). */
function Harness(props: { history?: readonly string[]; onSubmit?: (v: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={props.onSubmit ?? (() => {})}
      history={props.history ?? []}
      placeholder="type a task"
    />
  );
}

/** The composed draft as the operator sees it: the prompt line(s), stripped of frame and caret. */
function draftText(frame: string | undefined): string {
  return (frame ?? "")
    .split("\n")
    .filter((line) => line.includes("›") || line.includes("│"))
    .map((line) => line.replace(/[│╭╮╰╯─]/g, "").replace("›", "").replace(/▍/g, "").trim())
    .join("")
    .trim();
}

describe("Composer input integrity — a burst of typing loses nothing (T1 regression guard)", () => {
  // Every character is written WITHOUT awaiting a render, which is the whole point: a real terminal
  // delivers a fast typist's keystrokes faster than React commits. If any handler read the `value`
  // PROP again instead of the authoritative ref, this drops down to the last few characters.
  it("67 characters written back-to-back all reach the draft, in order", async () => {
    const sentence = "HARBOR-9 copy the retained cluster and post the summary now";
    const { stdin, lastFrame } = render(<Harness />);
    await new Promise((r) => setTimeout(r, 50));
    for (const ch of sentence) {
      stdin.write(ch);
    }
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("post the summary now"));
    const drawn = draftText(lastFrame());
    expect(drawn.replace(/\s+/g, " ")).toBe(sentence);
  });

  it("a burst that ends in Enter submits the WHOLE sentence, not its tail", async () => {
    const onSubmit = vi.fn();
    const sentence = "ship the release notes and tag the build";
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await new Promise((r) => setTimeout(r, 50));
    for (const ch of sentence) {
      stdin.write(ch);
    }
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls.at(-1)?.[0]).toBe(sentence);
  });
});

describe("Composer history recall gives the in-progress draft back (W5-01)", () => {
  const history = ["older prompt", "newer prompt"] as const;

  it("↑ parks the live draft and ↓ restores it, cursor at the end", () => {
    const draft = "half-written thought";
    const up = applyComposerKey({ value: draft, historyIndex: 0, cursor: draft.length }, "", k({ upArrow: true }), history);
    expect(up.value).toBe("newer prompt");
    expect(up.draft).toBe(draft);

    const down = applyComposerKey(up, "", k({ downArrow: true }), history);
    expect(down.value).toBe(draft);
    expect(down.historyIndex).toBe(0);
    expect(down.cursor).toBe(draft.length);
    // Restored means CONSUMED: a second ↑↓ round trip must not resurrect it over a new line.
    expect(down.draft).toBeUndefined();
  });

  it("the parking survives walking deep into history and back", () => {
    const draft = "the thing I was actually writing";
    let state = applyComposerKey({ value: draft, historyIndex: 0, cursor: draft.length }, "", k({ upArrow: true }), history);
    state = applyComposerKey(state, "", k({ upArrow: true }), history);
    expect(state.value).toBe("older prompt");
    state = applyComposerKey(state, "", k({ downArrow: true }), history);
    expect(state.value).toBe("newer prompt");
    state = applyComposerKey(state, "", k({ downArrow: true }), history);
    expect(state.value).toBe(draft);
  });

  // The keys people actually press while reading a recalled entry: move the cursor, jump to the start.
  // A stash threaded by hand through the history branches alone would be dropped by any of them.
  it("the parking survives cursor keys pressed while a recalled entry is on the line", () => {
    const draft = "keep me";
    let state = applyComposerKey({ value: draft, historyIndex: 0, cursor: draft.length }, "", k({ upArrow: true }), history);
    state = applyComposerKey(state, "", k({ leftArrow: true }), history);
    state = applyComposerKey(state, "a", k({ ctrl: true }), history);
    state = applyComposerKey(state, "e", k({ ctrl: true }), history);
    state = applyComposerKey(state, "", k({ escape: true }), history);
    state = applyComposerKey(state, "", k({ downArrow: true }), history);
    expect(state.value).toBe(draft);
  });

  // Editing the recalled line means the operator has taken it over. The parked draft is dropped —
  // resurrecting it over text the user is now editing would be its own kind of input loss.
  it("editing a recalled entry ends the parking (the older draft never comes back over it)", () => {
    let state = applyComposerKey({ value: "typed", historyIndex: 0, cursor: 5 }, "", k({ upArrow: true }), history);
    state = applyComposerKey(state, "X", noKeys, history);
    expect(state.value).toBe("newer promptX");
    expect(state.draft).toBeUndefined();
    state = applyComposerKey(state, "", k({ downArrow: true }), history);
    expect(state.value).toBe("newer promptX");
  });

  it("with nothing typed, ↑↓ still lands on an empty line (unchanged behaviour)", () => {
    const up = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, "", k({ upArrow: true }), history);
    const down = applyComposerKey(up, "", k({ downArrow: true }), history);
    expect(down.value).toBe("");
  });

  it("rendered: type, ↑, ↓ — the sentence is back on screen", async () => {
    const { stdin, lastFrame } = render(<Harness history={["/help"]} />);
    await new Promise((r) => setTimeout(r, 50));
    const draft = "half-written thought I still want";
    for (const ch of draft) {
      stdin.write(ch);
    }
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("still want"));
    stdin.write(UP);
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("/help"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("still want"));
  });

  it("rendered: the restored draft is editable, not a frozen echo", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness history={["/help"]} onSubmit={onSubmit} />);
    await new Promise((r) => setTimeout(r, 50));
    for (const ch of "resume this") {
      stdin.write(ch);
    }
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("resume this"));
    stdin.write(UP);
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("/help"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("resume this"));
    for (const ch of " now") {
      stdin.write(ch);
    }
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls.at(-1)?.[0]).toBe("resume this now");
  });
});

/**
 * NOTE ON WHAT THESE RENDERED PASTES CARRY.
 *
 * A paste whose payload holds an ANSI SGR sequence cannot be driven through a mounted Ink tree at all
 * today: Ink 6.8's `parse-keypress` maps `ESC[31m` to `{ ctrl: true, name: undefined }`, and its
 * `useInput` then calls `input.startsWith(...)` on that `undefined`, so the TypeError kills the process
 * before any composer code runs. Reproduced on the real binary through the PTY harness — the whole TUI
 * died on a paste of coloured build output — and again by writing the same bytes to a mounted tree
 * here. That defect lives at Ink's stdin boundary, ABOVE every file this suite owns, so the
 * escape-sequence half of the paste rule is pinned at the decoder instead
 * (`terminal-input-sanitize.test.ts`), and what is proved END TO END here is the half that does reach
 * the composer: control bytes and the bracketed-paste markers.
 */
describe("Composer paste — the draft holds the text, never the terminal's raw bytes (W5-01)", () => {
  const BEL = String.fromCharCode(7);
  const NUL = String.fromCharCode(0);

  it("a bracketed paste keeps its text and drops the control bytes riding with it", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(PASTE_START);
    stdin.write(`ERROR${BEL} build${NUL} failed`);
    stdin.write(PASTE_END);
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("ERROR build failed"));
    const drawn = draftText(lastFrame());
    expect(drawn).not.toContain(BEL);
    expect(drawn).not.toContain(NUL);
    expect(drawn).not.toContain("200~");
    expect(drawn).not.toContain("201~");
  });

  it("the SENT message carries the sanitized text, tabs included", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(PASTE_START);
    stdin.write(`fix ${BEL}this\ttest please`);
    stdin.write(PASTE_END);
    await new Promise((r) => setTimeout(r, 60));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const sent = String(onSubmit.mock.calls.at(-1)?.[0] ?? "");
    expect(sent).toBe("fix this\ttest please"); // the TAB is content and survives; the BEL does not
    expect(sent).not.toMatch(/[\u0000-\u0008]/);
  });

  it("a multi-line paste still inserts every line and never submits early", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(PASTE_START);
    stdin.write("first line\r\nsecond line\r\nthird line\n");
    stdin.write(PASTE_END);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("third line"));
    expect(lastFrame() ?? "").toContain("first line");
    expect(lastFrame() ?? "").toContain("second line");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a paste of nothing but control bytes inserts nothing at all", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(PASTE_START);
    stdin.write(`${BEL}${NUL}${BEL}`);
    stdin.write(PASTE_END);
    await new Promise((r) => setTimeout(r, 80));
    // Still the empty state: the placeholder is showing and no junk was typed.
    expect(lastFrame() ?? "").toContain("type a task");
    expect(draftText(lastFrame())).not.toContain("200~");
  });

  // Guard the OTHER half of the paste layer: sanitizing must not have swallowed ordinary key chords,
  // which reach the reducer as `raw` and never pass through the sanitizer.
  it("arrow keys and readline chords still work after the sanitizer (raw chunks untouched)", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await new Promise((r) => setTimeout(r, 50));
    for (const ch of "abc") {
      stdin.write(ch);
    }
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("abc"));
    stdin.write(LEFT);
    await new Promise((r) => setTimeout(r, 30));
    stdin.write("X");
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("abXc"));
    stdin.write(String.fromCharCode(21)); // ⌃U cuts from line start to the cursor, leaving the tail
    await vi.waitFor(() => expect(draftText(lastFrame())).toBe("c"));
  });
});

describe("Composer ⌃V clipboard — the ONLY route ANSI can still reach the draft (W5-01)", () => {
  /**
   * This path never passes through the paste decoder, and — because the Ink boundary defect above
   * kills the process on a TERMINAL paste of coloured output — it is today the only way escape
   * sequences can actually arrive in the composer. A clipboard holding copied terminal output is the
   * ordinary case, not an exotic one: select a failing test log, ⌃C, ⌃V.
   */
  function ClipHarness(props: {
    readonly content: import("../clipboard.js").TuiClipboardContent;
    readonly onSubmit?: (v: string) => void;
  }) {
    const [value, setValue] = useState("");
    return (
      <Composer
        theme={defaultTuiTheme}
        value={value}
        onChange={setValue}
        onSubmit={props.onSubmit ?? (() => {})}
        readClipboard={() => props.content}
        placeholder="type a task"
      />
    );
  }

  it("a clipboard full of coloured log output pastes as plain text", async () => {
    const text = `${ESC}[31mERROR${ESC}[0m ok`;
    const { stdin, lastFrame } = render(<ClipHarness content={{ kind: "text", text }} />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(String.fromCharCode(22)); // ⌃V
    await vi.waitFor(() => expect(draftText(lastFrame())).toContain("ERROR ok"));
    expect(draftText(lastFrame())).not.toContain("[31m");
    expect(draftText(lastFrame())).not.toContain("[0m");
  });

  it("the message SENT after a ⌃V carries no escape bytes", async () => {
    const onSubmit = vi.fn();
    const text = `fix ${ESC}[1mthis${ESC}[0m please`;
    const { stdin } = render(<ClipHarness content={{ kind: "text", text }} onSubmit={onSubmit} />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(String.fromCharCode(22));
    await new Promise((r) => setTimeout(r, 40));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls.at(-1)?.[0]).toBe("fix this please");
  });

  it("a clipboard of nothing but escape sequences pastes nothing", async () => {
    const { stdin, lastFrame } = render(<ClipHarness content={{ kind: "text", text: `${ESC}[2J${ESC}[H` }} />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(String.fromCharCode(22));
    await new Promise((r) => setTimeout(r, 60));
    expect(lastFrame() ?? "").toContain("type a task"); // still the empty prompt
  });

  it("ordinary clipboard text and its newlines are untouched", async () => {
    const { stdin, lastFrame } = render(<ClipHarness content={{ kind: "text", text: "line1\r\nline2" }} />);
    await new Promise((r) => setTimeout(r, 50));
    stdin.write(String.fromCharCode(22));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("line1"));
    expect(lastFrame() ?? "").toContain("line2"); // the newline survived as a second visual line
  });
});
