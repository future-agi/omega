/**
 * PASTE + SUBMIT regression suite (T2, T3) — driven through a REAL Ink render.
 *
 * Every test here was written against a defect reproduced on the binary `~/.local/bin/omega`
 * resolves to, and each is proven to FAIL on the pre-fix code.
 *
 *   T2  a bracketed paste is delivered by Ink as SEPARATE `useInput` calls — `"\x1b[200~"`, the
 *       payload, `"\x1b[201~"`. A per-chunk marker strip can never match any of them, so the markers
 *       were typed into the draft and the payload was lost: pasting `burst paste payload` left the
 *       composer holding exactly `[201~`, and THAT is what was sent to the model.
 *   T3  Ink sets `key.return` only when the chunk is exactly the return byte. A terminal that
 *       coalesces its buffer delivers `"ship it\r"` as one chunk with `key.return` unset, and the old
 *       rule treated any `\r`-bearing chunk as a paste — so Enter became a newline and the message
 *       was never sent. This is the owner's "pasted prompts do not submit on Enter".
 *
 * The suite that owns the DECODER in isolation is `terminal-input.test.ts`. This one owns the
 * end-to-end contract: what the draft holds and what the turn actually carries, with a controlled
 * parent that owns `value` exactly as App does (so a defect that only shows up across React commits
 * still shows up here).
 */
import { useState } from "react";
import { describe, expect, it, afterEach } from "vitest";
import { Composer } from "./components/Composer.js";
import { defaultTuiTheme } from "./theme.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";

const renderer = createTrackedInkRenderer();
afterEach(() => {
  renderer.cleanup();
});

/** Let Ink flush pending React commits and repaint. */
async function settle(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** A controlled host mirroring App's ownership of the draft: `useState` + `value`/`onChange`. */
function ControlledComposer(props: {
  readonly onSubmit?: (text: string) => void;
  readonly onDraft?: (text: string) => void;
}) {
  const [input, setInput] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={input}
      onChange={(next) => {
        setInput(next);
        props.onDraft?.(next);
      }}
      onSubmit={(text) => {
        setInput("");
        props.onSubmit?.(text);
      }}
      columns={120}
    />
  );
}

/** Render, deliver `chunks` (optionally paced), and report the last draft + every submitted turn. */
async function drive(
  chunks: readonly string[],
  options: { readonly gapMs?: number } = {}
): Promise<{ readonly draft: string; readonly submitted: readonly string[] }> {
  const drafts: string[] = [];
  const submitted: string[] = [];
  const { stdin } = renderer.render(
    <ControlledComposer onDraft={(d) => drafts.push(d)} onSubmit={(t) => submitted.push(t)} />
  );
  await settle();
  for (const chunk of chunks) {
    stdin.write(chunk);
    if (options.gapMs !== undefined) {
      await settle(options.gapMs);
    }
  }
  await settle(60);
  return { draft: drafts.at(-1) ?? "", submitted };
}

describe("T2 — a paste reaches the model as the text that was pasted", () => {
  it("a SINGLE-LINE paste (the common case) lands intact", async () => {
    // Pre-fix this left the draft holding `[201~`: the single-line payload was rejected outright by
    // the paste heuristic, and the markers overwrote it.
    const { draft } = await drive(["\x1b[200~", "burst paste payload", "\x1b[201~"]);
    expect(draft).toBe("burst paste payload");
  });

  it("a single-line paste then Enter sends exactly the pasted text", async () => {
    const { submitted } = await drive(["\x1b[200~", "pasted prompt", "\x1b[201~", "\r"]);
    expect(submitted).toEqual(["pasted prompt"]);
  });

  it("a CJK paste then Enter sends the pasted text intact", async () => {
    const { draft, submitted } = await drive(["\x1b[200~", "你好世界", "\x1b[201~"]);
    expect(draft).toBe("你好世界");
    const sent = await drive(["\x1b[200~", "日本語のプロンプト", "\x1b[201~", "\r"]);
    expect(sent.submitted).toEqual(["日本語のプロンプト"]);
  });

  it("a multiline CJK paste stays whole and does not submit", async () => {
    const { draft, submitted } = await drive(["\x1b[200~", "一行目\r\n二行目", "\x1b[201~"]);
    expect(draft).toBe("一行目\n二行目");
    expect(submitted).toEqual([]);
  });

  it("no bracketed-paste marker ever reaches the draft", async () => {
    const { draft } = await drive(["\x1b[200~", "hello", "\x1b[201~"]);
    expect(draft).not.toContain("200~");
    expect(draft).not.toContain("201~");
  });

  it("no marker reaches the draft when the terminal PACES the three events apart", async () => {
    // Measured live: paced 400 ms apart the draft ended up as `paced paste payload[201~`.
    const { draft } = await drive(["\x1b[200~", "paced paste payload", "\x1b[201~"], { gapMs: 60 });
    expect(draft).toBe("paced paste payload");
  });

  it("a MULTI-LINE paste stays whole and does not send half of itself", async () => {
    const { draft, submitted } = await drive(["\x1b[200~", "line one\r\nline two", "\x1b[201~"]);
    expect(draft).toBe("line one\nline two");
    expect(submitted).toEqual([]);
  });

  it("a paste ending in CR keeps the break as CONTENT and does not submit", async () => {
    // Copying a whole line usually carries its newline; inside the brackets that is content.
    const { draft, submitted } = await drive(["\x1b[200~", "trailing cr paste\r", "\x1b[201~"]);
    expect(draft).toBe("trailing cr paste\n");
    expect(submitted).toEqual([]);
  });

  it("delivers the payload when the whole paste arrives as ONE chunk", async () => {
    const { draft } = await drive(["\x1b[200~one chunk paste\x1b[201~"]);
    expect(draft).toBe("one chunk paste");
  });

  it("survives Ink SPLITTING the stream at every ESC byte", async () => {
    // Measured (`useInput` instrumented): Ink cuts each chunk at ESC and drops the ESC, so ONE
    // terminal write of `ESC[200~payload ESC[201~` is handed over as `"[200~"`, `"payload"`,
    // `"[201~"` — three unrelated calls with no modifier flags. That split is why a per-chunk
    // marker strip could never work, and it also splits typing that the terminal glued in front.
    const { draft } = await drive(["before\x1b[200~inside", "\x1b[201~"]);
    expect(draft).toBe("beforeinside");
  });

  it("a marker arriving MID-chunk does not re-inject the chunk it shared", async () => {
    // The no-ESC form: this is what `useInput` receives when the marker bytes are not preceded by
    // ESC (so Ink does not split), e.g. text that literally contains `[200~`. `raw` means "replay
    // the ORIGINAL chunk through the reducer", and replaying a chunk the decoder already consumed
    // typed the marker into the draft AND duplicated the payload — `before[200~insideinside`.
    const { draft } = await drive(["before[200~inside", "[201~"]);
    expect(draft).toBe("beforeinside");
  });

  it("a stray closing marker between two typed runs is swallowed, not typed", async () => {
    const { draft } = await drive(["hello[201~world"]);
    expect(draft).toBe("helloworld");
  });

  it("two pastes in a row both land", async () => {
    const { draft } = await drive([
      "\x1b[200~", "first", "\x1b[201~",
      " ",
      "\x1b[200~", "second", "\x1b[201~"
    ]);
    expect(draft).toBe("first second");
  });
});

describe("T3 — Enter submits however it arrives", () => {
  const line = "List the topics of every message I have sent you so far, verbatim.";

  it("Enter in its OWN chunk submits", async () => {
    const { submitted } = await drive([line, "\r"], { gapMs: 20 });
    expect(submitted).toEqual([line]);
  });

  it("Enter COALESCED into the text chunk submits identically", async () => {
    // Ink reports `key.return === false` here; the old rule made this a newline and nothing was sent.
    const { submitted } = await drive([`${line}\r`]);
    expect(submitted).toEqual([line]);
  });

  it("a coalesced LF is ⌃J, a newline like a lone LF, never a submit", async () => {
    const { submitted, draft } = await drive([`${line}\n`]);
    expect(submitted).toEqual([]);
    expect(draft).toBe(`${line}\n`);
  });

  it.each([10, 20, 40])("a burst typed at %i chars/s then Enter submits the whole line", async (rate) => {
    // The investigation's rates. At 20/s and 40/s the terminal coalesces, which is exactly when the
    // pre-fix build stopped submitting (and silently grew the draft an extra line instead).
    const chunks = [...line, "\r"];
    const { submitted, draft } = await drive(chunks, { gapMs: Math.max(1, Math.round(1000 / rate / 10)) });
    expect(submitted).toEqual([line]);
    expect(draft).toBe("");
  });

  it("submits exactly ONCE — a coalesced Enter must not double-send", async () => {
    const { submitted } = await drive(["send once\r"]);
    expect(submitted).toHaveLength(1);
  });

  it("a bare Enter on an empty composer still submits an empty line", async () => {
    const { submitted } = await drive(["\r"]);
    expect(submitted).toEqual([""]);
  });

  it("Enter that shares a chunk with the closing marker sends the paste", async () => {
    const { submitted } = await drive(["\x1b[200~pasted then sent\x1b[201~\r"]);
    expect(submitted).toEqual(["pasted then sent"]);
  });

  it("an unbracketed MULTI-line chunk is a paste and never submits", async () => {
    // A terminal without bracketed paste (or tmux passing it through) delivers pasted lines raw. The
    // old rule submitted on the first `\r`, sending one line and leaving the rest behind.
    const { draft, submitted } = await drive(["first line\rsecond line\r"]);
    expect(draft).toBe("first line\nsecond line\n");
    expect(submitted).toEqual([]);
  });
});
