import { connect, createServer, type AddressInfo } from "node:net";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { TYPING_PAUSE_MS } from "./typing-pause.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { oauthMethodToVendor } from "./auth-menu-offers.js";
import { OAUTH_PROVIDER_METHODS } from "./components/AuthOverlay.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { refuseEnvKey } from "../unnamed-model.js";
import { FIRST_RUN_LOGIN_MENU_LINE } from "./first-run-login.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  NO_PENDING_LOGIN_LINE,
  formatLoginCancelledLine,
  formatLoginTimedOutLine,
  type PendingLoginInfo,
} from "./pending-login.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type {
  ChatTuiController,
  TuiEventHandlers,
  TuiModelOption,
  TuiOAuthLoginResult,
  TuiOAuthLoginWaitHooks,
  TuiStatus,
} from "./types.js";

/**
 * The owner's report, in the App (rendered by the real Ink):
 *   (a) a browser login that waits shows ONE status line with its elapsed time and the way out; Esc on an empty
 *       prompt or `/login cancel` stops it, and the TUI says so; a timeout says what happened and how to retry;
 *   (b) adding a provider is findable: the prompt hint names /login while no model is connected, and on a first
 *       run with nothing to talk to the login menu opens by itself (after the trust card, never over it).
 * A scripted controller stands in for the live one (`live-controller-oauth-cancel.test.ts` drives the real
 * flow): its `loginOAuth` reports the waiting step through `onWaiting` and settles when cancelled.
 */

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ESC = "\u001B";
const KEYLESS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
  keylessFallback: true,
};
// As the live controller lists them: the offline echo is always "configured", and is not a model to talk to.
const NOTHING_CONFIGURED: readonly TuiModelOption[] = [
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
  {
    vendor: "anthropic",
    label: "Anthropic",
    defaultModel: "claude-opus-4-8",
    configured: false,
    via: "none",
  },
  { vendor: "echo", label: "echo", defaultModel: "echo", configured: true, via: "local" },
];
const CHATGPT: PendingLoginInfo = { vendor: "openai", label: "ChatGPT (OpenAI)", flow: "browser" };

const flat = (frame: string | undefined): string =>
  (frame ?? "")
    .replace(/[│╭╮╰╯─]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
const settle = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Scripted {
  readonly controller: ChatTuiController;
  readonly calls: string[];
  /** End the waiting login as the flow does when the browser never calls back. */
  timeOut(): void;
}

function scriptedController(options: readonly TuiModelOption[] = NOTHING_CONFIGURED): Scripted {
  const calls: string[] = [];
  let settleLogin: ((result: TuiOAuthLoginResult) => void) | undefined;
  const controller: ChatTuiController = {
    start(h: TuiEventHandlers) {
      h.onModelOptions(options);
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit(text: string) {
      calls.push(`submit:${text}`);
    },
    interrupt() {},
    resolveApproval() {},
    async loginOAuth(vendor: string, hooks?: TuiOAuthLoginWaitHooks) {
      calls.push(`login:${vendor}`);
      hooks?.onProceed?.();
      hooks?.onWaiting?.(CHATGPT);
      return await new Promise<TuiOAuthLoginResult>((resolve) => {
        settleLogin = resolve;
      });
    },
    cancelOAuthLogin() {
      calls.push("cancel");
      const pending = settleLogin;
      if (pending === undefined) return { cancelled: false };
      settleLogin = undefined;
      // The real flow settles once its listener has closed: a moment later, not inside the key handler.
      setImmediate(() =>
        pending({ ok: false, cancelled: true, reason: formatLoginCancelledLine(CHATGPT) }),
      );
      return { cancelled: true, vendor: "openai" };
    },
  };
  return {
    controller,
    calls,
    timeOut() {
      const pending = settleLogin;
      settleLogin = undefined;
      pending?.({ ok: false, timedOut: true, reason: formatLoginTimedOutLine(CHATGPT, 300_000) });
    },
  };
}

/** Type a slash line and submit it: Esc closes the slash panel the line opened (only when one is up), then Enter. */
async function submitSlashLine(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  line: string,
): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settle();
  const panelOpen = /(?:· esc(?: dismiss)?|Esc back)\s*$/mu;
  if (panelOpen.test(lastFrame() ?? "")) {
    stdin.write(ESC);
    // Return this soon after an Esc is Alt+Enter, a new line, and the time counts from when the app handles the Esc.
    // So wait until it has closed the panel, and only then for that time to pass.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(panelOpen));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
  }
  stdin.write("\r");
}

/** The OAuth menu's quick-pick digit for `vendor`, read from the menu itself (its order changes as providers are added). */
function oauthProviderDigit(vendor: string): string {
  const index = OAUTH_PROVIDER_METHODS.findIndex(
    (entry) => oauthMethodToVendor(entry.method) === vendor,
  );
  expect(index, `${vendor} is in the OAuth menu`).toBeGreaterThanOrEqual(0);
  return String(index + 1);
}

/** `/login` → "Sign in with a subscription / OAuth" → ChatGPT: the scripted browser login starts waiting. */
async function startChatGptLogin(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  await submitSlashLine(stdin, lastFrame, "/login");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
  await settle();
  stdin.write("2");
  await vi.waitFor(() =>
    expect(lastFrame() ?? "").toContain("sign in with a subscription / OAuth"),
  );
  await settle();
  stdin.write(oauthProviderDigit("openai"));
}

describe("a waiting browser login: visible status, Esc and /login cancel, honest timeout", () => {
  it("shows one status line while it waits; Esc on an empty prompt cancels it and the TUI says so", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await startChatGptLogin(stdin, lastFrame);
    await vi.waitFor(() => expect(calls).toContain("login:openai"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toMatch(
        /waiting for ChatGPT \(OpenAI\) browser login · 0:0\d/u,
      ),
    );
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain(
        "ChatGPT (OpenAI) browser login cancelled — closed the sign-in listener; nothing was stored. /login to start again.",
      ),
    );
    expect(flat(lastFrame())).not.toContain("waiting for");
    // Nothing else happened with that Esc: no message was sent and no draft was rewound.
    expect(calls.filter((call) => call.startsWith("submit:"))).toEqual([]);
  });

  it("`/login cancel` stops it the same way", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await startChatGptLogin(stdin, lastFrame);
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("waiting for ChatGPT (OpenAI) browser login"),
    );
    await settle();
    await submitSlashLine(stdin, lastFrame, "/login cancel");
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("ChatGPT (OpenAI) browser login cancelled"),
    );
    expect(flat(lastFrame())).not.toContain("waiting for");
    expect(flat(lastFrame())).not.toContain("log in / add a provider");
  });

  it("`/login cancel` with nothing waiting says so and opens no menu", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/login cancel");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(NO_PENDING_LOGIN_LINE));
    expect(calls).toEqual(["cancel"]);
    expect(flat(lastFrame())).not.toContain("log in / add a provider");
  });

  it("a login that runs out of time says what happened and how to try again, and the status line goes", async () => {
    const scripted = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={scripted.controller} initialStatus={KEYLESS} columns={120} />,
    );
    await startChatGptLogin(stdin, lastFrame);
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("waiting for ChatGPT (OpenAI) browser login"),
    );
    scripted.timeOut();
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain(
        "ChatGPT (OpenAI) browser login timed out after 5:00 — the browser never called back; nothing was stored. Type /login to try again (it starts a fresh sign-in), or use an API key.",
      ),
    );
    expect(flat(lastFrame())).not.toContain("waiting for");
  });
});

describe("a waiting browser login during first-run setup", () => {
  it("the setup guide stands aside while it waits, so Esc stops the login (not setup); the guide comes back after", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 200)); // the menu opened by itself
    stdin.write("2");
    await vi.waitFor(() =>
      expect(lastFrame() ?? "").toContain("sign in with a subscription / OAuth"),
    );
    await new Promise((resolve) => setTimeout(resolve, TYPING_PAUSE_MS + 50)); // each choice is pressed alone
    stdin.write(oauthProviderDigit("openai"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("waiting for ChatGPT (OpenAI) browser login"),
    );
    expect(flat(lastFrame())).not.toMatch(/how do you want to start/i);
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("ChatGPT (OpenAI) browser login cancelled"),
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/how do you want to start/i));
    // Setup was not closed by that Esc: nothing says it will not open again.
    expect(flat(lastFrame())).not.toContain("won't auto-open again");
  });

  it("a login started from a later setup step comes back to that step, not the start (progress is kept)", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
    await settle();
    stdin.write(ESC); // back to the guide
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/how do you want to start/i));
    await settle();
    stdin.write("2"); // "look around first": the guided tour, welcome step
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("your terminal agent"));
    await settle();
    stdin.write("\r"); // → the login step
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("press Enter (or L) to connect a model"),
    );
    await settle();
    stdin.write("\r"); // the login step's Enter opens the login menu
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
    await settle();
    stdin.write("2");
    await vi.waitFor(() =>
      expect(lastFrame() ?? "").toContain("sign in with a subscription / OAuth"),
    );
    await new Promise((resolve) => setTimeout(resolve, TYPING_PAUSE_MS + 50)); // each choice is pressed alone
    stdin.write(oauthProviderDigit("openai"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("waiting for ChatGPT (OpenAI) browser login"),
    );
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("press Enter (or L) to connect a model"),
    );
    expect(flat(lastFrame())).not.toMatch(/how do you want to start/i);
  });
});

describe("finding where to connect a model", () => {
  it("with no model connected, the prompt hint and the status bar both name /login", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("type a task, or /login to connect a model"),
    );
    expect(flat(lastFrame())).toContain("offline echo — /login to connect a model");
  });

  it("with a model connected, the prompt hint stays the plain one", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...KEYLESS, model: "gpt-5.5", keylessFallback: false }}
        columns={100}
      />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("type a task, or /help"));
    expect(flat(lastFrame())).not.toContain("/login to connect a model");
  });

  it("the /model picker's last row connects another provider and opens the login menu", async () => {
    const { controller } = scriptedController([
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
      {
        vendor: "anthropic",
        label: "Anthropic",
        defaultModel: "claude-opus-4-8",
        configured: false,
        via: "none",
      },
    ]);
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...KEYLESS, model: "gpt-5.5", keylessFallback: false, vendor: "openai" }}
        columns={100}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/\b[1-9]\. Connect another provider/));
    await settle();
    stdin.write(/\b([1-9])\. Connect another provider/.exec(lastFrame() ?? "")![1]!);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
  });

  it("first run with nothing to talk to: the login menu opens by itself, with one line; Esc shows the setup guide", async () => {
    const { controller } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
    expect(flat(lastFrame())).toContain(FIRST_RUN_LOGIN_MENU_LINE);
    expect(flat(lastFrame())).not.toMatch(/how do you want to start/i);
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/how do you want to start/i));
    expect(lastFrame() ?? "").not.toContain("log in / add a provider");
  });

  it("without the first-run decision (setup dismissed before, or a login exists) setup opens as before", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} onboarding />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/how do you want to start/i));
    await settle(150);
    expect(lastFrame() ?? "").not.toContain("log in / add a provider");
    expect(flat(lastFrame())).not.toContain(FIRST_RUN_LOGIN_MENU_LINE);
  });

  it("the directory-trust card is asked first; the login menu opens only once it is answered", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-app-first-login-"));
    scratch.push(ws);
    const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
    const { controller } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
        workspaceRoot={ws}
        env={env}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/i));
    await settle(150);
    expect(lastFrame() ?? "").not.toContain("log in / add a provider");
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/trust check/i));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
  });
});

describe("typing when the login menu opens by itself", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const open = async () => {
    const { controller } = scriptedController();
    const saved: string[] = [];
    const consoles = vi.fn(async () => ({ url: "https://console.example" }));
    Object.assign(controller, {
      openAnthropicConsole: consoles,
      loginApiKey: async (vendor: string, key: string) => { saved.push(`${vendor} ${key}`); return { ok: true }; },
    });
    const view = render(<ChatApp controller={controller} initialStatus={KEYLESS} columns={100} onboarding autoOpenLoginMenu />);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("log in / add a provider"));
    const type = async (text: string, gap: number): Promise<void> => {
      for (const key of text) { view.stdin.write(key); await pause(gap); }
    };
    return { ...view, saved, consoles, type };
  };

  it.each([0, 500, 700, 900, 1_300])("a sentence that begins with a digit %i ms after the menu starts no sign-in and saves nothing", async (delay) => {
    const { lastFrame, stdin, saved, consoles, type } = await open();
    await pause(delay);
    await type("3 bugs to fix\r", 40);
    await pause(TYPING_PAUSE_MS + 150);
    expect(consoles).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
    expect(lastFrame()).toContain("log in / add a provider");
    stdin.write(ESC);
    await pause(150);
    stdin.write(ESC);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("3 bugs to fix"));
  });

  it("a key typed right after a sentence does not choose, also when the menu has been on screen for long", async () => {
    const { lastFrame, stdin, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 150);
    stdin.write("\u001b[C"); // any key, just before the digit
    await pause(TYPING_PAUSE_MS / 3);
    stdin.write("3");
    await pause(TYPING_PAUSE_MS + 150);
    expect(consoles).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("your typing is kept for your message");
  });

  it("a digit pressed alone chooses its row, and a pasted key is saved by its own Enter", async () => {
    const { lastFrame, stdin, saved, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("3");
    await vi.waitFor(() => expect(lastFrame()).toContain("enter an API key"));
    expect(consoles).toHaveBeenCalledTimes(1);
    stdin.write("\u001b[200~sk-ant-fake\u001b[201~");
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("press Enter again to save the key"));
    expect(saved).toEqual([]);
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write("\r");
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatch(/ sk-ant-fake$/);
  });

  it("a service with its own address is one of the ways to sign in: its questions stand in the chat and in the message box", async () => {
    const { lastFrame, stdin } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    const digit = /(\d)\. Another service with its own address/u.exec(lastFrame() ?? "")?.[1];
    stdin.write(digit!);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("the address, then Enter"));
    expect(flat(lastFrame())).toContain("Add another service. First its address:");
    expect(flat(lastFrame())).not.toMatch(/how do you want to start|log in \/ add a provider/i);
  });

  it("Esc in the key field goes one step back, to the ways to sign in", async () => {
    const { lastFrame, stdin, saved } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame()).toContain("enter an API key"));
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toContain("log in / add a provider"));
    expect(lastFrame()).not.toContain("enter an API key");
    expect(flat(lastFrame())).not.toMatch(/how do you want to start/i);
    expect(saved).toEqual([]);
  });

  const KEY = "sk-fake-0123456789abcdef";
  const marked = (text: string): string => `\u001b[200~${text}\u001b[201~`;

  it.each([50, 150, 250, 350, 500].flatMap((gap) => [[gap, "marked"], [gap, "unmarked"]] as const))("a key pasted %i ms after the digit of its row is hidden and saved by its own Enter (%s)", async (gap, kind) => {
    const { frames, lastFrame, stdin, saved } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("1");
    await pause(gap);
    stdin.write(kind === "marked" ? marked(KEY) : KEY);
    await vi.waitFor(() => expect(lastFrame()).toContain("key: •"));
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write("\r");
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.endsWith(` ${KEY}`)).toBe(true);
    expect(frames.join("")).not.toContain("sk-fake");
  });

  it.each([
    ["a marked paste with a word before it", [marked(`Bearer ${KEY}`)]],
    ["a paste with a word before it", [`Bearer ${KEY}`]],
    ["a paste with a word behind it", [`${KEY} (new)`]],
    ["typed with one space in it", [..."sk-fake 0123456789abcdef"]],
    ["a few words, then a paste", ["a ", "b ", KEY]],
    ["a sentence", [..." bugs to fix"]],
    ["a sentence in pieces", ["bug", "s to", " fix"]],
  ])("text with a space in the key field is not saved and never shown, with Enter or with Esc: %s", async (_name, reads) => {
    for (const last of ["\r", ESC]) {
      const { frames, lastFrame, stdin, saved, unmount } = await open();
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write("1");
      await vi.waitFor(() => expect(lastFrame()).toContain("enter an API key"));
      for (const read of reads) { stdin.write(read); await pause(10); }
      await pause(TYPING_PAUSE_MS + 100);
      stdin.write(last);
      if (last === "\r") {
        await vi.waitFor(() => expect(flat(lastFrame())).toContain("a key has no spaces"));
        stdin.write(ESC);
      }
      await vi.waitFor(() => expect(lastFrame()).not.toContain("enter an API key"));
      await pause(150);
      stdin.write(ESC);
      await pause(150);
      expect(saved).toEqual([]);
      expect(frames.join("")).not.toMatch(/sk-fake|0123456789|bugs/u);
      unmount();
    }
  });

  it.each([120, 290])("a sentence typed with %i ms between its keys stays a message", async (gap) => {
    const { lastFrame, saved, consoles, type } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    await type("1 bug to fix", gap);
    await pause(TYPING_PAUSE_MS + 100);
    expect(lastFrame()).not.toContain("enter an API key");
    expect(flat(lastFrame())).toContain("1 bug to fix");
    expect(consoles).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  }, 20_000);

  it("a sentence stays text when the machine is busy after its first digit", async () => {
    const { lastFrame, stdin, saved, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    const terminal = createServer((socket) => { socket.on("data", (typed) => stdin.write(String(typed))); });
    await new Promise<void>((ready) => { terminal.listen(0, "127.0.0.1", ready); });
    const typing = connect((terminal.address() as AddressInfo).port, "127.0.0.1");
    try {
      typing.write("3");
      await pause(100);
      await new Promise<void>((done) => {
        // Drawing keeps the chat busy here: the menu's timer is then due before the text that waits is read.
        setImmediate(() => {
          typing.write(" bugs to fix");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TYPING_PAUSE_MS + 100);
          done();
        });
      });
      await pause(TYPING_PAUSE_MS + 200);
      expect(consoles).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
      expect(flat(lastFrame())).toContain("3 bugs to fix");
    } finally {
      typing.destroy();
      terminal.close();
    }
  });
});

describe("a chat with no model connected", () => {
  it("the menu a first message opens takes the text still being typed as text, never as a choice", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toContain("submit:hello"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("log in / add a provider"));
    for (const key of ["2", " ", "f", "i", "l", "e", "s"]) stdin.write(key);
    await settle(TYPING_PAUSE_MS + 200);
    expect(flat(lastFrame())).toContain("log in / add a provider");
    expect(flat(lastFrame())).not.toContain("sign in with a subscription / OAuth ·");
    expect(calls).toEqual(["submit:hello"]);
    stdin.write(ESC);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("2 files"));
  });

  it("after a no to a key of the environment, the setup guide starts with connecting a model, not with that key", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-refused-key-"));
    scratch.push(home);
    const env = { ...process.env, OMEGA_HOME: home, OPENAI_API_KEY: "fake-env-key" };
    const withKey: readonly TuiModelOption[] = NOTHING_CONFIGURED.map((option) =>
      option.vendor === "openai" ? { ...option, configured: true, via: "env" } : option,
    );
    const open = async (): Promise<string> => {
      const { lastFrame } = render(
        <ChatApp
          controller={scriptedController(withKey).controller}
          initialStatus={KEYLESS}
          columns={100}
          env={env}
          onboarding
        />,
      );
      await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/how do you want to start/i));
      await settle();
      return flat(lastFrame());
    };
    expect(await open()).toContain("use OpenAI");
    refuseEnvKey(env, "OPENAI_API_KEY");
    const after = await open();
    expect(after).toContain("connect a model");
    expect(after).not.toContain("use OpenAI");
  });
});

it("/logout never makes a Google account the default provider: the chat cannot run on it", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-logout-default-"));
  scratch.push(home);
  const store = new OmegaConnectStore({ dir: home });
  const secret = new RedactedSecret("placeholder-value");
  await store.setCredential({ vendor: "google", authMode: "oauth", secret });
  await store.setCredential({ vendor: "groq", authMode: "apiKey", secret });
  await store.setCredential({ vendor: "openai", authMode: "apiKey", secret });
  const config = path.join(home, "config.json");
  writeFileSync(config, JSON.stringify({ backend: "openai" }));
  const { controller } = scriptedController();
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={controller}
      initialStatus={KEYLESS}
      columns={100}
      env={{ HOME: home, OMEGA_HOME: home }}
    />,
  );
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  await submitSlashLine(stdin, lastFrame, "/logout openai");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Confirm sign-out"));
  await promptTakesEnter();
  stdin.write("1");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Signed out"));
  expect((JSON.parse(readFileSync(config, "utf8")) as { backend?: unknown }).backend).toBe("groq");
});

it("/login takes a name people type, such as chatgpt, for its provider", async () => {
  const { controller } = scriptedController();
  const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  await submitSlashLine(stdin, lastFrame, "/login chatgpt");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain('connect "openai"'));
  expect(flat(lastFrame())).not.toContain("Unsupported vendor");
});
