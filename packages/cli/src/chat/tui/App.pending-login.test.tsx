import http from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { TYPING_PAUSE_MS } from "./typing-pause.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { FIELD_HINT } from "./components/choice-hint.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { refuseEnvKey } from "../unnamed-model.js";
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
 *       prompt stops it and goes back to the plans, `/login cancel` stops it and stays in the chat, and the TUI says
 *       so; a timeout says what happened and how to retry;
 *   (b) connecting a model is findable: the prompt hint names /login while none is connected, and on a first
 *       run with nothing to talk to the ways to connect open by themselves (after the trust card, never over it).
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

/** The ways to connect a model. */
const WAYS = "Future AGI gateway"; // the last of the ways: the box below says "First connect a model" too
const PLANS = "Which account do you have?";
/** The guide with its six steps, which only `/getstarted` and a launch that asks for it open. */
const GUIDE = /step \d\/6/u;
/** The mark and what stands behind it. */
const marked = (frame: string | undefined): string =>
  // What was sent stands in the chat with the same mark, and what is kept for the message below the list.
  (frame ?? "").split("\n").filter((line) => line.includes("❯") && !/kept for your message|looks like a key/u.test(line)).at(-1)?.replace("❯", "").trim() ?? "";

/** In the list of plans, or of companies: type the name, then Enter. */
async function chooseByName(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  name: string,
): Promise<void> {
  await settle(); // the list takes keys a moment after it is drawn
  stdin.write(name);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`Search: ${name}`));
  await vi.waitFor(() => expect(marked(lastFrame())).toMatch(new RegExp(`^${name.replace(/[()]/gu, "\\$&")}`, "u")));
  stdin.write("\r");
}

/** `/login` → "Sign in with ChatGPT, Claude or another account" → ChatGPT: the scripted browser login starts waiting. */
async function startChatGptLogin(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
  await submitSlashLine(stdin, lastFrame, "/login");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
  await settle();
  stdin.write("1");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(PLANS));
  await settle();
  await chooseByName(stdin, lastFrame, "ChatGPT (OpenAI)");
}

describe("a waiting browser login: visible status, Esc and /login cancel, honest timeout", () => {
  it("shows one status line while it waits; Esc on an empty prompt cancels it, the TUI says so, and the plans are there again", async () => {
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
        "ChatGPT (OpenAI) browser login cancelled — closed the sign-in listener; nothing was stored.",
      ),
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(PLANS));
    expect(marked(lastFrame())).toBe("ChatGPT (OpenAI)");
    expect(flat(lastFrame())).not.toContain("waiting for");
    // Nothing else happened with that Esc: no message was sent and no draft was rewound.
    expect(calls.filter((call) => call.startsWith("submit:"))).toEqual([]);
  });

  it("`/login cancel` stops it too, and stays in the chat", async () => {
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
    expect(flat(lastFrame())).toContain("/login to start again.");
    expect(flat(lastFrame())).not.toContain("waiting for");
    expect(flat(lastFrame())).not.toContain(WAYS);
    expect(flat(lastFrame())).not.toContain(PLANS);
  });

  it("`/login cancel` with nothing waiting says so and opens no menu", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, "/login cancel");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(NO_PENDING_LOGIN_LINE));
    expect(calls).toEqual(["cancel"]);
    expect(flat(lastFrame())).not.toContain(WAYS);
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
  it("the ways to connect stand aside while it waits, so Esc stops the login, and only the login", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        detectReusableLogins={() => []}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 200)); // the menu opened by itself
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(PLANS));
    await chooseByName(stdin, lastFrame, "ChatGPT (OpenAI)");
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("waiting for ChatGPT (OpenAI) browser login"),
    );
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(flat(lastFrame())).not.toContain(PLANS);
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("ChatGPT (OpenAI) browser login cancelled"),
    );
    // One Esc is one step: back to the plans, never to the setup guide, which nobody opened.
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(PLANS));
    await settle();
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(flat(lastFrame())).not.toContain("won't auto-open again");
  });

  it("a login started from a later setup step comes back to that step, not the start (progress is kept)", async () => {
    const step = "Omega needs a model to answer";
    const ways = "Paste an API key"; // the step has a line "Connect a model" of its own
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        detectReusableLogins={() => []}
      />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("your terminal agent"));
    await settle();
    stdin.write("\r"); // → the login step
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(step));
    await settle();
    stdin.write("\r"); // its marked line opens the ways to connect
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ways));
    await settle();
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(PLANS));
    await chooseByName(stdin, lastFrame, "ChatGPT (OpenAI)");
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("waiting for ChatGPT (OpenAI) browser login"),
    );
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    for (const back of [PLANS, ways]) {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(back));
      await settle();
      stdin.write(ESC);
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(step));
    expect(lastFrame() ?? "").not.toContain(ways);
    expect(lastFrame() ?? "").toContain("step 2/6");
  });
});

describe("finding where to connect a model", () => {
  it("with no model connected, the prompt hint names /login and the row below says that there is none", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("First connect a model: /login"),
    );
    expect(flat(lastFrame())).toContain("no model yet");
    expect(flat(lastFrame())).not.toContain("offline echo");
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
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("What should we do?"));
    expect(flat(lastFrame())).not.toContain("/login to connect a model");
  });

  it("the last line of /model opens the ways to connect, and Esc there comes back to the models", async () => {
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    await settle();
    stdin.write("\u001b[A"); // Up on the first line goes to the last one
    await vi.waitFor(() => expect(marked(lastFrame())).toBe("Connect another account or service"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
  });

  it("first run with nothing to talk to: the ways to connect open by themselves; Esc gives the message box", async () => {
    const { controller } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        detectReusableLogins={() => []}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/What should we do\?|First connect a model/u));
    expect(lastFrame() ?? "").not.toContain(WAYS);
    expect(flat(lastFrame())).not.toMatch(GUIDE);
  });

  it("a login of another program, or a server of this computer, that was found is a line of that menu", async () => {
    const { controller } = scriptedController([
      ...NOTHING_CONFIGURED,
      { vendor: "ollama", label: "Ollama (local)", defaultModel: "qwen3:4b", configured: true, via: "local" },
    ]);
    const { lastFrame } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        detectReusableLogins={() => ["codex", "claude-code"]}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    expect(lastFrame() ?? "").toContain("Use a login found on this computer: Codex, Claude Code");
    expect(lastFrame() ?? "").toContain("Use a model on this computer: Ollama");
    expect(flat(lastFrame())).not.toMatch(GUIDE);
  });

  it("without the first-run decision (setup dismissed before, or a login exists) setup opens as before", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} onboarding />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(GUIDE));
    await settle(150);
    expect(lastFrame() ?? "").not.toContain(WAYS);
  });

  it("the directory-trust card is asked first; the ways to connect open only once it is answered", async () => {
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await settle(150);
    expect(lastFrame() ?? "").not.toContain(WAYS);
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
  });
});

describe("typing when the ways to connect open by themselves", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const open = async () => {
    const { controller } = scriptedController();
    const saved: string[] = [];
    const consoles = vi.fn(async () => ({ url: "https://console.example" }));
    Object.assign(controller, {
      openAnthropicConsole: consoles,
      loginApiKey: async (vendor: string, key: string) => { saved.push(`${vendor} ${key}`); return { ok: true }; },
    });
    const view = render(<ChatApp controller={controller} initialStatus={KEYLESS} columns={100} onboarding autoOpenLoginMenu detectReusableLogins={() => []} />);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain(WAYS));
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
    expect(lastFrame()).toContain(WAYS);
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).not.toContain(WAYS));
    expect(flat(lastFrame())).toContain("3 bugs to fix");
    expect(flat(lastFrame())).not.toMatch(GUIDE);
  });

  it("a key typed right after a sentence does not choose, also when the menu has been on screen for long", async () => {
    const { lastFrame, stdin, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 150);
    stdin.write("\u001b[C"); // any key, just before the digit
    await pause(TYPING_PAUSE_MS / 3);
    stdin.write("3");
    await pause(TYPING_PAUSE_MS + 150);
    expect(consoles).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("What you type is your message. Enter sends it.");
    expect(lastFrame()).not.toContain("Its address");
  });

  it("a digit pressed alone chooses its line, and a pasted key is saved by its own Enter", async () => {
    const { lastFrame, stdin, saved, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame()).toContain(PLANS));
    await chooseByName(stdin, lastFrame, "Anthropic Console");
    await vi.waitFor(() => expect(lastFrame()).toContain(FIELD_HINT));
    expect(consoles).toHaveBeenCalledTimes(1);
    stdin.write("\u001b[200~sk-ant-fake\u001b[201~");
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Press Enter again to save the key"));
    expect(saved).toEqual([]);
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write("\r");
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toBe("anthropic sk-ant-fake");
  });

  it("a service with its own address is one of the ways: its questions stand in the place of the message box, and Esc goes back one by one", async () => {
    const { lastFrame, stdin } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("3");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Its address, for example"));
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(lastFrame()).not.toContain(WAYS);
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toContain(WAYS));
    expect(marked(lastFrame())).toBe("Another service with its own address");
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toMatch(/What should we do\?|First connect a model/u));
    expect(flat(lastFrame())).not.toMatch(GUIDE);
  });

  it("Esc in the key field goes one step back, to the ways to connect", async () => {
    const { lastFrame, stdin, saved } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await vi.waitFor(() => expect(lastFrame()).toContain(FIELD_HINT));
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toContain(WAYS));
    expect(marked(lastFrame())).toBe("Paste an API key");
    expect(lastFrame()).not.toContain(FIELD_HINT);
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(saved).toEqual([]);
  });

  const KEY = "sk-fake-0123456789abcdef";
  const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`;

  it.each([50, 150, 250, 350, 500].flatMap((gap) => [[gap, "marked"], [gap, "unmarked"]] as const))("a key pasted %i ms after the digit of its line is hidden and saved by its own Enter (%s)", async (gap, kind) => {
    const { frames, lastFrame, stdin, saved } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await pause(gap);
    stdin.write(kind === "marked" ? pasted(KEY) : KEY);
    await vi.waitFor(() => expect(lastFrame()).toContain("❯ •"));
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write("\r");
    // A bare `sk-` belongs to several companies, so nothing is saved before the person names one.
    await vi.waitFor(() => expect(lastFrame()).toContain("Which company is this key from?"));
    expect(saved).toEqual([]);
    await chooseByName(stdin, lastFrame, "DeepSeek");
    await vi.waitFor(() => expect(saved).toEqual([`deepseek ${KEY}`]));
    expect(frames.join("")).not.toContain("sk-fake");
  });

  it.each([
    ["a marked paste with a word before it", [pasted(`Bearer ${KEY}`)]],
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
      stdin.write("2");
      await vi.waitFor(() => expect(lastFrame()).toContain(FIELD_HINT));
      for (const read of reads) { stdin.write(read); await pause(10); }
      await pause(TYPING_PAUSE_MS + 100);
      stdin.write(last);
      if (last === "\r") {
        await vi.waitFor(() => expect(flat(lastFrame())).toContain("A key has no spaces"));
        stdin.write(ESC);
      }
      await vi.waitFor(() => expect(lastFrame()).toContain(WAYS));
      await pause(150);
      stdin.write(ESC);
      await vi.waitFor(() => expect(lastFrame()).toMatch(/What should we do\?|First connect a model/u));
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
    expect(lastFrame()).toContain(WAYS);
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
      expect(lastFrame()).toContain(WAYS);
      expect(flat(lastFrame())).toContain("3 bugs to fix");
    } finally {
      typing.destroy();
      terminal.close();
    }
  });
});

describe("after every way in", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  afterEach(() => vi.unstubAllEnvs());
  /** A chat that lists what was connected, and answers with it once a model is bound, as the live one does. */
  const connecting = (setup: boolean, company: { readonly standard?: string; readonly models?: readonly string[]; readonly signsIn?: string } = {}) => {
    const { controller, calls } = scriptedController();
    let handlers: TuiEventHandlers | undefined;
    const connected: TuiModelOption[] = [];
    /** The service of the test: it is listed once the chat has saved it. */
    const ownVendor = { name: "" };
    const listed = () => handlers?.onModelOptions([...connected, ...NOTHING_CONFIGURED.filter((option) => connected.every(({ vendor }) => vendor !== option.vendor))]);
    const bind = (vendor: string, model: string) => {
      calls.push(`bind:${vendor}/${model}`);
      handlers?.onStatus({ model, vendor, providerId: vendor, keylessFallback: false, statusLabel: "model switched" });
      return { model, vendor, providerId: vendor };
    };
    const start = controller.start.bind(controller);
    const home = mkdtempSync(path.join(tmpdir(), "omega-connecting-"));
    scratch.push(home);
    vi.stubEnv("OMEGA_HOME", home);
    Object.assign(controller, {
      start: (given: TuiEventHandlers) => { handlers = given; return start(given); },
      loginApiKey: async (vendor: string) => {
        connected.push({ vendor, label: vendor === "openai" ? "OpenAI" : "Anthropic", defaultModel: company.standard ?? "claude-opus-5-6", configured: true, via: "connect" });
        listed();
        return { ok: true, vendor, ...(company.models !== undefined ? { models: company.models } : {}) };
      },
      ...(company.signsIn === undefined ? {} : { loginOAuth: async (vendor: string) => {
        connected.push({ vendor, label: company.signsIn!, defaultModel: company.standard!, configured: true, via: "connect" });
        listed();
        return { ok: true, vendor, models: company.models };
      } }),
      refreshModelOptions: () => {
        if (ownVendor.name !== "" && connected.length === 0 && existsSync(path.join(home, "models.json"))) connected.push({ vendor: ownVendor.name, label: ownVendor.name, defaultModel: "gpt-6.3-astra", configured: true, via: "connect" });
        listed();
      },
      completeOnboarding: async (vendor: string, model?: string) => {
        const bound = bind(vendor, model ?? connected.find((option) => option.vendor === vendor)!.defaultModel);
        return { ok: true, backend: vendor, model: bound.model, completedAt: "2026-12-26T00:00:00Z", providerId: vendor };
      },
      switchModel: async (vendor: string, model?: string) => ({ ok: true, ...bind(vendor, model ?? connected.find((option) => option.vendor === vendor)!.defaultModel) }),
    });
    const view = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} detectReusableLogins={() => []} workspaceRoot={home}
        env={{ ...process.env, HOME: home, OMEGA_HOME: home }} {...(setup ? { onboarding: true, autoOpenLoginMenu: true } : {})} />,
    );
    const sees = (text: string) => vi.waitFor(() => expect(view.lastFrame() ?? "").toContain(text));
    const pasteKey = async (key: string): Promise<void> => {
      await sees(FIELD_HINT);
      view.stdin.write(`\u001b[200~${key}\u001b[201~`);
      await pause(TYPING_PAUSE_MS + 100);
      view.stdin.write("\r");
    };
    return { ...view, calls, sees, pasteKey, ownVendor, home: () => home };
  };

  it("a saved key: the models of that account open by themselves, and Enter leaves a chat that is ready", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey, frames } = connecting(true);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Anthropic is connected. Choose a model:");
    expect(marked(lastFrame())).toMatch(/^claude-opus-5-6/u);
    expect(lastFrame()).toContain("no model yet");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400); // the list opened by itself
    expect(calls).toEqual([]); // nothing is in use before Enter
    stdin.write("\r");
    await sees("What should we do?");
    expect(calls.filter((call) => call.startsWith("bind:"))).toEqual(["bind:anthropic/claude-opus-5-6"]);
    await vi.waitFor(() => expect(lastFrame()).not.toContain("no model yet"));
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(frames.join("")).not.toContain("sk-ant-fake");
  });

  it.each([true, false])("Esc in that list takes no model: one step back are the ways to connect, then the chat, with no model yet (first start: %s)", async (setup) => {
    const { lastFrame, stdin, calls, sees, pasteKey } = connecting(setup);
    if (!setup) {
      await sees("First connect a model: /login");
      await submitSlashLine(stdin, lastFrame, "/login");
    }
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Anthropic is connected. Choose a model:");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write(ESC);
    await sees(WAYS);
    expect(marked(lastFrame())).toMatch(/^Paste an API key/u);
    expect(lastFrame()).not.toContain("Choose a model");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write(ESC);
    await sees("First choose a model: /model");
    expect(lastFrame()).not.toContain(WAYS);
    expect(lastFrame()).toContain("no model yet");
    expect(calls.filter((call) => call.startsWith("bind:"))).toEqual([]);
  });

  it("the mark stands on the newest model that this key can use, never on one that ends soon", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey } = connecting(true, { standard: "gpt-4o", models: ["gpt-4o", "gpt-4o-2024-08-06", "gpt-5.5", "gpt-6.3-astra", "whisper-1"] });
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await pasteKey("sk-proj-made-up-key-0001");
    await sees("OpenAI is connected. Choose a model:");
    const rows = (lastFrame() ?? "").split("\n").filter((line) => /gpt|whisper/u.test(line)).map((line) => /(?:gpt|whisper)\S*/u.exec(line)![0]);
    expect(rows).toEqual(["gpt-6.3-astra", "gpt-5.5", "gpt-4o"]);
    expect(marked(lastFrame())).toMatch(/^gpt-6\.3-astra/u);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual(["bind:openai/gpt-6.3-astra"]));
  });

  it("a message after Esc leads to the models of the account that is connected already, not to the ways to connect one", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey } = connecting(true);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Anthropic is connected. Choose a model:");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write(ESC);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write(ESC);
    await sees("First choose a model: /model");
    stdin.write("hello");
    await sees("hello");
    await settle();
    stdin.write("\r");
    await sees("Anthropic is connected. Choose a model:");
    expect(marked(lastFrame())).toMatch(/^claude-opus-5-6/u);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    expect(calls).toEqual(["submit:hello"]);
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual(["submit:hello", "bind:anthropic/claude-opus-5-6"]));
  }, 20_000);

  it("a message sent while the ways to connect stand open goes out with the model, and the next words are not glued to it", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey } = connecting(true);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("what is this project?");
    await sees("Enter sends it.");
    await pause(100);
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual(["submit:what is this project?"]));
    await sees("Your message goes out after this.");
    await sees(WAYS);
    stdin.write("own");
    await sees("own  · kept for your message");
    expect(flat(lastFrame())).not.toContain("project?own");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(marked(lastFrame())).toMatch(/^Paste an API key/u));
    stdin.write("\r");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Anthropic is connected. Choose a model:");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual(["submit:what is this project?", "bind:anthropic/claude-opus-5-6"]));
  });

  it.each(["the field for a key", "the message box"])("a key typed letter by letter at the ways to connect is not in the message box afterwards: %s", async (goesTo) => {
    const { lastFrame, stdin, frames, sees } = connecting(true);
    const typed = ["sk-ant", "made", "up", "FAKE0000"].join("-");
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    for (const letter of typed) { stdin.write(letter); await pause(12); }
    await sees("this looks like a key, so it is not shown");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    if (goesTo === "the message box") {
      stdin.write(ESC);
      await sees("What you typed looks like a key, so it was not kept.");
      await sees("First connect a model: /login");
    } else {
      stdin.write("\u001b[B");
      await vi.waitFor(() => expect(marked(lastFrame())).toMatch(/^Paste an API key/u));
      stdin.write("\r");
      await sees(`❯ ${"•".repeat(typed.length)}`);
    }
    expect(frames.join("")).not.toContain("made-up");
    expect(frames.join("")).not.toContain("FAKE0000");
  });

  it("another model of that list is used with Down and Enter", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey, home } = connecting(true);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Anthropic is connected. Choose a model:");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(marked(lastFrame())).not.toMatch(/^claude-opus-5-6/u));
    const second = marked(lastFrame()).split(/\s/u)[0]!;
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toContain(`bind:anthropic/${second}`));
    await sees(`✓ model → ${second} (saved)`);
    // The next start uses it, here and in every other folder.
    for (const file of [path.join(home(), ".omega", "chat.config.json"), path.join(home(), "config.json")]) {
      expect(JSON.parse(readFileSync(file, "utf8")), file).toMatchObject({ backend: "anthropic", model: second });
    }
  });

  it("a GitHub Copilot sign-in: the models that GitHub lists for that very account", async () => {
    const { lastFrame, stdin, sees, calls } = connecting(true, {
      signsIn: "GitHub Copilot",
      standard: "claude-sonnet-5.6",
      models: ["gemini-4-hydrogen", "claude-sonnet-5.5", "claude-sonnet-5.6"],
    });
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("1");
    await sees(PLANS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 100);
    await chooseByName(stdin, lastFrame, "GitHub Copilot");
    await sees("GitHub Copilot is connected. Choose a model:");
    expect(marked(lastFrame())).toMatch(/^claude-sonnet-5\.6/u);
    expect(lastFrame()).toContain("gemini-4-hydrogen");
    expect(lastFrame()).not.toContain("gpt-4o");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toContain("bind:github-copilot/claude-sonnet-5.6"));
  });

  it("a service with its own address: the same, with what the service itself says it has", async () => {
    const service = http.createServer((request, response) => {
      const good = request.url === "/v1/models" && request.headers.authorization === "Bearer made-up-key-0001";
      response.writeHead(good ? 200 : 401, { "content-type": "application/json" });
      response.end(JSON.stringify(good ? { data: [{ id: "gpt-5.5" }, { id: "gpt-6.3-astra" }] } : {}));
    });
    await new Promise<void>((ready) => { service.listen(0, "127.0.0.1", ready); });
    try {
      const { port } = service.address() as AddressInfo;
      const { lastFrame, stdin, calls, sees, frames, ownVendor } = connecting(true);
      ownVendor.name = `local-${port}`;
      await sees(WAYS);
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write("3");
      await sees("Its address, for example");
      stdin.write(`127.0.0.1:${port}`);
      await sees(`❯ 127.0.0.1:${port}`);
      stdin.write("\r");
      await sees("The key for");
      stdin.write("\u001b[200~made-up-key-0001\u001b[201~");
      await sees("❯ •");
      stdin.write("\r");
      await sees(" is connected. Choose a model:");
      expect(lastFrame()).toContain("gpt-5.5");
      expect(marked(lastFrame())).toMatch(/^gpt-6\.3-astra/u);
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write("\r");
      await sees("What should we do?");
      expect(calls.filter((call) => call.startsWith("bind:"))).toEqual([`bind:local-${port}/gpt-6.3-astra`]);
      expect(frames.join("")).not.toContain("made-up-key");
    } finally {
      await new Promise((closed) => service.close(closed));
    }
  });

  it("a message that was sent before any model was connected waits for the choice of the model", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey } = connecting(false);
    await sees("First connect a model");
    stdin.write("hello");
    await sees("hello");
    await settle();
    stdin.write("\r");
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("2");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Anthropic is connected. Choose a model:");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    expect(calls).toEqual(["submit:hello"]);
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual(["submit:hello", "bind:anthropic/claude-opus-5-6"]));
    await sees("What should we do?");
    expect(lastFrame()).not.toContain("Choose a model");
  });
});

describe("a chat with no model connected", () => {
  it("the menu a first message opens takes the text still being typed as text, never as a choice", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toContain("submit:hello"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    for (const key of ["2", " ", "f", "i", "l", "e", "s"]) stdin.write(key);
    await settle(TYPING_PAUSE_MS + 200);
    expect(flat(lastFrame())).toContain(WAYS);
    expect(lastFrame()).not.toContain(FIELD_HINT);
    expect(calls).toEqual(["submit:hello"]);
    stdin.write(ESC);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("2 files"));
  });

  it("after a no to a key of the environment, the setup guide offers to connect a model, and does not call that key connected", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-refused-key-"));
    scratch.push(home);
    const env = { ...process.env, OMEGA_HOME: home, OPENAI_API_KEY: "fake-env-key" };
    const withKey: readonly TuiModelOption[] = NOTHING_CONFIGURED.map((option) =>
      option.vendor === "openai" ? { ...option, configured: true, via: "env" } : option,
    );
    const open = async (): Promise<string> => {
      const { lastFrame, stdin } = render(
        <ChatApp
          controller={scriptedController(withKey).controller}
          initialStatus={KEYLESS}
          columns={100}
          env={env}
          onboarding
        />,
      );
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("step 1/6"));
      await settle();
      stdin.write("\r");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("step 2/6"));
      return flat(lastFrame());
    };
    expect(await open()).toContain("OpenAI is connected.");
    refuseEnvKey(env, "OPENAI_API_KEY");
    const after = await open();
    expect(after).toContain("Connect a model");
    expect(after).not.toContain("OpenAI");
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
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
  await submitSlashLine(stdin, lastFrame, "/logout openai");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Sign out?"));
  await promptTakesEnter();
  stdin.write("1");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Signed out"));
  expect((JSON.parse(readFileSync(config, "utf8")) as { backend?: unknown }).backend).toBe("groq");
});

it("/login takes a name people type, such as chatgpt, for its provider", async () => {
  const { controller } = scriptedController();
  const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
  await submitSlashLine(stdin, lastFrame, "/login chatgpt");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain('connect "openai"'));
  expect(flat(lastFrame())).not.toContain("Unsupported vendor");
});
