import { messageBoxText } from "./message-box.test-helper.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { applyKeymapCommand } from "./keymap.js";
import { createMockTuiController } from "./mock-controller.js";
import {
  COMPOSER_ALT_ENTER_MS,
  KEYBOARD_ENHANCE_DISABLE,
  KEYBOARD_ENHANCE_ENABLE,
} from "./terminal-input.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/**
 * Composer flows measured by the release-ready PTY sweep (flow sessions f00xx, lane fx2): what the
 * draft holds and what reaches the model when the person recalls, clears, exits or pastes. Each test
 * was written against the defect the sweep reproduced on the real TUI and fails on the pre-fix code.
 */

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const TOKEN_900 = "[900 pasted letters]";
const CTRL_C = "\u0003";
const CTRL_SHIFT_Z = "\u001b[122;6u"; // kitty CSI-u; plain ⌃Z suspends
const pause = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));


/** A mock controller whose turns settle synchronously, recording every submitted payload. */
function recordingController(): { readonly controller: ChatTuiController; readonly submitted: string[] } {
  const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
  const submitted: string[] = [];
  const original = controller.submit.bind(controller);
  controller.submit = (text) => { submitted.push(text); original(text); };
  return { controller, submitted };
}

describe("↑ recalls a collapsed paste as its token (flow-paste-big-log, f0027)", () => {
  it("↑ after sending a big paste brings back the short token, and sending it again still carries the full payload", async () => {
    const { controller, submitted } = recordingController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("why does this fail: ");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("why does this fail:"));
    const paste = Array.from({ length: 20 }, (_, i) => `FAIL t${String(i).padStart(3, "0")} got -1 MARK_${i}`).join("\n");
    stdin.write(paste);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("why does this fail: [20 pasted lines]"));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toContain("MARK_17");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));

    stdin.write(UP);
    // Measured on the sweep build: ↑ filled the composer with all the raw lines of the paste.
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("why does this fail: [20 pasted lines]"));
    expect(messageBoxText(lastFrame() ?? "")).not.toContain("MARK_7");

    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toHaveLength(2));
    // The token is still "sent in full": the recalled line carries the payload, not the literal token.
    expect(submitted[1]).toBe(submitted[0]);
  });

  async function sendTwoSameSizePastes(
    deliver: (stdin: { write: (s: string) => void }) => void,
    readClipboard?: () => { readonly kind: "text"; readonly text: string }
  ): Promise<readonly string[]> {
    const { controller, submitted } = recordingController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30}
        {...(readClipboard !== undefined ? { readClipboard } : {})} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    for (let turn = 1; turn <= 2; turn += 1) {
      deliver(stdin);
      await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(TOKEN_900));
      await pause(COMPOSER_ALT_ENTER_MS + 20);
      stdin.write("\r");
      await vi.waitFor(() => expect(submitted).toHaveLength(turn));
      await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
    }
    return submitted;
  }

  it("a second paste of the same size sends its own content, not the first paste's", async () => {
    const pastes = ["A".repeat(900), "B".repeat(900)];
    let next = 0;
    const submitted = await sendTwoSameSizePastes((stdin) => { stdin.write(pastes[next++]!); });
    expect(submitted).toEqual(pastes);
  });

  it("a second ⌃V clipboard paste of the same size sends its own content", async () => {
    const pastes = ["A".repeat(900), "B".repeat(900)];
    let next = 0;
    const submitted = await sendTwoSameSizePastes(
      (stdin) => { stdin.write("\u0016"); },
      () => ({ kind: "text" as const, text: pastes[next++]! })
    );
    expect(submitted).toEqual(pastes);
  });

  async function pasteAfterSameSizeSend(
    afterSecondPaste: (stdin: { write: (s: string) => void }, lastFrame: () => string | undefined) => Promise<void>,
    firstPrefix = ""
  ): Promise<readonly string[]> {
    const { controller, submitted } = recordingController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    if (firstPrefix !== "") {
      stdin.write(firstPrefix);
      await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(firstPrefix.trimEnd()));
    }
    stdin.write("A".repeat(900));
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(`${firstPrefix}${TOKEN_900}`));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
    stdin.write("B".repeat(900));
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(TOKEN_900));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    await afterSecondPaste(stdin, lastFrame);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(TOKEN_900));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toHaveLength(2));
    return submitted;
  }

  it("an edit that brings the line back to a remembered same-size paste line still sends the new paste", async () => {
    const submitted = await pasteAfterSameSizeSend(async (stdin, lastFrame) => {
      stdin.write("x");
      await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(`${TOKEN_900}x`));
      await pause();
      stdin.write("\u007f");
    });
    expect(submitted[1]).toBe("B".repeat(900));
  });

  it("↑ then ↓ back to a fresh same-size paste still sends the new paste", async () => {
    const submitted = await pasteAfterSameSizeSend(async (stdin, lastFrame) => {
      stdin.write(UP);
      await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(`explain: ${TOKEN_900}`));
      stdin.write(DOWN);
    }, "explain: ");
    expect(submitted[0]).toBe(`explain: ${"A".repeat(900)}`);
    expect(submitted[1]).toBe("B".repeat(900));
  });

  it("↑ to a same-size paste line over a fresh paste sends the recalled payload", async () => {
    const submitted = await pasteAfterSameSizeSend(async (stdin) => {
      stdin.write(UP);
      await pause();
    });
    expect(submitted[1]).toBe("A".repeat(900));
  });
});

describe("idle Ctrl-C with a draft (flow-idle-exit-with-draft, flow-exit-habits, f0028)", () => {
  const DRAFT = "refactor the parser so that it handles nested quotes";

  it("the first Ctrl-C clears the draft and says how to get it back; it does not arm the exit", async () => {
    const { controller } = recordingController();
    const stop = vi.fn();
    const originalStop = controller.stop.bind(controller);
    controller.stop = () => { stop(); originalStop(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(DRAFT);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(DRAFT));

    stdin.write(CTRL_C);
    // Measured on the sweep build: the draft stayed, "Ctrl+C again leaves" armed the exit, and a
    // second press inside the window quit and dropped the unsent draft.
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
    expect(lastFrame() ?? "").toMatch(/Cleared\. Up brings it back\./u);

    // The next press is the FIRST press on an empty prompt: it arms, it does not exit.
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
    expect(stop).not.toHaveBeenCalled();
    // ↑ brings the cleared draft back.
    stdin.write(UP);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(DRAFT));
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([["kitty", CTRL_SHIFT_Z], ["modifyOtherKeys", "\u001b[27;6;90~"]])("⌃⇧Z (%s) also brings the cleared draft back", async (_name, chord) => {
    const { controller } = recordingController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(DRAFT);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(DRAFT));
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
    stdin.write(chord);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(DRAFT));
  });

  it("⌃Z after clearing a big paste brings back its token and still sends the payload", async () => {
    const { controller, submitted } = recordingController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("C".repeat(900));
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(TOKEN_900));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
    stdin.write(CTRL_SHIFT_Z);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(TOKEN_900));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toBe("C".repeat(900));
  });

  it("an empty prompt keeps the double press: the first Ctrl-C hints, the second exits", async () => {
    const { controller } = recordingController();
    const stop = vi.fn();
    const originalStop = controller.stop.bind(controller);
    controller.stop = () => { stop(); originalStop(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
    expect(lastFrame() ?? "").not.toMatch(/Cleared\. Up brings it back\./u);
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  });

  it("an exit that lands while a draft is still in the composer keeps it in the input history", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-fx2-exit-draft-"));
    try {
      let handlers: TuiEventHandlers | undefined;
      const stop = vi.fn();
      const controller: ChatTuiController = {
        start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
        stop,
        submit() {},
        interrupt: vi.fn(), // a turn that Ctrl-C cannot stop: the second press exits from busy
        resolveApproval() {}
      };
      const { lastFrame, stdin } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30}
          workspaceRoot={home} env={{ OMEGA_HOME: path.join(home, "omega-home") } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      handlers!.onStatus({ busy: true, statusLabel: "running /delegate" });
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Running \/delegate/u));
      stdin.write("next I want the tests fixed");
      await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("next I want the tests fixed"));
      stdin.write(CTRL_C);
      await pause(60);
      stdin.write(CTRL_C);
      await vi.waitFor(() => expect(stop).toHaveBeenCalled());
      const saved = readFileSync(path.join(home, "omega-home", "chat-input-history.jsonl"), "utf8");
      expect(saved).toContain("next I want the tests fixed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Ctrl-D: forward delete on a draft, EOF on an empty prompt", () => {
  const CTRL_A = "\u0001";
  const CTRL_D = "\u0004";
  const stopSpy = (controller: ChatTuiController): ReturnType<typeof vi.fn> => {
    const stop = vi.fn();
    const originalStop = controller.stop.bind(controller);
    controller.stop = () => { stop(); originalStop(); };
    return stop;
  };

  it("deleting the last character with Ctrl-D leaves the session running", async () => {
    const { controller } = recordingController();
    const stop = stopSpy(controller);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("ab");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("ab"));
    stdin.write(CTRL_A);
    await pause();
    stdin.write(CTRL_D);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("b"));
    stdin.write(CTRL_D);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
    await pause(80);
    expect(stop).not.toHaveBeenCalled();
  });

  it("Ctrl-D on an empty idle prompt exits", async () => {
    const { controller } = recordingController();
    const stop = stopSpy(controller);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_D);
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  });
});

describe("⌥, / ⌥. on an Option-as-Meta terminal (flow-effort-permission-keys f0005, flow-operator-knobs f0026)", () => {
  function effortController(): { readonly controller: ChatTuiController; readonly dispatched: string[] } {
    const dispatched: string[] = [];
    const controller: ChatTuiController = {
      start(h) { h.onStatus({ statusLabel: "ready", busy: false, effort: "medium" }); },
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {},
      dispatchSlash(line: string) { dispatched.push(line); }
    };
    return { controller, dispatched };
  }

  it("ESC+'.' steps effort up and ESC+',' steps it down; neither types into the composer", async () => {
    const { controller, dispatched } = effortController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    // What iTerm2 / Terminal.app / xterm with Option-as-Meta write for ⌥. — one ESC-prefixed chunk.
    stdin.write("\u001b.");
    // Measured on the sweep build: the composer showed "❯ ." and effort stayed medium.
    await vi.waitFor(() => expect(dispatched).toEqual(["/effort high"]));
    stdin.write("\u001b,");
    await vi.waitFor(() => expect(dispatched).toEqual(["/effort high", "/effort low"]));
    await pause(60);
    expect(messageBoxText(lastFrame() ?? "")).toBe("");
  });

  it("a plain '.' is still text", async () => {
    const { controller, dispatched } = effortController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("v1.2");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("v1.2"));
    expect(dispatched).toEqual([]);
  });
});

describe("/keys shows the active keymap (flow-keymap-rebind f0000, flow-keymap-conflict f0022)", () => {
  async function runSlash(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
    stdin.write(line);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(line));
    await pause(150);
    stdin.write("\u001b"); // close whatever slash panel the line opened; the text stays
    await pause(COMPOSER_ALT_ENTER_MS + 150);
    stdin.write("\r");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
  }

  it("after `/keymap set palette ctrl+n`, /keys names ⌃N for the palette and lists ⌃T", async () => {
    const { controller } = recordingController();
    let saved: Readonly<Record<string, string>> = {};
    const keymapStore = { load: () => saved, save: (next: Readonly<Record<string, string>>) => { saved = next; } };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={60} keymapStore={keymapStore} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await runSlash(stdin, lastFrame, "/keymap set palette ctrl+n");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/keymap: palette → ctrl\+n/u));
    await runSlash(stdin, lastFrame, "/keys");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Ctrl\+N\s+search the commands/u));
    expect(lastFrame() ?? "").not.toContain("Ctrl+P");
    await runSlash(stdin, lastFrame, "/keys all");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/⌃N\s+command palette/u));
    expect(lastFrame() ?? "").not.toMatch(/⌃P\s+command palette/u);
    expect(lastFrame() ?? "").toMatch(/⌃T\s+transcript pager/u);
  });

  const letters = [..."abcdefghijklmnopqrstuvwxyz"].flatMap((letter) => [`ctrl+${letter}`, `meta+${letter}`]);
  const accepted = letters.filter((chord) => applyKeymapCommand({}, "set", "palette", chord).ok);
  it.each(accepted)("every key it accepts for the palette opens it and nothing else: %s", async (chord) => {
    const { controller } = recordingController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={60} keymapStore={{ load: () => ({ palette: chord }), save: () => {} }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await pause(150);
    const letter = chord.at(-1)!;
    stdin.write(chord.startsWith("ctrl+") ? String.fromCharCode(letter.charCodeAt(0) & 31) : `\u001b${letter}`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Commands +1 to \d+ of \d+/u));
    stdin.write("\u001b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/Commands +1 to \d+ of \d+/u));
    expect(messageBoxText(lastFrame() ?? "")).toBe("");
  });

  it("refuses ⌃D, which goes on leaving the chat, and saves nothing", async () => {
    const { controller } = recordingController();
    const save = vi.fn();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={60} keymapStore={{ load: () => ({}), save }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await runSlash(stdin, lastFrame, "/keymap set palette ctrl+d");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("keymap: ctrl+d is reserved (leaves the chat). Free: ctrl+n, ctrl+q"));
    expect(save).not.toHaveBeenCalled();
  });
});

describe("/paste puts the clipboard in the next prompt (flow-mz-context-pin, f0009)", () => {
  async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
    stdin.write(line);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(line));
    await pause(150);
    stdin.write("\u001b");
    await pause(COMPOSER_ALT_ENTER_MS + 150);
    stdin.write("\r");
  }

  it("bare /paste fills the composer with the clipboard text and prints no clipboard dump", async () => {
    const { controller, submitted } = recordingController();
    const readClipboard = vi.fn(() => ({ kind: "text" as const, text: "Sure — here is a short answer to: summarize the auth flow" }));
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} readClipboard={readClipboard} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitLine(stdin, lastFrame, "/paste");
    // Measured on the sweep build: "Clipboard contents (57 chars) — copy into the next prompt:" and the
    // text were printed into the transcript, and the composer stayed empty.
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("Sure — here is a short answer to: summarize the auth flow"));
    expect(readClipboard).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").not.toMatch(/Clipboard contents/u);
    expect(lastFrame() ?? "").toMatch(/pasted into the prompt/u);
    expect(submitted).toEqual([]); // nothing is sent until the person presses Enter
  });

  it("a big clipboard lands as one paste token and is sent in full", async () => {
    const { controller, submitted } = recordingController();
    const big = Array.from({ length: 12 }, (_, i) => `row ${i} CLIP_${i}`).join("\n");
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30}
        readClipboard={() => Promise.resolve({ kind: "text" as const, text: big })} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitLine(stdin, lastFrame, "/paste");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("[12 pasted lines]"));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual([big]));
  });

  it("an empty clipboard says so and leaves the composer alone", async () => {
    const { controller } = recordingController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} readClipboard={() => ({ kind: "empty" as const })} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitLine(stdin, lastFrame, "/paste");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/nothing to paste/u));
    expect(messageBoxText(lastFrame() ?? "")).toBe("");
  });
});

describe("enhanced keyboard reporting lifecycle and Kitty/modifyOtherKeys end-to-end", () => {
  it("enables enhanced keyboard modes on TTY mount and disables them on unmount (balanced 1:1 push/pop)", async () => {
    const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const originalFd = Object.getOwnPropertyDescriptor(process.stdout, "fd");
    const written: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write);
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    // Keep the test hermetic even when run from an interactive TTY: stub fd so writeTtyControlSequence
    // routes through the spied stdout.write instead of calling writeSync(1, ...) on the runner's terminal.
    Object.defineProperty(process.stdout, "fd", { value: undefined, configurable: true });
    try {
      const { controller } = recordingController();
      const view = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
      await vi.waitFor(() => expect(written.join("")).toContain(KEYBOARD_ENHANCE_ENABLE));
      expect(written.join("")).toContain("\x1b[?2004h");
      view.unmount();
      const all = written.join("");
      expect(all).toContain(KEYBOARD_ENHANCE_DISABLE);
      expect(all).toContain("\x1b[?2004l");
      expect(all.split("\x1b[>1u").length - 1).toBe(1);
      expect(all.split("\x1b[<u").length - 1).toBe(1);
    } finally {
      writeSpy.mockRestore();
      if (originalIsTTY !== undefined) {
        Object.defineProperty(process.stdout, "isTTY", originalIsTTY);
      } else {
        delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
      if (originalFd !== undefined) {
        Object.defineProperty(process.stdout, "fd", originalFd);
      } else {
        delete (process.stdout as { fd?: number }).fd;
      }
    }
  });

  it("handles Kitty Shift+Enter (press+release), modifyOtherKeys Shift+Enter, Kitty Ctrl+J, Shift+Space, Esc, Shift+Tab, and Ctrl-C cleanly", async () => {
    const { controller, submitted } = recordingController();
    const stop = vi.fn();
    const originalStop = controller.stop.bind(controller);
    controller.stop = () => { stop(); originalStop(); };
    let modeCycles = 0;
    controller.cyclePermissionMode = () => { modeCycles += 1; return "auto-edit"; };

    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    stdin.write("first");
    stdin.write("\x1b[13;2:1u"); // Kitty Shift+Enter press
    stdin.write("\x1b[13;2:3u"); // Kitty Shift+Enter release (ignored -> no double newline)
    stdin.write("second");
    stdin.write("\x1b[27;2;13~"); // xterm modifyOtherKeys Shift+Enter (normalized by guard)
    stdin.write("third");
    stdin.write("\x1b[106;5u"); // Kitty Ctrl+J
    stdin.write("fourth");
    stdin.write("\x1b[27;2;32~"); // xterm modifyOtherKeys Shift+Space -> space, not literal CSI
    stdin.write("ok");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("fourth ok"));
    expect(submitted).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["first\nsecond\nthird\nfourth ok"]));

    // Kitty Shift+Tab cycles permission mode.
    stdin.write("\x1b[9;2u");
    await vi.waitFor(() => expect(modeCycles).toBe(1));

    // The second Kitty Escape clears the draft; none of them waits for the other half of an Alt+Enter.
    stdin.write("discard me");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("discard me"));
    stdin.write("\x1b[27u");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Esc again clears it"));
    stdin.write("\x1b[27u");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));

    // Kitty Ctrl+C press + release arms once (does not exit); a second press exits.
    stdin.write("\x1b[99;5:1u");
    stdin.write("\x1b[99;5:3u");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
    expect(stop).not.toHaveBeenCalled();
    stdin.write("\x1b[99;5:1u");
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  });
});

describe("⌃R finds a sent paste by its content in the same session", () => {
  it("typing a word from the paste matches the line that carried it, shown as its token", async () => {
    const { controller, submitted } = recordingController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(`PASTED ${"q".repeat(887)} OSCAR`);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(TOKEN_900));
    await pause(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe(""));
    stdin.write("\u0012"); // Ctrl-R
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Your earlier messages"));
    stdin.write("oscar");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("oscar"));
    // The list of earlier messages shows the line that carried the paste as its token.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯ +\[?900 pasted letters/u));
  });
});
