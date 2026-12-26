import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { AuthOverlay, authOverlayAction, AUTH_METHODS, OAUTH_PROVIDER_METHODS, orderAuthMethods, SubscriptionTermsCard, subscriptionTermsAction } from "./AuthOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";

describe("a typed line must not pick an auth method", () => {
  // REGRESSION GUARD. This overlay REPLACES the composer, and a digit fired a method IMMEDIATELY —
  // no Enter, no confirmation. Measured in a real PTY: typing `/getstarted 4` into this menu chose
  // auth method 4 and opened an OAuth browser flow, with the rest of the line discarded. A browser
  // launch is not something a stray character in a sentence should be able to cause.
  //
  // `ApiKeyOverlay` (S26) already settled the rule for the same reason: digits quick-pick only
  // BEFORE any key is typed; after that they are part of what is being typed.

  it("a digit quick-picks BEFORE anything is typed", () => {
    const a = authOverlayAction("1", {}, 0, 4, AUTH_METHODS, false);
    expect(a.kind).toBe("choose");
  });

  it("a digit AFTER typing is text, not a menu choice", () => {
    const a = authOverlayAction("4", {}, 0, 4, AUTH_METHODS, true);
    expect(a).toEqual({ kind: "stray", text: "4" });
  });

  it("printable text is handed back instead of being discarded", () => {
    // Every one of these used to fall through to `noop` and vanish.
    for (const ch of ["/", "g", "e", "t"]) {
      expect(authOverlayAction(ch, {}, 0, 4, AUTH_METHODS, false)).toEqual({ kind: "stray", text: ch });
    }
  });

  it("Enter is disarmed once the user has typed — and says so (a refusal, never a silent no-op)", () => {
    expect(authOverlayAction("", { return: true }, 0, 4, AUTH_METHODS, false).kind).toBe("choose");
    expect(authOverlayAction("", { return: true }, 0, 4, AUTH_METHODS, true).kind).toBe("refuse");
  });

  it("Ctrl-C cancels; other chords and paste markers are neither choices nor typing", () => {
    expect(authOverlayAction("c", { ctrl: true }, 0, 4, AUTH_METHODS, false).kind).toBe("cancel");
    expect(authOverlayAction("c", { ctrl: true }, 0, 4, AUTH_METHODS, true).kind).toBe("cancel");
    expect(authOverlayAction("a", { ctrl: true }, 0, 4, AUTH_METHODS, false).kind).toBe("noop");
    expect(authOverlayAction("[200~", {}, 0, 4, AUTH_METHODS, false).kind).toBe("noop");
  });

  it("Esc still cancels, and control bytes are never treated as typing", () => {
    expect(authOverlayAction("", { escape: true }, 0, 4, AUTH_METHODS, true).kind).toBe("cancel");
    expect(authOverlayAction("\u0003", {}, 0, 4, AUTH_METHODS, true).kind).toBe("noop");
  });

  it.each(["3 bugs to fix", "1 2", "12", "3 ", "2fa"])("text that starts with a digit and arrives in one read is not a choice: %j", (text) => {
    expect(authOverlayAction(text, {}, 0, 4, AUTH_METHODS, false)).toEqual({ kind: "stray", text });
  });

  it("navigation still works after typing (it re-arms the keys)", () => {
    expect(authOverlayAction("", { downArrow: true }, 0, 4, AUTH_METHODS, true)).toEqual({ kind: "move", delta: 1 });
  });
});

describe("authOverlayAction (pure reducer)", () => {
  const N = AUTH_METHODS.length;
  it("Esc cancels", () => {
    expect(authOverlayAction("", { escape: true }, 0, N)).toEqual({ kind: "cancel" });
  });
  it("digits quick-pick offered methods; digits past the end remain text", () => {
    expect(authOverlayAction("1", {}, 0, N)).toEqual({ kind: "choose", method: "apikey" });
    expect(authOverlayAction("2", {}, 0, N)).toEqual({ kind: "choose", method: "oauth" });
    expect(authOverlayAction("3", {}, 0, N)).toEqual({ kind: "choose", method: "browser-anthropic" });
    expect(authOverlayAction("4", {}, 0, N)).toEqual({ kind: "choose", method: "gateway" });
    expect(authOverlayAction("5", {}, 0, N)).toEqual({ kind: "choose", method: "reuse" });
    expect(authOverlayAction("6", {}, 0, N)).toEqual({ kind: "stray", text: "6" });
  });
  it("Enter chooses the highlighted method; with nothing moved that is the API key (X03)", () => {
    expect(authOverlayAction("", { return: true }, 0, N)).toEqual({ kind: "choose", method: "apikey" });
    expect(authOverlayAction("", { return: true }, 1, N)).toEqual({ kind: "choose", method: "oauth" });
    expect(authOverlayAction("", { return: true }, 2, N)).toEqual({ kind: "choose", method: "browser-anthropic" });
  });
  it("arrows move within bounds", () => {
    expect(authOverlayAction("", { downArrow: true }, 0, N)).toEqual({ kind: "move", delta: 1 });
    expect(authOverlayAction("", { upArrow: true }, 0, N)).toEqual({ kind: "noop" });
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

  it("shows API key, Subscription/OAuth picker, Anthropic Console, and Future AGI AI Gateway", () => {
    const { lastFrame } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={() => {}} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Reuse existing login");
    expect(frame).toContain("Use an API key");
    expect(frame).toContain("Sign in with a subscription / OAuth");
    expect(frame).toContain("Sign in to the Anthropic Console");
    expect(frame).toContain("Future AGI AI Gateway");
    expect(frame).toContain("paste a key from any supported model provider");
    expect(frame).toMatch(/▸ {2}1\. Use an API key /);
    expect(frame).toContain("connect.json");
    expect(frame).toContain("omega account login");
    expect(frame).toContain("email code");
  });
  it("choosing 2 opens the Subscription/OAuth sub-picker with native Anthropic OAuth plus direct OAuth vendors", async () => {
    const onChoose = vi.fn();
    const { stdin, lastFrame } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} />);
    stdin.write("2");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Claude Pro/Max (via local Claude Code)"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Anthropic Claude Pro/Max");
    expect(frame).toContain("Claude Pro/Max (via local Claude Code)");
    expect(frame).toContain("ChatGPT (OpenAI)");
    expect(frame).toContain("GitHub Copilot");
    expect(frame).toContain("xAI (Grok)");
    expect(frame).toContain("OpenCode");
    expect(frame).toContain("Hugging Face");
    expect(frame).toContain("Qwen Code");
    expect(frame).toContain("Moonshot (Kimi)");
    expect(frame).toContain("OpenRouter");
    expect(frame).toContain("Google Gemini / AI Ultra");
    expect(frame).toContain("GitLab Duo / Agent Platform");
    expect(frame).toContain("Snowflake Cortex");
    expect(frame).toContain("available for anthropic:");
    expect(frame).toContain("connects: via local Claude Code");
    expect(frame).toContain("works: chat · tools: no · images: no");
    expect(frame).toContain("models: catalog");
    expect(frame).toContain("limits: requires `claude` on PATH · no Omega token");
    await new Promise((r) => setTimeout(r, 25));
    stdin.write("1");
    await vi.waitFor(() => expect(onChoose).toHaveBeenCalledWith("claude-code"));
  });

  it("shows coverage for a direct subscription route", async () => {
    const { stdin, lastFrame } = render(
      <AuthOverlay theme={defaultTuiTheme} onChoose={() => {}} initialStep="oauth-providers" />
    );
    const openAiRow = OAUTH_PROVIDER_METHODS.findIndex((entry) => entry.method === "oauth-openai");
    for (let step = 0; step < openAiRow; step += 1) stdin.write("\u001b[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("models: Codex catalog"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("connects: direct OAuth");
    expect(frame).not.toContain("best-effort");
    expect(frame).toContain("works: chat · tools: yes · images: some models");
    expect(frame).toContain("limits: ChatGPT plan limits and availability apply");
  });

  it("routes a provider key that arrives immediately after the OAuth choice", async () => {
    const onChoose = vi.fn();
    const { stdin } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} />);
    stdin.write("2");
    stdin.write("3");
    await vi.waitFor(() => expect(onChoose).toHaveBeenCalledWith("oauth-openai"));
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
    stdin.write("6");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("6"));
    expect(onChoose).not.toHaveBeenCalled();
  });
});

describe("orderAuthMethods (WOW-5: lead with a login already on this machine)", () => {
  it("is the unchanged default order when nothing was detected", () => {
    expect(orderAuthMethods()).toEqual(AUTH_METHODS);
    expect(orderAuthMethods("")).toEqual(AUTH_METHODS);
  });

  it("a detected Codex login moves the reusable row directly after API key", () => {
    const ordered = orderAuthMethods("Continue with your ChatGPT (Codex) login");
    expect(ordered.map((m) => m.method)).toEqual(["apikey", "reuse", "oauth", "browser-anthropic", "gateway"]);
  });

  it("still offers every method — detection reorders, it never removes a way in", () => {
    const ordered = orderAuthMethods("Continue with your ChatGPT (Codex) login");
    expect(new Set(ordered.map((m) => m.method))).toEqual(new Set(AUTH_METHODS.map((m) => m.method)));
    expect(ordered).toHaveLength(AUTH_METHODS.length);
  });

  it("with a detected Codex store, digit 1 is API key, 2 is reuse, and 3 is OAuth", () => {
    const ordered = orderAuthMethods("Continue with your ChatGPT (Codex) login");
    expect(authOverlayAction("1", {}, 0, ordered.length, ordered)).toEqual({ kind: "choose", method: "apikey" });
    expect(authOverlayAction("2", {}, 0, ordered.length, ordered)).toEqual({ kind: "choose", method: "reuse" });
    expect(authOverlayAction("3", {}, 0, ordered.length, ordered)).toEqual({ kind: "choose", method: "oauth" });
    expect(authOverlayAction("6", {}, 0, ordered.length, ordered)).toEqual({ kind: "stray", text: "6" });
    expect(authOverlayAction("", { return: true }, 0, ordered.length, ordered)).toEqual({ kind: "choose", method: "apikey" });
  });
});

describe("AuthOverlay with a detected login", () => {
  it("renders the 5 offered rows in order with a detected reuse store", () => {
    const { lastFrame } = render(
      <AuthOverlay theme={defaultTuiTheme} onChoose={() => {}} reusableOffer="Continue with your ChatGPT (Codex) login" />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/▸ {2}1\. Use an API key /);
    expect(frame).toContain("2. Continue with your ChatGPT (Codex) login");
    expect(frame).toContain("3. Sign in with a subscription / OAuth");
    expect(frame).toContain("4. Sign in to the Anthropic Console");
    expect(frame).toContain("5. Future AGI AI Gateway");
    expect(frame).toContain("1-5 quick-pick");
  });

  it("pressing 4 chooses the Console even when Codex was detected", async () => {
    const onChoose = vi.fn();
    const { stdin } = render(
      <AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} reusableOffer="Continue with your ChatGPT (Codex) login" />
    );
    stdin.write("4");
    await vi.waitFor(() => expect(onChoose).toHaveBeenCalledWith("browser-anthropic"));
  });

  it("with or without detection, 1 and a bare Enter choose the API key (X03)", async () => {
    for (const reusableOffer of [undefined, "Continue with your ChatGPT (Codex) login"]) {
      const onChoose = vi.fn();
      const first = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} {...(reusableOffer !== undefined ? { reusableOffer } : {})} />);
      first.stdin.write("1");
      await vi.waitFor(() => expect(onChoose).toHaveBeenCalledWith("apikey"));
      first.unmount();
      const onEnter = vi.fn();
      const second = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onEnter} {...(reusableOffer !== undefined ? { reusableOffer } : {})} />);
      second.stdin.write("\r");
      await vi.waitFor(() => expect(onEnter).toHaveBeenCalledWith("apikey"));
      second.unmount();
    }
  });
});

describe("AuthOverlay typing barrier is visible", () => {
  it("after stray typing, Enter chooses nothing and the menu says why", async () => {
    const onChoose = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onStrayInput={onStrayInput} />);
    stdin.write("hi");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("your typing is kept for your message"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter did not choose"));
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

  it("y acknowledges; n, Esc and Ctrl-C go back; Enter and every other key do nothing", () => {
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

  it("shows the vendor-specific notice, where the answer is kept, and the keys", () => {
    const { lastFrame } = render(<SubscriptionTermsCard theme={defaultTuiTheme} vendor="google" notice={NOTICE} onAccept={() => {}} onDecline={() => {}} />);
    const frame = (lastFrame() ?? "").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("subscription login terms · Google Gemini / AI Ultra");
    expect(frame).toContain(`⚠ ${NOTICE}`);
    expect(frame).toContain("your acknowledgment is saved in ~/.omega/connect.json (or $OMEGA_HOME); later logins for this vendor do not ask again");
    expect(frame).toContain("y acknowledge and continue · n or esc go back");
  });

  it("names the home of a saved profile, where the acknowledgment is saved then", () => {
    const { lastFrame } = render(<SubscriptionTermsCard theme={defaultTuiTheme} vendor="google" notice={NOTICE} keyHome="/h/profiles/work" onAccept={() => {}} onDecline={() => {}} />);
    const frame = (lastFrame() ?? "").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("your acknowledgment is saved in /h/profiles/work/connect.json; later logins for this vendor do not ask again");
    expect(frame).not.toContain("~/.omega");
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
  const open = (props: { readonly openedItself?: boolean; readonly typedBefore?: boolean }) => {
    const onChoose = vi.fn();
    const onStrayInput = vi.fn();
    const onStrayErase = vi.fn();
    const onKeyText = vi.fn();
    const view = render(<AuthOverlay theme={defaultTuiTheme} onChoose={onChoose} onStrayInput={onStrayInput} onStrayErase={onStrayErase} onKeyText={onKeyText} {...props} />);
    return { ...view, onChoose, onStrayInput, onStrayErase, onKeyText };
  };

  it("keeps a digit pressed for the screen before it as text, and lets that Enter go", async () => {
    const menu = open({ openedItself: true });
    menu.stdin.write("\r");
    menu.stdin.write("3");
    await vi.waitFor(() => expect(menu.onStrayInput).toHaveBeenCalledWith("3"));
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    menu.stdin.write(" ");
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("Enter did not choose"));
    expect(menu.onChoose).not.toHaveBeenCalled();
  });

  it.each([["3", "browser-anthropic"], ["\r", "apikey"]])("takes %j once it has been on screen for a moment", async (key, method) => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200); // the clock starts when the first frame is drawn
    menu.stdin.write(key);
    await vi.waitFor(() => expect(menu.onChoose).toHaveBeenCalledWith(method));
  });

  it.each([["after it", ["3", "\x7f"]], ["in one read", ["3\x7f"]]])("Backspace takes a digit back that has not chosen yet: %s", async (_name, reads) => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of reads) { menu.stdin.write(read); await pause(20); }
    await pause(TYPING_PAUSE_MS + 100);
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput).not.toHaveBeenCalled();
    expect(menu.onStrayErase).not.toHaveBeenCalled();
    menu.stdin.write("\r"); // Enter takes the highlighted row, not the third
    await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([["apikey"]]));
  });

  it("a digit that is left after a Backspace starts no sign-in: it is text", async () => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of ["3", "r", "\x7f"]) { menu.stdin.write(read); await pause(20); }
    await pause(TYPING_PAUSE_MS + 100);
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput.mock.calls).toEqual([["3"]]);
    menu.stdin.write("\x7f"); // the next one takes that text back too
    await vi.waitFor(() => expect(menu.onStrayErase).toHaveBeenCalledTimes(1));
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("Enter did not choose"));
    expect(menu.onChoose).not.toHaveBeenCalled();
  });

  it("a key whose first character was corrected still goes to the key field only", async () => {
    const menu = open({ openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of ["1", "d", "\x7f", "sk-", "fake"]) { menu.stdin.write(read); await pause(20); }
    await vi.waitFor(() => expect(menu.onChoose.mock.calls).toEqual([["apikey"]]));
    expect(menu.onKeyText.mock.calls.map(([part]) => part as string).join("")).toBe("sk-fake");
    expect(menu.onStrayInput).not.toHaveBeenCalled();
  });

  it("Backspace edits only text that was typed at the menu", async () => {
    const menu = open({});
    menu.stdin.write("\x7f");
    await pause(30);
    expect(menu.onStrayErase).not.toHaveBeenCalled();
    menu.stdin.write("hi");
    await vi.waitFor(() => expect(menu.onStrayInput).toHaveBeenCalledWith("hi"));
    menu.stdin.write("\x7f");
    await vi.waitFor(() => expect(menu.onStrayErase).toHaveBeenCalledTimes(1));
  });

  it("takes a digit at once when the person asked for it", async () => {
    const menu = open({});
    menu.stdin.write("3");
    await vi.waitFor(() => expect(menu.onChoose).toHaveBeenCalledTimes(1));
  });

  it("does not take the rest of a message that was begun before it", async () => {
    const menu = open({ openedItself: true, typedBefore: true });
    expect(menu.lastFrame()).toContain("your typing is kept for your message");
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    menu.stdin.write("3");
    await vi.waitFor(() => expect(menu.onStrayInput).toHaveBeenCalledWith("3"));
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("Enter did not choose"));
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
    expect(menu.lastFrame()).toContain("Enter did not choose");
  });

  it.each([
    ["a marked paste", ["1", "\u001b[200~sk-fake-0123456789\u001b[201~"]],
    ["a paste without marks", ["1", "sk-fake-0123456789"]],
    ["one character at a time", ["1", ..."sk-fake-0123456789"]],
    ["pieces, some after the field was chosen", ["1", "sk-fake-", "wait", "0123456789"]],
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
    ["with a space before it", ["1", "\u001b[200~Bearer sk-fake-0123456789\u001b[201~"], false],
    ["behind the digit of another row", ["3", "sk-fake-0123456789"], false],
    ["without a digit", ["sk-fake-0123456789"], false],
    ["without a digit, in a menu that was asked for", ["sk-fake-0123456789"], true],
    ["in two short reads", ["sk-fake-0", "123456789"], false],
    ["in two short reads, in a menu that was asked for", ["sk-fake-0", "123456789"], true],
    ["with a short end in its own read", ["sk-fake-0123456789", "abcdef"], true],
    ["marked, in two short reads", ["\u001b[200~sk-fake-0", "123456789\u001b[201~"], true],
  ])("a long word pasted at the menu is not handed to the message box: %s", async (_name, reads, asked) => {
    const menu = open(asked ? {} : { openedItself: true });
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of reads) { menu.stdin.write(read); await pause(20); }
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("that text is not kept"));
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput).not.toHaveBeenCalled();
    expect(menu.onKeyText).not.toHaveBeenCalled();
  });

  it.each([
    ["one read", ["fix the tests"], "fix the tests"],
    ["two reads inside a word", ["fix the te", "sts of the parser"], "fix the tests of the parser"],
    ["two reads and a letter", ["fix ", "th", "e"], "fix the"],
  ])("a sentence that comes in pieces is kept whole: %s", async (_name, reads, text) => {
    const menu = open({});
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of reads) { menu.stdin.write(read); await pause(20); }
    menu.stdin.write("\r");
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("Enter did not choose"));
    expect(menu.onChoose).not.toHaveBeenCalled();
    expect(menu.onStrayInput.mock.calls.map(([part]) => part as string).join("")).toBe(text);
  });

  it.each([
    ["text", ["fix the te"], "fix the te"],
    ["a word that may be a key", ["sk-fake-0", "123456789"], ""],
  ])("what still waits when the menu goes away is kept only when it is text: %s", async (_name, reads, text) => {
    const menu = open({});
    await pause(CONSENT_SHORTCUT_ARM_MS + 200);
    for (const read of reads) { menu.stdin.write(read); await pause(20); }
    menu.unmount();
    expect(menu.onStrayInput.mock.calls.map(([part]) => part as string).join("")).toBe(text);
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
    await vi.waitFor(() => expect(menu.lastFrame()).toContain("sign in with a subscription / OAuth"), { timeout: TYPING_PAUSE_MS / 2 });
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
