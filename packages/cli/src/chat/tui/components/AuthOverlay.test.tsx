import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { AuthOverlay, authOverlayAction, connectMethods, SubscriptionTermsCard, subscriptionTermsAction } from "./AuthOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";

const METHODS = connectMethods();

describe("a typed line must not pick an auth method", () => {
  // REGRESSION GUARD. This overlay REPLACES the composer, and a digit fired a method IMMEDIATELY —
  // no Enter, no confirmation. Measured in a real PTY: typing `/getstarted 4` into this menu chose
  // auth method 4 and opened an OAuth browser flow, with the rest of the line discarded. A browser
  // launch is not something a stray character in a sentence should be able to cause.
  //
  // `ApiKeyOverlay` (S26) already settled the rule for the same reason: digits quick-pick only
  // BEFORE any key is typed; after that they are part of what is being typed.

  it("a digit quick-picks BEFORE anything is typed", () => {
    const a = authOverlayAction("1", {}, 0, 4, METHODS, false);
    expect(a.kind).toBe("choose");
  });

  it("a digit AFTER typing is text, not a menu choice", () => {
    const a = authOverlayAction("4", {}, 0, 4, METHODS, true);
    expect(a).toEqual({ kind: "stray", text: "4" });
  });

  it("printable text is handed back instead of being discarded", () => {
    // Every one of these used to fall through to `noop` and vanish.
    for (const ch of ["/", "g", "e", "t"]) {
      expect(authOverlayAction(ch, {}, 0, 4, METHODS, false)).toEqual({ kind: "stray", text: ch });
    }
  });

  it("Enter is disarmed once the user has typed — and says so (a refusal, never a silent no-op)", () => {
    expect(authOverlayAction("", { return: true }, 0, 4, METHODS, false).kind).toBe("choose");
    expect(authOverlayAction("", { return: true }, 0, 4, METHODS, true).kind).toBe("refuse");
  });

  it("Ctrl-C cancels; other chords and paste markers are neither choices nor typing", () => {
    expect(authOverlayAction("c", { ctrl: true }, 0, 4, METHODS, false).kind).toBe("cancel");
    expect(authOverlayAction("c", { ctrl: true }, 0, 4, METHODS, true).kind).toBe("cancel");
    expect(authOverlayAction("a", { ctrl: true }, 0, 4, METHODS, false).kind).toBe("noop");
    expect(authOverlayAction("[200~", {}, 0, 4, METHODS, false).kind).toBe("noop");
  });

  it("Esc still cancels, and control bytes are never treated as typing", () => {
    expect(authOverlayAction("", { escape: true }, 0, 4, METHODS, true).kind).toBe("cancel");
    expect(authOverlayAction("\u0003", {}, 0, 4, METHODS, true).kind).toBe("noop");
  });

  it.each(["3 bugs to fix", "1 2", "12", "3 ", "2fa"])("text that starts with a digit and arrives in one read is not a choice: %j", (text) => {
    expect(authOverlayAction(text, {}, 0, 4, METHODS, false)).toEqual({ kind: "stray", text });
  });

  it("navigation still works after typing (it re-arms the keys)", () => {
    expect(authOverlayAction("", { downArrow: true }, 0, 4, METHODS, true)).toEqual({ kind: "move", delta: 1 });
  });
});

describe("authOverlayAction (pure reducer)", () => {
  const N = METHODS.length;
  it("Esc cancels", () => {
    expect(authOverlayAction("", { escape: true }, 0, N)).toEqual({ kind: "cancel" });
  });
  it("digits quick-pick offered methods; digits past the end remain text", () => {
    expect(METHODS.map((entry, index) => authOverlayAction(`${index + 1}`, {}, 0, N))).toEqual(METHODS.map(({ method }) => ({ kind: "choose", method })));
    expect(authOverlayAction(`${N + 1}`, {}, 0, N)).toEqual({ kind: "stray", text: `${N + 1}` });
  });
  it("Enter chooses the highlighted method", () => {
    expect(METHODS.map((_entry, index) => authOverlayAction("", { return: true }, index, N))).toEqual(METHODS.map(({ method }) => ({ kind: "choose", method })));
  });
  it("arrows move, at the ends to the other end", () => {
    expect(authOverlayAction("", { downArrow: true }, 0, N)).toEqual({ kind: "move", delta: 1 });
    expect(authOverlayAction("", { upArrow: true }, 0, N)).toEqual({ kind: "move", delta: -1 });
  });
});

describe("AuthOverlay (render + keystrokes)", () => {
  it("keeps every rendered row within narrow terminals", () => {
    for (const columns of [40, 20, 16]) {
      const frame = render(<AuthOverlay theme={defaultTuiTheme} columns={columns} onChoose={() => {}} />).lastFrame() ?? "";
      for (const line of frame.split("\n")) {
        expect(line.length, line).toBeLessThanOrEqual(columns);
      }
    }
  });

  it("does not quick-pick a digit delivered inside a bracketed paste", async () => {
    const onChoose = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onStrayInput={onStrayInput} />);
    stdin.write("[200~"); stdin.write("2"); stdin.write("[201~");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("does not quick-pick when the pasted digit and closing marker share a chunk", async () => {
    const onChoose = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onStrayInput={onStrayInput} />);
    stdin.write("[200~"); stdin.write("2[201~");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    expect(onChoose).not.toHaveBeenCalled();
  });
  it("Esc cancels without choosing", async () => {
    const onChoose = vi.fn();
    const onCancel = vi.fn();
    const { stdin } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onCancel={onCancel} />);
    stdin.write("\u001b");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalled());
    expect(onChoose).not.toHaveBeenCalled();
  });
  it("a digit past the offered rows is kept as typing instead of choosing a hidden action", async () => {
    const onChoose = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onStrayInput={onStrayInput} />);
    stdin.write("7");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("7"));
    expect(onChoose).not.toHaveBeenCalled();
  });
});

describe("AuthOverlay typing barrier is visible", () => {
  it("after stray typing, Enter chooses nothing and the menu says why", async () => {
    const onChoose = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onStrayInput={onStrayInput} />);
    stdin.write("hi");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What you type goes into your message."));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("so Enter chose nothing"));
    expect(onChoose).not.toHaveBeenCalled();
    expect(onStrayInput).toHaveBeenCalledWith("hi");
  });

  it("Ctrl-C closes the menu", async () => {
    const onCancel = vi.fn();
    const { stdin } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={vi.fn()} onCancel={onCancel} />);
    stdin.write("\x03");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });
});

describe("SubscriptionTermsCard (X03: the terms are asked inside the TUI)", () => {
  const NOTICE = "ChatGPT-subscription login reuses your ChatGPT plan from a third-party tool. The API-key path has no such risk.";

  it("Enter takes the marked line, y and n answer too, Esc and Ctrl-C go back; every other key does nothing", () => {
    expect(subscriptionTermsAction("", { return: true })).toBe("accept");
    expect(subscriptionTermsAction("", { return: true }, true, false)).toBe("decline");
    expect(subscriptionTermsAction("", { return: true }, false)).toBe("noop"); // the Enter that chose the menu's line
    expect(subscriptionTermsAction("", { downArrow: true })).toBe("move");
    expect(subscriptionTermsAction("y", {})).toBe("accept");
    expect(subscriptionTermsAction("Y", {})).toBe("accept");
    expect(subscriptionTermsAction("n", {})).toBe("decline");
    expect(subscriptionTermsAction("N", {})).toBe("decline");
    expect(subscriptionTermsAction("", { escape: true })).toBe("decline");
    expect(subscriptionTermsAction("c", { ctrl: true })).toBe("decline");
    expect(subscriptionTermsAction("\r", {})).toBe("noop");
    expect(subscriptionTermsAction("y", { ctrl: true })).toBe("noop");
    expect(subscriptionTermsAction("y", { meta: true })).toBe("noop");
    expect(subscriptionTermsAction("x", {})).toBe("noop");
    expect(subscriptionTermsAction("y", {}, false)).toBe("noop");
  });

  it("does not let an Esc-held y answer the card, or a y typed as it appears", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    const { stdin } = render(<SubscriptionTermsCard theme={defaultTuiTheme} notice={NOTICE} onAccept={onAccept} onDecline={onDecline} />);
    stdin.write("\u001by");
    stdin.write("y");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onAccept).not.toHaveBeenCalled();
    expect(onDecline).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 25));
    stdin.write("y");
    await vi.waitFor(() => expect(onAccept).toHaveBeenCalledTimes(1));
  });

  it("shows the notice of that company and the two answers", () => {
    const { lastFrame } = render(<SubscriptionTermsCard theme={defaultTuiTheme} vendor="google" notice={NOTICE} onAccept={() => {}} onDecline={() => {}} />);
    const frame = (lastFrame() ?? "").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("Before you sign in: Google Gemini / AI Ultra");
    expect(frame).toContain(NOTICE);
    expect(frame).not.toMatch(/connect\.json|OMEGA_HOME/u);
    expect(frame).toContain("❯ Yes, go on No, go back Enter chooses · Esc back");
  });

  it("answers once: y calls onAccept, a later n is ignored", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    const { stdin } = render(<SubscriptionTermsCard theme={defaultTuiTheme} notice={NOTICE} onAccept={onAccept} onDecline={onDecline} />);
    stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 25));
    stdin.write("y");
    await vi.waitFor(() => expect(onAccept).toHaveBeenCalledTimes(1));
    stdin.write("n");
    stdin.write("y");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onDecline).not.toHaveBeenCalled();
  });

  it("Down and Enter go back, without an acknowledgment", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    const { stdin, lastFrame } = render(<SubscriptionTermsCard theme={defaultTuiTheme} notice={NOTICE} onAccept={onAccept} onDecline={onDecline} />);
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 25));
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ No, go back"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecline).toHaveBeenCalledTimes(1));
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("Esc calls onDecline", async () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    const { stdin } = render(<SubscriptionTermsCard theme={defaultTuiTheme} notice={NOTICE} onAccept={onAccept} onDecline={onDecline} />);
    stdin.write("\u001b");
    await vi.waitFor(() => expect(onDecline).toHaveBeenCalledTimes(1));
    expect(onAccept).not.toHaveBeenCalled();
  });
});

describe("a login menu that opened by itself", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const open = (props: { readonly openedItself?: boolean; readonly typedBefore?: boolean; readonly onSend?: () => boolean }) => {
    const onChoose = vi.fn();
    const onStrayInput = vi.fn();
    const onKeyText = vi.fn();
    const view = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onStrayInput={onStrayInput} onKeyText={onKeyText} {...props} />);
    return { ...view, onChoose, onStrayInput, onKeyText };
  };

  it("keeps a digit pressed for the screen before it as text, and lets that Enter go", async () => {
    const menu = open({ openedItself: true });
    menu.stdin.write("\r");
    menu.stdin.write("3");
    await vi.waitFor(() => expect(menu.onStrayInput).toHaveBeenCalledWith("3"));
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    menu.stdin.write(" ");
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("so Enter chose nothing"));
    expect(menu.onChoose).not.toHaveBeenCalled();
  });

  it.each([["3", "own-address"]])("takes %j once it has been on screen for a moment", async (key, method) => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200); // the clock starts when the first frame is drawn
    menu.stdin.write(key);
    await vi.waitFor(() => expect(menu.onChoose).toHaveBeenCalledWith(method));
  });

  it("takes a digit at once when the person asked for it", async () => {
    const menu = open({});
    menu.stdin.write("3");
    await vi.waitFor(() => expect(menu.onChoose).toHaveBeenCalledTimes(1));
  });

  it("sends typed text with Enter and says when it goes out; what is typed then is a new message, and an Enter pressed twice chooses nothing", async () => {
    const onSend = vi.fn(() => true);
    const menu = open({ openedItself: true, onSend });
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    menu.stdin.write("what is this project?");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("Enter sends it."));
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("Your message goes out after this."));
    menu.stdin.write("\r");
    await pause(TYPING_PAUSE_MS + 100);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(menu.onChoose).not.toHaveBeenCalled();
    menu.stdin.write("own");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("What you type is your message."));
    expect(menu.onStrayInput.mock.calls.map(([text]) => text as string)).toEqual(["what is this project?", "own"]);
  });

  it("does not take the rest of a message that was begun before it", async () => {
    const menu = open({ openedItself: true, typedBefore: true });
    expect(menu.lastFrame()).toContain("What you type goes into your message.");
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    menu.stdin.write("3");
    await vi.waitFor(() => expect(menu.onStrayInput).toHaveBeenCalledWith("3"));
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("so Enter chose nothing"));
    expect(menu.onChoose).not.toHaveBeenCalled();
  });

  it.each([
    ["letters", ["3", " ", "b", "u", "g", "s"], "3 bugs"],
    ["one read", ["3", " bugs"], "3 bugs"],
    ["a second digit", ["1", "2", " files"], "12 files"],
    ["a list", ["1", ".", " ", "files"], "1. files"],
    ["a first word without a space behind the digit", ["3", "rd", " try"], "3rd try"],
  ])("a digit that begins a sentence chooses nothing and stays text: %s", async (_name, reads, text) => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of reads) { menu.stdin.write(read); await pause(TYPING_PAUSE_MS / 2); }
    menu.stdin.write("\r");
    await pause(TYPING_PAUSE_MS + 100);
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput.mock.calls.map(([part]) => part as string).join("")).toBe(text);
    expect(menu.lastFrame()).toContain("so Enter chose nothing");
  });

  it.each([
    ["a marked paste", ["2", "\u001b[200~sk-fake-0123456789\u001b[201~"]],
    ["a paste without marks", ["2", "sk-fake-0123456789"]],
    ["one character at a time", ["2", ..."sk-fake-0123456789"]],
    ["pieces, some after the field was chosen", ["2", "sk-fake-", "wait", "0123456789"]],
  ])("a key right behind the digit of its row goes to the key field only: %s", async (_name, reads) => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of reads) {
      if (read === "wait") { await pause(TYPING_PAUSE_MS + 100); continue; }
      menu.stdin.write(read);
      await pause(20);
    }
    await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([["apikey"]]));
    expect(menu.onKeyText.mock.calls.map(([part]) => part as string).join("")).toBe("sk-fake-0123456789");
    expect(menu.onStrayInput).not.toHaveBeenCalled();
    expect(menu.lastFrame()).not.toContain("sk-fake");
  });

  it.each([
    ["with a space before it", ["2", "\u001b[200~Bearer sk-fake-0123456789\u001b[201~"], false],
    ["behind the digit of another row", ["3", "sk-fake-0123456789"], false],
    ["without a digit", ["sk-fake-0123456789"], false],
    ["without a digit, in a menu that was asked for", ["sk-fake-0123456789"], true],
  ])("a long word pasted at the menu is not handed to the message box: %s", async (_name, reads, asked) => {
    const menu = open(asked ? {} : { openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of reads) { menu.stdin.write(read); await pause(20); }
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("so it was not kept"));
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput).not.toHaveBeenCalled();
    expect(menu.onKeyText).not.toHaveBeenCalled();
  });

  it("an Enter that text follows chooses nothing", async () => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    menu.stdin.write("\r");
    await pause(TYPING_PAUSE_MS / 2);
    menu.stdin.write("fix the tests");
    await pause(TYPING_PAUSE_MS + 100);
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput.mock.calls).toEqual([["fix the tests"]]);
  });

  it("the arrows say that the person chooses: Enter and a digit then act at once", async () => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    menu.stdin.write("\u001b[B");
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.onChoose).toHaveBeenCalledWith("apikey"), { timeout: TYPING_PAUSE_MS / 2 });
  });

  it("keeps a digit that waits when the menu goes away", async () => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    menu.stdin.write("3");
    await pause(50);
    menu.unmount();
    await pause(TYPING_PAUSE_MS + 100);
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput.mock.calls).toEqual([["3"]]);
  });
});
